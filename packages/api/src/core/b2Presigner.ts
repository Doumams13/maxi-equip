import { S3Client, ListObjectsV2Command, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { B2RecuperationConfig } from "./config.js";

// EXACTEMENT le même préfixe que CloudBackupService.clePourNom() côté
// Electron (`backups/<nomBackup>/{database.sqlite,metadata.json,checksum.json}`)
// — jamais une convention divergente inventée côté serveur.
const PREFIXE_SAUVEGARDES = "backups/";
const DUREE_URL_PRESIGNEE_SECONDES = 15 * 60;

export interface UrlsSauvegarde {
  database: string;
  metadata: string;
  checksum: string;
}

function creerClientS3(config: B2RecuperationConfig): S3Client {
  return new S3Client({
    region: "auto",
    // Endpoint complet accepté (http://… : serveur S3 local des tests, adressage par chemin) ; sinon hôte B2 en https, comme avant.
    endpoint: /^https?:\/\//.test(config.endpoint) ? config.endpoint : `https://${config.endpoint}`,
    forcePathStyle: config.endpoint.startsWith('http://'),
    credentials: { accessKeyId: config.keyId, secretAccessKey: config.applicationKey },
  });
}

/** Une sauvegarde complète trouvée sur B2 (0.12.9 : deux dispositions coexistent). */
export interface SauvegardeTrouvee {
  /** Dossier complet, ex. "backups/<posteId>/<nom>/" ou (ancienne disposition) "backups/<nom>/". */
  dossier: string;
  nom: string;
  /** Poste d'origine (disposition 0.12.9 `backups/<posteId>/<nom>/`), `null` pour l'ancienne disposition. */
  posteId: string | null;
  date: number;
}

/**
 * Inventaire des sauvegardes COMPLÈTES (database.sqlite + metadata.json +
 * checksum.json), la plus récente d'abord. Gère les deux dispositions :
 * `backups/<nom>/` (jusqu'à la 0.12.8, tous postes mélangés) et
 * `backups/<posteId>/<nom>/` (0.12.9, un dossier par poste — incident du
 * 2026-11-30 : sauvegardes de postes différents, chacune avec sa propre
 * clé, servies indistinctement).
 */
export async function listerSauvegardesB2(config: B2RecuperationConfig): Promise<SauvegardeTrouvee[]> {
  const client = creerClientS3(config);
  const cles: { cle: string; date: number }[] = [];
  let jeton: string | undefined;
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket: config.bucket, Prefix: PREFIXE_SAUVEGARDES, ContinuationToken: jeton }));
    for (const o of page.Contents ?? []) if (o.Key) cles.push({ cle: o.Key, date: o.LastModified?.getTime() ?? 0 });
    jeton = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (jeton);
  const presentes = new Set(cles.map((c) => c.cle));
  const resultat: SauvegardeTrouvee[] = [];
  for (const { cle, date } of cles) {
    if (!cle.endsWith("/database.sqlite")) continue;
    const dossier = cle.slice(0, -"database.sqlite".length);
    if (!presentes.has(`${dossier}metadata.json`) || !presentes.has(`${dossier}checksum.json`)) continue;
    const segments = dossier.slice(PREFIXE_SAUVEGARDES.length).split("/").filter(Boolean);
    if (segments.length === 1) resultat.push({ dossier, nom: segments[0]!, posteId: null, date });
    else if (segments.length === 2) resultat.push({ dossier, nom: segments[1]!, posteId: segments[0]!, date });
  }
  return resultat.sort((a, b) => b.date - a.date);
}

export async function genererUrlsSauvegarde(config: B2RecuperationConfig, dossier: string): Promise<UrlsSauvegarde> {
  const client = creerClientS3(config);
  const genererUrl = (fichier: string) =>
    getSignedUrl(client, new GetObjectCommand({ Bucket: config.bucket, Key: `${dossier}${fichier}` }), { expiresIn: DUREE_URL_PRESIGNEE_SECONDES });
  const [database, metadata, checksum] = await Promise.all([genererUrl("database.sqlite"), genererUrl("metadata.json"), genererUrl("checksum.json")]);
  return { database, metadata, checksum };
}

/**
 * Ancienne route de récupération (applications ≤ 0.12.8, une seule clé) :
 * sert la sauvegarde la plus récente DU POSTE dont la clé unique est
 * enregistrée (`posteCleUnique`, connu depuis la 0.12.9), sinon la plus
 * récente de l'ancienne disposition. `RECUPERATION_SAUVEGARDE_FORCEE`
 * (réglage d'exploitation du 2026-11-30) reste prioritaire s'il est défini.
 */
export async function genererUrlsDerniereSauvegarde(config: B2RecuperationConfig, posteCleUnique: string | null = null): Promise<UrlsSauvegarde | null> {
  const sauvegardes = await listerSauvegardesB2(config);
  if (sauvegardes.length === 0) return null;
  const forcee = process.env["RECUPERATION_SAUVEGARDE_FORCEE"]?.trim();
  let choisie: SauvegardeTrouvee | undefined;
  if (forcee) {
    choisie = sauvegardes.find((s) => s.nom === forcee);
    if (!choisie) throw new Error(`RECUPERATION_SAUVEGARDE_FORCEE : sauvegarde introuvable (${forcee}).`);
  } else {
    choisie = (posteCleUnique ? sauvegardes.find((s) => s.posteId === posteCleUnique) : undefined) ?? sauvegardes.find((s) => s.posteId === null) ?? sauvegardes[0];
  }
  return genererUrlsSauvegarde(config, choisie!.dossier);
}
