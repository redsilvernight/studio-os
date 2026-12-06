/**
 * Studio actif (R2-coque, fiche E1) — sélection persistée, changement sans
 * rechargement de la page (un événement `studio-change` est émis, le shell
 * repeint la vue courante).
 */
import { getActiveStudioId, getLastStudioId, setActiveStudioId, setLastStudioId } from "./studioContext";
import { SINGLE_STUDIO_FALLBACK, type Studio, type StudioRole } from "./studiosApi";

export const STUDIO_CHANGE_EVENT = "studio-change";
let studios: Studio[] = [];
let activeId: string | null = getLastStudioId();
const listeners = new Set<(active: Studio | null) => void>();
// Dès le premier appel d'un nouvel onglet, le dernier studio choisi est transmis.
if (getActiveStudioId() === null && activeId !== null) setActiveStudioId(activeId);

export function setStudios(next: Studio[]): void {
  studios = [...next];
  const wanted = getActiveStudioId() ?? activeId ?? getLastStudioId();
  activeId = studios.some((studio) => studio.id === wanted) ? wanted : (studios[0]?.id ?? null);
  // Le studio affiché est celui des requêtes ; le repli local n'existe pas côté serveur.
  const sent = activeId === SINGLE_STUDIO_FALLBACK.id ? null : activeId;
  setActiveStudioId(sent);
  if (sent !== null) setLastStudioId(sent);
}

export function getStudios(): Studio[] {
  return [...studios];
}

/** Rôle du studio actif ; le studio de repli local n'en donne aucun. */
export function activeStudioRole(): StudioRole | null {
  const studio = getActiveStudio();
  return studio === null || studio.id === SINGLE_STUDIO_FALLBACK.id ? null : studio.role;
}

export function getActiveStudio(): Studio | null {
  const id = getActiveStudioId() ?? activeId;
  return studios.find((studio) => studio.id === id) ?? studios[0] ?? null;
}

/** Change de studio sans recharger : persiste + notifie (le shell repeint). */
export function selectStudio(id: string): Studio | null {
  if (!studios.some((studio) => studio.id === id)) return null;
  activeId = id;
  setActiveStudioId(id);
  setLastStudioId(id);
  const active = getActiveStudio();
  for (const listener of [...listeners]) listener(active);
  window.dispatchEvent(new CustomEvent(STUDIO_CHANGE_EVENT, { detail: { id } }));
  return active;
}

export function subscribeStudios(listener: (active: Studio | null) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Déconnexion : la prochaine connexion redemandera le studio (fiche N1). */
export function forgetStudioChoice(): void {
  activeId = null;
  setActiveStudioId(null);
  setLastStudioId(null);
}

/** Remise à zéro pour les tests. */
export function resetStudioStoreForTests(): void {
  studios = [];
  activeId = null;
  listeners.clear();
  setActiveStudioId(null);
  setLastStudioId(null);
}
