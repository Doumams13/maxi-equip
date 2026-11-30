import { getConfigurationSync } from "./syncConfig.js";
import { getEncryptionKey } from "../db/index.js";
import { chiffrerClePoste } from "./backupCrypto.js";

/**
 * Sauvegardes par poste (0.12.9, incident du 2026-11-30 : les sauvegardes
 * de tous les postes partageaient un même dossier B2, chacune chiffrée avec
 * SA propre clé, et la récupération servait indistinctement la plus
 * récente — illisible avec la seule clé connue du serveur).
 */

/** Identifiant de ce poste = `sub` de son jeton de synchronisation (attribué par le serveur), `null` si non synchronisé. */
export function posteIdDepuisJwt(jwt: string | null | undefined): string | null {
  if (!jwt) return null;
  const partie = jwt.split(".")[1];
  if (!partie) return null;
  try {
    const payload = JSON.parse(Buffer.from(partie, "base64url").toString("utf-8")) as { sub?: unknown };
    return typeof payload.sub === "string" && /^[A-Za-z0-9-]{1,100}$/.test(payload.sub) ? payload.sub : null;
  } catch {
    return null;
  }
}

/** Dossier cloud de CE poste : `backups/<posteId>/` — `backups/` (ancienne disposition) s'il n'est pas synchronisé. */
export function prefixeSauvegardeCloudPoste(): string {
  const posteId = posteIdDepuisJwt(getConfigurationSync().jwt);
  return posteId ? `backups/${posteId}/` : "backups/";
}

/**
 * Dépose sur le serveur la clé SQLCipher de CE poste, chiffrée avec la clé
 * publique de l'installation — appelée après chaque sauvegarde cloud
 * réussie et après une récupération. Best-effort : ne lève jamais.
 * `false` si rien n'a été déposé (pas de jeton, pas encore de paire de
 * clés sur le serveur — elle est créée au prochain changement du mot de
 * passe Administrateur —, ou serveur injoignable).
 */
export async function pousserClePosteSauvegarde(): Promise<boolean> {
  const { apiUrl, jwt } = getConfigurationSync();
  if (!jwt) return false;
  try {
    const repPublique = await fetch(`${apiUrl}/v1/app/sauvegarde/cle-publique`, { headers: { Authorization: `Bearer ${jwt}` } });
    if (!repPublique.ok) return false;
    const { clePublique, empreinte } = (await repPublique.json()) as { clePublique: string | null; empreinte: string | null };
    if (!clePublique || !empreinte) return false;
    const reponse = await fetch(`${apiUrl}/v1/app/sauvegarde/cle-poste`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` },
      body: JSON.stringify({ cleChiffree: chiffrerClePoste(getEncryptionKey(), clePublique), empreinte }),
    });
    return reponse.ok;
  } catch {
    return false;
  }
}
