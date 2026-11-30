import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import S3rver from "s3rver";
import Database from "better-sqlite3-multiple-ciphers";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * 0.12.9 — scénario RÉEL de l'incident du 2026-11-30, rejoué de bout en bout :
 * vrai serveur de synchronisation (routes, stockage SQLite en mémoire), vrai
 * serveur S3 local (s3rver) à la place de B2, vraies bases SQLCipher
 * chiffrées chacune avec la clé de SON poste. Seuls le coffre-fort Windows
 * (clé locale du poste) et le transport HTTP vers l'API sont simulés.
 *
 * Situation reproduite : le PC Shop et PC-Renams envoient chacun leur
 * sauvegarde ; une sauvegarde plus récente, illisible (clé inconnue), existe
 * aussi. Une installation neuve doit restaurer la plus récente qu'elle sait
 * ouvrir, sans consommer de place de poste pour les essais ratés, puis
 * redéposer sa propre clé.
 */

const etat = vi.hoisted(() => ({ cleLocale: "", tmp: "" }));
vi.mock("../db/index.js", () => ({ getEncryptionKey: () => etat.cleLocale }));
vi.mock("electron", () => ({ app: { getPath: () => etat.tmp } }));
vi.mock("./syncConfig.js", async (importActual) => {
  const actual = await importActual<typeof import("./syncConfig.js")>();
  return {
    ...actual,
    // Le poste restauré reçoit son jeton : on le rend visible comme le ferait la configuration locale.
    definirConfigurationSyncLocale: (c: { jwt: string | null }) => {
      if (c.jwt) process.env["MAXI_EQUIP_SYNC_JWT"] = c.jwt;
    },
  };
});

const { createRouter } = await import("../../../../api/src/index.js");
const { initialiserStockageServeur, getStorage } = await import("../../../../api/src/core/storeServeur.js");
const { signerJwt } = await import("../../../../api/src/core/jwt.js");
const { reinitialiserLimitationPourTests } = await import("../../../../api/src/core/rateLimiter.js");
const { S3CloudBackupProvider } = await import("./s3CloudBackupProvider.js");
const { CloudBackupService } = await import("./cloudBackupService.js");
const { BackupRestoreService } = await import("./backupRestoreService.js");
const { SCHEMA_VERSION } = await import("../db/migrate.js");
const { pousserMotDePasseRecuperation } = await import("./recuperationInstallationService.js");
const { pousserClePosteSauvegarde, posteIdDepuisJwt } = await import("./cleSauvegardePoste.js");
const { verifierEtRestaurerInstallation } = await import("./installationRecuperationService.js");

const PORT = 45317;
const BUCKET = "maxiequip-backups-recuperation-test";
const SECRET = "secret-test-recuperation";
const MOT_DE_PASSE = "MotDePasseAdmin2026";
const SHOP = "40b8e376-fb69-4b8e-8b07-af53bdaa15ef";
const RENAMS = "516437a7-8af8-4399-9f48-cbdbc6c2e8af";

let serveurS3: S3rver;
let dossierS3: string;
let provider: InstanceType<typeof S3CloudBackupProvider>;

const nouvelleCle = () => randomBytes(32).toString("hex");

/** Une "base" de poste chiffrée avec sa propre clé, marquée pour savoir laquelle a été restaurée. */
function creerSauvegardeLocale(nom: string, cle: string, marque: string): string {
  const dossier = join(etat.tmp, "locales", nom);
  mkdirSync(dossier, { recursive: true });
  const db = new Database(join(dossier, "database.sqlite"));
  db.pragma(`key='${cle}'`);
  db.exec("CREATE TABLE parametres_entreprise (nom TEXT); ");
  db.prepare("INSERT INTO parametres_entreprise (nom) VALUES (?)").run(marque);
  db.close();
  writeFileSync(
    join(dossier, "metadata.json"),
    JSON.stringify({ format: "MAXI_EQUIP_BACKUP", formatVersion: 2, backup: { createdAt: new Date().toISOString(), type: "automatic" }, database: { filename: "database.sqlite", schemaVersion: SCHEMA_VERSION } })
  );
  return dossier;
}

function lireMarque(cheminBase: string, cle: string): string {
  const db = new Database(cheminBase, { readonly: true });
  db.pragma(`key='${cle}'`);
  const { nom } = db.prepare("SELECT nom FROM parametres_entreprise").get() as { nom: string };
  db.close();
  return nom;
}

const attendre = (ms: number) => new Promise((r) => setTimeout(r, ms));

function devenirPoste(posteId: string, cle: string) {
  etat.cleLocale = cle;
  process.env["MAXI_EQUIP_SYNC_JWT"] = signerJwt({ sub: posteId, role: "app" }, SECRET, 3600);
}

async function postesAnnexes(): Promise<number> {
  return (await getStorage().listerPostes()).filter((p) => p.role === "pcx").length;
}

beforeAll(async () => {
  dossierS3 = mkdtempSync(join(tmpdir(), "maxi-equip-s3rver-recuperation-"));
  serveurS3 = new S3rver({ address: "localhost", port: PORT, silent: true, directory: dossierS3, vhostBuckets: false, configureBuckets: [{ name: BUCKET, configs: [] }] });
  await new Promise<void>((resolve, reject) => serveurS3.run((err) => (err ? reject(err) : resolve())));
  provider = new S3CloudBackupProvider({ bucket: BUCKET, region: "us-east-1", endpoint: `http://localhost:${PORT}`, forcePathStyle: true, accessKeyId: "S3RVER", secretAccessKey: "S3RVER" });
}, 30_000);

afterAll(async () => {
  await new Promise<void>((resolve, reject) => serveurS3.close((err) => (err ? reject(err) : resolve())));
  rmSync(dossierS3, { recursive: true, force: true });
}, 15_000);

beforeEach(async () => {
  etat.tmp = mkdtempSync(join(tmpdir(), "maxi-equip-recuperation-"));
  process.env["JWT_SIGNING_SECRET"] = SECRET;
  process.env["MAXI_EQUIP_ENV"] = "test";
  process.env["MAXI_EQUIP_API_URL"] = "https://api.test";
  process.env["RECUPERATION_B2_BUCKET"] = BUCKET;
  process.env["RECUPERATION_B2_ENDPOINT"] = `http://localhost:${PORT}`;
  process.env["RECUPERATION_B2_KEY_ID"] = "S3RVER";
  process.env["RECUPERATION_B2_APPLICATION_KEY"] = "S3RVER";
  delete process.env["RECUPERATION_SAUVEGARDE_FORCEE"];
  initialiserStockageServeur(":memory:");
  reinitialiserLimitationPourTests();
  for (const o of await provider.list("")) await provider.delete(o.cle);
  const router = createRouter();
  // Transport vers la vraie API ; les URLs présignées (S3 local) passent par le vrai réseau.
  const fetchReel = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      if (u.host !== "api.test") return fetchReel(url, init);
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
      const res = await router.dispatch({
        method: (init?.method ?? "GET") as "GET" | "POST",
        path: u.pathname,
        headers,
        query: Object.fromEntries(u.searchParams),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        ip: "10.0.0.1",
      });
      return Response.json(res.body, { status: res.status });
    })
  );
  // Le PC Shop (poste "shop") existe déjà, comme en production.
  await getStorage().obtenirOuCreerPosteShop(new Date().toISOString());
});

/** Situation du 30/11 : sauvegardes du Shop puis de Renams (chacune dans SON dossier), puis une sauvegarde illisible plus récente encore. */
async function situationDu30Novembre() {
  const cleShop = nouvelleCle();
  const cleRenams = nouvelleCle();

  // Le Shop définit le mot de passe Administrateur (crée la paire de clés de sauvegarde) et envoie sa sauvegarde.
  devenirPoste(SHOP, cleShop);
  expect((await pousserMotDePasseRecuperation(MOT_DE_PASSE)).success).toBe(true);
  await new CloudBackupService(provider, `backups/${SHOP}/`).sauvegarderVersLeCloud(creerSauvegardeLocale("S-28-11", cleShop, "shop"), "MAXI-EQUIP_BACKUP_2026-11-28_14-17-14");
  await attendre(1100);

  // Renams, mis à jour, dépose sa clé et envoie sa sauvegarde (la plus récente lisible).
  devenirPoste(RENAMS, cleRenams);
  expect(await pousserClePosteSauvegarde()).toBe(true);
  await new CloudBackupService(provider, `backups/${RENAMS}/`).sauvegarderVersLeCloud(creerSauvegardeLocale("R-30-11", cleRenams, "renams"), "MAXI-EQUIP_BACKUP_2026-11-30_09-55-57");
  await attendre(1100);

  // Une sauvegarde encore plus récente, dans l'ancienne disposition, chiffrée avec une clé que personne n'a déposée.
  await new CloudBackupService(provider).sauvegarderVersLeCloud(creerSauvegardeLocale("X", nouvelleCle(), "inconnue"), "MAXI-EQUIP_BACKUP_2026-11-30_10-00-00");
  return { cleShop, cleRenams };
}

describe("Récupération d'installation par poste (0.12.9) — scénario du 30/11 rejoué", () => {
  it("restaure la plus récente sauvegarde LISIBLE (Renams), ignore l'illisible, ne réserve qu'UNE place de poste, puis redépose sa propre clé", async () => {
    await situationDu30Novembre();
    expect(await postesAnnexes()).toBe(0);

    // Installation neuve (nouveau disque) : nouvelle clé locale, aucun jeton.
    delete process.env["MAXI_EQUIP_SYNC_JWT"];
    const cleNouvelle = nouvelleCle();
    etat.cleLocale = cleNouvelle;
    let restaure: { marque: string } | null = null;
    const restoreService = {
      cleOuvreSauvegarde: BackupRestoreService.prototype.cleOuvreSauvegarde,
      executerRestauration: vi.fn(async (dossier: string) => {
        const metadata = JSON.parse(readFileSync(join(dossier, "metadata.json"), "utf-8")) as { database: { encryptionKeyHex: string } };
        restaure = { marque: lireMarque(join(dossier, "database.sqlite"), metadata.database.encryptionKeyHex) };
        return { success: true as const };
      }),
    } as unknown as InstanceType<typeof BackupRestoreService>;

    const resultat = await verifierEtRestaurerInstallation(MOT_DE_PASSE, restoreService);

    expect(resultat).toEqual({ success: true });
    expect(restaure).toEqual({ marque: "renams" });
    expect(await postesAnnexes()).toBe(1);
    // Le poste restauré a redéposé SA clé (la nouvelle clé locale) : une prochaine récupération de ses sauvegardes fonctionnera.
    const nouveauPoste = posteIdDepuisJwt(process.env["MAXI_EQUIP_SYNC_JWT"])!;
    const cles = await getStorage().listerClesSauvegarde("poste:");
    expect(cles.map((c) => c.id).sort()).toEqual([`poste:${RENAMS}`, `poste:${SHOP}`, `poste:${nouveauPoste}`].sort());
    expect(JSON.parse((await getStorage().getCleSauvegarde("poste-cle-unique"))!)).toBe(nouveauPoste);
  }, 60_000);

  it("si la sauvegarde la plus récente d'un poste est illisible, essaie la suivante (ici celle du Shop)", async () => {
    await situationDu30Novembre();
    // La clé déposée par Renams est périmée (ex. Renams restauré depuis, sans avoir redéposé sa clé).
    devenirPoste(RENAMS, nouvelleCle());
    expect(await pousserClePosteSauvegarde()).toBe(true);
    delete process.env["MAXI_EQUIP_SYNC_JWT"];
    etat.cleLocale = nouvelleCle();
    let marque = "";
    const restoreService = {
      cleOuvreSauvegarde: BackupRestoreService.prototype.cleOuvreSauvegarde,
      executerRestauration: async (dossier: string) => {
        const metadata = JSON.parse(readFileSync(join(dossier, "metadata.json"), "utf-8")) as { database: { encryptionKeyHex: string } };
        marque = lireMarque(join(dossier, "database.sqlite"), metadata.database.encryptionKeyHex);
        return { success: true as const };
      },
    } as unknown as InstanceType<typeof BackupRestoreService>;

    expect(await verifierEtRestaurerInstallation(MOT_DE_PASSE, restoreService)).toEqual({ success: true });
    expect(marque).toBe("shop");
    expect(await postesAnnexes()).toBe(1);
  }, 60_000);

  it("aucune sauvegarde lisible ou mauvais mot de passe : AUCUNE place de poste consommée (incident du 30/11 : 5 places prises par des essais ratés)", async () => {
    await situationDu30Novembre();
    delete process.env["MAXI_EQUIP_SYNC_JWT"];
    etat.cleLocale = nouvelleCle();
    const restoreService = {
      cleOuvreSauvegarde: () => false, // aucune clé n'ouvre rien
      executerRestauration: vi.fn(),
    } as unknown as InstanceType<typeof BackupRestoreService>;

    const r1 = await verifierEtRestaurerInstallation(MOT_DE_PASSE, restoreService);
    expect(r1.success).toBe(false);
    expect(r1.message).toContain("Aucune place de poste n'a été utilisée");
    const r2 = await verifierEtRestaurerInstallation("mauvais-mot-de-passe", restoreService);
    expect(r2.etape).toBe("mot_de_passe_incorrect");
    expect(await postesAnnexes()).toBe(0);
  }, 60_000);

  it("chaque poste ne voit et ne purge que SES sauvegardes", async () => {
    await situationDu30Novembre();
    const shop = new CloudBackupService(provider, `backups/${SHOP}/`);
    const renams = new CloudBackupService(provider, `backups/${RENAMS}/`);
    expect((await shop.listerSauvegardesCloudDetaillees()).map((e) => e.nom)).toEqual(["MAXI-EQUIP_BACKUP_2026-11-28_14-17-14"]);
    // Politique la plus agressive possible : Renams supprime TOUTES ses sauvegardes… et seulement les siennes.
    const purge = await renams.purgerAnciennesSauvegardesCloud({ quotidien: 0, hebdomadaire: 0, mensuel: 0 });
    expect(purge.supprimees).toEqual(["MAXI-EQUIP_BACKUP_2026-11-30_09-55-57"]);
    expect(await provider.exists(`backups/${SHOP}/MAXI-EQUIP_BACKUP_2026-11-28_14-17-14/database.sqlite`)).toBe(true);
    expect(await provider.exists("backups/MAXI-EQUIP_BACKUP_2026-11-30_10-00-00/database.sqlite")).toBe(true);
  }, 60_000);

  it("ancienne application (≤ 0.12.8, route verifier-recuperation) : reçoit la sauvegarde du poste dont la clé unique est enregistrée", async () => {
    const { cleShop } = await situationDu30Novembre();
    const reponse = await fetch("https://api.test/v1/public/installation/verifier-recuperation", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ motDePasse: MOT_DE_PASSE }),
    });
    const corps = (await reponse.json()) as { downloadUrls: { database: string } };
    expect(corps.downloadUrls.database).toContain(`backups/${SHOP}/MAXI-EQUIP_BACKUP_2026-11-28_14-17-14/database.sqlite`);
    const fichier = join(etat.tmp, "ancien.sqlite");
    writeFileSync(fichier, Buffer.from(await (await fetch(corps.downloadUrls.database)).arrayBuffer()));
    expect(lireMarque(fichier, cleShop)).toBe("shop");
  }, 60_000);
});
