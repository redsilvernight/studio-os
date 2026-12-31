---
kind: skill
stable_key: roadmap-builder
scope: studio
description: "Construire une roadmap d'implémentation mesurable à partir d'un brief (phases, étapes, critères, dépendances, décisions) puis la proposer pour validation humaine. Ne démarre jamais l'implémentation."
---

# Roadmap Builder

Transformer un brief en roadmap validable. Proposition uniquement : aucune modification de code, fichier, configuration ou service avant accord explicite. Les outils de roadmap demandent le profil MCP `admin` (`X-Studio-Tool-Profile: admin` ou `STUDIO_MCP_TOOL_PROFILE=admin`) ; absents : le dire, livrer le document dans le chat.

## 1. Cadrer sans lire tout le projet
- Extraire du brief : objectif, état mesuré, contraintes non négociables, périmètre, livrables. Une question seulement si un point bloque la structure.
- Contexte : un seul `studio_prepare_context` si le projet est suivi, sinon le README et la doc d'entrée. Exploration de plus de 3 fichiers : `reader` (rule `routing`).
- Toute contradiction entre brief et état réel va en tête, comme décision.

## 2. Principes
- Mesurer avant d'optimiser : la première phase pose baseline et instrumentation ; chaque gain annoncé a une métrique avant/après.
- Séparer mesures établies, estimations, scénarios conditionnels, métriques manquantes.
- Choix fondés sur un essai local, pas sur des fiches techniques ; dégradation visible et retour arrière pour tout changement de service.
- Une étape = un livrable vérifiable, taille S (< ½ j), M (1–2 j), L (> 2 j) ; découper toute L non optionnelle.
- Ordonner par dépendances, marquer le parallélisable ; une attente de données est une dépendance explicite.

## 3. Chaque étape
Objectif · fichiers probables · prérequis · actions · critères vérifiables · tests · métriques · risques · retour arrière · `depends_on` · effort · parallélisable · **au moins une tâche planifiée** (sans elle, la validation ne crée rien).

### Chaque tâche planifiée
Elle doit suffire seule à une session neuve, qui n'a ni ce chat ni les `instructions` de l'étape (elles ne sont pas recopiées). Tous les champs, propres à la tâche :
- `description` (≤ 4000 car.) : contexte utile, actions, contraintes, commande de validation ;
- `objective` (≤ 2000) : le résultat attendu, en une ou deux phrases ;
- `acceptance_criteria` (≤ 20 × 500) : chacun vérifiable par une commande, un fichier ou un écran ;
- `files` (≤ 20 × 500) : chemins à lire, modifier ou créer, relatifs au dépôt ; aucun connu : le livrable à créer ou le point d'entrée ;
- `source_references` (≤ 10 × 500) : documents, décisions, brief ;
- `out_of_scope` (≤ 2000) : ce qu'elle ne fait pas, et quelle tâche le fait.

Information absente du brief et du projet : la demander, en une seule salve, avant de proposer ; ne jamais l'inventer. Sans réponse : question ouverte, et l'étape concernée reste hors du document. Champ réellement sans objet (aucune source écrite, rien à exclure) : l'écrire (« Aucune », « Rien à exclure »), ne pas le laisser vide.

## 4. Livrable dans le chat
Résumé ; frontières ; phases ordonnées ; graphe de dépendances ; matrice gain/effort/risque ; trois actions immédiates ; décisions humaines (D1…), dont celles à proposer comme fondatrices (skill `studio-decision`) ; questions ouvertes (Q1…) ; définition de terminé ; hors périmètre. Tableaux et listes, pas de prose répétée.

## 5. Proposer (après validation)
**Projet suivi** : `studio_propose_roadmap(project_id, idempotency_key, summary, document)` avec un document `studio.roadmap/v1` :
- `context` (≤ 4000 car.) : frontières, état mesuré, D/Q, terminé, hors périmètre ;
- `phases[].steps[]` : `key` stable (`P01-xxx`), `objective`, `instructions` (≤ 8000), `acceptance_criteria` (≤ 20 × 500), `depends_on`, `metadata` {effort, parallel, risk, rollback}, `tasks: [{hydration_key: "t-<step-key>", title, description, objective, acceptance_criteria, files, source_references, out_of_scope}]` (plusieurs tâches : suffixe `-2`, `-3`).

Statut `proposed` : approbation et activation humaines. Leur validation crée les tâches des étapes ; `studio_preview_roadmap_hydration` puis `studio_apply_roadmap_hydration(expected_version, idempotency_key)` servent au rattrapage seulement (`linked_task_ids` resté vide).

Après la validation : `studio_get_active_tasks(project_id, roadmap_id, fields=["title", "missing_launch_fields"], limit=100)`. `missing_launch_fields` doit être vide partout : sinon compléter par `studio_update_task`. Il ne contrôle que `objective` et `acceptance_criteria` : relire les autres champs soi-même. `additional_available` non nul : liste incomplète, la découper par `title_prefix`.

Révision : `studio_propose_roadmap` avec `roadmap_id` et `base_revision_no`, document complet : un champ omis est effacé. Retrouver d'abord tout le contenu :
- document d'origine à jour, ou « Exporter le plan (JSON) » du dashboard (pas le PDF, sans ces champs) ; seule source pour un brouillon, où `planned_briefs` est toujours absent ;
- à défaut, roadmap active : `studio_get_roadmap(max_chars=20000)`, où `planned_briefs` nomme les champs remplis, puis leur contenu par `studio_get_task`. `trimmed_for_budget.planned_briefs` encore présent : liste incomplète, ne pas reproposer le plan entier ;
- contenu introuvable : le demander, ne pas reproposer.

Une tâche déjà créée ne suit pas la révision : la modifier par `studio_update_task`.

Serveur plus ancien qui refuse ces champs : les écrire en sections dans `description` et sauter le contrôle de `missing_launch_fields`.

**Projet non suivi** : `docs/ROADMAP-<slug>.md` dans le dépôt après accord, même structure.

À éviter : implémenter, créer des tâches ou activer sans accord ; étapes sans tâche planifiée ; tâche réduite à un titre ou qui renvoie au chat ; gains sans métrique ; recopier le brief au lieu de le structurer.
