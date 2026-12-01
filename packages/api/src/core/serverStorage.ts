/**
 * Abstraction de la persistance serveur — Bloc 1 (remédiation
 * pré-production, PostgreSQL). Avant cette étape, `storeServeur.ts` et
 * `catalogStore.ts` dépendaient directement de `better-sqlite3` — aucune
 * route ne parlait SQL en direct (déjà correct), mais une seule
 * implémentation existait. Cette interface définit le contrat commun ;
 * `sqliteServerStorage.ts` (développement/tests, inchangé dans son
 * comportement) et `postgresServerStorage.ts` (production) l'implémentent
 * chacune. Le domaine métier (`@maxi-equip/domain`) n'est PAS concerné :
 * ce fichier ne fait que persister/relire des projections, jamais une
 * règle métier (voir catalogStore.ts, publicCatalog.ts).
 */

export type TypeOperationSync =
  | "vente"
  | "annulation"
  | "entree"
  | "sortie"
  | "transfert"
  | "demande"
  | "parametres_entreprise"
  | "promotion"
  | "modele"
  | "produit"
  | "compte"
  // Correction "visibilité croisée Factures/Historique entre postes"
  // (2026-10-27) — centralisation des dépôts, préalable bloquant : sans
  // id de dépôt partagé entre postes, aucune facture/mouvement reçu d'un
  // autre poste ne pourrait jamais résoudre sa clé étrangère
  // `emplacement_id` localement. Même mécanisme de projection que
  // "compte" (upsert conditionné sur updatedAt), jamais le journal
  // `operations_synchronisees` (un dépôt est une entité mutable,
  // renommée/archivée au fil du temps — pas un événement immuable).
  | "emplacement"
  // Phase 5 (référentiel commun), sous-phase 5.3 — même mécanisme de
  // projection que "modele"/"produit"/"compte"/"emplacement" ci-dessus.
  // Voir CategorieCataloguePayload et suivants plus bas dans ce fichier.
  | "categorie"
  | "sous_categorie"
  | "sous_categorie_champ"
  // 0.12.8 (2026-11-27) — changement de statut d'une facture (payée
  // livrée / réservation soldée). Événement immuable du journal comme
  // "vente"/"annulation" : un entityId (UUID) NEUF par changement, la
  // facture visée est dans le payload (factureId).
  | "statut_facture"
  // 0.12.11 (2026-12-01) — détails internes d'une facture (répartition par
  // dépôt, achats extérieurs) : jusqu'ici restés sur le poste de la vente.
  | "details_facture";

export interface OperationRecue {
  entityType: TypeOperationSync;
  entityId: string;
  payload: unknown;
}

export interface OperationStockee {
  curseur: number;
  entityType: string;
  entityId: string;
  payload: unknown;
  recuLe: string;
}

export interface ResultatEnregistrement {
  entityId: string;
  statut: "cree" | "deja_traite";
}

export interface ResultatPull {
  operations: OperationStockee[];
  hasMore: boolean;
}

export interface ModeleCataloguePayload {
  operation: "create" | "update" | "delete";
  modeleId: string;
  motif: string;
  type: string;
  /** Position d'affichage dans la vitrine de l'accueil du site (null = non sélectionné) — voir shared-types/produit.ts côté app. */
  ordreVitrine: number | null;
  /**
   * Phase 5 (référentiel commun) — champs complétant le payload modèle,
   * jusqu'ici jamais transmis (voir PHASE_5_CAHIER_DES_CHARGES.md §8).
   * Tous deux nullable : un ancien poste pas encore mis à jour, ou un
   * modèle legacy jamais classé, continue de transiter avec `null` —
   * jamais une exigence bloquante pour la rétrocompatibilité.
   */
  sousCategorieId: string | null;
  marque: string | null;
  updatedAt: string;
}

export interface ProduitCataloguePayload {
  operation: "create" | "update" | "delete";
  produitId: string;
  modeleId: string;
  taille: string;
  tailleTri: number;
  largeur: number | null;
  hauteur: number | null;
  reference: string;
  prix: number;
  /**
   * 0.12.11 (audit du 2026-12-01) — jusqu'ici jamais transmis : les autres
   * postes avaient toujours "carreaux par carton" vide (vente au m²
   * bloquée), ni le seuil d'alerte (décision utilisateur du 2026-12-01 :
   * tout doit être partagé entre postes — jamais exposé au site public, voir
   * publicCatalog.ts). `undefined` = client plus ancien (ne les envoie pas) :
   * la valeur déjà connue du serveur est conservée.
   */
  carreauxParCarton?: number | null;
  seuilAlerte?: number | null;
  /** 0.12.11 — rattrapage : ne fait QUE combler carreaux/seuil encore vides côté serveur, ne touche à rien d'autre. */
  completerSeulement?: boolean;
  /**
   * Phase 5 (référentiel commun) — `uniteVente`/`caracteristiques`
   * correspondent aux colonnes déjà présentes mais dormantes de
   * `catalogue_produits` (jamais écrites jusqu'ici, voir le commentaire
   * historique sur cette table) ; `marque` est un champ nouvellement
   * ajouté. Les trois sont nullable pour la même raison que
   * `ModeleCataloguePayload.sousCategorieId` ci-dessus.
   */
  uniteVente: string | null;
  caracteristiques: string | null;
  marque: string | null;
  updatedAt: string;
}

export interface PromotionCataloguePayload {
  operation: "create" | "update" | "delete";
  promotionId: string;
  libelle: string;
  typeReduction: "pourcentage" | "montant_fixe";
  valeur: number;
  perimetre: "global" | "cible";
  produitIds: string[];
  dateDebut: string;
  dateFin: string;
  updatedAt: string;
}

export interface ImageSyncPayload {
  operation: "create" | "update" | "delete";
  imageId: string;
  modeleId: string;
  kind: "produit" | "logo";
  ordre: number;
  estPrincipale: boolean;
  updatedAt: string;
}

/**
 * Identité entreprise — correction "L'appli gère les infos du site" :
 * singleton (pas de `operation`/`entityId` UUID — une seule ligne existe
 * toujours, jamais supprimée), poussé par l'écran Paramètres de l'app.
 * Mêmes garanties d'idempotence/ordre que le catalogue (upsert
 * conditionné par `updatedAt`), pour la même raison : une entité mutable
 * poussée plusieurs fois ne doit jamais passer par le journal immuable
 * `operations_synchronisees` (contrainte UNIQUE(entity_type, entity_id)
 * + `INSERT OR IGNORE` — une deuxième modification de la même entité
 * serait silencieusement ignorée, jamais appliquée).
 */
export interface IdentiteCataloguePayload {
  nom: string;
  adresse: string;
  quartier: string;
  telephones: string[];
  whatsapp: string;
  email: string;
  updatedAt: string;
}

export interface IdentiteRow {
  nom: string;
  adresse: string;
  quartier: string;
  telephones: string[];
  whatsapp: string;
  email: string;
  updatedAt: string;
}

/**
 * Compte utilisateur — correction "travail à distance / plusieurs
 * machines en parallèle" (2026-10-22). Avant cette correction, un compte
 * créé par l'Administrateur n'existait que dans le SQLite local du poste
 * qui l'a créé (voir authService.ts côté Electron, "fonctionne entièrement
 * hors-ligne") — inutilisable depuis un autre poste. Même mécanisme de
 * projection idempotente que modele/produit/identite (upsert conditionné
 * par `updatedAt`), poussé par l'écran Utilisateurs de l'app à chaque
 * création/modification/désactivation.
 *
 * `hashMotDePasse` : hash Argon2id calculé CÔTÉ ELECTRON (mêmes
 * paramètres que core/argon2Hasher.ts, voir
 * packages/electron-app/src/main/auth/argon2Hasher.ts) — jamais le mot de
 * passe en clair transmis à ce stade (contrairement au mot de passe de
 * récupération d'installation, qui lui transite en clair une seule fois
 * pour que le SERVEUR le hache lui-même, voir
 * recuperationInstallationStore.ts : ce n'est pas le même besoin ici,
 * l'app a déjà le hash qu'elle doit de toute façon stocker localement).
 */
export interface CompteCataloguePayload {
  operation: "create" | "update" | "delete";
  compteId: string;
  identifiant: string;
  hashMotDePasse: string;
  nom: string;
  role: string;
  actif: boolean;
  updatedAt: string;
}

export interface CompteRow {
  id: string;
  identifiant: string;
  hashMotDePasse: string;
  nom: string;
  role: string;
  actif: boolean;
}

/**
 * Vue de rattrapage d'un compte — correction "visibilité croisée
 * Factures/Historique entre postes" (2026-10-27), Phase 1. Délibérément
 * SANS `hashMotDePasse` (contrairement à `CompteRow` ci-dessus, réservé
 * à `trouverCompteParIdentifiant`/`/app/auth/login`) : cette vue est
 * exposée par une route de rattrapage lue à chaque cycle de
 * synchronisation par tout poste déjà authentifié au niveau
 * installation — jamais une raison de faire circuler des hashs de mot
 * de passe sur un canal qui n'en a aucun besoin.
 */
export interface CompteCatchupRow {
  id: string;
  identifiant: string;
  nom: string;
  role: string;
  actif: boolean;
}

/**
 * Dépôt/point de vente centralisé — correction "visibilité croisée
 * Factures/Historique entre postes" (2026-10-27). Même principe que
 * `CompteCataloguePayload` ci-dessus (projection mutable, upsert
 * conditionné sur `updatedAt`, jamais le journal d'événements
 * immuables) — voir `push.ts` (TYPES_PROJECTION) et
 * `routes/v1/app/emplacements/list.ts` (seule route qui relit cette
 * projection, pour le rattrapage périodique côté app).
 */
export interface EmplacementCataloguePayload {
  operation: "create" | "update" | "delete";
  emplacementId: string;
  nom: string;
  type: "shop" | "depot";
  ville: string;
  estPointDeVente: boolean;
  actif: boolean;
  updatedAt: string;
}

export interface EmplacementRow {
  id: string;
  nom: string;
  type: string;
  ville: string;
  estPointDeVente: boolean;
  actif: boolean;
}

/**
 * Demande de validation atomique d'une opération de stock — correction
 * "travailler en parallèle sur le même stock" (2026-10-22). AUCUNE vente
 * ni mouvement ne doit jamais se baser sur le stock local lorsque la
 * synchronisation est configurée (décision utilisateur explicite) : cette
 * méthode est le SEUL endroit où une quantité de stock partagée est
 * réellement vérifiée et décrémentée/incrémentée, dans une unique
 * transaction serveur avec verrou de ligne — la 2ᵉ requête concurrente
 * attend naturellement que la 1ʳᵉ ait validé/appliqué la sienne avant de
 * vérifier à son tour (jamais une file d'attente applicative maison,
 * jamais nécessaire : un verrou de ligne SQL suffit).
 *
 * `deltas` : un delta signé par (produit, emplacement) — négatif pour une
 * sortie/vente, positif pour une entrée, DEUX lignes pour un transfert
 * (négatif à la source, positif à la destination). Toujours exprimé en
 * variation relative, jamais en valeur absolue (même principe que
 * `Mouvement.quantite` côté app, voir shared-types/stock.ts).
 *
 * `demandeNumeroFacture` : présent uniquement pour une vente — `prefix`
 * déjà calculé côté app (ex. "FAC-2026-", voir factureRepository.nextNumero()
 * côté Electron — format `FAC-AAAA-XXXX` inchangé, jamais un nouveau
 * format introduit par cette correction), le serveur attribue le
 * PROCHAIN numéro (4 chiffres, complété de zéros à gauche) de façon
 * atomique dans la MÊME transaction que la vérification du stock, pour
 * que les deux garanties (pas de survente, pas de numéro de facture en
 * double) soient obtenues ensemble ou pas du tout.
 */
export interface DemandeValidationStock {
  deltas: { produitId: string; emplacementId: string; delta: number }[];
  demandeNumeroFacture?: { prefix: string };
}

export type ResultatValidationStock =
  | {
      success: true;
      numero?: string;
      stockApres: { produitId: string; emplacementId: string; quantite: number }[];
    }
  | {
      success: false;
      raison: "stock_insuffisant";
      details: { produitId: string; emplacementId: string; disponible: number; demande: number }[];
    };

/**
 * Amorçage ponctuel de `stock_central` — correction "pc annexe ne peut
 * pas vendre malgré le stock réel" (2026-10-27). `stock_central` part
 * toujours de 0 et n'est alimentée QUE par des opérations déjà validées
 * en ligne (voir `validerEtAppliquerOperationStock`) : un poste qui
 * vendait encore uniquement en local avant d'activer la validation
 * distante n'y a jamais rien inscrit, donc son stock réel — pourtant
 * bien réel — y est invisible. Cette opération fixe une quantité
 * ABSOLUE (jamais un delta, contrairement à `validerEtAppliquerOperationStock`) :
 * destinée à être envoyée UNE SEULE FOIS, depuis le poste qui détient le
 * vrai stock à jour (voir `StockRepository.listTout()` côté Electron).
 */
export interface LigneInitialisationStock {
  produitId: string;
  emplacementId: string;
  quantite: number;
}

/**
 * Lecture complète de `stock_central` — correction "vente sur un poste
 * annexe non répercutée sur le PC Shop après 10+ minutes" (2026-10-27).
 * `stock_central` est déjà la source de vérité partagée (alimentée par
 * `validerEtAppliquerOperationStock`/`initialiserStockCentral`), mais
 * jusqu'ici RIEN ne la relisait jamais côté client : un poste ne
 * rafraîchit sa copie LOCALE d'un produit que lorsqu'IL réalise lui-même
 * une opération validée en ligne sur ce produit (voir VenteService/
 * StockService, qui appliquent `stockApres` reçu). Un poste resté
 * inactif sur un produit ne voit donc jamais les ventes faites ailleurs,
 * même indéfiniment. Cette lecture est volontairement intégrale (jamais
 * paginée/filtrée) : le volume reste celui du catalogue produit × dépôt,
 * du même ordre que `listerImagesActives()` déjà relu en entier à chaque
 * cycle de synchronisation.
 */
export interface LigneStockCentral {
  produitId: string;
  emplacementId: string;
  quantite: number;
}

export interface ModeleRow {
  id: string;
  motif: string;
  type: string;
  slug: string;
  ordreVitrine: number | null;
  updatedAt: string;
  // Phase 5 (référentiel commun), sous-phase 5.5 — restitués au catch-up app (jamais au site public, voir publicCatalog.ts : construction explicite champ par champ, jamais un spread).
  sousCategorieId: string | null;
  marque: string | null;
}

export interface ProduitRow {
  id: string;
  modeleId: string;
  taille: string;
  tailleTri: number;
  largeur: number | null;
  hauteur: number | null;
  reference: string;
  prix: number;
  // Phase 5 (référentiel commun), sous-phase 5.5 — restitués au catch-up app (jamais au site public, voir publicCatalog.ts).
  uniteVente: string | null;
  caracteristiques: string | null;
  marque: string | null;
  // 0.12.11 — idem (jamais au site public).
  carreauxParCarton: number | null;
  seuilAlerte: number | null;
}

export interface ImageRow {
  id: string;
  modeleId: string;
  ordre: number;
  estPrincipale: boolean;
  url: string | null;
}

export interface PromotionRow {
  id: string;
  libelle: string;
  typeReduction: "pourcentage" | "montant_fixe";
  valeur: number;
  perimetre: "global" | "cible";
  produitIds: string[];
  dateDebut: string;
  dateFin: string;
}

/**
 * Référentiel commun du catalogue — Phase 5 (voir
 * PHASE_5_CAHIER_DES_CHARGES.md). Même principe de projection mutable
 * LWW que `modele`/`produit`/`compte`/`emplacement` ci-dessus (upsert
 * conditionné par `updatedAt`), mais sur des tables de projection
 * DÉDIÉES (`catalogue_categories`, `catalogue_sous_categories`,
 * `catalogue_sous_categorie_champs`), jamais `catalogue_modeles`/
 * `catalogue_produits` — ce référentiel n'est JAMAIS exposé au site
 * public (voir publicCatalog.ts, qui ne lit ni n'importe jamais ces
 * types).
 *
 * Aucun `deletedBy` transmis ni stocké côté serveur — cohérent avec
 * TOUTES les projections existantes (`modele`/`compte`/`emplacement`,
 * ci-dessus) : le serveur ne retient jamais QUI a supprimé, seulement
 * QUAND (`deleted_at`), même si la base locale de chaque poste conserve
 * cette information pour son propre usage.
 */
export interface CategorieCataloguePayload {
  /** 0.12.12 — envoyé par le rattrapage proactif d'un poste : ignoré s'il ferait doublon d'un élément déjà connu du serveur. */
  rattrapageProactif?: boolean;
  operation: "create" | "update" | "delete";
  categorieId: string;
  nom: string;
  imageDataUrl: string | null;
  ordre: number;
  updatedAt: string;
}

export interface CategorieRow {
  id: string;
  nom: string;
  imageDataUrl: string | null;
  ordre: number;
  updatedAt: string;
  /** Phase 5 (référentiel commun), sous-phase 5.6 — tombstone transmis (voir `listerCategoriesActives`, qui ne filtre plus `deleted_at`). */
  deletedAt: string | null;
}

/**
 * `unitesAutorisees` : `null` = sous-catégorie non configurée (les 6
 * unités restent proposées par défaut, voir
 * shared-types/categorie.ts/ConfigurationUnitesSousCategorie côté app) ;
 * un tableau non vide = configuration explicite. Transmis comme
 * SOUS-OBJET de la sous-catégorie, jamais comme entité séparée — voir
 * PHASE_5_CAHIER_DES_CHARGES.md §4.6/§7.3 (décision définitive : aucune
 * table de projection indépendante pour les unités).
 */
export interface SousCategorieCataloguePayload {
  /** 0.12.12 — envoyé par le rattrapage proactif d'un poste : ignoré s'il ferait doublon d'un élément déjà connu du serveur. */
  rattrapageProactif?: boolean;
  operation: "create" | "update" | "delete";
  sousCategorieId: string;
  categorieId: string;
  nom: string;
  ordre: number;
  modelePhysique: "carreau" | null;
  unitesAutorisees: Array<"carton" | "piece" | "sac" | "metre" | "kg" | "litre"> | null;
  updatedAt: string;
}

export interface SousCategorieRow {
  id: string;
  categorieId: string;
  nom: string;
  ordre: number;
  modelePhysique: "carreau" | null;
  unitesAutorisees: Array<"carton" | "piece" | "sac" | "metre" | "kg" | "litre"> | null;
  updatedAt: string;
  /** Phase 5 (référentiel commun), sous-phase 5.6 — tombstone transmis (voir `listerSousCategoriesActives`, qui ne filtre plus `deleted_at`). */
  deletedAt: string | null;
}

/**
 * Champ de caractéristique suggéré par sous-catégorie. Suppression
 * toujours en tombstone (`deleted_at`), jamais physique, côté serveur
 * comme côté client (Phase 5, §9 — prérequis pour qu'une suppression
 * soit répliquable par upsert LWW comme toute autre modification).
 */
export interface SousCategorieChampCataloguePayload {
  /** 0.12.12 — envoyé par le rattrapage proactif d'un poste : ignoré s'il ferait doublon d'un élément déjà connu du serveur. */
  rattrapageProactif?: boolean;
  operation: "create" | "update" | "delete";
  champId: string;
  sousCategorieId: string;
  nom: string;
  type: "texte" | "nombre" | "liste";
  obligatoire: boolean;
  valeursAutorisees: string[] | null;
  uniteMesure: string | null;
  role: "descriptif" | "physique" | "calcul" | null;
  ordre: number;
  updatedAt: string;
}

export interface SousCategorieChampRow {
  id: string;
  sousCategorieId: string;
  nom: string;
  type: "texte" | "nombre" | "liste";
  obligatoire: boolean;
  valeursAutorisees: string[] | null;
  uniteMesure: string | null;
  role: "descriptif" | "physique" | "calcul" | null;
  ordre: number;
  updatedAt: string;
  /** Phase 5 (référentiel commun), sous-phase 5.6 — tombstone transmis (voir `listerSousCategorieChampsActifs`, qui ne filtre plus `deleted_at`). */
  deletedAt: string | null;
}

/**
 * Identité et autorisation d'un poste — système multiposte fiable
 * (2026-10-28). Le `id` d'un `PosteRow` EST le `sub` du JWT applicatif
 * (voir emissionJetonApplication.ts) : avant cette correction, `sub`
 * était une valeur jetée, jamais persistée (voir
 * verifier-recuperation.ts, désormais modifié pour créer la ligne
 * correspondante AVANT de signer le jeton) — c'est ce lien qui rend un
 * blocage distant possible (voir router.ts, future vérification dans
 * `authentifier()`).
 *
 * `role: 'shop'` : le poste de référence, unique par installation (voir
 * `obtenirOuCreerPosteShop`). `role: 'pcx'` : un poste annexe, au
 * maximum 5 par installation, vérifié de façon atomique à la création
 * (voir `creerPosteAnnexeSiLimiteNonAtteinte`) — jamais seulement côté
 * client, qui pourrait être contourné.
 *
 * `nom: null` tant que l'utilisateur n'a pas choisi un nom pour ce
 * poste (ex. juste après une restauration) — jamais un nom généré
 * automatiquement, qui masquerait cette étape nécessaire.
 */
export interface PosteRow {
  id: string;
  nom: string | null;
  role: "shop" | "pcx";
  statut: "actif" | "bloque";
  enregistreLe: string;
  dernierContactLe: string | null;
  updatedAt: string;
}

export type ResultatCreationPosteAnnexe =
  | { success: true; poste: PosteRow }
  | { success: false; raison: "limite_atteinte" };

/**
 * Contrat commun — TOUTES les méthodes sont asynchrones (même
 * l'implémentation SQLite, synchrone en interne) pour que les deux
 * implémentations soient interchangeables sans jamais toucher aux routes
 * ni aux fonctions métier qui les appellent.
 */
export interface ServerStorage {
  fermer(): Promise<void>;

  enregistrerOperations(operations: OperationRecue[]): Promise<ResultatEnregistrement[]>;
  listerOperationsDepuis(curseur: number, limite?: number): Promise<ResultatPull>;

  appliquerOperationModele(payload: ModeleCataloguePayload): Promise<{ applique: boolean }>;
  appliquerOperationProduit(payload: ProduitCataloguePayload): Promise<{ applique: boolean }>;
  appliquerOperationPromotion(payload: PromotionCataloguePayload): Promise<{ applique: boolean }>;
  upsertImageMeta(payload: ImageSyncPayload, fichier?: { url: string; filename: string }): Promise<{ applique: boolean }>;
  findImageFilename(imageId: string): Promise<string | null>;
  appliquerOperationIdentite(payload: IdentiteCataloguePayload): Promise<{ applique: boolean }>;

  appliquerOperationCompte(payload: CompteCataloguePayload): Promise<{ applique: boolean }>;
  trouverCompteParIdentifiant(identifiant: string): Promise<CompteRow | null>;
  listerComptesActifs(): Promise<CompteCatchupRow[]>;

  appliquerOperationEmplacement(payload: EmplacementCataloguePayload): Promise<{ applique: boolean }>;
  listerEmplacementsActifs(): Promise<EmplacementRow[]>;

  validerEtAppliquerOperationStock(demande: DemandeValidationStock): Promise<ResultatValidationStock>;
  initialiserStockCentral(lignes: LigneInitialisationStock[]): Promise<{ lignesAppliquees: number }>;
  listerStockCentral(): Promise<LigneStockCentral[]>;

  listerModelesActifs(): Promise<ModeleRow[]>;
  listerProduitsActifs(): Promise<ProduitRow[]>;
  listerImagesActives(): Promise<ImageRow[]>;
  listerPromotionsActives(): Promise<PromotionRow[]>;
  getIdentiteActuelle(): Promise<IdentiteRow | null>;

  /** Référentiel commun du catalogue — Phase 5. Voir CategorieCataloguePayload ci-dessus. */
  appliquerOperationCategorie(payload: CategorieCataloguePayload): Promise<{ applique: boolean }>;
  appliquerOperationSousCategorie(payload: SousCategorieCataloguePayload): Promise<{ applique: boolean }>;
  appliquerOperationSousCategorieChamp(payload: SousCategorieChampCataloguePayload): Promise<{ applique: boolean }>;
  listerCategoriesActives(): Promise<CategorieRow[]>;
  listerSousCategoriesActives(): Promise<SousCategorieRow[]>;
  listerSousCategorieChampsActifs(): Promise<SousCategorieChampRow[]>;

  /**
   * Mot de passe de récupération d'installation — singleton (même
   * principe que l'identité entreprise), un seul hash Argon2id existe
   * jamais plus d'une ligne. Voir core/recuperationInstallationStore.ts
   * pour le raisonnement complet.
   *
   * `cleChiffreeSauvegarde` : copie de la clé de chiffrement SQLCipher de
   * l'installation, elle-même chiffrée côté Electron avec CE MÊME mot de
   * passe (voir packages/electron-app/src/main/services/backupCrypto.ts,
   * `protegerCleParMotDePasse`) — jamais en clair ici, le serveur ne
   * fait que stocker un blob opaque (JSON sérialisé) qu'il ne peut pas
   * déchiffrer lui-même. Permet à une restauration cloud d'ouvrir la
   * base téléchargée sur un NOUVEAU poste, ce que le mécanisme cloud
   * existant ne permettait pas (la clé ne quittait jamais la machine
   * d'origine) — voir l'échange sur le vol du PC Shop.
   *
   * `cleChiffreeCloudBackup` : même principe, pour les identifiants
   * CLOUD_BACKUP_* (bucket/région/endpoint/clé B2 du PC Shop) — permet à
   * une installation restaurée de reprendre l'upload de ses propres
   * sauvegardes cloud SANS qu'aucune variable d'environnement ne soit
   * jamais retouchée après un vol (décision explicite : le propriétaire
   * doit pouvoir s'en sortir seul, même sans contact avec nous).
   */
  definirRecuperation(
    hashArgon2id: string,
    cleChiffreeSauvegardeJson: string | null,
    cleChiffreeCloudBackupJson: string | null
  ): Promise<void>;
  getRecuperationHash(): Promise<string | null>;
  getRecuperationCleChiffree(): Promise<string | null>;
  getRecuperationCleChiffreeCloudBackup(): Promise<string | null>;

  /**
   * Clés de sauvegarde par poste (0.12.9, incident du 2026-11-30) — table
   * clé/valeur `cles_sauvegarde` : "paire" = clé publique + clé privée
   * protégée par le mot de passe Administrateur ; "poste:<id>" = clé
   * SQLCipher de ce poste chiffrée avec la clé publique. Blobs OPAQUES :
   * le serveur ne peut déchiffrer aucun d'eux.
   */
  definirCleSauvegarde(id: string, valeurJson: string): Promise<void>;
  getCleSauvegarde(id: string): Promise<string | null>;
  listerClesSauvegarde(prefixeId: string): Promise<{ id: string; valeurJson: string }[]>;

  /** Voir PosteRow — identité et autorisation des postes (système multiposte fiable, 2026-10-28). */
  getPoste(id: string): Promise<PosteRow | null>;
  listerPostes(): Promise<PosteRow[]>;
  creerPosteAnnexeSiLimiteNonAtteinte(maintenant: string): Promise<ResultatCreationPosteAnnexe>;
  obtenirOuCreerPosteShop(maintenant: string): Promise<PosteRow>;
  definirNomPoste(id: string, nom: string, maintenant: string): Promise<{ applique: boolean }>;
  bloquerPoste(id: string, maintenant: string): Promise<{ applique: boolean }>;
  reautoriserPoste(id: string, maintenant: string): Promise<{ applique: boolean }>;
  retirerPoste(id: string): Promise<{ applique: boolean }>;
}

/** Convertit un texte libre en slug URL déterministe (minuscules, sans accents, séparé par des tirets) — identique pour les deux implémentations. */
export function slugify(texte: string): string {
  const base = texte
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || "modele";
}
