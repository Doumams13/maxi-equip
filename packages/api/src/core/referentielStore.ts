import { getStorage } from "./storeServeur.js";
import type {
  CategorieCataloguePayload,
  CategorieRow,
  SousCategorieCataloguePayload,
  SousCategorieRow,
  SousCategorieChampCataloguePayload,
  SousCategorieChampRow,
} from "./serverStorage.js";

export type {
  CategorieCataloguePayload,
  CategorieRow,
  SousCategorieCataloguePayload,
  SousCategorieRow,
  SousCategorieChampCataloguePayload,
  SousCategorieChampRow,
} from "./serverStorage.js";

/**
 * Référentiel commun du catalogue — Phase 5 (voir
 * PHASE_5_CAHIER_DES_CHARGES.md). Même style délibéré que
 * `compteStore.ts`/`emplacementStore.ts` : simple façade sur
 * `getStorage()`, aucune règle métier ici — voir serverStorage.ts
 * (CategorieCataloguePayload et suivants) pour le raisonnement complet.
 *
 * Fichier dédié plutôt qu'une extension de `catalogStore.ts` : ce
 * référentiel (catégories/sous-catégories/champs) n'alimente JAMAIS
 * `publicCatalog.ts` ni le site public, contrairement à `catalogStore.ts`
 * (modèle/produit/promotion/image) — une séparation de fichiers rend
 * cette frontière évidente à la lecture, pas seulement par convention.
 *
 * Sous-phase 5.1 (fondations serveur) : ce module est prêt à être
 * consommé par un futur endpoint `/v1/app/referentiel/list` (sous-phase
 * 5.2) et par le routage de `/v1/sync/push` (sous-phase 5.3) — AUCUN des
 * deux n'est câblé à ce stade, conformément au périmètre validé de cette
 * sous-phase.
 */

/**
 * 0.12.12 (doublons du 2026-11-27) — un poste installé de zéro crée les
 * catégories prédéfinies avec ses PROPRES identifiants, puis les envoie
 * (rattrapage proactif) : le serveur les ajoutait à côté de celles déjà
 * connues (20 catégories, 88 sous-catégories, 18 champs en double). Un
 * élément envoyé par ce rattrapage est désormais IGNORÉ quand il ferait
 * doublon : catégorie de même nom déjà active, sous-catégorie dont la
 * catégorie n'existe pas ici, champ dont la sous-catégorie n'existe pas
 * ici. Le poste adopte ensuite les éléments du serveur (voir
 * dedoublonnageReferentiel.ts côté application). Une création normale
 * (faite par un utilisateur) n'est jamais concernée.
 */
const normaliser = (nom: string) => nom.trim().toLocaleLowerCase("fr");

export async function appliquerOperationCategorie(payload: CategorieCataloguePayload): Promise<{ applique: boolean }> {
  if (payload.rattrapageProactif && payload.operation !== "delete") {
    const categories = await getStorage().listerCategoriesActives();
    const memeId = categories.some((c) => c.id === payload.categorieId);
    const doublon = categories.some((c) => c.id !== payload.categorieId && !c.deletedAt && normaliser(c.nom) === normaliser(payload.nom));
    if (!memeId && doublon) return { applique: false };
  }
  return getStorage().appliquerOperationCategorie(payload);
}

export async function appliquerOperationSousCategorie(payload: SousCategorieCataloguePayload): Promise<{ applique: boolean }> {
  if (payload.rattrapageProactif && payload.operation !== "delete") {
    const categories = await getStorage().listerCategoriesActives();
    if (!categories.some((c) => c.id === payload.categorieId && !c.deletedAt)) return { applique: false };
  }
  return getStorage().appliquerOperationSousCategorie(payload);
}

export async function appliquerOperationSousCategorieChamp(payload: SousCategorieChampCataloguePayload): Promise<{ applique: boolean }> {
  if (payload.rattrapageProactif && payload.operation !== "delete") {
    const sousCategories = await getStorage().listerSousCategoriesActives();
    if (!sousCategories.some((s) => s.id === payload.sousCategorieId && !s.deletedAt)) return { applique: false };
  }
  return getStorage().appliquerOperationSousCategorieChamp(payload);
}

export function listerCategoriesActives(): Promise<CategorieRow[]> {
  return getStorage().listerCategoriesActives();
}

export function listerSousCategoriesActives(): Promise<SousCategorieRow[]> {
  return getStorage().listerSousCategoriesActives();
}

export function listerSousCategorieChampsActifs(): Promise<SousCategorieChampRow[]> {
  return getStorage().listerSousCategorieChampsActifs();
}
