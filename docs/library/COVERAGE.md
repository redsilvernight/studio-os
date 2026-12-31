# Couverture des fonctionnalités par le catalogue

Quelle définition du catalogue `platform` explique chaque fonctionnalité utile à une équipe et à ses agents.
Les outils du profil `admin` restent appelables, mais n'apparaissent pas dans la liste du profil `session`, celui par défaut (`services/mcp/src/studio_mcp/tool_profiles.py`).

| Fonctionnalité | Outils ou commandes | Définition | Profil MCP |
|---|---|---|---|
| Contexte en lecture seule | `studio_prepare_context`, `studio_get_*` | skill `studio-context` | session |
| Identité, prise de tâche | `studio_resolve_agent_identity`, `studio_start_work` | skill `studio-task` | session |
| Activité de l'équipe | `studio_get_teammate_activity` | skills `studio-task`, `studio-context` | session |
| Réservation de fichiers ou dossiers | `studio_claim_resources`, `studio_release_resource`, `studio_get_resource_claims` | skills `studio-task`, `studio-context` | session |
| Synchronisation, signaux | `studio_sync`, `studio_coordinate` | skill `studio-task` | session |
| Création, modification, lien de tâches | `studio_create_task`, `studio_update_task`, `studio_link_tasks` | skill `studio-task` | session |
| Tâche complète et transmissible (`missing_launch_fields`) | `studio_create_task`, `studio_update_task`, `studio_propose_roadmap` | skills `studio-task`, `roadmap-builder`, `new-project` | session, admin pour la roadmap |
| Clôture, preuve, passage de relais | `studio_handoff` | skill `studio-handoff` | session |
| Relecture humaine | `ai_work_status="review_requested"`, `studio_get_ai_work` | skill `studio-handoff` | session |
| File de revue du studio | `studio_get_review_queue` | skill `studio-context` | admin |
| Review de code avant fusion | agent `reviewer`, `gh` | rule `git-flow`, skill `review-pr` | sans outil |
| Décisions | `studio_add_decision`, `studio_accept_decision`, `studio_refuse_decision`, `studio_supersede_decision` | skill `studio-decision` | session |
| Décision fondatrice | écran Décisions du dashboard (proposer, valider), `studio_get_decisions` (lire) | skills `studio-decision`, `studio-context` | session (lecture) |
| Savoir durable | `studio_vault_search`, `studio_vault_read`, `studio_vault_write` | skill `studio-vault`, rule `memory` | session |
| Avancement d'une roadmap | `studio_get_roadmap`, `studio_update_roadmap_step`, `studio_transition_roadmap` | skills `phase`, `next` | admin |
| Création d'une roadmap | `studio_propose_roadmap`, `studio_*_roadmap_hydration` | skill `roadmap-builder` | admin |
| Création d'un projet | `studio_*_project_initialization` | skill `new-project` | admin |
| Transferts | `studio_*_transfer*` | skill `studio-transfer` | admin |
| Historique, builds | `studio_get_timeline`, `studio_get_builds` | skills `studio-context`, `release` | admin |
| Bibliothèque : lire | `studio_discover_definitions`, `studio_resolve_agent` | skill `studio-library` | session |
| Bibliothèque : publier | `studio_publish_definition`, `studio_preview_dependency_updates`, `studio_preview_work_profile_pack` | skill `studio-library` | admin |
| Runtimes, lancements | `studio_register_runtime`, `studio_configure_runtime`, `studio_list_task_launches`, `studio_pull_pending_launches` | skill `studio-execution` | admin |
| Priorités, blocages, découpage, usage | lecture des tâches et de l'activité | skill `studio-analyse` | session |
| Analyse demandée au producteur du studio | `studio_request_producer_job` | skill `studio-analyse` | admin |
| Poste : client, skills, hooks, projections | `studio-client`, `studio-client-daemon` | skill `workstation-setup`, hooks | sans outil |

## Sans définition, volontairement
- `studio_emit_event`, `studio_register_agent`, `studio_supersede_agent_identity`, `studio_resolve_workspace`, `studio_discover_capabilities`, `studio_get_sessions` : tuyauterie, utilisée par le client, les hooks ou un administrateur.
- `studio_log_ai_work` : `studio_handoff` journalise déjà le travail.
- `studio_get_project_state` : `studio_prepare_context` le remplace dans le cas courant.
- `studio_memory_*`, `studio_graph_query` : outils locaux, propres au poste.
- Comptes, facturation, invitations, confidentialité, machines : écrans du dashboard, réservés aux personnes.
