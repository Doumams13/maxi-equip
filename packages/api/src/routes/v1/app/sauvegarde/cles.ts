import type { Route } from "../../../../core/types.js";
import { ValidationError, ConflictError } from "../../../../core/errors.js";
import { getPaireClesSauvegarde, definirClePoste } from "../../../../core/recuperationInstallationStore.js";

/**
 * 0.12.9 (incident du 2026-11-30) — chaque poste chiffre SA clé SQLCipher
 * avec la clé publique de l'installation et la dépose ici, après chaque
 * sauvegarde cloud réussie : la récupération sait alors ouvrir la
 * sauvegarde de N'IMPORTE QUEL poste (avec le mot de passe Administrateur).
 */
export const clePubliqueSauvegardeRoute: Route = {
  method: "GET",
  path: "/app/sauvegarde/cle-publique",
  trustLevel: "app",
  handler: async () => {
    const paire = await getPaireClesSauvegarde();
    return { status: 200, body: paire ? { clePublique: paire.publique, empreinte: paire.empreinte } : { clePublique: null, empreinte: null } };
  },
};

export const clePosteSauvegardeRoute: Route = {
  method: "POST",
  path: "/app/sauvegarde/cle-poste",
  trustLevel: "app",
  handler: async (req) => {
    const body = req.body as { cleChiffree?: unknown; empreinte?: unknown } | undefined;
    if (!body || typeof body.cleChiffree !== "string" || body.cleChiffree.length === 0 || body.cleChiffree.length > 4096 || typeof body.empreinte !== "string") {
      throw new ValidationError("cleChiffree (base64) et empreinte sont requis.");
    }
    const paire = await getPaireClesSauvegarde();
    // Clé chiffrée avec une ancienne clé publique (mot de passe Administrateur changé entre-temps) : refusée, le poste la renverra.
    if (!paire || paire.empreinte !== body.empreinte) {
      throw new ConflictError("La clé publique de sauvegarde a changé — rechargez-la puis renvoyez la clé.");
    }
    await definirClePoste(req.auth!.sub, { cleChiffree: body.cleChiffree, empreinte: body.empreinte });
    return { status: 200, body: { success: true } };
  },
};
