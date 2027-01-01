# Amélioration continue — référence du 2 au 31 décembre 2026 (P00-baseline)

Référence avant changement de la roadmap « Amélioration continue ». Un seul poste volontaire, Claude Code seulement, 30 jours UTC complets. Aucun texte de conversation, chemin ni identifiant de session ici.

**Verdict : les tokens du registre suffisent pour comparer les tâches entre elles. Ses coûts en USD sont surestimés, et il ne dit ni le coût total ni sa cause.** Il manque les sous-agents, les sessions hors projet suivi, la qualité et le type des tâches.

Statuts : **M** mesuré, **E** estimé, **I** inconnu.

## Reproduire

```
uv run python -m scripts.improvement_baseline --since 2026-12-02 --until 2027-01-01
```

Lecture seule ; `--offline` évite le registre. Jeton machine lu dans le coffre du système par `studio_client.tokens`. Deux passages consécutifs ont donné une sortie identique (même SHA-256). Les chiffres changeraient si Claude Code purgeait ses anciens transcripts ou si le registre recevait une entrée ou une correction tardive.

Le script filtre sur la date de chaque message. La date des fichiers ne convient pas : une migration l'a changée en masse le 23/12/2026. C'est l'erreur des premiers chiffres cités dans le contexte de la roadmap (286 sessions, 270 000 tokens par appel) : ils couvraient septembre à décembre. Les valeurs ci-dessous les remplacent.

## Couverture du registre de production

| Mesure | Valeur | Statut |
|---|---|---|
| Sessions principales locales | 64 | M |
| Présentes dans le registre | 39 (87,5 % des tokens principaux) | M |
| Absentes | 25 | M |
| Coût des absentes | 85,99 USD | E |
| Présentes sans aucune tâche liée | 13 | M |
| Absentes alors qu'une tâche était déclarée | 0 | M |
| Tokens enregistrés / locaux, sessions présentes | 97,7 % ; par session, de 0,5 à 9,45 fois | M |
| Sessions présentes à moins de 5 % d'écart | 31 sur 39 | M |
| Coût enregistré, grille `public-usd-2026-11b` | 641,16 USD | E |
| Mêmes tokens au tarif public | 464,99 USD, dont 70,39 sans tâche | E |
| Coût local au tarif public, sous-agents compris | 745,97 USD | E |

Causes des écarts :

1. **Prix faux pour Opus 5.6.** La grille embarquée n'a pas de ligne 5.6 : le préfixe `claude-opus-5` s'applique (entrée 5, sortie 25, cache lu 0,50) au lieu de 4, 20 et 0,20. Elle ignore aussi le tarif du cache d'une heure. Effet net : coût enregistré surestimé de 38 % (E).
2. **Sous-agents jamais lus.** `ClaudeCodeLocalReader` parcourt `*/*.jsonl` ; leurs transcripts sont dans `<session>/subagents/`. 132 sous-agents (M), 176,47 USD (E), 23,7 % du coût (E).
3. **Sessions absentes.** Aucune n'avait déclaré de tâche (M). Leur dossier ne correspond sans doute pas à un workspace suivi, ce que DEC-0251 prévoit (hypothèse : la liste des workspaces n'a pas été comparée).
4. **Session dupliquée comptée deux fois.** 15 réponses recopiées sur la période (M). C'est le cas du rapport 9,45 : vérification ponctuelle, 10 réponses enregistrées pour 1 propre à la session (M).
5. **Rattachement tardif.** C'est le cas du rapport 0,5 (M). Hypothèse non prouvée : ce qui est lu avant que le dossier soit suivi est perdu, car la position de lecture avance quand même.

## Coût

Équivalent API en USD, [tarifs publics](https://platform.claude.com/docs/en/about-claude/pricing) lus le 01/01/2027. Ce n'est pas une dépense réelle : le poste utilise un abonnement.

| Mesure | Valeur | Statut |
|---|---|---|
| Sessions principales | 569,50 USD | E |
| — écriture du cache | 233,11 (41 %) | E |
| — relecture du cache | 226,53 (40 %) | E |
| — sortie | 109,81 (19 %) | E |
| Part d'Opus 5.6 dans le coût total | 544,52 (73 %) | E |
| Coût médian d'une session principale | 3,77 USD | E |
| Coût médian d'un sous-agent | 0,91 USD | E |
| Part des 10 % de sessions les plus chères | 38,3 % | E |
| Coût par tâche, hors sous-agents (99 tâches) | médiane 3,27 ; p90 9,13 ; max 18,66 | E |
| Tâches au-delà de 2 fois la médiane, tous types confondus | 16 | E |
| Coût de ces tâches au-delà du seuil | 65,38 USD | E |

Toutes les écritures de cache des sessions principales durent une heure (M) : elles coûtent 2 fois l'entrée. Le registre ne conserve pas cette durée ; le coût par tâche compte donc tout `tokens_in` à ce tarif. Le palier de prix long de Haiku 5.5 est ignoré (0,09 USD au total, E).

## Contexte et erreurs

| Mesure | Valeur | Statut |
|---|---|---|
| Contexte par appel principal | moyenne 226 548 ; médiane 216 839 tokens | M |
| Contexte au premier appel de la période | médiane 92 473 tokens | M |
| Appels d'outils / erreurs, sous-agents compris | 12 295 / 778 (6,3 %) | M |

Cause des erreurs, classée par motif de texte (E) : autre appel du lot sans verdict 185 ; commande en échec 177 ; autre 130 ; **appel modifié par un hook 128** ; introuvable 110 ; permission refusée 22 ; délai dépassé 15 ; paramètres invalides 6 ; fichier non lu 4 ; syntaxe shell 1. Les appels d'outils d'une session dupliquée peuvent compter deux fois.

## Métriques inconnues

- Cycles de review, corrections demandées et bugs après livraison par tâche.
- Type et taille des tâches : les 16 dépassements mélangent vraies anomalies et gros travaux.
- Interventions humaines et temps humain.
- Postes de l'associé et laptop ; Codex et OpenCode.

## Enveloppe de départ proposée

**35 USD d'équivalent API par période de 30 jours**, à accepter en P00-contrat. Tous les montants de cette section sont estimés (E).

- Une analyse complète ≈ 0,91 (un sous-agent médian) + 2 × 3,77 (une session médiane rejouée avant et après) = **8,45 USD**.
- 4 analyses ≈ 34 USD, soit 4,5 % du coût local. Le pilote demande trois suggestions examinées ; la quatrième couvre un abandon.
- Règle D4 : une analyse à 8,45 USD doit viser au moins 25,35 USD de gain sur 30 jours. Le surcoût total au-delà du seuil étant de 65,38 USD, **peu de causes isolées seront rentables** : il faudra regrouper les sessions par cause et rejouer des cas plus courts que la session médiane.

## Conséquences pour la suite

- P01-signaux : lire les sous-agents, éviter le double comptage des sessions dupliquées, distinguer la durée du cache et corriger la grille de prix (5.6, cache d'une heure).
- P01-types : indispensable avant toute alerte à 2 fois la médiane. Livré : [TASK_PROFILES.md](TASK_PROFILES.md).
- P01-detecteur : livré, seuils et rejeu dans [IMPROVEMENT_DETECTION.md](IMPROVEMENT_DETECTION.md).
- P02-compte : afficher la part du coût non couverte, jamais la compter comme zéro.
