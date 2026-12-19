# Baseline du contexte injecté — P02 (roadmap « Library isolée par studio et contexte fiable »)

> **Baseline figée.** État du serveur de production avant toute correction de P3, P4
> et P5. C'est la référence du gain mesuré en P06-rejeu-decision. Ne pas régénérer
> ce fichier : un nouveau rejeu écrit son propre rapport.

- Date du rejeu : 2026-12-19, serveur `https://studio.flosrent.fr/mcp`.
- Harnais : `scripts/context_harness_eval.py` (commit `e8971acd`, P02-harnais).
- Jeu : `tests/eval/context_scenarios.json` (20 scénarios, `limit=5`, `max_chars=3000`).
- Commande : `uv run python -m scripts.context_harness_eval --agent-id <uuid> --json docs/CONTEXT_BASELINE_P02.json` (code de sortie 0, aucune erreur de scénario).
- Métriques complètes (manquants, extras, budget par scénario) : [`CONTEXT_BASELINE_P02.json`](CONTEXT_BASELINE_P02.json).
- Précision = trouvés / renvoyés, rappel = trouvés / attendus, micro-moyennes ; les
  rules toujours injectées (`core`, `studio-protocol`) sont exclues.

## Global

| Mesure | Précision | Rappel | trouvés / renvoyés / attendus |
|---|---|---|---|
| **Global** | **37 %** | **10 %** | 10 / 27 / 99 |

## Par catégorie

| Catégorie | Précision | Rappel | trouvés / renvoyés / attendus |
|---|---|---|---|
| rules | – | 0 % | 0 / 0 / 25 |
| skills | – | 0 % | 0 / 0 / 13 |
| decisions | 11 % | 2 % | 1 / 9 / 42 |
| notes | – | 0 % | 0 / 0 / 4 |
| roadmap | 50 % | 100 % | 9 / 18 / 9 |
| candidates | – | 0 % | 0 / 0 / 6 |

## Par scénario

| Id | Mode | Précision | Rappel | trouvés / renvoyés / attendus |
|---|---|---|---|---|
| s01 | prepare_context | 100 % | 17 % | 1 / 1 / 6 |
| s02 | start_work_with_task | 50 % | 17 % | 1 / 2 / 6 |
| s03 | prepare_context | 100 % | 25 % | 1 / 1 / 4 |
| s04 | start_work_with_task | 50 % | 17 % | 1 / 2 / 6 |
| s05 | start_work_without_task | 100 % | 12 % | 1 / 1 / 8 |
| s06 | start_work_with_task | 50 % | 20 % | 1 / 2 / 5 |
| s07 | start_work_without_task | – | 0 % | 0 / 0 / 5 |
| s08 | start_work_with_task | 0 % | 0 % | 0 / 2 / 5 |
| s09 | prepare_context | 0 % | 0 % | 0 / 1 / 4 |
| s10 | start_work_with_task | 0 % | 0 % | 0 / 2 / 3 |
| s11 | start_work_with_task | 100 % | 12 % | 1 / 1 / 8 |
| s12 | prepare_context | 0 % | 0 % | 0 / 1 / 3 |
| s13 | start_work_with_task | 0 % | 0 % | 0 / 3 / 2 |
| s14 | prepare_context | 0 % | 0 % | 0 / 1 / 3 |
| s15 | start_work_with_task | 50 % | 20 % | 1 / 2 / 5 |
| s16 | start_work_without_task | 0 % | 0 % | 0 / 1 / 3 |
| s17 | prepare_context | 0 % | 0 % | 0 / 1 / 6 |
| s18 | start_work_without_task | 100 % | 17 % | 1 / 1 / 6 |
| s19 | start_work_with_task | 50 % | 14 % | 1 / 2 / 7 |
| s20 | start_work_without_task | – | 0 % | 0 / 0 / 4 |

« – » : rien de renvoyé, précision indéfinie. s18 à s20 : l'exclusion
`excluded_roadmap_refs` n'est pas rejouée sur le projet réel (la roadmap fictive
de leur fixture `roadmap_setup` est absente) ; le reste du scénario est mesuré.

## Constats

- **Budget.** Avec `max_chars=3000`, aucune rule, skill ni note propre au cas n'est
  renvoyée : cumul `omitted_for_budget` sur les 20 scénarios = 244 rules, 346 skills,
  304 décisions, 13 notes ; les candidates sont tronquées (`trimmed_for_budget`
  candidates = 25). Les attendus manquent par budget avant de manquer par sélection.
- **Roadmap.** La roadmap attendue est toujours présente (rappel 100 %), mais la
  roadmap active `7d61686d` est ajoutée en extra dans 9 scénarios qui en attendent
  une autre (s08 à s10, s12 à s17).
- **Décisions.** Une seule décision attendue sur 42 est renvoyée ; 8 des 9 décisions
  renvoyées sont hors sujet (ex. `DEC-0086` dans s02 et s19).
- `start_work_with_task` est rejoué par `studio_prepare_context` avec `task_id` :
  son budget n'est pas partagé avec l'enveloppe task/session/sync, borne optimiste.
