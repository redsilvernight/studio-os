---
kind: skill
stable_key: studio-execution
scope: studio
description: "Choisir le runtime d'un agent et suivre les lancements de tâches sur une machine. À charger quand il faut savoir où et avec quel modèle une définition s'exécute, ou ce qu'est devenu un lancement."
---

# Studio Execution

Hors `studio_resolve_agent`, ces outils demandent le profil MCP `admin` (`X-Studio-Tool-Profile: admin` ou `STUDIO_MCP_TOOL_PROFILE=admin`).

## Runtimes et liaisons
- Voir le choix effectif : `studio_resolve_agent(stable_key, project_id?)` ; sans `project_id`, les choix de niveau projet sont ignorés. Un choix valable pour la seule session se passe à cet appel et n'est pas enregistré.
- Décrire une cible (accord explicite) : `studio_register_runtime(action="register"|"update"|"revoke", runtime_id?, machine_id?, harness_ref, provider_ref, model_ref, capabilities)`. `update` et `revoke` exigent `runtime_id` ; `update` exige `expected_version`.
- Lier une définition à une cible (accord explicite) : `studio_configure_runtime(action="set"|"clear", level, target_kind, target_stable_key, target, project_id?)`. `target_kind` : `agent_definition` ou `model_profile`. `project_id` obligatoire aux niveaux projet. Niveaux enregistrés : `user`, `project_override`, `project_default`, `studio_default`, selon le rôle.
- Pas de mise à jour d'une liaison existante (409 `already_bound`) : `clear`, puis `set`.
- Ne déclarer que des capacités vérifiées ou annoncées comme `declared`.

## Lancements (lecture seule côté agent)
- `studio_list_task_launches(project_id)`, `studio_get_task_launch(launch_id)`.
- `studio_pull_pending_launches` : lancements en attente pour sa propre machine ; l'appel ne change rien.
- États : `requested`, `accepted`, `preparing`, `running`, `succeeded`, `failed`, `cancelled`, `rejected`, `expired`.
- La preuve `protocol.status=handed_off`, renvoyée par `studio_list_task_launches` seulement, dit que l'agent a suivi le protocole et clos sa session, pas que la tâche est terminée.
- Aucun outil MCP ne demande de lancement : c'est une action humaine.

## Règles
`idempotency_key` sur chaque écriture rejouable. 409 : relire, puis recommencer avec la version actuelle.
