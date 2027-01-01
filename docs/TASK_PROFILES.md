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
`audit`, `unknown`. `api` couvre tout le code serveur. `code` couvre le reste du code : règles de jeu, client, scripts, réglages.
Première règle qui répond :

1. type choisi par une personne ;
2. titre qui commence par la nature du travail (« corriger », « auditer », « rédiger »,
   « publier »…), numéro d'étape ignoré ; une suite contradictoire (« auditer et publier »)
   donne `unknown`. « Corriger », « bug » ou « correction » comptent aussi au début d'une
   partie suivante (« Écran Équipe : corriger le menu », « ajouter X et corriger Y ») ;
3. preuve de fin `audit` ou `diagnostic` ;
4. famille d'au moins 60 % des fichiers modifiés, un fichier de famille inconnue comptant contre.
   Les tests et la documentation ne comptent que s'ils sont seuls ; les fichiers générés
   (`.import`, `.uid`, verrous) jamais ;
5. sinon `unknown`.

## Taille

Nombre de fichiers distincts déclarés dans les journaux IA de la tâche : `small` ≤ 3,
`medium` ≤ 10, `large` au-delà, `unknown` sans fichier.

## Qualité

Séparée du coût, qui reste dans `/usage`. `null` veut dire « non relevé », jamais zéro.

| Indicateur | Source |
|---|---|
| `reviews`, `changes_requested` | contrôles `review` des preuves de fin ou événements `ai_work.*` : le plus grand des deux, pour ne pas compter deux fois la même |
| `failed_checks` | validations échouées des preuves de fin ; un constat (`finding`) échoué est attendu |
| `reopenings` | sorties de l'état terminé ; `null` si la rétention a purgé les événements |
| `linked_fixes` | tâches de correction créées ensuite et liées à celle-ci |

Les interventions humaines restent sur le poste (contrat, section 8) : elles ne sont pas ici.

## Mesure du 2027-01-01

689 tâches terminées de 14 projets, les 100 dernières au plus par projet.

- Type trouvé : 309 (45 %). Inconnu : 380, dont la plupart n'ont aucun fichier déclaré.
- Taille trouvée : 361 (52 %).
- Groupes d'au moins 10 tâches, tous projets réunis : 7.
- Échantillon tiré au sort après le dernier réglage des règles : 40 tâches typées, 10 inconnues.
  **Lecture par l'agent : 36 types justes sur 40 (90 %). La relecture humaine reste à faire.**

| Erreurs et doutes relevés | Trouvé | Attendu |
|---|---|---|
| 1 défaut d'affichage décrit sans « corriger » | `screen` | `fix` |
| 1 lot de dettes contenant un bug | `code` | `fix` ? |
| 1 mesure comparative | `code` | `audit` ? |
| 1 ajout de tests au processus de publication | `release` | `code` ? |

Les titres réels restent hors du dépôt. Les limites connues : un bug n'est reconnu que si le titre
le dit, et la couverture dépend des fichiers déclarés au handoff.
