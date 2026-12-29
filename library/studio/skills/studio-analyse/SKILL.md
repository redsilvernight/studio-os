---
kind: skill
stable_key: studio-analyse
scope: studio
description: "Analyser les priorités, les blocages, le parallélisme ou le découpage d'un projet, et situer la consommation. À charger quand on demande quoi faire ensuite, ce qui bloque ou comment découper une tâche."
---

# Studio Analyse

## Analyses de projet
`studio_request_producer_job(project_id, kind, task_id?, idempotency_key)`, rôle écrivain et profil MCP `admin` (`X-Studio-Tool-Profile: admin` ou `STUDIO_MCP_TOOL_PROFILE=admin`) requis.

| `kind` | Question |
|---|---|
| `priority_analysis` | que faire en premier |
| `blocker_detection` | ce qui bloque |
| `parallelization` | ce qui peut avancer en même temps |
| `decomposition` | découper une tâche (`task_id` obligatoire) |

- L'analyse ne modifie ni tâches ni claims. Un découpage est une proposition : créer les tâches retenues après accord (skill `studio-task`).
- L'appel enregistre un travail d'analyse : ne pas l'utiliser pendant une demande en lecture seule.

## Consommation et budgets
Les mesures d'utilisation se consultent dans le dashboard, les budgets par l'API (`/api/v1/projects/{project_id}/budget`) ; aucun outil MCP ne les expose. Ne jamais estimer un chiffre à leur place.
