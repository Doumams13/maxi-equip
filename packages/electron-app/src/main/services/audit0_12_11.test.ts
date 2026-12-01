import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3-multiple-ciphers";
import { randomUUID } from "node:crypto";

vi.mock("electron", () => ({ app: { getPath: () => "", getVersion: () => "0.12.11" }, ipcMain: { handle: vi.fn() }, BrowserWindow: class {}, dialog: {} }));

const { runMigrations } = await import("../db/migrate.js");
const { BoiteEnvoiRepository } = await import("../repositories/boiteEnvoiRepository.js");
const { SyncRepository } = await import("../repositories/syncRepository.js");
const { FactureRepository } = await import("../repositories/factureRepository.js");
const { MouvementRepository } = await import("../repositories/mouvementRepository.js");
const { ProduitRepository } = await import("../repositories/produitRepository.js");
const { ModeleRepository } = await import("../repositories/modeleRepository.js");
const { SyncService } = await import("./syncService.js");
const { SyncApplicationService } = await import("./syncApplicationService.js");
const { CatalogueSyncService } = await import("./catalogueSyncService.js");
const { enqueueModeleSync, enqueueProduitSync } = await import("../ipc/metier.js");
const { calculerSante, envoyerRapportSante, noterSynchronisationReussie } = await import("./santeSynchronisation.js");
const { createRouter } = await import("../../../../api/src/index.js");
const { initialiserStockageServeur, fermerStockageServeur, getStorage } = await import("../../../../api/src/core/storeServeur.js");
const { signerJwt } = await import("../../../../api/src/core/jwt.js");
const { reinitialiserLimitationPourTests } = await import("../../../../api/src/core/rateLimiter.js");

/**
 * 0.12.11 — corrections issues de l'audit du 2026-12-01, rejouées avec des
 * postes réels (bases SQLite distinctes, vrais services) reliés au VRAI
 * serveur (routes + stockage SQLite en mémoire) :
 *  - carreaux par carton / seuil d'alerte jamais transmis ;
 *  - ventes de septembre–octobre (ancien format) jamais appliquées sur un
 *    poste installé de zéro (PC-Patron) ;
 *  - santé de la synchronisation (page locale + remontée au serveur).
 */

const SECRET = "secret-test-audit";
const T0 = "2026-11-01T10:00:00.000Z";
const SHOP_ID = "38e12d65-c118-4c54-90a8-c97a32c46962";
const VENDEUR = "0a9cfd44-2685-4d14-a443-ebbc4ead75b7";

function ouvrirPoste(posteId: string) {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  db.prepare("INSERT INTO emplacements (id, nom, type, ville, est_point_de_vente, created_at, updated_at) VALUES (?, 'MAXI-EQUIP', 'shop', 'Libreville', 1, ?, ?)").run(SHOP_ID, T0, T0);
  db.prepare("INSERT INTO utilisateurs (id, nom, identifiant, password_hash, role, created_at, updated_at) VALUES (?, 'RENAMY Samuel', 'samuel', 'x', 'administrateur', ?, ?)").run(VENDEUR, T0, T0);
  const factures = new FactureRepository(db);
  const produits = new ProduitRepository(db);
  const modeles = new ModeleRepository(db);
  const boite = new BoiteEnvoiRepository(db);
  const sync = new SyncService(boite, new SyncRepository(db));
  sync.definirApplicationOperationsMetier(new SyncApplicationService(factures, new MouvementRepository(db)));
  sync.definirRattrapageCatalogue(modeles, produits, new CatalogueSyncService());
  const jwt = signerJwt({ sub: posteId, role: "app" }, SECRET, 3600);
  const synchroniser = async () => {
    process.env["MAXI_EQUIP_SYNC_JWT"] = jwt;
    return sync.executerSynchronisation();
  };
  return { db, factures, produits, modeles, boite, sync, synchroniser, jwt };
}

/** Pousse directement dans le journal serveur une vente au format d'avant la Phase 3 (sans emplacement), comme celles du 30/09 au 28/10. */
async function venteAncienFormat(router: ReturnType<typeof createRouter>, jwt: string, numero: string, produitId: string, vendeur = VENDEUR) {
  const factureId = randomUUID();
  const res = await router.dispatch({
    method: "POST",
    path: "/v1/sync/push",
    headers: { authorization: `Bearer ${jwt}` },
    query: {},
    body: {
      operations: [
        {
          entityType: "vente",
          entityId: factureId,
          payload: {
            factureId,
            numero,
            date: "2026-10-12T10:00:00.000Z",
            clientNom: "JUNIOR",
            clientTelephone: null,
            clientAdresse: null,
            vendeurUtilisateurId: vendeur,
            modeReglement: "Espèces",
            total: 204750,
            lignes: [{ produitId, motif: "Nuances blanches", reference: "FGP33026C", taille: "30 × 30 cm", quantite: 3, prixUnitaire: 68250, surfaceCartonM2: 1.53 }],
            mouvementIds: [],
          },
        },
      ],
    },
  });
  expect(res.status).toBe(200);
  return factureId;
}

describe("Audit du 2026-12-01 — corrections 0.12.11 (postes réels + vrai serveur)", () => {
  let router: ReturnType<typeof createRouter>;
  const ouverts: Database.Database[] = [];

  beforeEach(() => {
    process.env["JWT_SIGNING_SECRET"] = SECRET;
    process.env["MAXI_EQUIP_ENV"] = "test";
    process.env["MAXI_EQUIP_API_URL"] = "https://api.test";
    initialiserStockageServeur(":memory:");
    reinitialiserLimitationPourTests();
    router = createRouter();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = new URL(url);
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
        const res = await router.dispatch({
          method: (init?.method ?? "GET") as "GET" | "POST",
          path: u.pathname,
          headers,
          query: Object.fromEntries(u.searchParams),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return Response.json(res.body ?? {}, { status: res.status });
      })
    );
  });

  afterEach(() => {
    for (const db of ouverts.splice(0)) db.close();
    fermerStockageServeur();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const k of ["JWT_SIGNING_SECRET", "MAXI_EQUIP_ENV", "MAXI_EQUIP_API_URL", "MAXI_EQUIP_SYNC_JWT"]) delete process.env[k];
  });

  function poste(id: string) {
    const p = ouvrirPoste(id);
    ouverts.push(p.db);
    return p;
  }

  it("carreaux par carton et seuil d'alerte saisis sur le Shop arrivent sur les autres postes ; un poste plus ancien (sans ces champs) ne les efface pas", async () => {
    const shop = poste("poste-shop");
    const renams = poste("poste-renams");
    const modeleId = shop.modeles.create({ motif: "Marbre", type: "Sol" });
    enqueueModeleSync(shop.boite, shop.modeles.findById(modeleId)!, "create");
    const produitId = shop.produits.create({ modeleId, motif: "Marbre", type: "Sol", taille: "60 × 60 cm", tailleTri: 3600, reference: "YMP66065C", prix: 9000, carreauxParCarton: 4, seuilAlerte: 10 });
    enqueueProduitSync(shop.boite, shop.produits.findById(produitId)!, "create");
    await shop.synchroniser();
    await renams.synchroniser();
    expect(renams.produits.findById(produitId)).toMatchObject({ carreauxParCarton: 4, seuilAlerte: 10 });

    // Un poste encore en 0.12.10 modifie le prix (payload sans carreaux/seuil) : ils restent connus.
    const ancienPayload = { operation: "update", produitId, modeleId, taille: "60 × 60 cm", tailleTri: 3600, largeur: null, hauteur: null, reference: "YMP66065C", prix: 9500, uniteVente: null, caracteristiques: null, marque: null, updatedAt: new Date(Date.now() + 1000).toISOString() };
    await router.dispatch({ method: "POST", path: "/v1/sync/push", headers: { authorization: `Bearer ${renams.jwt}` }, query: {}, body: { operations: [{ entityType: "produit", entityId: produitId, payload: ancienPayload }] } });
    await renams.synchroniser();
    expect(renams.produits.findById(produitId)).toMatchObject({ prix: 9500, carreauxParCarton: 4, seuilAlerte: 10 });
  });

  it("rattrapage à la mise à jour : les valeurs déjà saisies sur le Shop (jamais envoyées) comblent le serveur, sans rien écraser d'autre", async () => {
    const shop = poste("poste-shop");
    const renams = poste("poste-renams");
    const modeleId = shop.modeles.create({ motif: "Galets", type: "Mur" });
    enqueueModeleSync(shop.boite, shop.modeles.findById(modeleId)!, "create");
    const produitId = shop.produits.create({ modeleId, motif: "Galets", type: "Mur", taille: "30 × 30 cm", tailleTri: 900, reference: "FGP33041C", prix: 7000, carreauxParCarton: 11, seuilAlerte: 5 });
    // Comme en 0.12.10 : l'article part sans ses carreaux/seuil.
    const p = shop.produits.findById(produitId)!;
    enqueueProduitSync(shop.boite, { ...p, carreauxParCarton: null, seuilAlerte: 0 }, "create");
    shop.db.prepare("UPDATE boite_envoi SET payload_json = json_remove(payload_json, '$.carreauxParCarton', '$.seuilAlerte') WHERE entity_type = 'produit'").run();
    await shop.synchroniser();
    await renams.synchroniser();
    expect(renams.produits.findById(produitId)?.carreauxParCarton).toBeNull();
    // Entre-temps, le prix a été corrigé ailleurs (plus récent) : le rattrapage ne doit pas le ramener en arrière.
    await router.dispatch({
      method: "POST",
      path: "/v1/sync/push",
      headers: { authorization: `Bearer ${renams.jwt}` },
      query: {},
      body: { operations: [{ entityType: "produit", entityId: produitId, payload: { operation: "update", produitId, modeleId, taille: "30 × 30 cm", tailleTri: 900, largeur: null, hauteur: null, reference: "FGP33041C", prix: 7200, uniteVente: null, caracteristiques: null, marque: null, updatedAt: new Date(Date.now() + 60_000).toISOString() } }] },
    });

    // Mise à jour 0.12.11 du Shop : rattrapage unique.
    shop.db.exec("DELETE FROM rattrapages_effectues WHERE nom = 'carreaux-seuils-0.12.11'");
    runMigrations(shop.db);
    await shop.synchroniser();
    await renams.synchroniser();
    expect(renams.produits.findById(produitId)).toMatchObject({ carreauxParCarton: 11, seuilAlerte: 5, prix: 7200 });
    // Une seconde exécution ne renvoie rien.
    const avant = (shop.db.prepare("SELECT COUNT(*) n FROM boite_envoi").get() as { n: number }).n;
    runMigrations(shop.db);
    expect((shop.db.prepare("SELECT COUNT(*) n FROM boite_envoi").get() as { n: number }).n).toBe(avant);
  });

  it("ventes de septembre–octobre (ancien format) : enfin enregistrées sur un poste installé de zéro ; numéro déjà pris ou vendeur inconnu = jamais de boucle, et visible dans la santé", async () => {
    const patron = poste("poste-patron");
    patron.db.prepare("INSERT INTO produits (id, motif, type, taille, taille_tri, reference, prix, seuil_alerte, created_at, updated_at) VALUES ('p1', 'Nuances', 'Sol', '30 × 30 cm', 900, 'FGP33026C', 7650, 0, ?, ?)").run(T0, T0);
    const shopJwt = signerJwt({ sub: "poste-shop", role: "app" }, SECRET, 3600);
    const ancienne = await venteAncienFormat(router, shopJwt, "FAC-2026-0062", "p1");
    // Doublon historique : le même numéro existe déjà ici pour une autre facture active.
    patron.factures.creerDepuisServeur({
      id: "deja-la", numero: "FAC-2026-0063", date: T0, emplacementId: SHOP_ID, clientNom: "JULES", clientTelephone: null, clientAdresse: null,
      vendeurUtilisateurId: VENDEUR, vendeurNomManuel: null, modeReglement: "Espèces", lignes: [], total: 1, remise: 0, statutPaiement: "payee", montantPaye: 1, identiteSnapshot: null,
    });
    const doublon = await venteAncienFormat(router, shopJwt, "FAC-2026-0063", "p1");
    const vendeurInconnu = await venteAncienFormat(router, shopJwt, "FAC-2026-0064", "p1", "11111111-1111-4111-8111-111111111111");

    await patron.synchroniser();
    expect(patron.factures.findById(ancienne)).toMatchObject({ numero: "FAC-2026-0062", emplacementId: SHOP_ID, statutPaiement: "payee", montantPaye: 204750, remise: 0 });
    expect(patron.factures.findById(doublon)).toBeNull();
    expect(patron.factures.findById(vendeurInconnu)).toBeNull();

    noterSynchronisationReussie(patron.db);
    const sante = calculerSante(patron.db, "0.12.11");
    expect(sante.refusees).toBe(1);
    expect(sante.refuseesDetail[0]).toMatchObject({ type: "Facture", quoi: "FAC-2026-0064", raison: "Vendeur inconnu sur ce poste" });
    expect(sante.derniereSyncReussie).not.toBeNull();

    // Remontée au serveur → écran Postes (dernier contact + état).
    process.env["MAXI_EQUIP_SYNC_JWT"] = patron.jwt;
    await getStorage().creerPosteAnnexeSiLimiteNonAtteinte(T0);
    expect(await envoyerRapportSante(sante)).toBe(true);
    const santeServeur = JSON.parse((await getStorage().getCleSauvegarde("sante:poste-patron"))!) as { refusees: number; recuLe: string };
    expect(santeServeur.refusees).toBe(1);
    expect(santeServeur.recuLe).toBeTruthy();
  });

  it("santé du PC-Maintenancier (10 refusés) : anciens mouvements sur un article disparu et annulations d'anciens doublons ne restent plus bloqués", async () => {
    const maint = poste("poste-maintenancier");
    maint.db.prepare("INSERT INTO emplacements (id, nom, type, ville, est_point_de_vente, created_at, updated_at) VALUES ('depot-akanda', 'Akanda', 'depot', 'Libreville', 0, ?, ?)").run(T0, T0);
    maint.db.prepare("INSERT INTO produits (id, motif, type, taille, taille_tri, reference, prix, seuil_alerte, created_at, updated_at) VALUES ('p1', 'Nuances', 'Sol', '30 × 30 cm', 900, 'FGP33026C', 7650, 0, ?, ?)").run(T0, T0);
    const shopJwt = signerJwt({ sub: "poste-shop", role: "app" }, SECRET, 3600);
    const push = (operations: unknown[]) => router.dispatch({ method: "POST", path: "/v1/sync/push", headers: { authorization: `Bearer ${shopJwt}` }, query: {}, body: { operations } });
    // Entrée de stock du 30/09 sur un article qui n'existe plus nulle part.
    const mouvementId = randomUUID();
    await push([{ entityType: "entree", entityId: mouvementId, payload: { mouvementId, produitId: "ae8b25b0-1c34-437a-9a8f-d4d2574e8a13", emplacementId: "depot-akanda", quantite: 200, date: "2026-09-30T11:14:14.812Z", utilisateurId: null } }]);
    // FAC-2026-0067 : ancienne version (ancien format) annulée, l'autre version active porte le même numéro ici.
    maint.factures.creerDepuisServeur({
      id: "active-0067", numero: "FAC-2026-0067", date: T0, emplacementId: SHOP_ID, clientNom: "OBAS", clientTelephone: null, clientAdresse: null,
      vendeurUtilisateurId: VENDEUR, vendeurNomManuel: null, modeReglement: "Espèces", lignes: [], total: 1, remise: 0, statutPaiement: "payee", montantPaye: 1, identiteSnapshot: null,
    });
    const ancienne = await venteAncienFormat(router, shopJwt, "FAC-2026-0067", "p1");
    await push([{ entityType: "annulation", entityId: randomUUID(), payload: { factureId: ancienne, motifAnnulation: "Erreur", annuleeLe: "2026-10-26T13:36:27.505Z", annuleePar: VENDEUR } }]);

    await maint.synchroniser();
    const sante = calculerSante(maint.db, "0.12.11");
    expect(sante.refusees).toBe(0);
    expect(maint.db.prepare("SELECT motif, deleted_by FROM produits WHERE id = 'ae8b25b0-1c34-437a-9a8f-d4d2574e8a13'").get()).toEqual({ motif: "Article supprimé", deleted_by: "archive-synchro" });
    expect(maint.db.prepare("SELECT quantite FROM mouvements WHERE id = ?").get(mouvementId)).toEqual({ quantite: 200 });
    // La facture active n'est jamais touchée par l'annulation de l'ancienne version.
    expect(maint.factures.findById("active-0067")?.annuleeLe ?? null).toBeNull();
  });

  it("un poste qui a DÉJÀ marqué ces anciennes ventes comme traitées (avant la 0.12.11) les réapplique une fois à la mise à jour", async () => {
    const patron = poste("poste-patron");
    patron.db.prepare("INSERT INTO produits (id, motif, type, taille, taille_tri, reference, prix, seuil_alerte, created_at, updated_at) VALUES ('p1', 'Nuances', 'Sol', '30 × 30 cm', 900, 'FGP33026C', 7650, 0, ?, ?)").run(T0, T0);
    const ancienne = await venteAncienFormat(router, signerJwt({ sub: "poste-shop", role: "app" }, SECRET, 3600), "FAC-2026-0070", "p1");
    await patron.synchroniser();
    // Situation réelle de PC-Patron : la vente était marquée appliquée sans rien créer.
    patron.db.prepare("DELETE FROM lignes_facture WHERE facture_id = ?").run(ancienne);
    patron.db.prepare("DELETE FROM factures WHERE id = ?").run(ancienne);
    expect(patron.factures.findById(ancienne)).toBeNull();
    patron.db.prepare("UPDATE sync_recu SET applique = 1").run();
    patron.db.exec("DELETE FROM rattrapages_effectues WHERE nom = 'ventes-ancien-format-0.12.11'");
    runMigrations(patron.db);
    await patron.synchroniser();
    expect(patron.factures.findById(ancienne)?.numero).toBe("FAC-2026-0070");
  });
});
