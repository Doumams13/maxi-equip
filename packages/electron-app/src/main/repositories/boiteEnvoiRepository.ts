import type Database from "better-sqlite3-multiple-ciphers";
import { randomUUID } from "node:crypto";

/**
 * Boîte d'envoi locale — Phase 3.3. Réutilise STRICTEMENT la table
 * `boite_envoi` déjà définie dans schema.sql lors de l'audit Phase 3
 * (jamais une deuxième table créée, jamais une logique dupliquée) :
 *
 *   id, entity_type, entity_id, payload_json,
 *   status ('pending' | 'sent' | 'confirmed' | 'error'),
 *   attempts, next_attempt_at, last_error, created_at, updated_at
 *
 * RÔLE STRICTEMENT LIMITÉ à cette étape : conserver correctement les
 * opérations en attente d'une synchronisation future. Aucune tentative
 * de contacter un serveur, aucun calcul de backoff réel — uniquement le
 * dépôt des données et la lecture/mise à jour de leur statut.
 *
 * `entity_type`/`entity_id` identifient l'opération SANS dupliquer toute
 * la base : `entity_id` est l'UUID technique déjà existant de l'entité
 * concernée (`factures.id` pour une vente/annulation, `mouvements.id`
 * pour une entrée/transfert) — jamais un nouvel identifiant inventé.
 * `payload_json` contient uniquement les champs métier nécessaires à une
 * future synchronisation, jamais un instantané complet de toute la base.
 */
export type TypeOperationBoiteEnvoi =
  | "vente"
  // 0.12.8 — changement de statut d'une facture (un entityId neuf par changement).
  | "statut_facture"
  // 0.12.11 — détails internes d'une facture (répartition dépôts, achats extérieurs).
  | "details_facture"
  | "annulation"
  | "entree"
  | "sortie"
  | "transfert"
  | "parametres_entreprise"
  | "promotion"
  // Correction "Intégration Site Phase 5, Partie 2 (pipeline catalogue)" :
  // "modele"/"produit" suivent le même mécanisme d'envoi générique que
  // "promotion" (voir SyncService.effectuerPush, POST /v1/sync/push).
  // "image_produit" est traité à part par SyncService (fichier binaire
  // trop volumineux pour le lot JSON générique) : envoyé individuellement
  // vers POST /v1/app/images/sync, jamais dans le même lot.
  | "modele"
  | "produit"
  | "image_produit"
  // Correction "travail à distance / plusieurs machines en parallèle"
  // (2026-10-22) — même mécanisme générique (voir core/compteStore.ts
  // côté API).
  | "compte"
  // Correction "visibilité croisée Factures/Historique entre postes"
  // (2026-10-27) — même mécanisme générique (voir
  // core/emplacementStore.ts côté API).
  | "emplacement"
  // Phase 5 (référentiel commun) — même mécanisme générique de projection
  // que "modele"/"produit"/"compte"/"emplacement" ci-dessus (voir
  // core/referentielStore.ts côté API). "sous_categorie" porte aussi,
  // en sous-objet de son payload, la configuration d'unités autorisées
  // (PHASE_5_CAHIER_DES_CHARGES.md §4.6/§7.3) — jamais un type séparé.
  | "categorie"
  | "sous_categorie"
  | "sous_categorie_champ";
export type StatutBoiteEnvoi = "pending" | "sent" | "confirmed" | "error";

export interface EntreeBoiteEnvoi {
  id: string;
  entityType: string;
  entityId: string;
  payloadJson: string;
  status: StatutBoiteEnvoi;
  attempts: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

interface EntreeBoiteEnvoiRow {
  id: string;
  entity_type: string;
  entity_id: string;
  payload_json: string;
  status: StatutBoiteEnvoi;
  attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function rowToEntree(row: EntreeBoiteEnvoiRow): EntreeBoiteEnvoi {
  return {
    id: row.id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    payloadJson: row.payload_json,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class BoiteEnvoiRepository {
  constructor(private readonly db: Database.Database) {}

  /**
   * Ajoute une opération en attente — statut initial toujours `pending`
   * (§7 : "EN ATTENTE → PRÊTE POUR SYNCHRONISATION FUTURE", jamais un
   * envoi tenté ici). `payload` est sérialisé tel quel en JSON — c'est
   * à l'appelant (chaque service métier) de construire un objet
   * raisonnablement scopé, jamais un instantané de toute la base.
   */
  creer(entityType: TypeOperationBoiteEnvoi, entityId: string, payload: unknown): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO boite_envoi (id, entity_type, entity_id, payload_json, status, attempts, next_attempt_at, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', 0, NULL, NULL, ?, ?)`
      )
      .run(id, entityType, entityId, JSON.stringify(payload), now, now);
    return id;
  }

  /** Entrées réellement en attente (jamais celles déjà confirmées/envoyées) — ordre de création, la plus ancienne d'abord (ordre naturel d'envoi futur). */
  listerEnAttente(): EntreeBoiteEnvoi[] {
    const rows = this.db.prepare("SELECT * FROM boite_envoi WHERE status = 'pending' ORDER BY created_at ASC").all() as EntreeBoiteEnvoiRow[];
    return rows.map(rowToEntree);
  }

  /**
   * Vrai si au moins une entrée de ce type existe déjà (quel que soit son
   * statut) — correction "travail à distance / plusieurs machines en
   * parallèle" (2026-10-22) : sert UNIQUEMENT à détecter si le rattrapage
   * ponctuel des comptes déjà existants (voir main/index.ts) a déjà eu
   * lieu, pour ne jamais le rejouer à chaque démarrage.
   */
  existeEntreePourType(entityType: TypeOperationBoiteEnvoi): boolean {
    const row = this.db.prepare("SELECT 1 FROM boite_envoi WHERE entity_type = ? LIMIT 1").get(entityType);
    return row !== undefined;
  }

  findById(id: string): EntreeBoiteEnvoi | null {
    const row = this.db.prepare("SELECT * FROM boite_envoi WHERE id = ?").get(id) as EntreeBoiteEnvoiRow | undefined;
    return row ? rowToEntree(row) : null;
  }

  /** Toutes les entrées liées à une entité donnée — utile pour vérifier qu'une facture/mouvement a bien été mis en attente (Partie 10 : consultation technique). */
  listerParEntite(entityType: TypeOperationBoiteEnvoi, entityId: string): EntreeBoiteEnvoi[] {
    const rows = this.db
      .prepare("SELECT * FROM boite_envoi WHERE entity_type = ? AND entity_id = ? ORDER BY created_at ASC")
      .all(entityType, entityId) as EntreeBoiteEnvoiRow[];
    return rows.map(rowToEntree);
  }

  /**
   * Allègement de la base (2026-11-24, diagnostic "sauvegardes de 750 Mo")
   * — une image en attente d'envoi porte une copie COMPLÈTE de ses octets
   * (base64) dans `payload_json` (voir ImageService.enqueueImageSync).
   * Une fois l'envoi CONFIRMÉ par le serveur, cette copie ne sert plus
   * jamais : aucune lecture des entrées confirmées (seules pending/error
   * sont relues pour l'envoi), le fichier image reste sur le disque du
   * poste et sur le serveur. On ne retire QUE `contentBase64` — la ligne
   * (traçabilité, existeEntreePourType…) et ses autres champs restent.
   * Renvoie le nombre de lignes allégées.
   */
  retirerContenuImagesConfirmees(id?: string): number {
    const filtreId = id ? " AND id = ?" : "";
    const params = id ? [id] : [];
    const res = this.db
      .prepare(
        `UPDATE boite_envoi SET payload_json = json_remove(payload_json, '$.contentBase64')
         WHERE status = 'confirmed' AND entity_type = 'image_produit'
           AND json_valid(payload_json) AND json_extract(payload_json, '$.contentBase64') IS NOT NULL${filtreId}`
      )
      .run(...params);
    return res.changes;
  }

  mettreAJourStatut(id: string, status: StatutBoiteEnvoi): void {
    this.db.prepare("UPDATE boite_envoi SET status = ?, updated_at = ? WHERE id = ?").run(status, new Date().toISOString(), id);
  }

  /**
   * Enregistre une tentative échouée — Phase 5 (référentiel commun),
   * sous-phase 5.8, chantier B : incrémente `attempts`, note
   * `last_error`, bascule le statut en `error`, ET calcule désormais un
   * VRAI `next_attempt_at` (backoff exponentiel plafonné, voir
   * `calculerDelaiBackoffMs` ci-dessous — centralisé, pur, testable
   * indépendamment de toute base de données). `attempts` est relu AVANT
   * incrément (jamais deviné depuis l'appelant) pour que le délai
   * corresponde exactement au nombre réel d'échecs déjà enregistrés.
   * No-op silencieux sur un id inconnu — même convention que le reste de
   * ce repository (`findById`, etc.), jamais une exception.
   */
  enregistrerErreur(id: string, message: string): void {
    const existante = this.db.prepare("SELECT attempts FROM boite_envoi WHERE id = ?").get(id) as { attempts: number } | undefined;
    if (!existante) return;
    const attempts = existante.attempts + 1;
    const maintenant = new Date();
    const prochaineTentative = new Date(maintenant.getTime() + calculerDelaiBackoffMs(attempts));
    this.db
      .prepare("UPDATE boite_envoi SET status = 'error', attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?")
      .run(attempts, message, prochaineTentative.toISOString(), maintenant.toISOString(), id);
  }

  /** Répartition par statut — utile pour une vérification technique rapide (Partie 10), jamais un nouvel écran utilisateur. */
  compterParStatut(): Record<string, number> {
    const rows = this.db.prepare("SELECT status, COUNT(*) as n FROM boite_envoi GROUP BY status").all() as { status: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  }

  /**
   * Opérations prêtes à être (ré)envoyées — Phase 3.7, Partie 5 : inclut
   * `pending` (jamais encore tentée, `next_attempt_at` toujours NULL —
   * comportement normal inchangé) ET `error` dont le backoff est
   * EXPIRÉ (Phase 5, sous-phase 5.8, chantier B : `next_attempt_at`
   * NULL ou déjà dans le passé). Une entrée `error` dont le délai n'est
   * pas encore écoulé n'est JAMAIS renvoyée prématurément ici —
   * `confirmed`/`sent` ne le sont jamais non plus, par construction.
   */
  listerPretesPourEnvoi(): EntreeBoiteEnvoi[] {
    const maintenant = new Date().toISOString();
    const rows = this.db
      .prepare("SELECT * FROM boite_envoi WHERE status IN ('pending', 'error') AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY created_at ASC")
      .all(maintenant) as EntreeBoiteEnvoiRow[];
    return rows.map(rowToEntree);
  }
}

/**
 * Phase 5 (référentiel commun), sous-phase 5.8, chantier B — backoff
 * exponentiel plafonné, centralisé et testable indépendamment de toute
 * base de données. `attempts` est le nombre de TENTATIVES ÉCHOUÉES déjà
 * enregistrées (après incrément, jamais avant) : 1 → délai de base, puis
 * doublement à chaque échec supplémentaire, plafonné pour éviter une
 * croissance illimitée (une panne prolongée ne doit jamais repousser la
 * prochaine tentative à plusieurs heures/jours). Mêmes ordres de
 * grandeur que le cycle de synchronisation périodique existant (5
 * minutes, voir main/index.ts) : le plafond reste un multiple raisonnable
 * de ce cycle, jamais un délai qui rendrait le backoff indiscernable
 * d'un abandon.
 */
export const DELAI_BACKOFF_BASE_MS = 30_000; // 30 secondes.
export const DELAI_BACKOFF_PLAFOND_MS = 30 * 60_000; // 30 minutes.

export function calculerDelaiBackoffMs(attempts: number): number {
  const delai = DELAI_BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1);
  return Math.min(delai, DELAI_BACKOFF_PLAFOND_MS);
}
