---
kind: skill
stable_key: next
scope: studio
description: "Tâche de bout en bout : start, découpage, branche task, PR, review, validation, critères d'étape cochés avec preuve, handoff. Déclencheurs : /next, /next <task_id>, /next hotfix."
---

# Next — tâche de bout en bout

Mener une tâche suivie jusqu'à l'intégration. Appels : skills `studio-task` et `studio-handoff`. Git : rule `git-flow`. Découpage : skill `delegate`, rule `routing`. Vérification : rule `core`.

Cible : 1 `studio_start_work`, 1 `studio_claim_resources`, ≤ 2 `studio_sync`, 1 `studio_update_roadmap_step` si la tâche est liée à une étape, 1 `studio_handoff`.

## 1. Démarrer
1. Avec tâche : `studio_start_work(project_id, agent_id, task_id, files, max_chars=6000, idempotency_key)`.
2. Sans tâche : `studio_start_work(project_id, agent_id, objective, limit=5, max_chars=6000)`, choisir une candidate (étape courante d'abord), puis second appel avec `task_id`.
3. Lire `omitted_for_budget` avant d'élargir. Annoncer périmètre et approche en deux lignes.
4. Branche `task/<nom>` depuis `roadmap/<nom>` si la tâche suit une roadmap, sinon depuis `dev`, dans son propre worktree (rule `git-flow`).

## 2. Découper
5. Un livrable vérifiable par `worker` (skill `delegate`) ; garder architecture, contrats, sécurité, verdict. Harnais sans sous-agents : enchaîner les livrables soi-même, un par un.
6. Un seul `studio_claim_resources` groupé ; conflit → redécouper ou `studio_coordinate(heads_up)`.
7. `studio_sync` avant de déléguer ; deux échecs d'un `worker` → reprendre soi-même.

## 3. Intégrer
8. `studio_sync` avant d'intégrer ; fusionner les livrables validés, résoudre les conflits.
9. Suite complète une seule fois, puis checks du projet.
10. PR vers la branche de départ : une seule confirmation couvre push, PR, fusion et la liste exacte de nettoyage (rule `git-flow`).
11. Review par l'agent `reviewer` (sauf changement trivial, motif noté dans la PR) : corriger jusqu'à `accepté` ; après 3 cycles, un humain décide.
12. Validation lue réellement ; fusion, puis nettoyage immédiat : plus aucune branche ni worktree de la tâche.

## 4. Clore
13. Tâche liée à une étape de roadmap, avant le handoff (outils du profil MCP `admin` : `X-Studio-Tool-Profile: admin` ou `STUDIO_MCP_TOOL_PROFILE=admin`) :
    - Lire l'étape par `studio_get_roadmap(project_id)` : `version`, `criteria_checked`, `notes`. Étape absente ou `notes_truncated=true` : relire une fois avec `max_chars=20000`.
    - Citer pour chaque critère tenu sa preuve (commande et résultat, fichier), puis un seul `studio_update_roadmap_step(roadmap_id, step_key, expected_version, criteria_checked, notes)`, avec `expected_version` = `version` de l'étape.
    - `criteria_checked` et `notes` remplacent l'existant : envoyer les index déjà cochés plus les nouveaux (à partir de 0), et le texte lu plus l'ajout. `notes` ≤ 4000 car. : condenser l'ancien texte, le détail va dans le handoff. Notes encore coupées : ne pas envoyer `notes`, mettre les preuves dans le handoff.
    - `version_conflict` : relire l'étape, fusionner, réessayer ; jamais avec la seule `server_version`.
    - Étape ou valeurs illisibles (étape absente de la réponse, serveur plus ancien) : ne pas cocher, le signaler dans le handoff.
    - Jamais de critère sans preuve ni `state_override` (clôture d'étape : skill `phase`).
14. Un seul `studio_handoff` en `completed`, avec `completion` (skill `studio-handoff`), après merge, validation et nettoyage. Dernière tâche ouverte d'une étape dont un critère reste sans preuve : point 15, car la clore passe l'étape à `done`.
15. Non terminé : `studio_handoff(blocked|in_progress, coordination_text)` ; cocher quand même les critères prouvés.
16. Décision durable : `studio_add_decision`. Savoir durable : rule `memory`.

## Mode hotfix
`hotfix/<nom>` depuis `master`, review jamais sautée, PR vers `master`, validation lue, report dans `dev` et les roadmaps ouvertes, merge de `master` dans `deploy/*`, nettoyage.

À éviter : rafales de lectures, claims non groupés, plus de deux `sync`, plusieurs `handoff`, critère coché sans preuve, action externe sans accord, `completed` sans merge ni validation, fusion sans review, branche ou worktree laissé derrière.
