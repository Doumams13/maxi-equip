import { app, BrowserWindow, dialog, session, Menu, ipcMain } from "electron";
import { calculerSante, envoyerRapportSante, noterSynchronisationReussie } from "./services/santeSynchronisation.js";
import { join } from "node:path";
import { closeDatabase, openDatabase, getEncryptionKey, getDatabasePath } from "./db/index.js";
import { runMigrations } from "./db/migrate.js";
import { registerIpcHandlers } from "./ipc/index.js";
import { registerAuthIpcHandlers } from "./ipc/auth.js";
import { getSecureWebPreferences, CONTENT_SECURITY_POLICY } from "./security/windowOptions.js";
import { restrictNavigation } from "./security/restrictNavigation.js";
import { Argon2idPasswordHasher } from "./auth/argon2Hasher.js";
import { UtilisateurRepository } from "./auth/utilisateurRepository.js";
import { SessionManager } from "./auth/sessionManager.js";
import { AuthService } from "./auth/authService.js";
import { LoginCentralService } from "./auth/loginCentralService.js";
import { registerSetupIpcHandlers } from "./ipc/setup.js";
import { EmplacementRepository, bootstrapDefaultEmplacements } from "./repositories/emplacementRepository.js";
import { EmplacementSyncService } from "./services/emplacementSyncService.js";
import { CompteSyncService } from "./services/compteSyncService.js";
import { CatalogueSyncService } from "./services/catalogueSyncService.js";
import { ReferentielSyncService } from "./services/referentielSyncService.js";
import { executerRattrapageProactifReferentiel } from "./services/referentielRattrapageProactif.js";
import { SyncApplicationService } from "./services/syncApplicationService.js";
import { ProduitRepository } from "./repositories/produitRepository.js";
import { StockRepository } from "./repositories/stockRepository.js";
import { MouvementRepository } from "./repositories/mouvementRepository.js";
import { FactureRepository } from "./repositories/factureRepository.js";
import { ParametresRepository } from "./repositories/parametresRepository.js";
import { BoiteEnvoiRepository } from "./repositories/boiteEnvoiRepository.js";
import { SyncRepository } from "./repositories/syncRepository.js";
import { SyncService } from "./services/syncService.js";
import { registerSyncIpcHandlers } from "./ipc/sync.js";
import { BackupService } from "./services/backupService.js";
import { declencherSauvegardeAutoEtCloudSiNecessaire } from "./services/cloudBackupTrigger.js";
import { registerBackupIpcHandlers } from "./ipc/backup.js";
import { BackupRestoreService } from "./services/backupRestoreService.js";
import { registerBackupRestoreIpcHandlers } from "./ipc/backupRestore.js";
import { registerInstallationRecuperationIpcHandlers } from "./ipc/installationRecuperation.js";
import { registerAutoUpdateIpcHandlers } from "./ipc/autoUpdate.js";
import { DemandeRepository } from "./repositories/demandeRepository.js";
import { NotificationRepository } from "./repositories/notificationRepository.js";
import { DemandeService } from "./services/demandeService.js";
import { registerDemandeIpcHandlers } from "./ipc/demandes.js";
import { DevisRepository } from "./repositories/devisRepository.js";
import { registerDevisIpcHandlers } from "./ipc/devis.js";
import { injecterDemandeTest } from "./maintenance/injecterDemandeTest.js";
import { StockService } from "./services/stockService.js";
import { VenteService } from "./services/venteService.js";
import { ValidationStockDistanteService } from "./services/validationStockDistanteService.js";
import { registerInitialisationStockCentralIpcHandlers } from "./ipc/initialisationStockCentral.js";
import { registerMetierIpcHandlers, enqueueModeleSync, enqueueSousCategorieSyncParId } from "./ipc/metier.js";
import { ImageProduitRepository } from "./repositories/imageProduitRepository.js";
import { ImageService } from "./services/imageService.js";
import { registerImageIpcHandlers } from "./ipc/images.js";
import { executerResetDonneesTest } from "./maintenance/resetDonneesTest.js";
import { executerGenerationDonneesTest } from "./maintenance/genererDonneesTest.js";
import { UtilisateurService } from "./services/utilisateurService.js";
import { registerUtilisateursIpcHandlers } from "./ipc/utilisateurs.js";
import { PosteSyncService } from "./services/posteSyncService.js";
import { registerPostesIpcHandlers } from "./ipc/postes.js";
import { SyncStreamClient } from "./services/syncStreamClient.js";
import { ModeleRepository } from "./repositories/modeleRepository.js";
import { PromotionRepository } from "./repositories/promotionRepository.js";
import { CategorieRepository } from "./repositories/categorieRepository.js";
import { SousCategorieRepository } from "./repositories/sousCategorieRepository.js";
import { SousCategorieChampRepository } from "./repositories/sousCategorieChampRepository.js";
import { SousCategorieUniteRepository } from "./repositories/sousCategorieUniteRepository.js";
import { PromotionService } from "./services/promotionService.js";
import { registerPromotionsIpcHandlers } from "./ipc/promotions.js";

// Le processus principal est construit en CommonJS (voir electron.vite.config.ts)
// — __dirname est donc nativement disponible, pas besoin de la variante ESM
// (import.meta.url) qui compliquerait inutilement la sortie CJS attendue par
// Electron pour un preload/main compatibles avec le mode "sandbox: true".

// En développement, electron-vite fournit l'URL du serveur Vite ; en
// production, le renderer est chargé depuis les fichiers empaquetés.
const RENDERER_DEV_SERVER_URL = process.env["ELECTRON_RENDERER_URL"];

// Isolation dev/empaqueté (2026-10-22, retour utilisateur réel : une
// installation de test et un `npm run dev` sur LA MÊME machine
// partageaient exactement le même dossier de données — base SQLite, clé
// de chiffrement, sync-config.enc, PDF générés). Cause : `app.getName()`
// retombe sur le champ "name" du package.json embarqué
// ("@maxi-equip/electron-app"), identique en dev et une fois empaqueté —
// "productName": "MAXI EQUIP" ne vit que sous la clé "build" du même
// fichier, une config electron-builder (temps de packaging/installeur),
// jamais lue par Electron lui-même à l'exécution. `app.setName()` DOIT
// être appelé ici, avant tout accès à `app.getPath("userData")` (le tout
// premier a lieu dans `app.whenReady()` ci-dessous) — jamais après.
if (!app.isPackaged) {
  app.setName("MAXI EQUIP (Dev)");
}

/**
 * Taille INITIALE par défaut de la fenêtre — pas une taille verrouillée.
 * L'utilisateur peut librement redimensionner, maximiser, utiliser le
 * Snap Windows, etc. (revirement explicite par rapport à une version
 * précédente qui verrouillait la fenêtre pendant l'écran de connexion).
 */
const DEFAULT_WINDOW_SIZE = { width: 1280, height: 720 };

/**
 * Taille minimale — déterminée à partir du contenu réel de l'écran de
 * connexion (packages/electron-app/src/renderer/LoginScreen.tsx), pas
 * choisie arbitrairement : la carte de connexion a une largeur maximale
 * de 420px, entourée d'un espacement de 24px de chaque côté (468px de
 * large minimum), et son contenu vertical (logo, titre, deux champs,
 * bouton, séparateur, bouton secondaire, marges de la carte) nécessite
 * environ 600px de hauteur avant d'ajouter l'espacement extérieur. Une
 * marge de sécurité est ajoutée pour éviter tout débordement au pixel
 * près sur différents systèmes de mise à l'échelle Windows.
 */
const MIN_WINDOW_SIZE = { width: 520, height: 680 };

function createMainWindow(): BrowserWindow {
  const preloadDir = join(__dirname, "../preload");

  const window = new BrowserWindow({
    width: DEFAULT_WINDOW_SIZE.width,
    height: DEFAULT_WINDOW_SIZE.height,
    minWidth: MIN_WINDOW_SIZE.width,
    minHeight: MIN_WINDOW_SIZE.height,
    center: true,
    show: false,
    webPreferences: getSecureWebPreferences(preloadDir),
  });

  restrictNavigation(window);

  // Raccourci manuel pour les outils de développement (F12 ou
  // Ctrl/Cmd+Shift+I) — nécessaire depuis le retrait du menu générique
  // d'Electron (Menu.setApplicationMenu(null)) : ce raccourci était
  // auparavant fourni par l'entrée de menu "Affichage > Outils de
  // développement" et a cessé de fonctionner en même temps que le menu.
  window.webContents.on("before-input-event", (_event, input) => {
    const combinaisonDevTools = input.key === "F12" || (input.control && input.shift && input.key.toLowerCase() === "i");
    if (combinaisonDevTools) window.webContents.toggleDevTools();
  });

  // Relaie les logs du Renderer vers la console du Main Process — utile en
  // développement pour diagnostiquer sans ouvrir les DevTools. Désactivé
  // en production (app empaquetée) pour ne jamais faire fuiter de contenu
  // d'interface dans les journaux système.
  if (!app.isPackaged) {
    window.webContents.on("console-message", (_event, _level, message) => {
      // eslint-disable-next-line no-console
      console.log("[renderer]", message);
    });
  }

  // Correction "écran blanc fréquent, nécessite de relancer l'appli"
  // (2026-10-10) — distinct de l'ErrorBoundary React (renderer/main.tsx),
  // qui ne peut rien pour un crash du PROCESSUS renderer lui-même (ex.
  // crash GPU) : sans ce gestionnaire, la fenêtre restait figée/blanche
  // indéfiniment après un tel crash, sans aucun moyen de la récupérer
  // autrement qu'en fermant et relançant toute l'application.
  window.webContents.on("render-process-gone", (_event, details) => {
    // eslint-disable-next-line no-console
    console.error("[main] processus renderer disparu, rechargement automatique :", details.reason);
    if (!window.isDestroyed()) window.webContents.reload();
  });

  window.once("ready-to-show", () => {
    // Démarre maximisée (correction : "l'écran de connexion était coupé
    // au lancement" — 1280×720 fixe ne suffit pas sur tous les postes,
    // notamment avec la barre des tâches Windows ou une mise à l'échelle
    // différente de 100%). `show: false` + ce moment précis évitent tout
    // scintillement (fenêtre visible directement dans sa taille finale).
    window.maximize();
    window.show();
  });

  if (RENDERER_DEV_SERVER_URL) {
    void window.loadURL(RENDERER_DEV_SERVER_URL);
  } else {
    void window.loadFile(join(__dirname, "../renderer/index.html"));
  }

  return window;
}

function applyContentSecurityPolicy(): void {
  // En dev, Vite injecte un script inline pour le HMR React (preamble) que
  // la CSP bloquerait. On l'applique uniquement en production.
  if (RENDERER_DEV_SERVER_URL) return;
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [CONTENT_SECURITY_POLICY],
      },
    });
  });
}

app.whenReady().then(async () => {
  // --- Mode maintenance (correction "Tests réels Phase 2") ---
  // Jamais une fonctionnalité de l'application elle-même : aucun menu,
  // aucun bouton, aucune trace dans l'interface normale. Activé
  // UNIQUEMENT par un drapeau de ligne de commande explicite, pour
  // permettre de réinitialiser/générer des données de test sans ouvrir
  // de fenêtre. Le démarrage normal de l'application n'emprunte jamais
  // ce chemin (aucun de ces drapeaux n'est présent en usage normal).
  //
  // BLOQUANT CORRIGÉ (audit Phase Finale, pré-production) : `--maintenance=
  // reset-donnees-test --confirmer` supprime réellement les données
  // transactionnelles (factures, ventes, stock...) SANS AUCUNE
  // authentification — atteignable depuis la ligne de commande sur
  // n'importe quel exécutable installé. Jamais un problème en
  // développement (outil de test volontaire), mais une porte de
  // destruction de données réelles si elle restait accessible sur un
  // exécutable livré au client. Désormais refusée dans un build empaqueté
  // (`app.isPackaged`) — même principe déjà appliqué au relais des logs du
  // Renderer un peu plus bas dans ce fichier, jamais un mécanisme inédit.
  const argMaintenance = app.isPackaged ? undefined : process.argv.find((a) => a.startsWith("--maintenance="));
  if (argMaintenance) {
    const mode = argMaintenance.split("=")[1];
    const db = openDatabase();
    runMigrations(db);
    try {
      if (mode === "reset-donnees-test") {
        const confirmer = process.argv.includes("--confirmer");
        const inclureProduits = process.argv.includes("--inclure-produits");
        const resultat = executerResetDonneesTest(db, { confirmer, inclureProduits });
        // eslint-disable-next-line no-console
        console.log(JSON.stringify(resultat, null, 2));
        if (resultat.simulation) {
          // eslint-disable-next-line no-console
          console.log("\nSIMULATION UNIQUEMENT — aucune donnée supprimée. Relancer avec --confirmer pour supprimer réellement.");
        }
      } else if (mode === "generer-donnees-test") {
        const resultat = await executerGenerationDonneesTest(db);
        // eslint-disable-next-line no-console
        console.log(JSON.stringify(resultat, null, 2));
      } else if (mode === "injecter-demande-test") {
        const produitArg = process.argv.find((a) => a.startsWith("--produit-id="));
        const produitId = produitArg ? produitArg.split("=")[1]! : (db.prepare("SELECT id FROM produits LIMIT 1").get() as { id: string } | undefined)?.id;
        const varianteArg = process.argv.find((a) => a.startsWith("--variante="));
        const variante = varianteArg ? (Number(varianteArg.split("=")[1]) as 1 | 2 | 3) : 1;
        if (!produitId) {
          // eslint-disable-next-line no-console
          console.error("Aucun produit disponible pour l'injection — créez au moins un produit ou passez --produit-id=<id>.");
        } else {
          const resultat = await injecterDemandeTest(db, produitId, [1, 2, 3].includes(variante) ? variante : 1);
          // eslint-disable-next-line no-console
          console.log(JSON.stringify(resultat, null, 2));
        }
      } else {
        // eslint-disable-next-line no-console
        console.error(`Mode maintenance inconnu : "${mode}". Modes valides : reset-donnees-test, generer-donnees-test, injecter-demande-test.`);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("Échec de l'opération de maintenance :", err);
    } finally {
      closeDatabase();
      app.quit();
    }
    return;
  }

  // Retire le menu générique d'Electron ("File Edit View Window Help") —
  // jamais voulu pour MAXI EQUIP, il n'a aucun rôle ici. En plus d'être
  // hors charte graphique, sa hauteur n'était pas comptée dans le calcul
  // de la fenêtre (min 680px), ce qui coupait le bas de l'écran de
  // connexion (ex. bouton "Quitter l'application") sur une fenêtre
  // réduite. `null` supprime la barre entièrement, sur toutes les
  // fenêtres de l'application (Windows/Linux ; sans effet sur macOS où
  // le menu vit dans la barre système, hors sujet ici).
  Menu.setApplicationMenu(null);

  applyContentSecurityPolicy();

  let mainWindow: BrowserWindow;
  try {
    const db = openDatabase();
    const { idsModelesReclasses: idsModelesReclassesParMigration, idsSousCategoriesMarqueesCarreau } = runMigrations(db);
    registerIpcHandlers(db);

    // Authentification (Phase 1) : dépôt SQLite + hasher Argon2id réel +
    // session en mémoire, assemblés par le service d'authentification.
    const utilisateurRepository = new UtilisateurRepository(db);
    const hasher = new Argon2idPasswordHasher();
    const sessionManager = new SessionManager();
    const boiteEnvoiRepository = new BoiteEnvoiRepository(db);

    // Allègement de la base (2026-11-24, diagnostic "sauvegardes cloud de
    // 750 Mo" : ~575 Mo d'images côté serveur ≈ 765 Mo une fois en base64)
    // — retire les copies d'images DÉJÀ confirmées par le serveur (voir
    // BoiteEnvoiRepository.retirerContenuImagesConfirmees), puis compacte
    // la base UNE fois pour rendre réellement l'espace (un UPDATE seul ne
    // réduit pas la taille du fichier). Ne se déclenche que s'il y avait
    // quelque chose à retirer : les démarrages suivants n'ont rien à
    // faire (et ne compactent plus). Jamais bloquant.
    try {
      const allegees = boiteEnvoiRepository.retirerContenuImagesConfirmees();
      if (allegees > 0) {
        const debut = Date.now();
        db.exec("VACUUM");
        // eslint-disable-next-line no-console
        console.log(`[allègement] ${allegees} copie(s) d'image déjà envoyée(s) retirée(s), base compactée en ${Date.now() - debut} ms.`);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[allègement] impossible d'alléger la base :", err instanceof Error ? err.message : err);
    }

    // Correction (audit "130 carreaux, 1 affiché", 2026-11-19) : les
    // migrations de classification ci-dessus (migrate.ts) modifient
    // `modeles_produit.sous_categorie_id` en SQL brut, AVANT que
    // `boiteEnvoiRepository` n'existe — ce reclassement restait donc
    // jusqu'ici purement local, jamais remonté au serveur central ni aux
    // autres postes (racine du bug : un modèle reclassé "Carreaux" ou
    // "Divers > Non classé" sur UN poste y reste indéfiniment sur tous
    // les autres). Rejoué à CHAQUE démarrage (contrairement au rattrapage
    // "compte" plus bas) — sans risque : les migrations elles-mêmes sont
    // déjà idempotentes et ne renvoient des ids que les rares fois où
    // elles reclassent réellement quelque chose, donc ce tableau est vide
    // la quasi-totalité du temps.
    if (idsModelesReclassesParMigration.length > 0) {
      const modeleRepositoryMigration = new ModeleRepository(db);
      for (const id of idsModelesReclassesParMigration) {
        const modele = modeleRepositoryMigration.findById(id);
        if (modele) enqueueModeleSync(boiteEnvoiRepository, modele, "update");
      }
    }
    // Correction "surface/prix au m² bloqués sur les nouveaux modèles"
    // (2026-11-23) — même raisonnement exact pour le marquage "carreau"
    // de la sous-catégorie Carreaux (voir `RapportMigrations`).
    for (const id of idsSousCategoriesMarqueesCarreau) enqueueSousCategorieSyncParId(boiteEnvoiRepository, db, id);
    const validationStockDistanteService = new ValidationStockDistanteService();
    const loginCentralService = new LoginCentralService();
    const authService = new AuthService(utilisateurRepository, hasher, sessionManager, loginCentralService);

    registerAuthIpcHandlers(authService);

    // Gestion des utilisateurs (Phase N) — réservé aux administrateurs,
    // vérifié côté Main à chaque appel IPC (§13 : jamais uniquement l'UI).
    const utilisateurService = new UtilisateurService(utilisateurRepository, hasher, boiteEnvoiRepository);
    registerUtilisateursIpcHandlers(utilisateurService, sessionManager);

    // Identité et registre des postes — système multiposte fiable
    // (2026-10-28). Service indépendant (jamais une dépendance du cycle
    // de synchro automatique ci-dessous) : géré explicitement par
    // l'écran Postes et le bouton "Rejoindre le registre" de Paramètres.
    const posteSyncService = new PosteSyncService();
    registerPostesIpcHandlers(posteSyncService, sessionManager);

    // Correction "travail à distance / plusieurs machines en parallèle"
    // (2026-10-22) — rattrapage PONCTUEL : les comptes déjà créés
    // localement AVANT cette correction n'ont jamais été mis en file vers
    // le serveur central (le mécanisme n'existait pas encore). Rejoué
    // UNE SEULE FOIS, jamais à chaque démarrage (voir
    // `existeEntreePourType`) — sans ça, ils resteraient invisibles sur
    // tout autre poste indéfiniment.
    if (!boiteEnvoiRepository.existeEntreePourType("compte")) {
      for (const u of utilisateurRepository.list()) {
        const compte = utilisateurRepository.findByIdPourSynchronisation(u.id);
        if (!compte) continue;
        boiteEnvoiRepository.creer("compte", compte.id, {
          operation: "create",
          compteId: compte.id,
          identifiant: compte.identifiant,
          hashMotDePasse: compte.passwordHash,
          nom: compte.nom,
          role: compte.role,
          actif: compte.actif,
          updatedAt: compte.updatedAt,
        });
      }
    }

    // Configuration initiale (Phase 6C) — remplace l'ancien bootstrap à
    // mot de passe généré aléatoirement (abandonné). Plus aucun compte
    // n'est créé automatiquement : le Renderer affiche un écran de
    // configuration initiale tant que `setup:estRequis` répond `true`
    // (c'est-à-dire tant qu'aucun utilisateur n'existe — le même signal
    // déterministe qu'avant, jamais un second indicateur "initialisé"
    // dupliqué), et crée l'Administrateur via le SEUL service déjà
    // existant (`UtilisateurService.creerUtilisateur`), jamais une
    // seconde logique de création de compte.
    registerSetupIpcHandlers(utilisateurRepository, utilisateurService);

    // Métier (Phase 2) : dépôts + services assemblant les règles du
    // domaine (§19 : le domaine reste la seule source de vérité).
    const emplacementRepository = new EmplacementRepository(db);
    const produitRepository = new ProduitRepository(db);
    const stockRepository = new StockRepository(db);
    const mouvementRepository = new MouvementRepository(db);
    const factureRepository = new FactureRepository(db);
    const parametresRepository = new ParametresRepository(db);
    const syncRepository = new SyncRepository(db);
    const modeleRepository = new ModeleRepository(db);
    const promotionRepository = new PromotionRepository(db);
    // Fondations quincaillerie (Phase 2) — catégories/sous-catégories, locales à ce poste (jamais synchronisées).
    const categorieRepository = new CategorieRepository(db);
    const sousCategorieRepository = new SousCategorieRepository(db);
    const sousCategorieChampRepository = new SousCategorieChampRepository(db);
    const sousCategorieUniteRepository = new SousCategorieUniteRepository(db);
    const promotionService = new PromotionService(db, promotionRepository, boiteEnvoiRepository);
    registerPromotionsIpcHandlers(promotionService, sessionManager);

    const stockService = new StockService(db, stockRepository, mouvementRepository, boiteEnvoiRepository, validationStockDistanteService);
    const venteService = new VenteService(
      db,
      produitRepository,
      stockRepository,
      mouvementRepository,
      factureRepository,
      boiteEnvoiRepository,
      promotionRepository,
      parametresRepository,
      validationStockDistanteService
    );
    registerInitialisationStockCentralIpcHandlers(stockRepository, validationStockDistanteService, sessionManager);

    // Demandes du site (Phase 4.1) : instanciés AVANT SyncService pour
    // que celui-ci puisse recevoir le callback d'application réelle des
    // opérations "demande" reçues via PULL (Partie 4/17) — jamais un
    // couplage inverse, DemandeService ne connaît jamais SyncService.
    const demandeRepository = new DemandeRepository(db);
    const notificationRepository = new NotificationRepository(db);
    // Devis pro-forma (2026-11-13) — purement local, voir devisRepository.ts.
    const devisRepository = new DevisRepository(db);
    // Correction "Workflow réel des demandes" : venteService n'est plus une dépendance de DemandeService — la demande alimente Vente, jamais l'inverse.
    const demandeService = new DemandeService(demandeRepository, notificationRepository, stockRepository);

    const syncService = new SyncService(boiteEnvoiRepository, syncRepository, (payload, sourceEntityId) => {
      const p = payload as {
        clientNom: string;
        clientTelephone: string;
        clientAdresse: string;
        clientEmail?: string | null;
        commentaire?: string | null;
        lignes: { produitId: string; motif: string; taille: string; quantite: number; prixIndicatif: number }[];
      };
      demandeService.creerDepuisReception({ ...p, sourceEntityId });
    });

    // La fenêtre doit exister avant le service d'images (le sélecteur de
    // fichiers natif s'ouvre attaché à une fenêtre — dialog.showOpenDialog).
    mainWindow = createMainWindow();
    registerAutoUpdateIpcHandlers();

    const imageProduitRepository = new ImageProduitRepository(db);
    const imageService = new ImageService(imageProduitRepository, mainWindow, boiteEnvoiRepository);
    // Correction "photos de carreaux absentes sur poste restauré/secondaire" (2026-10-24) — voir syncService.ts.
    syncService.definirImageService(imageService);
    // Correction "vente sur un poste annexe non répercutée sur le PC Shop après 10+ minutes" (2026-10-27) — voir syncService.ts.
    syncService.definirRattrapageStock(stockRepository, validationStockDistanteService);
    // Correction "visibilité croisée Factures/Historique entre postes" (2026-10-27), Phase 0a — voir syncService.ts.
    syncService.definirRattrapageEmplacements(emplacementRepository, new EmplacementSyncService());
    // Correction "visibilité croisée Factures/Historique entre postes" (2026-10-27), Phase 1 — voir syncService.ts.
    syncService.definirRattrapageComptes(utilisateurRepository, new CompteSyncService());
    // Correction "visibilité croisée Factures/Historique entre postes" (2026-10-27), Phase 2 — voir syncService.ts.
    syncService.definirRattrapageCatalogue(modeleRepository, produitRepository, new CatalogueSyncService());
    // Phase 5 (référentiel commun), sous-phase 5.4 — voir syncService.ts.
    syncService.definirRattrapageReferentiel(categorieRepository, sousCategorieRepository, sousCategorieChampRepository, new ReferentielSyncService());
    // 0.12.12 — doublons du 2026-11-27 : un poste adopte les catégories du serveur (voir dedoublonnageReferentiel.ts).
    syncService.definirDedoublonnageReferentiel(db);
    // Correction "visibilité croisée Factures/Historique entre postes" (2026-10-27), Phase 4 — voir syncService.ts.
    // Système multiposte fiable (2026-10-28), Phase E — notificationRepository/
    // produitRepository/emplacementRepository servent UNIQUEMENT à composer
    // le texte des notifications (jamais une règle métier) — voir
    // syncApplicationService.ts.
    syncService.definirApplicationOperationsMetier(
      new SyncApplicationService(factureRepository, mouvementRepository, {
        notificationRepository,
        produitRepository,
        emplacementRepository,
      })
    );
    // Santé de la synchronisation (0.12.11, audit du 2026-12-01) : date de la
    // dernière synchronisation réussie + résumé envoyé au serveur (au plus
    // toutes les 10 minutes) pour l'écran Postes de l'Administrateur.
    let dernierRapportSante = 0;
    syncService.definirSurSynchronisationReussie(() => {
      noterSynchronisationReussie(db);
      if (Date.now() - dernierRapportSante > 10 * 60 * 1000) {
        dernierRapportSante = Date.now();
        void envoyerRapportSante(calculerSante(db, app.getVersion()));
      }
    });
    ipcMain.handle("sync:sante", () => (sessionManager.isAuthenticated() ? calculerSante(db, app.getVersion()) : null));

    bootstrapDefaultEmplacements(emplacementRepository);

    // Correction "visibilité croisée Factures/Historique entre postes"
    // (2026-10-27) — rattrapage PONCTUEL : les dépôts déjà créés
    // localement AVANT cette correction (SHOP/Akébé/Akanda du bootstrap
    // ci-dessus inclus) n'ont jamais été mis en file vers le serveur
    // central (le mécanisme n'existait pas encore). Rejoué UNE SEULE
    // FOIS, jamais à chaque démarrage (même idiome que le rattrapage des
    // comptes plus haut) — sans ça, ils resteraient invisibles sur tout
    // autre poste indéfiniment.
    if (!boiteEnvoiRepository.existeEntreePourType("emplacement")) {
      for (const e of emplacementRepository.list()) {
        boiteEnvoiRepository.creer("emplacement", e.id, {
          operation: "create",
          emplacementId: e.id,
          nom: e.nom,
          type: e.type,
          ville: e.ville,
          estPointDeVente: e.estPointDeVente,
          actif: e.actif,
          updatedAt: e.updatedAt,
        });
      }
    }

    // Phase 5 (référentiel commun), sous-phase 5.7 — rattrapage PONCTUEL
    // du référentiel local (catégories/sous-catégories/champs) déjà créé
    // AVANT cette sous-phase, jamais mis en file vers le serveur central
    // (le mécanisme n'existait pas encore). Voir referentielRattrapageProactif.ts
    // pour le détail (trois gardes indépendantes, protection transactionnelle
    // contre une exécution partielle).
    executerRattrapageProactifReferentiel(db, boiteEnvoiRepository, categorieRepository, sousCategorieRepository, sousCategorieChampRepository, sousCategorieUniteRepository);

    registerMetierIpcHandlers(
      produitRepository,
      emplacementRepository,
      stockRepository,
      mouvementRepository,
      factureRepository,
      parametresRepository,
      boiteEnvoiRepository,
      stockService,
      venteService,
      imageService,
      sessionManager,
      modeleRepository,
      promotionRepository,
      categorieRepository,
      sousCategorieRepository,
      sousCategorieChampRepository,
      sousCategorieUniteRepository
    );
    registerImageIpcHandlers(imageService, sessionManager);

    // Sauvegarde (Phase 3.8) — service indépendant, jamais un accès
    // filesystem direct depuis le Renderer (Partie 13). Construit ICI
    // (avant registerSyncIpcHandlers juste en dessous) — système
    // multiposte fiable (2026-10-28) : le cycle de synchro déclenche
    // maintenant lui aussi une sauvegarde automatique si nécessaire (voir
    // cloudBackupTrigger.ts), donc `backupService` doit exister avant.
    const backupService = new BackupService(db, getEncryptionKey(), join(app.getPath("userData"), "backups"));
    registerBackupIpcHandlers(backupService, sessionManager);

    registerSyncIpcHandlers(syncService, sessionManager, backupService);

    // Synchronisation automatique périodique — correction "délai de
    // propagation vers le site public" : jusqu'ici, PUSH/PULL ne se
    // déclenchaient JAMAIS automatiquement (ni au démarrage, ni sur un
    // intervalle), uniquement sur clic manuel dans l'en-tête — un ajout
    // catalogue pouvait rester invisible côté site des heures durant
    // tant que personne n'y pensait. Toutes les 5 minutes (+ une fois au
    // démarrage, jamais besoin d'attendre le premier intervalle), best
    // effort : `executerSynchronisation()` a déjà son propre verrou
    // (`synchronisationEnCours`) et ne lève jamais d'exception — une
    // absence de réseau ou de jeton configuré échoue simplement en
    // silence ici, exactement comme le bouton manuel le ferait déjà.
    const INTERVALLE_SYNC_AUTOMATIQUE_MS = 5 * 60 * 1000;
    const lancerSyncAutomatique = (): void => {
      void syncService
        .executerSynchronisation()
        .then((resultat) => {
          // Système multiposte fiable (2026-10-28) — ce cycle tourne SANS
          // qu'un écran n'ait rien demandé : contrairement à "sync:run"
          // (ipc/sync.ts), aucun appelant ne verra le résultat autrement
          // que par ce code. Ferme donc la session localement ET prévient
          // le Renderer activement (push, jamais un simple polling) dès
          // que le serveur signale que ce poste est bloqué.
          if (resultat.posteBloque) {
            sessionManager.clear();
            if (!mainWindow.isDestroyed()) {
              mainWindow.webContents.send("session:revoquee", resultat.message ?? "Ce poste a été bloqué par un administrateur.");
            }
          }
          // Système multiposte fiable (2026-10-28) — voir
          // cloudBackupTrigger.ts : no-op bon marché la quasi-totalité du
          // temps (limité à 24h par BackupService), déclenche réellement
          // une sauvegarde cloud le jour où c'est nécessaire, sans
          // attendre un redémarrage de l'application.
          if (resultat.success) declencherSauvegardeAutoEtCloudSiNecessaire(backupService);
        })
        .catch((err) => {
          // eslint-disable-next-line no-console
          console.error("[sync-auto] échec inattendu :", err instanceof Error ? err.message : err);
        });
    };
    lancerSyncAutomatique();
    setInterval(lancerSyncAutomatique, INTERVALLE_SYNC_AUTOMATIQUE_MS).unref();

    // Synchronisation quasi instantanée — système multiposte fiable
    // (2026-10-28), Phase F. Réutilise EXACTEMENT `lancerSyncAutomatique`
    // ci-dessus comme déclencheur (même gestion de posteBloque/session) —
    // jamais une seconde logique. Le minuteur de 5 minutes ci-dessus
    // reste actif tel quel en filet de sécurité (signal manqué, poste
    // resté fermé pendant l'émission...) — jamais remplacé par ce flux.
    const syncStreamClient = new SyncStreamClient(lancerSyncAutomatique);
    syncStreamClient.demarrer();

    // Demandes (Phase 4.1) — Administrateur et Gérant, aucune restriction artificielle (Partie 15).
    registerDemandeIpcHandlers(demandeService, notificationRepository, sessionManager);
    // Devis pro-forma (2026-11-13) — même politique d'accès.
    registerDevisIpcHandlers(devisRepository, sessionManager, {
      getIdentite: () => parametresRepository.getIdentite(),
      nomUtilisateur: (id) => utilisateurRepository.findById(id)?.nom ?? null,
    });
    // Purge (Partie 13/14) : au démarrage, jamais une tâche planifiée fragile — protégée par try/catch comme la sauvegarde automatique, un échec ne doit jamais empêcher le démarrage.
    try {
      demandeService.purgerDemandesAnciennes();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[demandes] purge des anciennes demandes impossible :", err);
    }

    // Sauvegarde automatique au démarrage (Phase 3.8) — `backupService`
    // déjà construit plus haut (voir son commentaire). Best-effort, jamais
    // bloquant pour le démarrage (Partie 18 : ne rien casser de l'existant)
    // — même fonction partagée que le déclenchement depuis le cycle de
    // synchro (voir cloudBackupTrigger.ts), jamais une seconde logique.
    declencherSauvegardeAutoEtCloudSiNecessaire(backupService);

    // Restauration (Phase 3.9) — réutilise le même BackupService (pour la safety backup) et la même clé/chemin déjà résolus ci-dessus, jamais une seconde logique de gestion de clé.
    const restoreService = new BackupRestoreService(backupService, getEncryptionKey(), getDatabasePath(), closeDatabase);
    registerBackupRestoreIpcHandlers(restoreService, sessionManager);
    registerInstallationRecuperationIpcHandlers(utilisateurRepository, restoreService);
  } catch (err) {
    // Ne jamais planter silencieusement (ex. coffre-fort sécurisé du système
    // indisponible — cf. docs/architecture/PHASE0.md). L'utilisateur doit
    // recevoir un message clair, jamais un plantage muet.
    const message = err instanceof Error ? err.message : String(err);
    dialog.showErrorBox(
      "MAXI EQUIP — Démarrage impossible",
      `L'application ne peut pas démarrer en toute sécurité sur ce poste :\n\n${message}\n\n` +
        "Contactez votre administrateur ou le support technique."
    );
    app.exit(1);
    return;
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on("window-all-closed", () => {
  closeDatabase();
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  closeDatabase();
});
