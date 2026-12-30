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
   - `completion` si la tâche est `completed` : voir plus bas ;
   - `coordination_text` (≤ 280 caractères) si quelqu'un doit reprendre : il va à la prochaine session de **cette** tâche. Prévenir une autre tâche : `studio_coordinate` avant le handoff ;
   - `idempotency_key`.
3. `completed` seulement avec preuve :
   - code : fusionné dans la branche cible et validé ;
   - audit ou diagnostic : livrable vérifié, constats compris ;
   - opération : effet constaté.
   Sinon `blocked` (dépendance et condition de reprise) ou `in_progress` ; abandon : `abandoned` avec le motif dans `summary`.
4. Distinguer implémenté, testé, intégré, déployé. Un contrôle obligatoire échoué ou non lancé interdit `completed`.

## Preuve de clôture (`completion`)
Exige `agent_id` et `summary`. Exemple pour du code fusionné :
```json
{"format": "studio.completion/v2", "kind": "code",
 "artifacts": ["<PR ou fichier>"],
 "checks": [{"name": "tests", "kind": "command", "purpose": "validation",
             "status": "passed", "exit_code": 0, "reference": "<commande>"}],
 "versioned": true, "revision": "<commit>",
 "integration_required": true, "integrated": true, "target_branch": "<branche>",
 "decisions": {"outcome": "none", "reason": "<motif>"}}
```
Autres `kind` : `audit`, `diagnostic`, `operation` (avec `effect_verified`). Décision prise : `outcome` `new` ou `existing`, avec `decision_ids`. `completion_incomplete` : la réponse liste ce qui manque dans `issues` ; le faire, ou clore en `in_progress`. Ne jamais retirer `completion` pour passer.

## Relecture humaine
Demandée par le projet ou la personne : `ai_work_status="review_requested"` dans le handoff, tâche laissée `in_progress`.
- `agent_id` et `summary` sont obligatoires ici : sans eux, `ai_work_status` est ignoré sans erreur et rien n'entre dans la file de revue. Vérifier que `ai_work_id` est rendu.
- Le handoff libère la tâche et ses réservations : n'importe qui peut la prendre. L'écrire dans `coordination_text` (« en relecture humaine, ne pas reprendre avant réponse »).
- Seul un responsable du studio approuve. Réponse à lire au retour : `studio_get_ai_work(task_id)`. `changes_requested` : le motif n'y figure pas, le demander au responsable, puis reprendre la tâche.

Après le handoff, ne plus appeler `studio_sync` avec cette session. Réponse perdue ou contenu restant : `studio_sync(agent_id, task_id)` depuis `handoff_cursor_seq`.
