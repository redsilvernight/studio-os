---
kind: skill
stable_key: studio-vault
scope: studio
description: "Chercher, lire et écrire le savoir durable d'un projet ou du studio (pièges, recettes, conventions). À charger avant de toucher une zone inconnue ou après avoir appris un fait durable."
---

# Studio Vault

Où va un fait : rule `memory`.

## Lire
`studio_vault_search(project_id, path=[fichiers visés])` ou `task_id`, `q` en complément ; puis `studio_vault_read` sur les seules notes utiles.

## Écrire
1. Chercher d'abord. Note existante : réécrire avec `note_id` + `expected_version`.
2. Sinon `studio_vault_write(scope, project_id, slug, title, summary, body, note_type, anchors, idempotency_key)` :
   - `scope` : `project` ou `studio` (commun à tous les projets) ;
   - `note_type` : `lesson`, `procedure`, `convention`, `reference`, `rule` ou `note` ;
   - `anchors` : `path:<chemin relatif>` (dossier terminé par `/`), `task:<uuid>` ;
   - `slug` en minuscules `zone/sujet` ; une note par fait.

Une note naît `proposed` : la valider, la remplacer ou l'archiver reste une action humaine. Jamais de secret, d'état de tâche ni de copie d'une décision ou de la documentation.
