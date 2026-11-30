import type { Route } from "../../../../core/types.js";
import { ValidationError, NotFoundError, ForbiddenError } from "../../../../core/errors.js";
import { reautoriserPoste, listerPostes } from "../../../../core/posteStore.js";

/**
 * POST /v1/app/postes/reautoriser — système multiposte fiable
 * (2026-10-28). Symétrique de bloquer.ts — pose `statut = 'actif'`,
 * restaure l'accès sans jamais toucher à l'historique/aux données
 * locales du poste concerné (qui ne vivent que sur sa propre machine).
 */
export const postesReautoriserRoute: Route = {
  method: "POST",
  path: "/app/postes/reautoriser",
  trustLevel: "app",
  handler: async (req) => {
    const body = req.body as { posteId?: unknown } | undefined;
    if (!body || typeof body.posteId !== "string" || body.posteId.length === 0) {
      throw new ValidationError("posteId (chaîne non vide) est requis.");
    }

    // 2026-11-30 : un poste BLOQUÉ ne compte plus dans la limite des 5 postes
    // annexes (un ancien disque bloqué ne doit pas occuper une place) — le
    // réautoriser n'est donc possible que s'il reste une place.
    const postes = await listerPostes();
    const cible = postes.find((p) => p.id === body.posteId);
    if (cible && cible.role === "pcx" && cible.statut === "bloque" && postes.filter((p) => p.role === "pcx" && p.statut === "actif").length >= 5) {
      throw new ForbiddenError("Le nombre maximal de postes annexes (5) est déjà atteint — retirez-en un avant de réautoriser celui-ci.");
    }
    const resultat = await reautoriserPoste(body.posteId, new Date().toISOString());
    if (!resultat.applique) throw new NotFoundError("Poste introuvable.");
    return { status: 200, body: { success: true } };
  },
};
