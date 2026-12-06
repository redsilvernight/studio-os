/**
 * R3 — premiers pas : quatre étapes visibles (Bienvenue, Créer votre studio,
 * Inviter, Prêt). La connexion et la vérification du poste restent des
 * étapes à part entière, proposées seulement quand le poste n'est pas prêt.
 * Projet, dossier, mémoire et outils IA sont proposés ensuite en contexte.
 */
import type { OnboardingStepId } from "./state";

export interface OnboardingStep {
  id: OnboardingStepId;
  /** Titre court pour la progression. */
  title: string;
  /** Question posée à l'utilisateur. */
  heading: string;
  /** Explication en une ou deux phrases. */
  intro: string;
  /** Étape visible de la progression (quatre au total) à laquelle celle-ci appartient. */
  group: string;
  /** Faux = l'utilisateur peut passer sans bloquer la fin du parcours. */
  required: boolean;
}

export const ONBOARDING_STEPS: readonly OnboardingStep[] = [
  {
    id: "bienvenue",
    group: "Bienvenue",
    title: "Bienvenue",
    heading: "Bienvenue dans Studi'OS",
    intro: "Studi'OS relie vos projets, vos connaissances et vos assistants IA. Cet assistant vous guide en quelques étapes.",
    required: true,
  },
  {
    id: "connexion",
    group: "Créer votre studio",
    title: "Connexion",
    heading: "Connecter Studi'OS",
    intro: "Indiquez où joindre votre serveur Studi'OS, puis connectez-vous. Sans serveur, l'application démarre quand même.",
    required: true,
  },
  {
    id: "verification",
    group: "Créer votre studio",
    title: "Vérification",
    heading: "Vérification locale",
    intro: "Studi'OS vérifie que l'assistant local répond et que cet appareil est reconnu.",
    required: true,
  },
  {
    id: "studio",
    group: "Créer votre studio",
    title: "Studio",
    heading: "Nommez votre studio",
    intro: "C'est l'espace commun de votre équipe. Vous en serez propriétaire.",
    required: true,
  },
  {
    id: "inviter",
    group: "Inviter",
    title: "Inviter",
    heading: "Qui travaille avec vous ?",
    intro: "Invitez vos collègues par e-mail. Vous pourrez le faire plus tard.",
    required: false,
  },
  {
    id: "final",
    group: "Prêt",
    title: "Prêt",
    heading: "Votre studio est prêt",
    intro: "Il vous reste, quand vous voudrez : créer un projet, choisir un dossier, connecter vos outils IA.",
    required: true,
  },
  {
    id: "termine",
    group: "Prêt",
    title: "Terminé",
    heading: "Configuration terminée",
    intro: "Vous pouvez relancer cet assistant à tout moment depuis les paramètres.",
    required: true,
  },
];

/** Quatre étapes visibles, dans l'ordre. */
export const STEP_GROUPS: readonly string[] = ["Bienvenue", "Créer votre studio", "Inviter", "Prêt"];

export const STEP_ORDER: readonly OnboardingStepId[] = ONBOARDING_STEPS.map((step) => step.id);

export function stepById(id: OnboardingStepId): OnboardingStep {
  const found = ONBOARDING_STEPS.find((step) => step.id === id);
  if (!found) throw new Error(`unknown onboarding step: ${id}`);
  return found;
}

function stepIndex(id: OnboardingStepId): number {
  return STEP_ORDER.indexOf(id);
}

export function nextStep(id: OnboardingStepId): OnboardingStepId | null {
  const at = stepIndex(id);
  return at < 0 || at + 1 >= STEP_ORDER.length ? null : (STEP_ORDER[at + 1] as OnboardingStepId);
}

export function previousStep(id: OnboardingStepId): OnboardingStepId | null {
  const at = stepIndex(id);
  return at <= 0 ? null : (STEP_ORDER[at - 1] as OnboardingStepId);
}
