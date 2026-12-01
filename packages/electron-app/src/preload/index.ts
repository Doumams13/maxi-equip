import { contextBridge, ipcRenderer } from "electron";
import type { IpcRendererEvent } from "electron";
import type { auth } from "@maxi-equip/domain";
import type { Produit, Emplacement, Facture, Mouvement } from "@maxi-equip/shared-types";

/**
 * API exposée au Renderer — volontairement minimale et nommée
 * explicitement (Synthèse §3). Le Renderer ne reçoit jamais `ipcRenderer`
 * lui-même, seulement ces fonctions précises. Aucun accès générique au
 * système de fichiers, à la base de données ou au réseau n'est exposé ici.
 *
 * Authentification (Phase 1) : le mot de passe transite en clair
 * uniquement le temps de l'appel `login()` — jamais stocké côté Renderer,
 * jamais renvoyé par aucune des fonctions ci-dessous. Seules des
 * informations non sensibles (session, permissions) reviennent du Main
 * process.
 */
type LoginOutcome =
  | { success: true; session: auth.SessionLocale }
  | {
      success: false;
      // Correction "travail à distance / plusieurs machines en parallèle"
      // (2026-10-22) — "CONNEXION_REQUISE"/"TROP_DE_TENTATIVES" viennent
      // de la connexion en ligne (voir authService.ts), absents du
      // domaine (qui ignore tout du réseau).
      reason: auth.AuthenticationFailureReason | "CONNEXION_REQUISE" | "TROP_DE_TENTATIVES";
      message?: string;
    };

/**
 * Vue publique d'un utilisateur — définie localement pour éviter tout
 * import cross-package dans le preload (contrainte sandbox/contextBridge).
 * Doit rester synchronisée avec UtilisateurPublic de utilisateurRepository.
 */
interface UtilisateurPublic {
  id: string;
  nom: string;
  identifiant: string;
  role: string;
  actif: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * Devis pro-forma (2026-11-13) — même principe que UtilisateurPublic
 * ci-dessus : défini localement, jamais dans shared-types (un devis ne
 * traverse jamais la frontière process/réseau, voir devisRepository.ts
 * côté Main). Doit rester synchronisé avec Devis/LigneDevis là-bas.
 */
interface LigneDevisIpc {
  produitId: string | null;
  motif: string;
  reference: string | null;
  taille: string;
  quantite: number;
  prixUnitaire: number;
  espace?: string | null;
  surfaceM2?: number | null;
  remisePourcent?: number;
  uniteVente?: string | null;
  surfaceCartonM2?: number | null;
}
interface DevisIpc {
  id: string;
  numero: string;
  date: string;
  clientNom: string;
  clientTelephone: string | null;
  clientAdresse: string | null;
  modeReglement: string | null;
  objet: string | null;
  notes: string | null;
  total: number;
  remise: number;
  remiseGlobale: number;
  statut: "brouillon" | "convertie" | "annulee";
  factureId: string | null;
  utilisateurId: string | null;
  lignes: LigneDevisIpc[];
  createdAt: string;
  updatedAt: string;
}
/**
 * Bilan d'activité — données renvoyées par `bilan:generer` et renvoyées
 * telles quelles à `bilan:genererPdf` (voir la correction du 2026-10-28).
 * Étendu le 2026-11-24 (bilan par catégorie) : filtre, ventes par
 * catégorie, classement et unité de chaque produit du détail.
 */
type UniteVenteIpc = import("@maxi-equip/shared-types").UniteVente;
interface BilanDonneesIpc {
  filtre: string | null;
  ventes: { caTotal: number; nombreFactures: number; remiseTotale: number | null };
  ventesParCategorie: { categorieId: string | null; categorieNom: string; chiffreAffaires: number; quantites: { unite: UniteVenteIpc; quantite: number }[]; part: number }[];
  topProduits: { label: string; quantite: number }[];
  mouvements: { entrees: { unite: UniteVenteIpc; quantite: number }[]; sorties: { unite: UniteVenteIpc; quantite: number }[] };
  stockParEmplacement: { emplacementId: string; nom: string; parUnite: { unite: UniteVenteIpc; quantite: number }[] }[];
  produitsSousSeuilCount: number;
  promotionsActivesPendantPeriode: number;
  depots: { id: string; nom: string }[];
  detailProduits: {
    produitId: string;
    taille: string;
    reference: string;
    designation: string;
    categorieNom: string;
    sousCategorieNom: string;
    estCarreau: boolean;
    uniteVente: UniteVenteIpc;
    carreauxParCarton: number | null;
    stockParEmplacement: { emplacementId: string; cartons: number }[];
    vendu: number;
    sortie: number;
  }[];
}

interface NouveauDevisIpc {
  clientNom: string;
  clientTelephone?: string | null;
  clientAdresse?: string | null;
  modeReglement?: string | null;
  objet?: string | null;
  notes?: string | null;
  remiseGlobale?: number;
  lignes: LigneDevisIpc[];
}

type StockErrorReason = "INSUFFICIENT_STOCK" | "INVALID_QUANTITY" | "VALIDATION_ERROR" | "CONNEXION_REQUISE" | "UNKNOWN";
type StockOperationResult =
  | { success: true; [key: string]: unknown }
  | { success: false; reason: { code: StockErrorReason; message: string; available?: number; requested?: number } };

export interface AllocationDepot {
  emplacementId: string;
  quantite: number;
}
export interface VenteLigneInput {
  produitId: string;
  quantite: number;
  prixUnitaire: number;
  allocationsDepots: AllocationDepot[];
  fournisseurExterne?: string;
  prixAchatExterne?: number;
}
export interface VenteInput {
  pointDeVenteId: string;
  clientNom: string;
  /** Correction "Rendre le numéro de téléphone facultatif" (2026-10-21) — `null` = non renseigné. */
  clientTelephone: string | null;
  clientAdresse: string | null;
  vendeurUtilisateurId: string;
  vendeurCompteConnecteNom: string;
  vendeurNomManuel: string | null;
  modeReglement: string | null;
  lignes: VenteLigneInput[];
  remise: number;
  /** Omis = vente classique intégralement payée. Voir VenteService.VenteInput. */
  statutPaiement?: "reservation" | "payee";
  /** Pertinent uniquement si statutPaiement === "reservation" (l'acompte). */
  montantPaye?: number;
}

export interface ProduitAvecMiniature extends Produit {
  imagePrincipaleDataUrl: string | null;
  nombreImages: number;
  stockTotal: number;
}

export interface VarianteProduit {
  id: string;
  modeleId: string | null;
  taille: string;
  tailleTri: number;
  largeur: number | null;
  hauteur: number | null;
  reference: string;
  prix: number;
  carreauxParCarton: number | null;
  seuilAlerte: number;
  /** Fondations quincaillerie (Phase 2) — `null`/absent = "carton" (voir shared-types, uniteVenteEffective). */
  uniteVente?: import("@maxi-equip/shared-types").UniteVente | null;
  /** Paires clé/valeur encodées en JSON — voir shared-types/caracteristiques.ts (parseCaracteristiques). */
  caracteristiques?: string | null;
  marque?: string | null;
  deletedAt: string | null;
  stockTotal: number;
}

export interface ModeleProduitAvecVariantes {
  id: string;
  motif: string;
  type: string;
  ordreVitrine: number | null;
  /** Fondations quincaillerie (Phase 2) — `null` = non classé (ne devrait plus survenir en pratique après migration). */
  sousCategorieId?: string | null;
  marque?: string | null;
  deletedAt: string | null;
  imagePrincipaleDataUrl: string | null;
  nombreImages: number;
  variantes: VarianteProduit[];
  // Phase 5 (référentiel commun), sous-phase 5.6 — badge de classification orpheline, calculé à la lecture (jamais une colonne persistée).
  sousCategorieSupprimee: boolean;
  categorieSupprimee: boolean;
}

export interface VarianteInput {
  taille: string;
  tailleTri?: number;
  largeur?: number | null;
  hauteur?: number | null;
  reference: string;
  prix: number;
  carreauxParCarton?: number | null;
  seuilAlerte?: number;
  uniteVente?: import("@maxi-equip/shared-types").UniteVente | null;
  caracteristiques?: string | null;
}

// --- Catégories / sous-catégories / champs suggérés (fondations quincaillerie, Phase 2) ---
// Jamais synchronisées au serveur (décision explicite, locales à ce poste pour cette phase).
export interface Categorie {
  id: string;
  nom: string;
  imageDataUrl: string | null;
  ordre: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  nombreProduits: number;
}

export interface SousCategorie {
  id: string;
  categorieId: string;
  nom: string;
  ordre: number;
  // Fondations quincaillerie (Phase 3 bis) — voir shared-types/categorie.ts.
  modelePhysique: import("@maxi-equip/shared-types").ModelePhysiqueSousCategorie | null;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  nombreProduits: number;
}

export interface SousCategorieChamp {
  id: string;
  sousCategorieId: string;
  nom: string;
  // Fondations quincaillerie (Phase 3 bis) — voir shared-types/categorie.ts.
  type: import("@maxi-equip/shared-types").TypeChampCaracteristique;
  obligatoire: boolean;
  valeursAutorisees: string[] | null;
  uniteMesure: string | null;
  role: import("@maxi-equip/shared-types").RoleChampCaracteristique | null;
  ordre: number;
  // Phase 5 (référentiel commun), sous-phase 5.6 — tombstone, jamais une suppression physique.
  deletedAt: string | null;
  deletedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RechercheGlobaleResultat {
  categories: { id: string; nom: string }[];
  produits: { id: string; modeleId: string | null; motif: string; reference: string; taille: string }[];
}

/**
 * Phase 5 (référentiel commun), sous-phase 5.7 — diagnostic des doublons
 * potentiels, strictement en lecture seule. Voir `catalogue:diagnostiquerDoublonsReferentiel`
 * (ipc/metier.ts) pour les règles exactes de rapprochement.
 */
export interface OccurrenceDoublonCategorie {
  id: string;
  createdAt: string | null;
  updatedAt: string | null;
}
export interface OccurrenceDoublonSousCategorie extends OccurrenceDoublonCategorie {
  categorieParenteId: string;
  categorieParenteNom: string | null;
}
export interface OccurrenceDoublonModele extends OccurrenceDoublonCategorie {
  type: string;
}
export interface OccurrenceDoublonProduit extends OccurrenceDoublonCategorie {
  modeleId: string | null;
  modeleMotif: string | null;
  taille: string;
  prix: number;
}
export interface DiagnosticDoublonsReferentiel {
  categories: { typeEntite: "categorie"; nom: string; occurrences: OccurrenceDoublonCategorie[] }[];
  sousCategories: { typeEntite: "sous_categorie"; nom: string; occurrences: OccurrenceDoublonSousCategorie[] }[];
  modeles: { typeEntite: "modele"; nom: string; occurrences: OccurrenceDoublonModele[] }[];
  produits: { typeEntite: "produit"; nom: string; occurrences: OccurrenceDoublonProduit[] }[];
}

export interface ImageAffichable {
  id: string;
  estPrincipale: boolean;
  ordre: number;
  dataUrl: string | null;
}

export interface StagedImage {
  stagingId: string;
  dataUrl: string;
}

export interface EvenementHistorique {
  id: string;
  type: "vente" | "annulation" | "entree" | "sortie" | "transfert";
  date: string;
  quantite: number | null;
  produitMotif: string | null;
  produitTaille: string | null;
  produitReference: string | null;
  emplacementNom: string | null;
  emplacementSourceNom: string | null;
  emplacementDestinationNom: string | null;
  factureId: string | null;
  factureNumero: string | null;
  clientNom: string | null;
  montant: number | null;
  motifAnnulation: string | null;
  utilisateurId: string | null;
  utilisateurNom: string | null;
  utilisateurRole: string | null;
  /** Renseigné UNIQUEMENT pour une entrée/sortie manuelle annulée — toujours null pour vente/annulation/transfert. */
  annuleLe: string | null;
}

const maxiEquipApi = {
  ping: (): Promise<{ ok: boolean; message: string; timestamp: string }> => ipcRenderer.invoke("app:ping"),
  dbHealthCheck: (): Promise<{ tableCount: number; tables: string[] }> =>
    ipcRenderer.invoke("app:dbHealthCheck"),
  quit: (): Promise<void> => ipcRenderer.invoke("app:quit"),
  /**
   * Correction "écran blanc fréquent" (2026-10-10) — fire-and-forget,
   * jamais de réponse attendue (voir ipc/index.ts).
   */
  reportRendererError: (payload: { source: string; message: string; stack?: string }): void =>
    ipcRenderer.send("app:reportRendererError", payload),

  // --- Configuration initiale (Phase 6C) — remplace le mot de passe
  // Administrateur généré aléatoirement. Le mot de passe choisi transite
  // en clair uniquement le temps de cet appel IPC, jamais stocké ni
  // journalisé côté Renderer — même principe que login(). ---
  setupEstRequis: (): Promise<boolean> => ipcRenderer.invoke("setup:estRequis"),
  setupCreerAdmin: (input: {
    nom: string;
    identifiant: string;
    motDePasse: string;
    confirmation: string;
  }): Promise<{ success: boolean; message?: string }> => ipcRenderer.invoke("setup:creerAdmin", input),

  // --- Récupération d'installation (PC Shop volé/remplacé) — le mot de
  // passe transite en clair uniquement le temps de cet appel IPC, jamais
  // stocké ni journalisé côté Renderer, même principe que login(). ---
  installationVerifierEtRestaurer: (
    motDePasse: string
  ): Promise<{ success: boolean; etape?: string; message?: string }> =>
    ipcRenderer.invoke("installation:verifierEtRestaurer", motDePasse),
  /**
   * Progression de `installationVerifierEtRestaurer` (2026-10-22, retour
   * utilisateur : "on ne voit rien pendant le téléchargement") — canal
   * PUSH (main → Renderer), contrairement au reste de ce fichier
   * (toujours request/response). S'abonne juste avant l'appel ci-dessus,
   * se désabonne dans le `finally` de l'appelant — retourne la fonction
   * de désabonnement, jamais un abonnement permanent oublié.
   */
  onInstallationRecuperationProgression: (
    callback: (
      etape: "verification" | "telechargement" | "restauration" | "finalisation",
      detail?: { recuOctets: number; totalOctets: number | null }
    ) => void
  ): (() => void) => {
    const listener = (
      _event: IpcRendererEvent,
      etape: "verification" | "telechargement" | "restauration" | "finalisation",
      detail?: { recuOctets: number; totalOctets: number | null }
    ) => callback(etape, detail);
    ipcRenderer.on("installation:recuperationProgression", listener);
    return () => ipcRenderer.removeListener("installation:recuperationProgression", listener);
  },

  login: (identifiant: string, motDePasse: string): Promise<LoginOutcome> =>
    ipcRenderer.invoke("auth:login", identifiant, motDePasse),
  logout: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("auth:logout"),
  getSession: (): Promise<auth.SessionLocale | null> => ipcRenderer.invoke("auth:getSession"),
  getPermissions: (): Promise<auth.PermissionSet | null> => ipcRenderer.invoke("auth:getPermissions"),
  verifierMotDePasse: (motDePasse: string): Promise<{ valide: boolean }> => ipcRenderer.invoke("auth:verifierMotDePasse", motDePasse),

  // --- Métier (Phase 2) ---
  listProduits: (): Promise<ProduitAvecMiniature[]> => ipcRenderer.invoke("catalogue:list"),
  getCatalogueSuggestions: (): Promise<{ types: string[]; tailles: string[] }> =>
    ipcRenderer.invoke("catalogue:suggestions"),
  createProduit: (input: {
    motif?: string;
    type: string;
    taille: string;
    largeur?: number;
    hauteur?: number;
    reference: string;
    prix: number;
    seuilAlerte: number;
  }): Promise<{ id: string }> => ipcRenderer.invoke("catalogue:create", input),
  updateProduit: (
    id: string,
    input: { type: string; taille: string; largeur?: number; hauteur?: number; reference: string; prix: number; seuilAlerte: number }
  ): Promise<{ success: boolean }> => ipcRenderer.invoke("catalogue:update", id, input),
  deleteProduit: (id: string, deletedBy: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke("catalogue:delete", id, deletedBy),

  listEmplacements: (): Promise<Emplacement[]> => ipcRenderer.invoke("emplacements:list"),

  getStockByEmplacement: (emplacementId: string): Promise<{ produitId: string; quantite: number }[]> =>
    ipcRenderer.invoke("stock:byEmplacement", emplacementId),
  enregistrerEntree: (produitId: string, emplacementId: string, quantite: number): Promise<StockOperationResult> =>
    ipcRenderer.invoke("stock:entree", produitId, emplacementId, quantite),
  enregistrerSortie: (produitId: string, emplacementId: string, quantite: number): Promise<StockOperationResult> =>
    ipcRenderer.invoke("stock:sortie", produitId, emplacementId, quantite),
  enregistrerTransfert: (
    produitId: string,
    sourceId: string,
    destinationId: string,
    quantite: number
  ): Promise<StockOperationResult> => ipcRenderer.invoke("stock:transfert", produitId, sourceId, destinationId, quantite),
  annulerMouvementStock: (mouvementId: string, motif: string): Promise<StockOperationResult> =>
    ipcRenderer.invoke("stock:annulerMouvement", mouvementId, motif),

  enregistrerVente: (input: VenteInput): Promise<StockOperationResult & { factureId?: string; numero?: string; total?: number }> =>
    ipcRenderer.invoke("ventes:create", input),

  listFacturesPagine: (filtres: {
    recherche: string;
    statutFiltre: "tous" | "annulee" | "en_attente" | "livree";
    vendeurUtilisateurId: string | null;
    colonneTri: "numero" | "date" | "client" | "vendeur" | "montant" | "statut" | null;
    direction: "asc" | "desc";
    page: number;
    tailleParPage: number;
  }): Promise<{
    resultats: (Facture & { vendeurNom: string | null; vendeurRole: string | null; aAchatExterieur: boolean; aRepartitionDepot: boolean })[];
    totalResultats: number;
    page: number;
    totalPages: number;
    tailleParPage: number;
  }> => ipcRenderer.invoke("factures:listPagine", filtres),
  listVendeursFiltrables: (): Promise<{ id: string; nom: string }[]> => ipcRenderer.invoke("factures:listVendeursFiltrables"),

  // --- Synchronisation (Phase 3.7) — le Renderer lance et reçoit un
  // résultat, jamais le JWT ni la logique PUSH/PULL (Partie 14). ---
  synchroniser: (): Promise<{
    success: boolean;
    push?: { envoyees: number; confirmees: number };
    pull?: { recues: number };
    etape?: "configuration" | "push" | "pull";
    message?: string;
  }> => ipcRenderer.invoke("sync:run"),
  syncEstEnCours: (): Promise<boolean> => ipcRenderer.invoke("sync:estEnCours"),
  syncEstConfiguree: (): Promise<boolean> => ipcRenderer.invoke("sync:configuree"),

  // --- Mise à jour automatique — interrogée par polling (même principe
  // que les notifications, jamais un canal d'événements poussés). ---
  miseAJourEtat: (): Promise<{
    disponible: boolean;
    telechargee: boolean;
    version: string | null;
    verificationEnCours: boolean;
    aJour: boolean;
    versionActuelle: string;
    progression: number | null;
  }> => ipcRenderer.invoke("update:etat"),
  miseAJourVerifierManuellement: (): Promise<void> => ipcRenderer.invoke("update:verifierManuellement"),
  miseAJourTelecharger: (): Promise<void> => ipcRenderer.invoke("update:telecharger"),
  miseAJourInstallerMaintenant: (): Promise<void> => ipcRenderer.invoke("update:installerMaintenant"),

  // --- Sauvegarde (Phase 3.8) — le Renderer ne choisit jamais un chemin
  // directement ni n'accède au système de fichiers : la boîte de
  // dialogue et toute l'écriture réelle restent côté Main. ---
  backupChoisirDossier: (): Promise<{ canceled: true } | { canceled: false; dossier: string }> => ipcRenderer.invoke("backup:choisir-dossier"),
  backupCreerManuelle: (dossier: string, motDePasse: string, confirmation: string): Promise<{ success: boolean; chemin?: string; message?: string }> =>
    ipcRenderer.invoke("backup:creer-manuelle", dossier, motDePasse, confirmation),
  backupGetStatut: (): Promise<{ derniereAutomatique: { createdAt: string } | null; nombreVulnerables: number }> => ipcRenderer.invoke("backup:get-status"),
  backupOuvrirDossier: (): Promise<{ success: boolean; message?: string }> => ipcRenderer.invoke("backup:open-folder"),

  // --- Restauration (Phase 3.9) — le Renderer ne fait qu'orchestrer les
  // étapes visuelles ; toute la logique réelle (vérification, mot de
  // passe, safety backup, échange de fichiers, redémarrage) reste côté
  // Main. ---
  backupRestoreChoisirDossier: (): Promise<{ canceled: true } | { canceled: false; dossier: string }> =>
    ipcRenderer.invoke("backup:restore-choisir-dossier"),
  backupRestoreAnalyser: (
    dossier: string
  ): Promise<{
    compatible: "ok" | "avertissement" | "incompatible";
    message: string;
    type?: "manual" | "automatic" | "safety";
    necessiteMotDePasse: boolean;
    createdAt?: string;
    vulnerable: boolean;
  }> => ipcRenderer.invoke("backup:restore-analyser", dossier),
  backupRestoreExecuter: (dossier: string, motDePasse?: string): Promise<{ success: boolean; message?: string; etape?: string }> =>
    ipcRenderer.invoke("backup:restore-executer", dossier, motDePasse),

  // --- Demandes du site (Phase 4.1, corrigée) — Administrateur et Gérant.
  // Plus aucun canal de modification des lignes/client ni de
  // confirmation-vente : la demande alimente désormais l'espace Vente
  // réel (voir enregistrerVente + demandesMarquerTraitee), jamais une
  // seconde logique de vente ici. ---
  demandesLister: (): Promise<import("@maxi-equip/shared-types").Demande[]> => ipcRenderer.invoke("demandes:lister"),
  demandesObtenir: (id: string): Promise<import("@maxi-equip/shared-types").Demande | null> => ipcRenderer.invoke("demandes:obtenir", id),
  demandesVerifierStock: (
    id: string
  ): Promise<{ produitId: string; motif: string; taille: string; quantiteDemandee: number; quantiteDisponible: number }[]> =>
    ipcRenderer.invoke("demandes:verifier-stock", id),
  demandesListerSuivi: (
    id: string
  ): Promise<{ statut: import("@maxi-equip/shared-types").DemandeStatut; commentaire: string | null; createdAt: string }[]> =>
    ipcRenderer.invoke("demandes:lister-suivi", id),
  demandesCompterActives: (): Promise<number> => ipcRenderer.invoke("demandes:compter-actives"),
  demandesMarquerSuivi: (
    id: string,
    statut: "nouvelle" | "en_cours" | "a_contacter",
    commentaire: string | null
  ): Promise<import("@maxi-equip/shared-types").Demande> => ipcRenderer.invoke("demandes:marquer-suivi", id, statut, commentaire),
  /** Appelé UNIQUEMENT après le succès réel de `enregistrerVente()` — jamais un point de confirmation en soi. */
  demandesMarquerTraitee: (id: string, factureId: string): Promise<import("@maxi-equip/shared-types").Demande> =>
    ipcRenderer.invoke("demandes:marquer-traitee", id, factureId),
  demandesRefuser: (id: string, motif: string): Promise<import("@maxi-equip/shared-types").Demande> => ipcRenderer.invoke("demandes:refuser", id, motif),
  demandesAnnuler: (id: string): Promise<import("@maxi-equip/shared-types").Demande> => ipcRenderer.invoke("demandes:annuler", id),

  // --- Devis pro-forma (2026-11-13) — purement local à ce poste, voir
  // devisRepository.ts (jamais ajouté à shared-types : type dupliqué ici
  // intentionnellement, même principe que les types inline déjà utilisés
  // ailleurs dans ce fichier pour une donnée qui ne traverse jamais le
  // réseau). La conversion en facture passe par VentesScreen (préremplie,
  // même mécanisme qu'une demande) puis `devisMarquerConvertie` — jamais
  // une seconde logique de vente ici. ---
  devisLister: (): Promise<DevisIpc[]> => ipcRenderer.invoke("devis:lister"),
  devisObtenir: (id: string): Promise<DevisIpc | null> => ipcRenderer.invoke("devis:obtenir", id),
  devisCreer: (input: NouveauDevisIpc): Promise<DevisIpc> => ipcRenderer.invoke("devis:creer", input),
  devisModifier: (id: string, input: NouveauDevisIpc): Promise<DevisIpc> => ipcRenderer.invoke("devis:modifier", id, input),
  devisGenererPdf: (id: string): Promise<{ success: boolean; chemin?: string; nomSuggere?: string; message?: string }> => ipcRenderer.invoke("devis:genererPdf", id),
  devisMarquerConvertie: (id: string, factureId: string): Promise<DevisIpc> => ipcRenderer.invoke("devis:marquer-convertie", id, factureId),
  devisAnnuler: (id: string): Promise<DevisIpc> => ipcRenderer.invoke("devis:annuler", id),

  notificationsLister: (): Promise<import("@maxi-equip/shared-types").Notification[]> => ipcRenderer.invoke("notifications:lister"),
  notificationsCompterNonLues: (): Promise<number> => ipcRenderer.invoke("notifications:compter-non-lues"),
  notificationsMarquerLue: (id: string): Promise<void> => ipcRenderer.invoke("notifications:marquer-lue", id),
  notificationsMarquerToutesLues: (): Promise<void> => ipcRenderer.invoke("notifications:marquer-toutes-lues"),

  // --- Identité et registre des postes (2026-10-28) — voir ipc/postes.ts. ---
  posteObtenirMoi: (): Promise<import("../main/services/posteSyncService.js").ResultatLectureMoi> => ipcRenderer.invoke("postes:obtenir-moi"),
  posteDefinirNom: (nom: string): Promise<import("../main/services/posteSyncService.js").ResultatAction> =>
    ipcRenderer.invoke("postes:definir-nom", nom),
  posteLister: (): Promise<import("../main/services/posteSyncService.js").ResultatLectureListe> => ipcRenderer.invoke("postes:lister"),
  /** 0.12.11 — santé de la synchronisation de CE poste (voir main/services/santeSynchronisation.ts). */
  syncSante: (): Promise<import("../main/services/santeSynchronisation.js").SanteSynchronisation | null> => ipcRenderer.invoke("sync:sante"),
  posteBloquer: (posteId: string): Promise<import("../main/services/posteSyncService.js").ResultatAction> =>
    ipcRenderer.invoke("postes:bloquer", posteId),
  posteReautoriser: (posteId: string): Promise<import("../main/services/posteSyncService.js").ResultatAction> =>
    ipcRenderer.invoke("postes:reautoriser", posteId),
  posteRetirer: (posteId: string): Promise<import("../main/services/posteSyncService.js").ResultatAction> =>
    ipcRenderer.invoke("postes:retirer", posteId),
  posteRejoindreRegistre: (): Promise<import("../main/services/posteSyncService.js").ResultatAction> =>
    ipcRenderer.invoke("postes:rejoindre-registre"),
  /**
   * Blocage à distance (2026-10-28) — canal PUSH (main → Renderer),
   * même convention que `onInstallationRecuperationProgression` :
   * déclenché par le cycle de synchro automatique (main/index.ts),
   * jamais par un appel du Renderer — ce poste peut être bloqué sans
   * qu'aucun écran n'ait rien demandé. Abonnement permanent (pas de
   * désabonnement systématique attendu, contrairement à la progression
   * de récupération, ponctuelle) — retourne néanmoins la fonction de
   * désabonnement, par cohérence.
   */
  onSessionRevoquee: (callback: (message: string) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, message: string) => callback(message);
    ipcRenderer.on("session:revoquee", listener);
    return () => ipcRenderer.removeListener("session:revoquee", listener);
  },
  trouverPageFacture: (factureId: string, tailleParPage: number): Promise<number | null> => ipcRenderer.invoke("factures:trouverPage", factureId, tailleParPage),
  getResumeFacturesMois: (): Promise<{ nombre: number; total: number }> => ipcRenderer.invoke("factures:resumeMois"),
  genererFacturePdf: (factureId: string, format?: "auto" | "a4" | "a4-paysage"): Promise<{ success: boolean; chemin?: string; nomSuggere?: string; message?: string }> =>
    ipcRenderer.invoke("factures:genererPdf", factureId, format),
  genererDocumentInternePdf: (factureId: string): Promise<{ success: boolean; chemin?: string; nomSuggere?: string; message?: string }> =>
    ipcRenderer.invoke("factures:genererDocumentInternePdf", factureId),
  // --- Bilan d'activité (2026-10-21) — réservé à l'Administrateur, voir checkAdminGuard côté Main. ---
  // Indicateur "sauvegarde cloud" (2026-11-24) — `null` si non connecté.
  backupEtatCloud: (): Promise<{
    configuree: boolean;
    probleme: boolean;
    envoiEnCours: boolean;
    derniereReussite: string | null;
    dernierEchec: { date: string; message: string } | null;
  } | null> => ipcRenderer.invoke("backup:etat-cloud"),
  backupLancerCloud: (): Promise<
    | { statut: "non_configuree" }
    | { statut: "en_cours" }
    | { statut: "recente"; date: string }
    | { statut: "echec"; message: string }
    | { statut: "lancee" }
  > => ipcRenderer.invoke("backup:lancer-cloud"),
  genererBilan: (
    debut: string,
    fin: string,
    filtre?: { categorieId?: string | null; sousCategorieId?: string | null } | null
  ): Promise<({ success: true } & BilanDonneesIpc) | { success: false; message: string }> => ipcRenderer.invoke("bilan:generer", { debut, fin, filtre: filtre ?? null }),
  /**
   * CORRECTION (2026-10-28) : `donnees` est désormais le bilan déjà
   * affiché à l'écran (renvoyé par `genererBilan` ci-dessus) — jamais
   * recalculé une seconde fois côté Main, pour que le PDF corresponde
   * toujours exactement à ce que l'utilisateur voit au moment du clic.
   */
  genererBilanPdf: (
    debut: string,
    fin: string,
    periodeLibelle: string,
    donnees: BilanDonneesIpc
  ): Promise<{ success: boolean; chemin?: string; nomSuggere?: string; message?: string }> =>
    ipcRenderer.invoke("bilan:genererPdf", { debut, fin, periodeLibelle, donnees }),
  // --- Alertes de stock cliquables (correction TB, 2026-11-13) ---
  listAlertesStock: (): Promise<
    {
      id: string;
      modeleId: string | null;
      motif: string;
      type: string;
      taille: string;
      reference: string;
      stock: number;
      seuilAlerte: number;
      derniereVente: string | null;
      derniereEntree: string | null;
      derniereSortie: string | null;
    }[]
  > => ipcRenderer.invoke("alertesStock:list"),
  exporterAlertesStockCsv: (
    lignes: {
      reference: string;
      type: string;
      taille: string;
      stock: number;
      seuilAlerte: number;
      derniereVente: string | null;
      derniereEntree: string | null;
      derniereSortie: string | null;
    }[]
  ): Promise<{ success: boolean; canceled?: boolean; chemin?: string; message?: string }> => ipcRenderer.invoke("alertesStock:exporterCsv", lignes),
  lireDocumentBase64: (chemin: string): Promise<{ success: boolean; base64?: string; message?: string }> =>
    ipcRenderer.invoke("documents:lireBase64", chemin),
  telechargerDocument: (chemin: string, nomSuggere: string): Promise<{ success: boolean; canceled?: boolean; chemin?: string; message?: string }> =>
    ipcRenderer.invoke("documents:telecharger", chemin, nomSuggere),
  changerStatutFacture: (
    factureId: string,
    nouveauStatut: "reservation" | "payee_non_livree" | "payee_livree"
  ): Promise<{ success: boolean; message?: string }> => ipcRenderer.invoke("factures:changerStatut", factureId, nouveauStatut),
  annulerFacture: (factureId: string, motif: string): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke("factures:annuler", factureId, motif),
  marquerFactureCorrigee: (factureOrigineId: string, nouvelleFactureId: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke("factures:marquerCorrigee", factureOrigineId, nouvelleFactureId),
  getDocumentInterneFacture: (
    factureId: string
  ): Promise<{ motif: string; taille: string; quantiteTotale: number; quantiteInterne: number; quantiteExterne: number; fournisseur: string | null; prixAchat: number | null }[]> =>
    ipcRenderer.invoke("factures:documentInterne", factureId),
  getNomMagasin: (): Promise<string> => ipcRenderer.invoke("parametres:getNomMagasin"),
  setNomMagasin: (nom: string): Promise<{ success: boolean; message?: string }> => ipcRenderer.invoke("parametres:setNomMagasin", nom),
  getIdentiteEntreprise: (): Promise<{
    nom: string;
    adresse: string;
    quartier: string;
    telephones: string[];
    whatsapp: string;
    email: string;
    nomAdministrateur: string | null;
    nomGerant: string | null;
  }> => ipcRenderer.invoke("parametres:getIdentite"),
  setIdentiteEntreprise: (identite: {
    nom: string;
    adresse: string;
    quartier: string;
    telephones: string[];
    whatsapp: string;
    email: string;
    nomAdministrateur: string | null;
    nomGerant: string | null;
  }): Promise<{ success: boolean; message?: string }> => ipcRenderer.invoke("parametres:setIdentite", identite),
  /**
   * Amorçage ponctuel de `stock_central` — correction "pc annexe ne peut
   * pas vendre malgré le stock réel" (2026-10-27). Réservé à
   * l'Administrateur (vérifié côté Main, jamais seulement masqué ici).
   */
  initialiserStockCentral: (): Promise<{ success: boolean; lignesAppliquees?: number; message?: string }> =>
    ipcRenderer.invoke("stock:initialiserCentral"),
  renommerEmplacement: (id: string, nouveauNom: string): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke("emplacements:renommer", id, nouveauNom),
  creerDepot: (nom: string): Promise<{ success: boolean; id?: string; message?: string }> => ipcRenderer.invoke("emplacements:creerDepot", nom),
  archiverEmplacement: (
    id: string
  ): Promise<{ success: boolean; message?: string; stockRestant?: { motif: string; taille: string; quantite: number }[] }> =>
    ipcRenderer.invoke("emplacements:archiver", id),
  reactiverEmplacement: (id: string): Promise<{ success: boolean; message?: string }> => ipcRenderer.invoke("emplacements:reactiver", id),
  verifierEmplacementsSuppressibles: (ids: string[]): Promise<Record<string, boolean>> =>
    ipcRenderer.invoke("emplacements:verifierSuppressibles", ids),
  supprimerEmplacementDefinitivement: (id: string): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke("emplacements:supprimerDefinitivement", id),
  getDonneesPourModification: (
    factureId: string
  ): Promise<{
    clientNom: string;
    clientTelephone: string | null;
    clientAdresse: string | null;
    modeReglement: string | null;
    remise: number;
    statutPaiement: "reservation" | "payee";
    montantPaye: number;
    lignes: {
      produitId: string | null;
      motif: string;
      taille: string;
      quantite: number;
      prixUnitaire: number;
      allocationsDepots: { emplacementId: string; quantite: number }[];
      fournisseurExterne: string | null;
      prixAchatExterne: number | null;
    }[];
  } | null> => ipcRenderer.invoke("factures:donneesPourModification", factureId),
  listHistorique: (): Promise<Mouvement[]> => ipcRenderer.invoke("historique:list"),
  listHistoriqueEnrichiPagine: (filtres: {
    recherche: string;
    typeFiltre: "tous" | "vente" | "annulation" | "entree" | "sortie" | "transfert";
    periode: "tout" | "jour" | "semaine" | "mois" | "personnalise";
    dateDebut: string;
    dateFin: string;
    colonneTri: "date" | "type" | "montant" | null;
    direction: "asc" | "desc";
    page: number;
    tailleParPage: number;
  }): Promise<{
    resultats: EvenementHistorique[];
    totalResultats: number;
    page: number;
    totalPages: number;
    tailleParPage: number;
    compteurs: Record<string, number>;
  }> => ipcRenderer.invoke("historique:listEnrichiPagine", filtres),
  listEntreesCompletes: (): Promise<EvenementHistorique[]> => ipcRenderer.invoke("stock:listEntrees"),
  listSortiesCompletes: (): Promise<EvenementHistorique[]> => ipcRenderer.invoke("stock:listSorties"),
  listTransfertsComplets: (): Promise<EvenementHistorique[]> => ipcRenderer.invoke("stock:listTransferts"),

  getDashboardSummary: (): Promise<{
    stockTousDepots: number;
    caTotal: number;
    /** Correction "voir le revenu journalier et mensuel" (2026-10-21). */
    caJour: number;
    caMois: number;
    produitsSousSeuilGlobal: number;
    totalFactures: number;
    totalProduits: number;
    totalEntrees: number;
    totalSorties: number;
    promotionsActives: number;
    serieEntreesSorties: { jour: string; entrees: number; sorties: number }[];
    stockParEmplacement: { emplacementId: string; nom: string; cartons: number; referencesEnRupture: number }[];
    topProduitsVendus: { label: string; quantite: number }[];
    produitsSousSeuilListe: { id: string; modeleId: string | null; motif: string; type: string; taille: string; stock: number; seuilAlerte: number }[];
    activiteRecente: EvenementHistorique[];
    stockDepots: number;
    stockParEmplacementPourGerant: { emplacementId: string; nom: string; cartons: number; referencesEnRupture: number }[];
    mesVentesAujourdhui: number;
    monChiffreAffaires: number;
    monChiffreAffairesMois: number;
    mesFacturesAujourdhuiCount: number;
    mesEntrees: number;
    mesSorties: number;
  } | null> => ipcRenderer.invoke("dashboard:summary"),

  // --- Images produit (liées au modèle depuis la migration multi-format) ---
  // Le Renderer ne reçoit jamais de chemin de fichier — uniquement des
  // images déjà encodées (data URL), lues et converties côté Main.
  listImages: (modeleId: string): Promise<ImageAffichable[]> => ipcRenderer.invoke("images:list", modeleId),
  pickAndAddImages: (modeleId: string): Promise<{ success: boolean; added?: number; message?: string }> =>
    ipcRenderer.invoke("images:pickAndAdd", modeleId),
  setImagePrincipale: (modeleId: string, imageId: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke("images:setPrincipale", modeleId, imageId),
  removeImage: (imageId: string): Promise<{ success: boolean }> => ipcRenderer.invoke("images:remove", imageId),

  // Mécanisme de "staging" — prévisualisation réelle avant même que le
  // modèle n'existe (formulaire de création).
  pickFilesToStaging: (): Promise<{ success: boolean; staged?: StagedImage[]; message?: string }> =>
    ipcRenderer.invoke("images:pickFilesToStaging"),
  commitStagedImages: (modeleId: string, stagingIds: string[], principaleStagingId: string | null): Promise<{ success: boolean }> =>
    ipcRenderer.invoke("images:commitStaged", modeleId, stagingIds, principaleStagingId),
  discardStagedImages: (stagingIds: string[]): Promise<{ success: boolean }> =>
    ipcRenderer.invoke("images:discardStaged", stagingIds),

  // --- Catalogue multi-format (modèles + variantes) ---
  listModelesProduits: (): Promise<ModeleProduitAvecVariantes[]> =>
    ipcRenderer.invoke("catalogue:listModeles"),
  /** Vitrine du site (2026-10-07) : enregistre la sélection ET l'ordre complets (voir ModeleRepository.definirVitrine). */
  definirVitrineModeles: (modeleIds: string[]): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke("catalogue:definirVitrine", modeleIds),
  creerModeleProduit: (input: {
    motif: string;
    type: string;
    variantes: VarianteInput[];
    stagedImages?: string[];
    principaleStagingId?: string | null;
    sousCategorieId?: string | null;
    marque?: string | null;
  }): Promise<{ success: boolean; id?: string; message?: string }> =>
    ipcRenderer.invoke("catalogue:creerModele", input),
  modifierModeleProduit: (
    modeleId: string,
    input: { motif?: string; type?: string; sousCategorieId?: string | null; marque?: string | null }
  ): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke("catalogue:modifierModele", modeleId, input),
  supprimerModeleProduit: (modeleId: string): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke("catalogue:supprimerModele", modeleId),
  ajouterVariante: (
    modeleId: string,
    input: VarianteInput
  ): Promise<{ success: boolean; id?: string; message?: string }> =>
    ipcRenderer.invoke("catalogue:ajouterVariante", modeleId, input),
  modifierVariante: (
    varianteId: string,
    input: Partial<VarianteInput>
  ): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke("catalogue:modifierVariante", varianteId, input),
  supprimerVariante: (varianteId: string): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke("catalogue:supprimerVariante", varianteId),

  // --- Catégories / sous-catégories / champs suggérés (fondations quincaillerie, Phase 2) ---
  listerCategories: (): Promise<Categorie[]> => ipcRenderer.invoke("catalogue:listCategories"),
  creerCategorie: (input: { nom: string; imageDataUrl?: string | null; ordre?: number }): Promise<{ success: boolean; id?: string; message?: string }> =>
    ipcRenderer.invoke("catalogue:creerCategorie", input),
  modifierCategorie: (id: string, input: { nom?: string; imageDataUrl?: string | null; ordre?: number }): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke("catalogue:modifierCategorie", id, input),
  supprimerCategorie: (id: string): Promise<{ success: boolean; message?: string }> => ipcRenderer.invoke("catalogue:supprimerCategorie", id),
  listerSousCategories: (categorieId?: string): Promise<SousCategorie[]> => ipcRenderer.invoke("catalogue:listSousCategories", categorieId),
  creerSousCategorie: (input: { categorieId: string; nom: string; ordre?: number }): Promise<{ success: boolean; id?: string; message?: string }> =>
    ipcRenderer.invoke("catalogue:creerSousCategorie", input),
  modifierSousCategorie: (id: string, input: { nom?: string; ordre?: number }): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke("catalogue:modifierSousCategorie", id, input),
  supprimerSousCategorie: (id: string): Promise<{ success: boolean; message?: string }> => ipcRenderer.invoke("catalogue:supprimerSousCategorie", id),
  listerChampsSousCategories: (): Promise<Record<string, SousCategorieChamp[]>> => ipcRenderer.invoke("catalogue:listChampsSousCategories"),
  creerChampSousCategorie: (input: {
    sousCategorieId: string;
    nom: string;
    // Fondations quincaillerie (Phase 3 bis).
    type?: import("@maxi-equip/shared-types").TypeChampCaracteristique;
    obligatoire?: boolean;
    valeursAutorisees?: string[] | null;
    uniteMesure?: string | null;
    role?: import("@maxi-equip/shared-types").RoleChampCaracteristique | null;
  }): Promise<{ success: boolean; id?: string; message?: string }> => ipcRenderer.invoke("catalogue:creerChampSousCategorie", input),
  modifierChampSousCategorie: (
    id: string,
    input: {
      nom?: string;
      type?: import("@maxi-equip/shared-types").TypeChampCaracteristique;
      obligatoire?: boolean;
      valeursAutorisees?: string[] | null;
      uniteMesure?: string | null;
      role?: import("@maxi-equip/shared-types").RoleChampCaracteristique | null;
      ordre?: number;
    }
  ): Promise<{ success: boolean; message?: string }> => ipcRenderer.invoke("catalogue:modifierChampSousCategorie", id, input),
  // Phase 5 (référentiel commun), sous-phase 5.6 — `confirmationObligatoire` n'est exigé (et vérifié côté main) que si le champ est obligatoire ; `requiresConfirmation` signale ce refus à l'appelant, pour afficher l'avertissement renforcé avant de rappeler avec `true`.
  supprimerChampSousCategorie: (id: string, confirmationObligatoire?: boolean): Promise<{ success: boolean; message?: string; requiresConfirmation?: boolean }> =>
    ipcRenderer.invoke("catalogue:supprimerChampSousCategorie", id, confirmationObligatoire),

  // Fondations quincaillerie (Phase 3 bis) — unités de vente autorisées par sous-catégorie.
  listerUnitesSousCategories: (): Promise<Record<string, import("@maxi-equip/shared-types").ConfigurationUnitesSousCategorie>> =>
    ipcRenderer.invoke("catalogue:listUnitesSousCategories"),
  definirUnitesSousCategorie: (
    sousCategorieId: string,
    unites: import("@maxi-equip/shared-types").UniteVente[]
  ): Promise<{ success: boolean; message?: string }> => ipcRenderer.invoke("catalogue:definirUnitesSousCategorie", sousCategorieId, unites),
  reinitialiserUnitesSousCategorie: (sousCategorieId: string): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke("catalogue:reinitialiserUnitesSousCategorie", sousCategorieId),

  rechercherGlobalCatalogue: (terme: string): Promise<RechercheGlobaleResultat> => ipcRenderer.invoke("catalogue:rechercherGlobal", terme),

  // Phase 5 (référentiel commun), sous-phase 5.7 — diagnostic des doublons, strictement en lecture seule.
  diagnostiquerDoublonsReferentiel: (): Promise<DiagnosticDoublonsReferentiel> => ipcRenderer.invoke("catalogue:diagnostiquerDoublonsReferentiel"),

  // --- Promotions ---
  // Lister et gérer les promotions : mutation réservée aux Administrateurs,
  // lecture des actives disponible aux deux rôles (prix barrés à la vente).
  promotionsLister: (): Promise<{ success: boolean; data?: import("@maxi-equip/shared-types").Promotion[]; message?: string }> =>
    ipcRenderer.invoke("promotions:lister"),
  promotionsActives: (): Promise<{ success: boolean; data?: import("@maxi-equip/shared-types").Promotion[]; message?: string }> =>
    ipcRenderer.invoke("promotions:actives"),
  promotionsCompterActives: (): Promise<number> =>
    ipcRenderer.invoke("promotions:compterActives"),
  promotionsCreer: (
    input: Omit<import("@maxi-equip/shared-types").Promotion, "id" | "createdAt" | "updatedAt">
  ): Promise<{ success: boolean; data?: import("@maxi-equip/shared-types").Promotion; message?: string; conflits?: import("@maxi-equip/shared-types").Promotion[] }> =>
    ipcRenderer.invoke("promotions:creer", input),
  promotionsModifier: (
    id: string,
    input: Partial<Omit<import("@maxi-equip/shared-types").Promotion, "id" | "createdAt" | "updatedAt">>
  ): Promise<{ success: boolean; data?: import("@maxi-equip/shared-types").Promotion; message?: string; conflits?: import("@maxi-equip/shared-types").Promotion[] }> =>
    ipcRenderer.invoke("promotions:modifier", id, input),
  promotionsSupprimer: (id: string): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke("promotions:supprimer", id),

  // --- Gestion des utilisateurs (Administrateur uniquement) ---
  // Le contrôle d'accès est également appliqué côté Main à chaque appel —
  // jamais uniquement côté Renderer.
  utilisateursLister: (): Promise<{ success: boolean; data?: UtilisateurPublic[]; message?: string }> =>
    ipcRenderer.invoke("utilisateurs:list"),
  utilisateurCreer: (input: {
    nom: string;
    identifiant: string;
    role: string;
    motDePasse: string;
    confirmation: string;
  }): Promise<{ success: boolean; id?: string; message?: string }> =>
    ipcRenderer.invoke("utilisateurs:creer", input),
  utilisateurModifier: (
    id: string,
    input: { nom?: string; role?: string; identifiant?: string }
  ): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke("utilisateurs:modifier", id, input),
  utilisateurReinitialiserMotDePasse: (
    id: string,
    input: { motDePasse: string; confirmation: string }
  ): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke("utilisateurs:reinitialiserMotDePasse", id, input),
  utilisateurDesactiver: (id: string): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke("utilisateurs:desactiver", id),
  utilisateurActiver: (id: string): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke("utilisateurs:activer", id),
};

export type MaxiEquipApi = typeof maxiEquipApi;

contextBridge.exposeInMainWorld("maxiEquip", maxiEquipApi);
