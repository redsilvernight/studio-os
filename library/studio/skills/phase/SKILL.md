---
kind: skill
stable_key: phase
scope: studio
description: "Livrer une étape de roadmap : une tâche après l'autre, critères cochés avec preuve, handoff puis étape done. Déclencheurs : /phase, étape de roadmap."
---

# Phase — livrer une étape de roadmap

Étape à plusieurs tâches. Une tâche seule relève du skill `next`. Appels : skills `studio-task` et `studio-handoff` ; découpage : skill `delegate` ; Git : rule `git-flow` ; vérification : rule `core`. Les outils de roadmap demandent le profil MCP `admin` (`X-Studio-Tool-Profile: admin` ou `STUDIO_MCP_TOOL_PROFILE=admin`).

## 1. Choisir l'étape
1. `studio_get_roadmap(project_id)` : roadmap active, étape courante, étapes disponibles.
2. Prendre l'étape demandée, sinon la courante (ou la première disponible).
3. Chaque `depends_on` doit être `done` ou `skipped`, sinon s'arrêter.
4. Roadmap `proposed` ou `draft` : approbation et activation humaines, jamais seul.
5. Branche `roadmap/<nom>` depuis `dev` (la créer si absente).

## 2. Par tâche de l'étape
Dérouler le skill `next` (démarrer, découper, intégrer), puis :
1. Tâche fusionnée et nettoyée : cocher aussitôt les critères qu'elle tient, preuve citée par critère, sans `state_override` (voir « Écrire sur l'étape »), puis son `studio_handoff(completed, …)`.
2. Sinon : `studio_handoff(blocked|in_progress)` et laisser l'étape ouverte.

## Écrire sur l'étape
`studio_update_roadmap_step(roadmap_id, step_key, expected_version, criteria_checked, notes)` :
- Lire d'abord `version` (= `expected_version`), `criteria_checked` et `notes` de l'étape par `studio_get_roadmap(project_id)`, ou dans la réponse de sa dernière écriture. Étape absente ou `notes_truncated=true` : relire une fois avec `max_chars=20000`.
- `criteria_checked` et `notes` remplacent l'existant : envoyer les index déjà cochés plus les nouveaux (à partir de 0), et le texte lu plus l'ajout. `notes` ≤ 4000 car. : condenser l'ancien texte, le détail va dans le handoff. Notes encore coupées : ne pas envoyer `notes`, mettre les preuves dans le handoff.
- `version_conflict` : relire l'étape, fusionner, réessayer ; jamais avec la seule `server_version`.
- Étape ou valeurs illisibles (étape absente de la réponse, serveur plus ancien) : ne pas cocher, le signaler dans le handoff.

## 3. Clore l'étape
1. Tous les critères cochés avec preuve : même appel avec `state_override="done"`. Une étape dont toutes les tâches sont closes passe seule à `done` et quitte la réponse de `studio_get_roadmap` : l'écrire avant le handoff de la dernière tâche. Un critère non prouvé : ne pas clore cette dernière tâche (`in_progress` ou `blocked`), sinon l'étape passe à `done` quand même.
2. Abandonnée : `skipped` avec motif ; jamais de `done` non mérité.
3. Toutes les étapes finies : `studio_transition_roadmap(roadmap_id, transition="complete", expected_version)`, avec la `version` de la roadmap et non celle d'une étape (absente : serveur plus ancien, laisser un responsable clore au dashboard) ; réservé aux responsables du studio ; refusé → le leur demander.
4. Roadmap terminée : PR `roadmap/<nom>` vers `dev`, review technique et fonctionnelle par `reviewer`, puis nettoyage (rule `git-flow`).
5. `request_changes`, `reject`, `reopen`, `archive` : proposer, ne pas déclencher seul.

Après chaque tâche : 3 lignes (livré, validations, point ouvert).
