---
kind: skill
stable_key: new-project
scope: studio
description: "De l'idée au dépôt suivi : alignement, roadmap validée, initialisation, validation, RELEASE et Git. Déclencheurs : /new-project, nouveau jeu, site ou outil."
---

# Nouveau projet

Amener un projet neuf (jeu, web, service, outil) de l'idée à un dépôt suivi. Action externe = accord explicite (rule `core`). Appels : skill `studio-task`. Branches : rule `git-flow`.

Prérequis : Studio OS connecté, rôle écrivain, projet pas encore suivi, profil MCP `admin` (`X-Studio-Tool-Profile: admin` ou `STUDIO_MCP_TOOL_PROFILE=admin`).

## 1. Alignement
Une seule salve de questions courtes : but, cible, stack, canal de release, contraintes, hors périmètre, documents de référence. Rien créer avant les réponses.

## 2. Brouillon de roadmap
Skill `roadmap-builder` : document `studio.roadmap/v1` montré dans le chat, sans appel d'outil (pas encore de `project_id`). Chaque étape porte au moins une tâche planifiée, tous champs remplis ; ce qui manque se demande ici. Valider avec l'utilisateur.

## 3. Initialisation
1. `studio_preview_project_initialization(plan)` : `project` (`slug`, `name`), ressources et liaisons connues ; pas de `tasks` (champs exigés absents de ce plan) ni de `roadmap` (point 4). Présenter créé, réutilisé, sauté.
2. Accord, puis `studio_apply_project_initialization(plan, idempotency_key)` → `project_id`.

## 4. Proposition et tâches
1. `studio_propose_roadmap(project_id, document, summary, submit=true, idempotency_key)`. Approbation et activation humaines.
2. La validation (approbation ou activation) crée les tâches des étapes. Rattrapage seulement, si une étape a des tâches planifiées mais `linked_task_ids` vide : `studio_preview_roadmap_hydration`, accord, `studio_apply_roadmap_hydration(roadmap_id, expected_version, idempotency_key)`.
3. Contrôler que toutes les tâches sont prêtes (`missing_launch_fields` vide, skill `roadmap-builder`).

## 5. RELEASE et décisions
1. `RELEASE.md` à la racine : cible, canal, checks, repli (modèle du skill `release`).
2. `studio_add_decision(title, body, project_id, idempotency_key)` référençant `RELEASE.md`.
3. Choix d'alignement qui contraignent tout le projet (stack, cible, contrainte non négociable) : une décision chacun ; suggérer les fondatrices, qu'un humain valide (skill `studio-decision`).

## 6. Dépôt
1. `git init -b master`, `.gitignore`, `README.md`, premier commit ; `dev` depuis `master`.
2. Lier le dépôt (sans quoi la session démarre « projet non lié », sans `studio_start_work` ni vault) : le `project_id` figure dans `AGENTS.md` (ligne `Projet Studio OS : <id>`). Si `studio-client workspaces auto-link-consent status` répond `none`, demander l'accord dans le chat puis `studio-client workspaces auto-link-consent grant --yes` (consentement unique du poste). Lier : `studio-client workspaces auto-link --path <dépôt>` ; les sessions suivantes le font seules via `session-start`. Commande CLI uniquement, jamais via un outil MCP. Vérifier le suivi réel : `studio-client workspaces check --path <dépôt>` rend `followed` (code 0), Studi'OS Desktop ouvert. `daemon_stopped` : faire ouvrir l'application. `not_observed` : réessayer après une minute. `other_origin` : relancer `auto-link`, qui reprend le lien à l'adresse de l'application ; s'il rend `config_mismatch`, montrer la nouvelle adresse à l'utilisateur et, sur son accord, refaire `auto-link-consent grant --yes`. Tout autre statut : le dépôt n'est pas suivi, le dire et corriger avant de continuer. Un `project_id` annoncé par `session-start` prouve le lien, pas le suivi.
3. Remote et premier push uniquement sur accord explicite.

À éviter : proposer avant accord, projet hors suivi, remote ou push sans confirmation.
