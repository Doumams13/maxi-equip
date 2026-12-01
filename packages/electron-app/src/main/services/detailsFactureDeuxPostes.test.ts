import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3-multiple-ciphers";
import { runMigrations } from "../db/migrate.js";
import { BoiteEnvoiRepository } from "../repositories/boiteEnvoiRepository.js";
import { SyncRepository } from "../repositories/syncRepository.js";
import { FactureRepository } from "../repositories/factureRepository.js";
import { MouvementRepository } from "../repositories/mouvementRepository.js";
import { ProduitRepository } from "../repositories/produitRepository.js";
import { StockRepository } from "../repositories/stockRepository.js";
import { SyncService } from "./syncService.js";
import { SyncApplicationService } from "./syncApplicationService.js";
import { VenteService } from "./venteService.js";
import { createRouter } from "../../../../api/src/index.js";
import { initialiserStockageServeur, fermerStockageServeur } from "../../../../api/src/core/storeServeur.js";
import { signerJwt } from "../../../../api/src/core/jwt.js";
import { reinitialiserLimitationPourTests } from "../../../../api/src/core/rateLimiter.js";

/**
 * 0.12.11 (2026-12-01) — deux retours du magasin, rejoués avec DEUX postes
 * réels (bases SQLite distinctes, vrais services, vraie vente) reliés au
 * VRAI serveur de synchronisation :
 *  - FAC-2026-0251 : sur les autres postes, document interne vide (« — »)
 *    et icône absente — la répartition par dépôt et l'achat extérieur
 *    n'étaient jamais transmis ;
 *  - FAC-2026-0242 : absente sur PC-Patron — un de ses articles avait été
 *    supprimé du catalogue avant l'installation de Patron.
 */

const SECRET = "secret-test-details-facture";
const T0 = "2026-11-01T10:00:00.000Z";

function ouvrirPoste(avecProduitSupprime = true) {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  const ins = (sql: string, ...a: unknown[]) => db.prepare(sql).run(...a);
  ins("INSERT INTO emplacements (id, nom, type, ville, est_point_de_vente, created_at, updated_at) VALUES ('shop', 'MAXI-EQUIP', 'shop', 'Libreville', 1, ?, ?)", T0, T0);
  ins("INSERT INTO emplacements (id, nom, type, ville, est_point_de_vente, created_at, updated_at) VALUES ('akanda', 'Akanda', 'depot', 'Libreville', 0, ?, ?)", T0, T0);
  ins("INSERT INTO emplacements (id, nom, type, ville, est_point_de_vente, created_at, updated_at) VALUES ('akebe', 'Akébé', 'depot', 'Libreville', 0, ?, ?)", T0, T0);
  ins("INSERT INTO utilisateurs (id, nom, identifiant, password_hash, role, created_at, updated_at) VALUES ('u1', 'teste', 'teste', 'x', 'administrateur', ?, ?)", T0, T0);
  ins("INSERT INTO produits (id, motif, type, taille, taille_tri, reference, prix, seuil_alerte, created_at, updated_at) VALUES ('p-carreau', 'Carreau', 'Sol', '30 × 30 cm', 900, 'FGP33027C', 8415, 0, ?, ?)", T0, T0);
  if (avecProduitSupprime) {
    ins(
      "INSERT INTO produits (id, motif, type, taille, taille_tri, reference, prix, seuil_alerte, deleted_at, created_at, updated_at) VALUES ('p-supprime', 'Blanc à relief géométrique', 'Mur', '30 × 30 cm', 900, 'FGP33171C', 7000, 0, '2026-11-25T09:43:52.944Z', ?, ?)",
      T0,
      T0
    );
  }
  const stock = new StockRepository(db);
  for (const e of ["akanda", "akebe"]) for (const p of ["p-carreau", "p-supprime"]) if (avecProduitSupprime || p === "p-carreau") stock.setQuantite(p, e, 100);
  const factures = new FactureRepository(db);
  const mouvements = new MouvementRepository(db);
  const produits = new ProduitRepository(db);
  const boite = new BoiteEnvoiRepository(db);
  const sync = new SyncService(boite, new SyncRepository(db));
  sync.definirApplicationOperationsMetier(new SyncApplicationService(factures, mouvements));
  const ventes = new VenteService(db, produits, stock, mouvements, factures, boite);
  return { db, factures, produits, boite, sync, ventes };
}

const venteDeBase = {
  pointDeVenteId: "shop",
  clientNom: "test",
  clientTelephone: null,
  clientAdresse: null,
  vendeurUtilisateurId: "u1",
  vendeurCompteConnecteNom: "teste",
  vendeurNomManuel: null,
  modeReglement: "Espèces",
  remise: 0,
};

function liste(poste: ReturnType<typeof ouvrirPoste>) {
  return poste.factures.listAvecVendeurPagine({
    recherche: "",
    statutFiltre: "tous",
    vendeurUtilisateurId: null,
    inclureVendeurDansRecherche: true,
    colonneTri: "date",
    direction: "desc",
    page: 1,
    tailleParPage: 50,
  }).resultats;
}

describe("Détails internes des factures entre postes (0.12.11), via le vrai serveur de synchronisation", () => {
  let shop: ReturnType<typeof ouvrirPoste>;
  let renams: ReturnType<typeof ouvrirPoste>;

  beforeEach(() => {
    process.env["JWT_SIGNING_SECRET"] = SECRET;
    process.env["MAXI_EQUIP_ENV"] = "test";
    initialiserStockageServeur(":memory:");
    reinitialiserLimitationPourTests();
    const router = createRouter();
    process.env["MAXI_EQUIP_API_URL"] = "https://api.test";
    process.env["MAXI_EQUIP_SYNC_JWT"] = signerJwt({ sub: "poste-test", role: "app" }, SECRET, 3600);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = new URL(url);
        if (!u.pathname.startsWith("/v1/sync/")) return Response.json({}, { status: 404 });
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
        const res = await router.dispatch({
          method: (init?.method ?? "GET") as "GET" | "POST",
          path: u.pathname,
          headers,
          query: Object.fromEntries(u.searchParams),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return Response.json(res.body, { status: res.status });
      })
    );
    shop = ouvrirPoste();
  });

  afterEach(() => {
    shop.db.close();
    renams?.db.close();
    fermerStockageServeur();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const k of ["JWT_SIGNING_SECRET", "MAXI_EQUIP_ENV", "MAXI_EQUIP_API_URL", "MAXI_EQUIP_SYNC_JWT"]) delete process.env[k];
  });

  it("FAC-2026-0251 : Akanda 2 / Akébé 2 / Ext. 1 et le prix d'achat extérieur apparaissent aussi sur l'autre poste, avec l'icône", async () => {
    renams = ouvrirPoste();
    const { factureId } = await shop.ventes.enregistrerVente({
      ...venteDeBase,
      lignes: [
        {
          produitId: "p-carreau",
          quantite: 5,
          prixUnitaire: 8415,
          allocationsDepots: [
            { emplacementId: "akanda", quantite: 2 },
            { emplacementId: "akebe", quantite: 2 },
          ],
          fournisseurExterne: "Fournisseur X",
          prixAchatExterne: 7000,
        },
      ],
    });
    await shop.sync.executerSynchronisation();
    await renams.sync.executerSynchronisation();

    expect(liste(renams).find((f) => f.id === factureId)).toMatchObject({ aRepartitionDepot: true, aAchatExterieur: true });
    expect(renams.factures.getRepartitionDepots(factureId).map((r) => [r.emplacementNom, r.quantite])).toEqual([
      ["Akanda", 2],
      ["Akébé", 2],
    ]);
    expect(renams.factures.getDocumentInterne(factureId)).toEqual([
      { motif: "Carreau", taille: "30 × 30 cm", quantiteTotale: 5, quantiteInterne: 4, quantiteExterne: 1, fournisseur: "Fournisseur X", prixAchat: 7000 },
    ]);
    // Le poste d'origine voit exactement la même chose (ses données locales).
    expect(shop.factures.getRepartitionDepots(factureId).map((r) => [r.emplacementNom, r.quantite])).toEqual([
      ["Akanda", 2],
      ["Akébé", 2],
    ]);
  });

  it("rattrapage à la mise à jour : une facture faite AVANT la 0.12.11 retrouve ses détails sur l'autre poste", async () => {
    renams = ouvrirPoste();
    const { factureId } = await shop.ventes.enregistrerVente({
      ...venteDeBase,
      lignes: [{ produitId: "p-carreau", quantite: 3, prixUnitaire: 8415, allocationsDepots: [{ emplacementId: "akebe", quantite: 3 }] }],
    });
    // Situation d'avant la 0.12.11 : la vente est partie, ses détails jamais.
    shop.db.prepare("DELETE FROM boite_envoi WHERE entity_type = 'details_facture'").run();
    await shop.sync.executerSynchronisation();
    await renams.sync.executerSynchronisation();
    expect(liste(renams).find((f) => f.id === factureId)?.aRepartitionDepot).toBe(false);

    // Mise à jour 0.12.11 du Shop : la migration renvoie une fois les détails de ses factures.
    shop.db.exec("DROP TABLE factures_details_recus");
    runMigrations(shop.db);
    await shop.sync.executerSynchronisation();
    await renams.sync.executerSynchronisation();
    expect(liste(renams).find((f) => f.id === factureId)?.aRepartitionDepot).toBe(true);
    expect(renams.factures.getRepartitionDepots(factureId).map((r) => [r.emplacementNom, r.quantite])).toEqual([["Akébé", 3]]);
  });

  it("FAC-2026-0242 : une facture contenant un article supprimé avant l'installation du poste s'y enregistre quand même (article archivé), et le vrai article le remplace s'il arrive", async () => {
    const patron = ouvrirPoste(false); // installé après la suppression : ne connaît pas « p-supprime »
    renams = patron;
    // Côté Shop, l'article supprimé existe encore localement (comme sur Renams le 30/11).
    shop.db.prepare("UPDATE produits SET deleted_at = NULL WHERE id = 'p-supprime'").run();
    const { factureId, numero } = await shop.ventes.enregistrerVente({
      ...venteDeBase,
      clientNom: "SYLLAH",
      lignes: [
        { produitId: "p-carreau", quantite: 1, prixUnitaire: 8415, allocationsDepots: [{ emplacementId: "akanda", quantite: 1 }] },
        { produitId: "p-supprime", quantite: 2, prixUnitaire: 7000, allocationsDepots: [{ emplacementId: "akanda", quantite: 2 }] },
      ],
    });
    await shop.sync.executerSynchronisation();
    await patron.sync.executerSynchronisation();

    const recue = patron.factures.findById(factureId);
    expect(recue?.numero).toBe(numero);
    expect(recue?.clientNom).toBe("SYLLAH");
    const archive = patron.db.prepare("SELECT reference, deleted_at, deleted_by FROM produits WHERE id = 'p-supprime'").get() as { reference: string; deleted_at: string | null; deleted_by: string };
    expect(archive).toMatchObject({ reference: "FGP33171C", deleted_by: "archive-synchro" });
    expect(archive.deleted_at).not.toBeNull();
    // Jamais proposé à la vente sur Patron.
    expect(patron.produits.list().map((p) => p.id)).toEqual(["p-carreau"]);

    // Si le vrai article arrive plus tard (catalogue), il remplace l'archive et redevient actif.
    expect(
      patron.produits.creerDepuisServeur({ id: "p-supprime", modeleId: null, taille: "30 × 30 cm", tailleTri: 900, largeur: null, hauteur: null, reference: "FGP33171C", prix: 7000 })
    ).toBe(true);
    expect(patron.db.prepare("SELECT deleted_at FROM produits WHERE id = 'p-supprime'").get()).toEqual({ deleted_at: null });
  });
});
