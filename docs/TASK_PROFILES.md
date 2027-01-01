# Type, taille et qualité d'une tâche (P01-types)

Rend comparables les tâches terminées. Calcul à la lecture, par règles fixes, sans IA et sans
rien stocker, sauf un type corrigé à la main (`tasks.kind_override`).
Code : `studio_contracts/improvements.py` (règles), `studio_api/services/task_profiles.py`.

## Accès

| Accès | Rôle |
|---|---|
| `GET /api/v1/tasks/profiles?project_id=…` | tâches terminées d'un projet, 100 au plus par page |
| `GET /api/v1/tasks/{id}/profile` | une tâche |
| `PUT /api/v1/tasks/{id}/kind` | correction du type ; `null` rend la tâche aux règles |
| MCP `studio_get_task` | champ `profile` si la tâche est terminée |
| Fiche d'une tâche terminée | section « Type et qualité » |

Seule une personne connectée au dashboard corrige un type : un jeton de machine reçoit
`403 task_kind_requires_user_session`. Sinon, l'IA mesurée choisirait elle-même sa mesure.

## Type

`fix`, `screen`, `api`, `code`, `asset_2d`, `asset_3d`, `sound`, `documentation`, `release`,
`audit`, `unknown`. `code` couvre le reste du code : règles de jeu, client, scripts, réglages.
Première règle qui répond :

1. type choisi par une personne ;
2. mot du titre (« corriger », « auditer », « rédiger », « publier »…) ; deux mots
   contradictoires donnent `unknown` ;
3. preuve de fin `audit` ou `diagnostic` ;
4. famille d'au moins 60 % des fichiers modifiés. Les tests et la documentation ne comptent que
   s'ils sont seuls ;
5. sinon `unknown`.

## Taille

Nombre de fichiers distincts déclarés dans les journaux IA de la tâche : `small` ≤ 3,
`medium` ≤ 10, `large` au-delà, `unknown` sans fichier.

## Qualité

Séparée du coût, qui reste dans `/usage`. `null` veut dire « non relevé », jamais zéro.

| Indicateur | Source |
|---|---|
| `reviews`, `changes_requested` | contrôles `review` des preuves de fin et événements `ai_work.*` |
| `failed_checks` | contrôles échoués des preuves de fin, reviews comprises |
| `reopenings` | sorties de l'état terminé ; `null` si la rétention a purgé les événements |
| `linked_fixes` | tâches de correction créées ensuite et liées à celle-ci |

Les interventions humaines restent sur le poste (contrat, section 8) : elles ne sont pas ici.

## Mesure du 2027-01-01

689 tâches terminées de 14 projets, les 100 dernières au plus par projet.

- Type trouvé : 335 (49 %). Inconnu : 354, dont la plupart n'ont aucun fichier déclaré.
- Taille trouvée : 361 (52 %).
- Groupes d'au moins 10 tâches, tous projets réunis : 7.
- Échantillon tiré au sort après le dernier réglage des règles : 40 tâches typées, 10 inconnues.
  **Lecture par l'agent : 34 types justes sur 40 (85 %). La relecture humaine reste à faire.**

| Erreurs relevées | Trouvé | Attendu |
|---|---|---|
| 3 bugs décrits sans « corriger » (plantage, choix non affiché, faille) | `code` | `fix` |
| 1 page qui ne se charge pas | `screen` | `fix` |
| 1 bouton sur une fiche, surtout du code hors écran | `code` | `screen` |
| 1 écran d'administration avec ses données | `code` | `screen` |

Les titres réels restent hors du dépôt. Les limites connues : un bug n'est reconnu que si le titre
le dit, et la couverture dépend des fichiers déclarés au handoff.
