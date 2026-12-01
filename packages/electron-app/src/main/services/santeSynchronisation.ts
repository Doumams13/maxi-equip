import type Database from "better-sqlite3-multiple-ciphers";
import { getConfigurationSync } from "./syncConfig.js";

/**
 * Santé de la synchronisation (0.12.11, audit du 2026-12-01) — répond, pour
 * CE poste, à trois questions : est-il à jour ? qu'est-ce qui n'est pas
 * parti ? qu'est-ce qui a été reçu mais refusé (et pourquoi) ? Avant, une
 * facture refusée (ex. FAC-2026-0242 sur PC-Patron) ne se voyait qu'au
 * comptoir. Lecture seule : ne modifie jamais la synchronisation elle-même.
 */

const TYPES_METIER = ["vente", "annulation", "entree", "sortie", "transfert", "statut_facture", "details_facture"];
const MAX_LIGNES = 15;

export interface SanteSynchronisation {
  version: string;
  derniereSyncReussie: string | null;
  enAttente: number;
  enErreur: number;
  erreursEnvoi: { type: string; quoi: string; erreur: string; tentatives: number }[];
  refusees: number;
  refuseesDetail: { type: string; quoi: string; raison: string; recuLe: string }[];
}

const LIBELLES: Record<string, string> = {
  vente: "Facture",
  annulation: "Annulation",
  entree: "Entrée de stock",
  sortie: "Sortie de stock",
  transfert: "Transfert",
  statut_facture: "Statut de facture",
  details_facture: "Détails de facture",
  produit: "Article",
  modele: "Modèle",
  image_produit: "Image",
};

function libelle(type: string): string {
  return LIBELLES[type] ?? type;
}

function tableExiste(db: Database.Database, nom: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom);
}

export function noterSynchronisationReussie(db: Database.Database, quand = new Date().toISOString()): void {
  db.exec("CREATE TABLE IF NOT EXISTS etat_local (cle TEXT PRIMARY KEY, valeur TEXT NOT NULL)");
  db.prepare("INSERT INTO etat_local (cle, valeur) VALUES ('derniere_sync_reussie', ?) ON CONFLICT(cle) DO UPDATE SET valeur = excluded.valeur").run(quand);
}

/** Ce qui identifie l'élément pour un humain : numéro de facture si possible. */
function quoi(db: Database.Database, entityId: string, payload: Record<string, unknown>): string {
  if (typeof payload["numero"] === "string") return payload["numero"];
  const factureId = typeof payload["factureId"] === "string" ? payload["factureId"] : null;
  if (factureId) {
    const f = db.prepare("SELECT numero FROM factures WHERE id = ?").get(factureId) as { numero: string } | undefined;
    if (f) return f.numero;
  }
  if (typeof payload["reference"] === "string") return payload["reference"];
  return entityId.slice(0, 8);
}

/** Pourquoi une vente reçue n'a pas pu être enregistrée ici (diagnostic, sans rien modifier). */
function raisonVente(db: Database.Database, p: Record<string, unknown>): string {
  const lignes = Array.isArray(p["lignes"]) ? (p["lignes"] as { produitId?: string; reference?: string }[]) : [];
  const manquants = lignes.filter((l) => l.produitId && !db.prepare("SELECT 1 FROM produits WHERE id = ?").get(l.produitId)).map((l) => l.reference ?? "?");
  if (manquants.length > 0) return `Article(s) inconnu(s) ici : ${manquants.join(", ")}`;
  if (typeof p["vendeurUtilisateurId"] === "string" && !db.prepare("SELECT 1 FROM utilisateurs WHERE id = ?").get(p["vendeurUtilisateurId"])) {
    return "Vendeur inconnu sur ce poste";
  }
  if (typeof p["emplacementId"] === "string" && !db.prepare("SELECT 1 FROM emplacements WHERE id = ?").get(p["emplacementId"])) {
    return "Point de vente inconnu sur ce poste";
  }
  if (typeof p["numero"] === "string" && db.prepare("SELECT 1 FROM factures WHERE numero = ? AND id <> ? AND annulee_le IS NULL").get(p["numero"], p["factureId"])) {
    return "Numéro déjà utilisé par une autre facture";
  }
  return "En attente d'une donnée liée";
}

function raison(db: Database.Database, type: string, p: Record<string, unknown>): string {
  if (type === "vente") return raisonVente(db, p);
  if (["annulation", "statut_facture", "details_facture"].includes(type)) {
    return typeof p["factureId"] === "string" && !db.prepare("SELECT 1 FROM factures WHERE id = ?").get(p["factureId"]) ? "Facture pas encore reçue" : "En attente";
  }
  if (["entree", "sortie", "transfert"].includes(type)) {
    return typeof p["produitId"] === "string" && !db.prepare("SELECT 1 FROM produits WHERE id = ?").get(p["produitId"]) ? "Article inconnu ici" : "En attente d'une donnée liée";
  }
  return "En attente";
}

export function calculerSante(db: Database.Database, version: string): SanteSynchronisation {
  const derniere = tableExiste(db, "etat_local")
    ? ((db.prepare("SELECT valeur FROM etat_local WHERE cle = 'derniere_sync_reussie'").get() as { valeur: string } | undefined)?.valeur ?? null)
    : null;

  const compte = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n;
  const enAttente = compte("SELECT COUNT(*) as n FROM boite_envoi WHERE status IN ('pending', 'sent')");
  const enErreur = compte("SELECT COUNT(*) as n FROM boite_envoi WHERE status = 'error'");
  const erreursEnvoi = (
    db
      .prepare("SELECT entity_type, entity_id, payload_json, last_error, attempts FROM boite_envoi WHERE status = 'error' ORDER BY created_at LIMIT ?")
      .all(MAX_LIGNES) as { entity_type: string; entity_id: string; payload_json: string; last_error: string | null; attempts: number }[]
  ).map((e) => {
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(e.payload_json) as Record<string, unknown>;
    } catch {
      // payload illisible : identifié par son id
    }
    return { type: libelle(e.entity_type), quoi: quoi(db, e.entity_id, payload), erreur: (e.last_error ?? "Erreur inconnue").slice(0, 200), tentatives: e.attempts };
  });

  let refusees = 0;
  let refuseesDetail: SanteSynchronisation["refuseesDetail"] = [];
  if (tableExiste(db, "sync_recu")) {
    const marques = TYPES_METIER.map(() => "?").join(",");
    refusees = compte(`SELECT COUNT(*) as n FROM sync_recu WHERE applique = 0 AND entity_type IN (${marques})`, ...TYPES_METIER);
    refuseesDetail = (
      db
        .prepare(`SELECT entity_type, entity_id, payload_json, recu_le FROM sync_recu WHERE applique = 0 AND entity_type IN (${marques}) ORDER BY curseur_serveur LIMIT ?`)
        .all(...TYPES_METIER, MAX_LIGNES) as { entity_type: string; entity_id: string; payload_json: string; recu_le: string }[]
    ).map((r) => {
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(r.payload_json) as Record<string, unknown>;
      } catch {
        // idem
      }
      return { type: libelle(r.entity_type), quoi: quoi(db, r.entity_id, payload), raison: raison(db, r.entity_type, payload), recuLe: r.recu_le };
    });
  }

  return { version, derniereSyncReussie: derniere, enAttente, enErreur, erreursEnvoi, refusees, refuseesDetail };
}

/** Envoie le résumé au serveur (écran "Postes" de l'Administrateur). Best-effort : ne lève jamais. */
export async function envoyerRapportSante(sante: SanteSynchronisation): Promise<boolean> {
  const { apiUrl, jwt } = getConfigurationSync();
  if (!jwt) return false;
  try {
    const reponse = await fetch(`${apiUrl}/v1/app/postes/sante`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` },
      body: JSON.stringify({ sante }),
      signal: AbortSignal.timeout(15_000),
    });
    return reponse.ok;
  } catch {
    return false;
  }
}
