import type { Route } from "../../../../core/types.js";
import { ValidationError } from "../../../../core/errors.js";
import { getStorage } from "../../../../core/storeServeur.js";

/**
 * Santé de la synchronisation (0.12.11, audit du 2026-12-01) — chaque poste
 * envoie ici un RÉSUMÉ (compteurs + quelques libellés d'erreur, jamais de
 * données métier complètes) après ses synchronisations. Sert à l'écran
 * "Postes" (dernier contact + état) : avant, rien ne permettait de savoir
 * qu'un poste était en retard ou refusait des factures (ex. FAC-2026-0242
 * absente de PC-Patron). Stocké dans la table clé/valeur `cles_sauvegarde`
 * sous `sante:<posteId>` (aucune nouvelle table serveur).
 */
const TAILLE_MAX_OCTETS = 20_000;

export const postesSanteRoute: Route = {
  method: "POST",
  path: "/app/postes/sante",
  trustLevel: "app",
  handler: async (req) => {
    const body = req.body as { sante?: unknown } | undefined;
    const sante = body?.sante;
    if (!sante || typeof sante !== "object" || Array.isArray(sante)) throw new ValidationError("sante (objet) est requis.");
    const json = JSON.stringify({ ...(sante as Record<string, unknown>), recuLe: new Date().toISOString() });
    if (Buffer.byteLength(json, "utf-8") > TAILLE_MAX_OCTETS) throw new ValidationError("Rapport de santé trop volumineux.");
    await getStorage().definirCleSauvegarde(`sante:${req.auth!.sub}`, json);
    return { status: 200, body: { success: true } };
  },
};

/** Rapports de santé connus, par poste. */
export async function lireSantesPostes(): Promise<Map<string, Record<string, unknown> & { recuLe?: string }>> {
  const lignes = await getStorage().listerClesSauvegarde("sante:");
  return new Map(lignes.map((l) => [l.id.slice("sante:".length), JSON.parse(l.valeurJson) as Record<string, unknown> & { recuLe?: string }]));
}
