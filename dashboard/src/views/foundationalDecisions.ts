/**
 * Décisions fondatrices : celles que Studio OS rappelle à chaque agent au
 * début de chaque tâche. Rendu de l'onglet « Fondatrices » de l'écran
 * Décisions, règles d'affichage des actions et appels API.
 *
 * Le serveur reste seul juge des droits et du plafond ; ici on masque
 * seulement ce que la session ne peut pas faire. Le câblage (modales,
 * rafraîchissement) vit dans `decisionsV2.ts`.
 */
import { ApiError, parseErrorBody, type StudioClient } from "../api";
import { projectLabel } from "../actorNames";
import { dsBadge, dsErrorState, dsProgress, dsSectionHeader, dsTechDetails } from "../ds/ds";
import type { components } from "../openapi-schema";
import { esc, fmtTimeShort } from "../ui";

type Decision = components["schemas"]["Decision"];

/** Plafond de décisions fondatrices validées par portée (miroir du serveur). */
export const FOUNDATIONAL_LIMIT = 10;

/** Décisions du studio, ouvertes sur leur historique et non sur « À traiter ». */
export const DECISIONS_HISTORY_HREF = "#/a-valider?onglet=historique";

export interface FoundationalRights {
  /** Membre qui peut écrire. */
  canPropose: boolean;
  /** Propriétaire ou administrateur, connecté avec son compte. */
  canValidate: boolean;
}

export type FoundationalAction = "propose" | "validate" | "withdraw";

/**
 * Fondatrices proposées et validées : celles du projet et du studio, ou toutes
 * celles que la session peut lire hors d'un projet. Un serveur qui ignore le
 * filtre renvoie aussi des décisions ordinaires : mieux vaut une erreur qu'une
 * liste et un compteur faux.
 */
export async function fetchFoundational(client: StudioClient, projectId?: string): Promise<Decision[]> {
  const result = await client.GET("/api/v1/decisions", {
    params: { query: { foundational: true, ...(projectId === undefined ? {} : { project_id: projectId }) } },
  });
  if (!result.response.ok || result.data === undefined) throw new ApiError(parseErrorBody(result.response.status, result.error));
  if (result.data.some((decision) => !decision.foundational_status)) {
    throw new Error("Ce serveur ne sait pas encore lister les décisions fondatrices. Il doit être mis à jour.");
  }
  return result.data;
}

export async function changeFoundational(
  client: StudioClient,
  action: FoundationalAction,
  decisionId: string,
  summary: string,
): Promise<void> {
  const params = { path: { decision_id: decisionId } };
  const result = action === "withdraw"
    ? await client.POST("/api/v1/decisions/{decision_id}/foundational/withdraw", { params })
    : action === "validate"
      ? await client.POST("/api/v1/decisions/{decision_id}/foundational/validate", { params, body: { summary } })
      : await client.POST("/api/v1/decisions/{decision_id}/foundational/propose", { params, body: { summary } });
  if (!result.response.ok) throw new ApiError(parseErrorBody(result.response.status, result.error));
}

/** Pastille de niveau, à côté du statut de la décision. */
export function foundationalBadgeHtml(decision: Decision): string {
  if (decision.foundational_status === "validated") return dsBadge("Fondatrice", "success");
  if (decision.foundational_status === "proposed") return dsBadge("Fondatrice proposée", "info");
  return "";
}

/** Même mot sur le bouton, le titre et la confirmation. */
function validateLabel(level: Decision["foundational_status"]): string {
  return level === "proposed" ? "Valider comme fondatrice" : "Rendre fondatrice";
}

/** Actions possibles pour cette session ; une action interdite n'est pas affichée. */
export function foundationalActionsHtml(decision: Decision, rights: FoundationalRights): string {
  const level = decision.foundational_status ?? null;
  const buttons: Array<{ action: FoundationalAction; label: string }> = [];
  if (level === "validated") {
    if (rights.canValidate) {
      buttons.push({ action: "validate", label: "Modifier le résumé" }, { action: "withdraw", label: "Retirer des fondatrices" });
    }
  } else if (decision.status === "accepted" && rights.canValidate) {
    buttons.push({ action: "validate", label: validateLabel(level) });
    if (level === "proposed") buttons.push({ action: "withdraw", label: "Retirer la proposition" });
  } else if (decision.status === "accepted" || decision.status === "proposed") {
    if (rights.canPropose) {
      buttons.push({ action: "propose", label: level === "proposed" ? "Modifier la proposition" : "Proposer comme fondatrice" });
    }
    if (level === "proposed" && rights.canValidate) buttons.push({ action: "withdraw", label: "Retirer la proposition" });
  }
  if (buttons.length === 0) return "";
  return `<div class="foundational-actions" role="group" aria-label="Décision fondatrice">` +
    buttons
      .map((button) => `<button class="ds-btn ds-btn--sm" type="button" data-foundational="${button.action}" data-foundational-id="${esc(decision.id)}" aria-label="${esc(button.label)} : ${esc(decision.title)}">${esc(button.label)}</button>`)
      .join("") +
    `</div>`;
}

export interface FoundationalDialog {
  title: string;
  effect: string;
  confirmLabel: string;
  done: string;
  /** Absent pour un retrait : aucun résumé à saisir. */
  summary?: string;
}

/** Textes de la modale : ce que l'action change réellement, sans jargon. */
export function foundationalDialog(action: FoundationalAction, decision: Decision): FoundationalDialog {
  const summary = decision.foundational_summary ?? "";
  const validated = decision.foundational_status === "validated";
  const audience = decision.project_id ? "aux agents de ce projet" : "aux agents de tous les projets du studio";
  if (action === "withdraw") {
    return validated
      ? {
          title: "Retirer des fondatrices",
          effect: `« ${decision.title} » ne sera plus rappelée au début de chaque tâche. La décision reste dans l'historique.`,
          confirmLabel: "Confirmer le retrait",
          done: "Décision retirée des fondatrices.",
        }
      : {
          title: "Retirer la proposition",
          effect: `« ${decision.title} » ne sera plus proposée comme fondatrice. La décision reste dans l'historique.`,
          confirmLabel: "Confirmer le retrait",
          done: "Proposition retirée.",
        };
  }
  if (action === "propose") {
    return {
      title: decision.foundational_status === "proposed" ? "Modifier la proposition" : "Proposer comme fondatrice",
      effect: `Un propriétaire ou un administrateur du studio devra la valider. Ensuite, le résumé de « ${decision.title} » sera rappelé ${audience} au début de chaque tâche.`,
      confirmLabel: "Envoyer la proposition",
      done: "Décision proposée comme fondatrice.",
      summary,
    };
  }
  return {
    title: validated ? "Modifier le résumé" : validateLabel(decision.foundational_status),
    effect: `Le résumé de « ${decision.title} » sera rappelé ${audience} au début de chaque tâche.`,
    confirmLabel: validated ? "Enregistrer le résumé" : validateLabel(decision.foundational_status),
    done: validated ? "Résumé mis à jour." : "Décision validée comme fondatrice.",
    summary,
  };
}

/** Phrase à ajouter avant un refus ou un remplacement : le niveau est perdu. */
export function foundationalLossNotice(decision: Decision | undefined): string {
  if (decision?.foundational_status === "validated") {
    return "Cette décision est fondatrice : elle perdra ce niveau et ne sera plus rappelée aux agents. La décision qui la remplace ne deviendra pas fondatrice toute seule.";
  }
  if (decision?.foundational_status === "proposed") {
    return "Sa proposition comme décision fondatrice sera annulée.";
  }
  return "";
}

function foundationalCardHtml(decision: Decision, rights: FoundationalRights): string {
  const validated = decision.foundational_status === "validated";
  const meta = validated
    ? `Validée le ${fmtTimeShort(decision.foundational_validated_at)}`
    : decision.status === "accepted"
      ? "En attente de validation"
      : "Décision à accepter d'abord";
  return `<li class="ds-list-item decision-item foundational-item" data-id="${esc(decision.id)}"><div class="grow">` +
    `<div class="decision-item-title-row"><h3 class="decision-item-title">${esc(decision.title)}</h3>${foundationalBadgeHtml(decision)}</div>` +
    `<p class="decision-item-meta"><span class="decision-item-id">${esc(decision.readable_id)}</span><span class="meta-sep" aria-hidden="true">·</span><span>${meta}</span></p>` +
    `<p class="foundational-summary">${esc(decision.foundational_summary)}</p>` +
    foundationalActionsHtml(decision, rights) +
    `<details class="foundational-body"><summary>Lire la décision complète</summary><div class="decision-item-body">${esc(decision.body)}</div></details>` +
    dsTechDetails([
      { label: "Identifiant", value: decision.id, mono: true },
      ...(decision.foundational_validated_by ? [{ label: "Validée par", value: decision.foundational_validated_by, mono: true }] : []),
    ]) +
    `</div></li>`;
}

function foundationalScopeHtml(scope: string | null, decisions: readonly Decision[], rights: FoundationalRights, projectId: string | undefined): string {
  const items = decisions.filter((decision) => (decision.project_id ?? null) === scope);
  const validated = items.filter((decision) => decision.foundational_status === "validated");
  const pending = items.filter((decision) => decision.foundational_status !== "validated");
  const title = scope === null ? "Tout le studio" : projectId === undefined ? projectLabel(scope) : "Ce projet";
  // Dans un projet, l'historique ne montre pas les décisions du studio.
  const seeAll = scope === null && projectId !== undefined ? { label: "Voir les décisions du studio", href: DECISIONS_HISTORY_HREF } : undefined;
  return `<section class="foundational-scope" aria-label="${esc(title)}">` +
    dsSectionHeader(title, seeAll) +
    dsProgress(validated.length, FOUNDATIONAL_LIMIT, `${validated.length} sur ${FOUNDATIONAL_LIMIT} décisions validées`, `Décisions fondatrices : ${title}`) +
    (validated.length >= FOUNDATIONAL_LIMIT
      ? `<p class="ds-list-sub">La limite est atteinte : retirez une décision fondatrice avant d'en valider une autre.</p>`
      : "") +
    (items.length === 0
      ? `<p class="ds-list-sub">Aucune décision fondatrice pour le moment.</p>`
      : `<ul class="ds-list decisions-list" role="list">${[...validated, ...pending].map((decision) => foundationalCardHtml(decision, rights)).join("")}</ul>`) +
    `</section>`;
}

/**
 * Onglet « Fondatrices ». Le studio d'abord, puis le projet ouvert ; hors
 * d'un projet, seulement les projets qui en ont. `decisions` : le résultat de
 * `fetchFoundational`, sans décision ordinaire.
 */
export function foundationalPanelHtml(decisions: readonly Decision[], rights: FoundationalRights, projectId?: string, error?: string): string {
  const open = `<section class="decisions-section foundational" aria-label="Décisions fondatrices">`;
  if (error !== undefined) {
    return `${open}${dsErrorState("Décisions fondatrices indisponibles", error)}</section>`;
  }
  const projects = projectId !== undefined
    ? [projectId]
    : [...new Set(decisions.flatMap((decision) => (decision.project_id ? [decision.project_id] : [])))]
        .sort((a, b) => projectLabel(a).localeCompare(projectLabel(b), "fr"));
  return open +
    `<div class="foundational-intro"><p>Une décision fondatrice est rappelée à chaque agent au début de chaque tâche.</p>` +
    (rights.canPropose
      ? `<button class="ds-btn" type="button" data-foundational-pick>Choisir une décision dans l'historique</button>`
      : "") +
    `</div>` +
    [null, ...projects].map((scope) => foundationalScopeHtml(scope, decisions, rights, projectId)).join("") +
    `</section>`;
}
