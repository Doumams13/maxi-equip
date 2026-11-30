import { getStorage } from "./storeServeur.js";
import { hasherMotDePasse, verifierMotDePasse } from "./argon2Hasher.js";

/**
 * Mot de passe de récupération d'installation — permet à une nouvelle
 * installation (PC Shop remplacé après vol/panne) de se réauthentifier
 * elle-même auprès du serveur SANS accès SSH au VPS (voir échange sur le
 * vol du PC Shop). Réutilise volontairement le mot de passe du compte
 * Administrateur local (décision utilisateur) plutôt qu'un secret séparé
 * — ce module ne stocke donc PAS ce mot de passe lui-même, seulement son
 * hash Argon2id, recalculé côté serveur à chaque définition/changement.
 *
 * Singleton (même principe que identiteStore.ts) : un seul hash existe,
 * remplacé à chaque appel de `definirRecuperation` (typiquement à la
 * création du compte Administrateur initial, puis à chaque changement de
 * son mot de passe — voir ipc/setup.ts et ipc/utilisateurs.ts côté
 * Electron).
 *
 * `cleChiffreeSauvegardeJson` : voir serverStorage.ts — un blob OPAQUE
 * (JSON sérialisé de `CleProtegeeParMotDePasse`, côté Electron) que ce
 * module ne déchiffre jamais lui-même, se contente de le stocker/
 * renvoyer tel quel à côté du hash.
 */
export async function definirRecuperation(
  motDePasseEnClair: string,
  cleChiffreeSauvegardeJson: string | null,
  cleChiffreeCloudBackupJson: string | null
): Promise<void> {
  const hash = await hasherMotDePasse(motDePasseEnClair);
  await getStorage().definirRecuperation(hash, cleChiffreeSauvegardeJson, cleChiffreeCloudBackupJson);
}

/**
 * Retourne "aucune récupération configurée" (jamais définie) distinctement
 * d'un mot de passe incorrect — permet à l'appli de savoir si elle doit
 * proposer la restauration ou retomber sur la configuration initiale
 * classique (voir routes/v1/public/installation/verifierRecuperation.ts).
 */
export type ResultatVerificationRecuperation = "aucune_recuperation_configuree" | "mot_de_passe_incorrect" | "valide";

export async function verifierRecuperation(motDePasseEnClair: string): Promise<ResultatVerificationRecuperation> {
  const hash = await getStorage().getRecuperationHash();
  if (!hash) return "aucune_recuperation_configuree";
  const valide = await verifierMotDePasse(motDePasseEnClair, hash);
  return valide ? "valide" : "mot_de_passe_incorrect";
}

export function getCleChiffreeSauvegarde(): Promise<string | null> {
  return getStorage().getRecuperationCleChiffree();
}

export function getCleChiffreeCloudBackup(): Promise<string | null> {
  return getStorage().getRecuperationCleChiffreeCloudBackup();
}

/**
 * 0.12.9 (incident du 2026-11-30) — une clé par poste. Paire RSA générée
 * par l'application à chaque (re)définition du mot de passe Administrateur :
 * clé publique en clair (chaque poste s'en sert pour chiffrer SA clé
 * SQLCipher), clé privée chiffrée avec ce mot de passe (seul un détenteur
 * du mot de passe peut relire une clé de poste). Le serveur ne peut
 * déchiffrer ni la clé privée ni aucune clé de poste.
 */
export interface PaireClesSauvegarde {
  publique: string; // PEM SPKI
  priveeChiffree: unknown; // CleProtegeeParMotDePasse (côté app), opaque ici
  empreinte: string; // sha256 hex de `publique`
}

export async function definirPaireClesSauvegarde(paire: PaireClesSauvegarde): Promise<void> {
  await getStorage().definirCleSauvegarde("paire", JSON.stringify(paire));
}

export async function getPaireClesSauvegarde(): Promise<PaireClesSauvegarde | null> {
  const json = await getStorage().getCleSauvegarde("paire");
  return json ? (JSON.parse(json) as PaireClesSauvegarde) : null;
}

/** Poste dont la clé "unique" (cle_chiffree_sauvegarde, mécanisme ≤ 0.12.8) est actuellement enregistrée. */
export async function definirPosteCleUnique(posteId: string): Promise<void> {
  await getStorage().definirCleSauvegarde("poste-cle-unique", JSON.stringify(posteId));
}

export async function getPosteCleUnique(): Promise<string | null> {
  const json = await getStorage().getCleSauvegarde("poste-cle-unique");
  return json ? (JSON.parse(json) as string) : null;
}

export interface ClePoste {
  cleChiffree: string; // base64, RSA-OAEP(SHA-256) de la clé SQLCipher hex
  empreinte: string; // empreinte de la clé publique utilisée
}

export async function definirClePoste(posteId: string, cle: ClePoste): Promise<void> {
  await getStorage().definirCleSauvegarde(`poste:${posteId}`, JSON.stringify(cle));
}

export async function listerClesPostes(): Promise<Map<string, ClePoste>> {
  const lignes = await getStorage().listerClesSauvegarde("poste:");
  return new Map(lignes.map((l) => [l.id.slice("poste:".length), JSON.parse(l.valeurJson) as ClePoste]));
}
