---
kind: skill
stable_key: studio-context
scope: studio
description: "Lire le contexte d'un projet Studio OS sans rien écrire. À charger pour un audit, une question sur l'état ou l'activité, une reprise sans historique ou un rafraîchissement."
---

# Studio Context — lecture seule

Aucune session, claim, sync, handoff ni écriture.

1. `studio_prepare_context(project_id, objective, task_id?, files?)`.
2. Lire `why`, `matched_terms`, `additional_available`, `omitted_for_budget`, `truncated`. Affiner la demande avant d'augmenter le budget. Une correspondance de mots est une piste, pas une obligation.
3. Rafraîchir : passer `known_ids` (ID → `content_hash`) seulement pour les textes encore en mémoire ; après perte d'historique, ne rien passer.
4. Besoin précis en plus, un appel ciblé :
   - tâche : `studio_get_task`, `studio_get_active_tasks` ;
   - travail et handoffs passés : `studio_get_ai_work` ;
   - activité : `studio_get_timeline`, `studio_get_recent_changes`, `studio_get_teammate_activity` ;
   - décisions : `studio_get_decisions` ; savoir durable : skill `studio-vault` ;
   - builds : `studio_get_builds` ; revues en attente : `studio_get_review_queue`.

Jamais de chargement intégral du catalogue, des décisions ou des roadmaps.
