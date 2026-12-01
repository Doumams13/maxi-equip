import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3-multiple-ciphers";
import { runMigrations } from "../db/migrate.js";
import { CategorieRepository } from "../repositories/categorieRepository.js";
import { SousCategorieRepository } from "../repositories/sousCategorieRepository.js";
import { SousCategorieChampRepository } from "../repositories/sousCategorieChampRepository.js";
import { SousCategorieUniteRepository } from "../repositories/sousCategorieUniteRepository.js";
import { ModeleRepository } from "../repositories/modeleRepository.js";
import { BoiteEnvoiRepository } from "../repositories/boiteEnvoiRepository.js";
import { SyncRepository } from "../repositories/syncRepository.js";
import { SyncService } from "./syncService.js";
import { ReferentielSyncService } from "./referentielSyncService.js";
import { executerRattrapageProactifReferentiel } from "./referentielRattrapageProactif.js";
import { createRouter } from "../../../../api/src/index.js";
import { initialiserStockageServeur, fermerStockageServeur, getStorage } from "../../../../api/src/core/storeServeur.js";
import { signerJwt } from "../../../../api/src/core/jwt.js";
import { reinitialiserLimitationPourTests } from "../../../../api/src/core/rateLimiter.js";

/**
 * 0.12.12 — doublons du 2026-11-27 rejoués : le Shop a envoyé ses catégories
 * prédéfinies ; PC-Patron, installé de zéro, crée les siennes (identifiants
 * neufs) et les envoie à son tour. Postes réels (bases SQLite distinctes,
 * vrais services) + VRAI serveur (routes + stockage SQLite en mémoire).
 */

const SECRET = "secret-test-doublons";

function ouvrirPoste(sub: string) {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  const categories = new CategorieRepository(db);
  const sousCategories = new SousCategorieRepository(db);
  const champs = new SousCategorieChampRepository(db);
  const unites = new SousCategorieUniteRepository(db);
  const boite = new BoiteEnvoiRepository(db);
  const sync = new SyncService(boite, new SyncRepository(db));
  sync.definirRattrapageReferentiel(categories, sousCategories, champs, new ReferentielSyncService());
  sync.definirDedoublonnageReferentiel(db);
  const jwt = signerJwt({ sub, role: "app" }, SECRET, 3600);
  return {
    db,
    categories,
    sousCategories,
    modeles: new ModeleRepository(db),
    demarrer: () => executerRattrapageProactifReferentiel(db, boite, categories, sousCategories, champs, unites),
    synchroniser: async () => {
      process.env["MAXI_EQUIP_SYNC_JWT"] = jwt;
      return sync.executerSynchronisation();
    },
  };
}

describe("Doublons du référentiel à l'installation d'un nouveau poste (0.12.12), via le vrai serveur", () => {
  const ouverts: Database.Database[] = [];
  function poste(sub: string) {
    const p = ouvrirPoste(sub);
    ouverts.push(p.db);
    return p;
  }

  beforeEach(() => {
    process.env["JWT_SIGNING_SECRET"] = SECRET;
    process.env["MAXI_EQUIP_ENV"] = "test";
    process.env["MAXI_EQUIP_API_URL"] = "https://api.test";
    initialiserStockageServeur(":memory:");
    reinitialiserLimitationPourTests();
    const router = createRouter();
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

  it("le poste installé de zéro n'ajoute AUCUN doublon au serveur et adopte les catégories du Shop ; une catégorie déjà utilisée n'est jamais retirée", async () => {
    const shop = poste("poste-shop");
    shop.demarrer();
    await shop.synchroniser();
    const categoriesServeurAvant = (await getStorage().listerCategoriesActives()).filter((c) => !c.deletedAt);
    expect(categoriesServeurAvant.length).toBeGreaterThan(10);
    const sousCategoriesServeurAvant = (await getStorage().listerSousCategoriesActives()).filter((s) => !s.deletedAt).length;

    const patron = poste("poste-patron");
    // Une des catégories prédéfinies de Patron porte déjà un modèle (saisi avant la première synchronisation) : elle doit rester.
    const utilisee = patron.categories.list()[0]!;
    const sousCatUtilisee = patron.sousCategories.list().find((s) => s.categorieId === utilisee.id)!;
    patron.modeles.create({ motif: "Modèle local", type: "Sol", sousCategorieId: sousCatUtilisee.id });
    patron.demarrer();
    await patron.synchroniser();

    // Serveur : aucune nouvelle catégorie ni sous-catégorie en double.
    const categoriesServeur = (await getStorage().listerCategoriesActives()).filter((c) => !c.deletedAt);
    expect(categoriesServeur.length).toBe(categoriesServeurAvant.length);
    expect((await getStorage().listerSousCategoriesActives()).filter((s) => !s.deletedAt).length).toBe(sousCategoriesServeurAvant);

    // Patron : exactement les catégories du serveur, plus sa catégorie utilisée (jamais retirée).
    const idsServeur = new Set(categoriesServeur.map((c) => c.id));
    const localesPatron = patron.categories.list();
    expect(localesPatron.filter((c) => !idsServeur.has(c.id)).map((c) => c.id)).toEqual([utilisee.id]);
    expect(categoriesServeur.every((c) => localesPatron.some((l) => l.id === c.id))).toBe(true);
  });

  it("nettoyage côté serveur : une catégorie supprimée sur le serveur disparaît aussi des postes", async () => {
    const shop = poste("poste-shop");
    shop.demarrer();
    await shop.synchroniser();
    const renams = poste("poste-renams");
    await renams.synchroniser();
    const cible = (await getStorage().listerCategoriesActives()).find((c) => !c.deletedAt)!;
    expect(renams.categories.list().some((c) => c.id === cible.id)).toBe(true);
    await getStorage().appliquerOperationCategorie({ operation: "delete", categorieId: cible.id, nom: cible.nom, imageDataUrl: null, ordre: cible.ordre, updatedAt: new Date(Date.now() + 1000).toISOString() });
    await renams.synchroniser();
    expect(renams.categories.list().some((c) => c.id === cible.id)).toBe(false);
  });
});
