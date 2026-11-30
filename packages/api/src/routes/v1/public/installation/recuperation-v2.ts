import type { Route } from "../../../../core/types.js";
import { ValidationError, UnauthorizedError, TooManyRequestsError, ForbiddenError } from "../../../../core/errors.js";
import {
  verifierRecuperation,
  getCleChiffreeSauvegarde,
  getCleChiffreeCloudBackup,
  getPaireClesSauvegarde,
  getPosteCleUnique,
  listerClesPostes,
} from "../../../../core/recuperationInstallationStore.js";
import { emettreJetonApplication } from "../../../../core/emissionJetonApplication.js";
import { getJwtSecret, getB2RecuperationConfig } from "../../../../core/config.js";
import { listerSauvegardesB2, genererUrlsSauvegarde } from "../../../../core/b2Presigner.js";
import { verifierLimitation } from "../../../../core/rateLimiter.js";
import { creerPosteAnnexeSiLimiteNonAtteinte } from "../../../../core/posteStore.js";

/**
 * Récupération d'installation en DEUX temps (0.12.9, incident du
 * 2026-11-30 : 5 places de poste consommées par des tentatives qui
 * échouaient ensuite, et une sauvegarde d'un autre poste servie avec la
 * mauvaise clé).
 *
 * 1. `lister-sauvegardes` : mot de passe vérifié, AUCUN poste créé —
 *    renvoie les sauvegardes candidates (la plus récente d'abord, tous
 *    postes confondus), chacune avec la clé de SON poste (chiffrée avec la
 *    clé publique) + la clé privée chiffrée avec le mot de passe. L'app
 *    essaie chaque candidate localement jusqu'à en ouvrir une.
 * 2. `finaliser-recuperation` : seulement une fois une sauvegarde ouverte
 *    avec succès — crée le poste annexe et émet son jeton.
 *
 * L'ancienne route (`verifier-recuperation`) reste inchangée pour les
 * applications ≤ 0.12.8.
 */

const MAX_TENTATIVES = 5;
const FENETRE_MS = 15 * 60 * 1000;
const MAX_CANDIDATES = 6;

async function verifierMotDePasseOuLever(req: { ip?: string; body?: unknown }, espace: string): Promise<string | null> {
  const limitation = verifierLimitation(req.ip ? `${espace}:${req.ip}` : undefined, MAX_TENTATIVES, FENETRE_MS);
  if (!limitation.autorise) {
    throw new TooManyRequestsError(`Trop de tentatives — réessayez dans ${limitation.reessayerDansSecondes ?? 900} secondes.`);
  }
  const body = req.body as { motDePasse?: unknown } | undefined;
  if (!body || typeof body.motDePasse !== "string" || body.motDePasse.length === 0) {
    throw new ValidationError("motDePasse (chaîne non vide) est requis.");
  }
  const resultat = await verifierRecuperation(body.motDePasse);
  if (resultat === "aucune_recuperation_configuree") return null;
  if (resultat === "mot_de_passe_incorrect") throw new UnauthorizedError("Mot de passe incorrect.");
  return body.motDePasse;
}

const parseJson = (json: string | null): unknown => (json ? JSON.parse(json) : null);

export const listerSauvegardesRecuperationRoute: Route = {
  method: "POST",
  path: "/public/installation/lister-sauvegardes",
  trustLevel: "public",
  handler: async (req) => {
    const motDePasse = await verifierMotDePasseOuLever(req, "installation-recuperation");
    // 200 (jamais 404) : un 404 signifie "route inconnue" pour l'application, qui retombe alors sur l'ancienne route.
    if (motDePasse === null) return { status: 200, body: { configuree: false } };

    const configB2 = getB2RecuperationConfig();
    const [sauvegardes, paire, clesPostes, posteCleUnique] = await Promise.all([
      configB2 ? listerSauvegardesB2(configB2) : Promise.resolve([]),
      getPaireClesSauvegarde(),
      listerClesPostes(),
      getPosteCleUnique(),
    ]);
    const candidats = await Promise.all(
      sauvegardes.slice(0, MAX_CANDIDATES).map(async (s) => {
        const clePoste = s.posteId ? clesPostes.get(s.posteId) : undefined;
        return {
          nom: s.nom,
          posteId: s.posteId,
          date: new Date(s.date).toISOString(),
          urls: await genererUrlsSauvegarde(configB2!, s.dossier),
          // Seulement si chiffrée avec la clé publique ACTUELLE (sinon illisible avec la clé privée renvoyée ci-dessous).
          clePosteChiffree: clePoste && paire && clePoste.empreinte === paire.empreinte ? clePoste.cleChiffree : null,
        };
      })
    );

    return {
      status: 200,
      body: {
        configuree: true,
        candidats,
        clePriveeChiffree: paire?.priveeChiffree ?? null,
        // Réutilisée telle quelle par le poste restauré (sa propre clé est redéposée avec la MÊME paire).
        clePublique: paire?.publique ?? null,
        // Mécanisme ≤ 0.12.8 : une seule clé, celle de `posteCleUnique` (ou, pour l'ancienne disposition, de l'ancien PC Shop).
        cleChiffreeSauvegarde: parseJson(await getCleChiffreeSauvegarde()),
        posteCleUnique,
        cleChiffreeCloudBackup: parseJson(await getCleChiffreeCloudBackup()),
      },
    };
  },
};

export const finaliserRecuperationRoute: Route = {
  method: "POST",
  path: "/public/installation/finaliser-recuperation",
  trustLevel: "public",
  handler: async (req) => {
    const motDePasse = await verifierMotDePasseOuLever(req, "installation-finalisation");
    if (motDePasse === null) throw new ValidationError("Aucune récupération n'est configurée sur ce serveur.");
    const resultatPoste = await creerPosteAnnexeSiLimiteNonAtteinte(new Date().toISOString());
    if (!resultatPoste.success) {
      throw new ForbiddenError("Le nombre maximal de postes annexes (5) est déjà atteint pour cette installation — un administrateur doit en retirer un avant de continuer.");
    }
    const DUREE_JETON_SECONDES = 365 * 24 * 60 * 60;
    const jwt = emettreJetonApplication(resultatPoste.poste.id, getJwtSecret(), DUREE_JETON_SECONDES);
    return { status: 200, body: { jwt, posteId: resultatPoste.poste.id } };
  },
};
