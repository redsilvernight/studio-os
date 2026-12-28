---
kind: skill
stable_key: studio-handoff
scope: studio
description: "Clore un travail suivi avec des preuves, ou le laisser reprenable. À charger avant studio_handoff : fin de tâche, blocage, interruption."
---

# Studio Handoff — clôture

1. Traiter et acquitter les signaux déjà reçus : le handoff ferme la session.
2. Un seul `studio_handoff` :
   - `project_id`, `session_id` (obligatoires) ; `agent_id`, sans lequel `summary` n'est pas journalisé ;
   - `task_status`, avec alors `expected_version` (version de la tâche) ;
   - `summary` en `DONE / STATE / CHANGED / TESTS / NEXT / BLOCKERS` ;
   - `changed_files`, `tests_run` : commandes réellement lancées et résultat ;
   - `coordination_text` (≤ 280 caractères) si quelqu'un doit reprendre ;
   - `idempotency_key`.
3. `completed` seulement avec preuve :
   - code : fusionné dans la branche cible et validé ;
   - audit ou diagnostic : livrable vérifié, constats compris ;
   - opération : effet constaté.
   Sinon `blocked` (dépendance et condition de reprise) ou `in_progress` ; abandon : `abandoned` avec le motif.
4. Distinguer implémenté, testé, intégré, déployé. Un contrôle obligatoire échoué ou non lancé interdit `completed`.

Après le handoff, ne plus appeler `studio_sync` avec cette session. Réponse perdue ou contenu restant : `studio_sync(agent_id, task_id)` depuis `handoff_cursor_seq`.
