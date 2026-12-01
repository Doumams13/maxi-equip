import type Database from "better-sqlite3-multiple-ciphers";

/**
 * 0.12.12 (doublons du 2026-11-27) — après le rattrapage du référentiel :
 * une catégorie LOCALE que le serveur ne connaît pas, de même nom qu'une
 * catégorie active du serveur, et dont aucune sous-catégorie ne porte de
 * modèle, est une copie des catégories prédéfinies créée à l'installation
 * de ce poste. Elle est retirée (suppression douce, avec ses
 * sous-catégories et champs) : le poste adopte celles du serveur. Ses envois
 * encore en attente sont abandonnés. Une catégorie utilisée n'est JAMAIS
 * touchée (elle reste visible dans le diagnostic des doublons).
 */
export function retirerCopiesLocalesDuReferentiel(
  db: Database.Database,
  categoriesServeur: { id: string; nom: string; deletedAt?: string | null }[]
): { categoriesRetirees: number } {
  const normaliser = (nom: string) => nom.trim().toLocaleLowerCase("fr");
  const idsServeur = new Set(categoriesServeur.map((c) => c.id));
  const nomsServeurActifs = new Set(categoriesServeur.filter((c) => !c.deletedAt).map((c) => normaliser(c.nom)));
  const locales = db.prepare("SELECT id, nom FROM categories WHERE deleted_at IS NULL").all() as { id: string; nom: string }[];
  const now = new Date().toISOString();
  let categoriesRetirees = 0;
  const retirer = db.transaction((categorieId: string) => {
    const sousCategories = (db.prepare("SELECT id FROM sous_categories WHERE categorie_id = ?").all(categorieId) as { id: string }[]).map((s) => s.id);
    for (const sc of sousCategories) {
      db.prepare("UPDATE sous_categorie_champs SET deleted_at = ?, updated_at = ? WHERE sous_categorie_id = ? AND deleted_at IS NULL").run(now, now, sc);
      db.prepare("DELETE FROM boite_envoi WHERE entity_type = 'sous_categorie_champ' AND status IN ('pending', 'error') AND entity_id IN (SELECT id FROM sous_categorie_champs WHERE sous_categorie_id = ?)").run(sc);
      db.prepare("DELETE FROM boite_envoi WHERE entity_type = 'sous_categorie' AND status IN ('pending', 'error') AND entity_id = ?").run(sc);
    }
    db.prepare("UPDATE sous_categories SET deleted_at = ?, updated_at = ? WHERE categorie_id = ? AND deleted_at IS NULL").run(now, now, categorieId);
    db.prepare("UPDATE categories SET deleted_at = ?, updated_at = ? WHERE id = ?").run(now, now, categorieId);
    db.prepare("DELETE FROM boite_envoi WHERE entity_type = 'categorie' AND status IN ('pending', 'error') AND entity_id = ?").run(categorieId);
  });
  for (const c of locales) {
    if (idsServeur.has(c.id) || !nomsServeurActifs.has(normaliser(c.nom))) continue;
    const utilisee = db
      .prepare(
        "SELECT 1 FROM modeles_produit m JOIN sous_categories s ON s.id = m.sous_categorie_id WHERE s.categorie_id = ? AND m.deleted_at IS NULL LIMIT 1"
      )
      .get(c.id);
    if (utilisee) continue;
    retirer(c.id);
    categoriesRetirees++;
  }
  return { categoriesRetirees };
}
