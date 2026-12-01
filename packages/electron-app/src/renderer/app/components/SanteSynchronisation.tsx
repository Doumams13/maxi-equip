import { useEffect, useState } from "react";
import { Card, Button, defaultTokens } from "@maxi-equip/design-system";
import { Activity, RefreshCw } from "lucide-react";

/**
 * Santé de la synchronisation (0.12.11, audit du 2026-12-01) — pour CE
 * poste : est-il à jour, qu'est-ce qui n'est pas parti, qu'est-ce qui a été
 * reçu mais refusé (et pourquoi). Lecture seule.
 */
type Sante = Awaited<ReturnType<typeof window.maxiEquip.syncSante>>;

export function formaterIlYa(iso: string | null | undefined): string {
  if (!iso) return "jamais";
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 1) return "à l'instant";
  if (minutes < 60) return `il y a ${minutes} min`;
  const heures = Math.round(minutes / 60);
  if (heures < 48) return `il y a ${heures} h`;
  return `il y a ${Math.round(heures / 24)} jours`;
}

/** Résumé en une ligne + couleur — partagé avec l'écran Postes. */
export function resumeSante(s: { derniereSyncReussie?: string | null; enErreur?: number; refusees?: number; enAttente?: number } | null | undefined): {
  texte: string;
  couleur: string;
} {
  if (!s) return { texte: "Aucun rapport", couleur: defaultTokens.colors.textFaint };
  const problemes: string[] = [];
  if ((s.enErreur ?? 0) > 0) problemes.push(`${s.enErreur} non envoyé${(s.enErreur ?? 0) > 1 ? "s" : ""}`);
  if ((s.refusees ?? 0) > 0) problemes.push(`${s.refusees} refusé${(s.refusees ?? 0) > 1 ? "s" : ""}`);
  if (problemes.length > 0) return { texte: problemes.join(" · "), couleur: defaultTokens.colors.danger };
  const ancienneteMin = s.derniereSyncReussie ? (Date.now() - new Date(s.derniereSyncReussie).getTime()) / 60000 : Infinity;
  if (ancienneteMin > 60) return { texte: `Pas synchronisé depuis ${formaterIlYa(s.derniereSyncReussie).replace("il y a ", "")}`, couleur: defaultTokens.colors.warning };
  if ((s.enAttente ?? 0) > 0) return { texte: `${s.enAttente} en cours d'envoi`, couleur: defaultTokens.colors.textSoft };
  return { texte: "À jour", couleur: defaultTokens.colors.success };
}

export function BlocSanteSynchronisation() {
  const [sante, setSante] = useState<Sante | undefined>(undefined);
  const [chargement, setChargement] = useState(false);

  async function charger() {
    setChargement(true);
    try {
      setSante(await window.maxiEquip.syncSante());
    } finally {
      setChargement(false);
    }
  }

  useEffect(() => {
    void charger();
  }, []);

  if (sante === undefined || sante === null) return null;
  const resume = resumeSante(sante);
  const ligne = { fontSize: 12.5, color: defaultTokens.colors.textSoft, lineHeight: 1.6 };

  return (
    <Card style={{ marginTop: 16 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
        <Activity size={16} color={defaultTokens.colors.accent} />
        <h2 style={{ fontFamily: defaultTokens.typography.display, fontSize: 15, margin: 0, flex: 1 }}>Santé de la synchronisation</h2>
        <span style={{ fontSize: 12.5, fontWeight: 700, color: resume.couleur }}>{resume.texte}</span>
        <Button variant="ghost" onClick={() => void charger()} loading={chargement} title="Actualiser">
          <RefreshCw size={14} />
        </Button>
      </div>
      <div style={ligne}>
        Dernière synchronisation réussie : <strong>{formaterIlYa(sante.derniereSyncReussie)}</strong> · Version {sante.version}
      </div>
      <div style={ligne}>
        Envois en cours : <strong>{sante.enAttente}</strong> · Envois en échec : <strong style={{ color: sante.enErreur > 0 ? defaultTokens.colors.danger : undefined }}>{sante.enErreur}</strong> ·
        Reçus non enregistrés : <strong style={{ color: sante.refusees > 0 ? defaultTokens.colors.danger : undefined }}>{sante.refusees}</strong>
      </div>
      {(sante.erreursEnvoi.length > 0 || sante.refuseesDetail.length > 0) && (
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5, marginTop: 10 }}>
          <tbody>
            {sante.erreursEnvoi.map((e, i) => (
              <tr key={`e${i}`} style={{ borderTop: `1px solid ${defaultTokens.colors.borderSoft}` }}>
                <td style={{ padding: "6px 8px", color: defaultTokens.colors.danger, whiteSpace: "nowrap" }}>Non envoyé</td>
                <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>
                  {e.type} <strong>{e.quoi}</strong>
                </td>
                <td style={{ padding: "6px 8px", color: defaultTokens.colors.textSoft }}>
                  {e.erreur} ({e.tentatives} tentative{e.tentatives > 1 ? "s" : ""})
                </td>
              </tr>
            ))}
            {sante.refuseesDetail.map((r, i) => (
              <tr key={`r${i}`} style={{ borderTop: `1px solid ${defaultTokens.colors.borderSoft}` }}>
                <td style={{ padding: "6px 8px", color: defaultTokens.colors.danger, whiteSpace: "nowrap" }}>Reçu, non enregistré</td>
                <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>
                  {r.type} <strong>{r.quoi}</strong>
                </td>
                <td style={{ padding: "6px 8px", color: defaultTokens.colors.textSoft }}>{r.raison}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}
