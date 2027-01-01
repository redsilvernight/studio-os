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

| Valeur | Nom affiché | Couvre |
|---|---|---|
| `fix` | Correction | réparer ; `fixed_area` dit ce qui est réparé, d'après les fichiers |
| `screen` | Interface | écrans, styles, tableaux de bord |
| `api` | Serveur | tout le code serveur |
| `game` | Jeu | scripts et scènes Godot |
| `infra` | Infrastructure | déploiement, conteneurs, scripts système et réglages (hors serveur), domotique |
| `code` | Logiciel | le reste du code : client, bot, application, outil |
| `asset_2d`, `asset_3d`, `sound` | Image 2D, Modèle 3D, Son | fichiers produits |
| `documentation`, `release` | Documentation, Publication | |
| `audit` | Audit et mesure | audits, inventaires, mesures, benchmarks |
| `unknown` | Inconnu | jamais comparé |

Le détecteur ne compare une correction qu'à des corrections du même `fixed_area` ; domaine inconnu
ou documentation, pas de comparaison.

Première règle qui répond :

1. type choisi par une personne ;
2. titre qui commence par la nature du travail (« corriger », « auditer », « rédiger »,
   « publier »…), numéro d'étape ignoré ; une suite contradictoire (« auditer et publier »)
   donne `unknown`. « Corriger », « bug » ou « correction » comptent aussi au début d'une
   partie suivante (« Écran Équipe : corriger le menu », « ajouter X et corriger Y ») ;
   « Mesurer » et « benchmark » ne comptent qu'au tout début du titre ;
3. preuve de fin `audit` ou `diagnostic` ;
4. famille d'au moins 60 % des fichiers modifiés, un fichier de famille inconnue comptant contre.
   À défaut, `code` si 60 % des fichiers sont du logiciel, du jeu ou de l'infrastructure, avec au
   moins un fichier de logiciel.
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

- Type trouvé : 312 (45 %). Inconnu : 377, dont la plupart n'ont aucun fichier déclaré.
- Logiciel 121, Interface 45, Documentation 26, Correction 25, Serveur 23, Infrastructure 23, Audit et
  mesure 21, Jeu 19, Publication 8, Image 2D 1.
- Corrections : domaine connu pour 14 sur 25. Aucun domaine n'atteint encore 11 tâches : **les corrections
  ne donnent pas d'alerte de coût pour l'instant**.
- Premières règles, échantillon de 40 tâches typées **relu par une personne : 36 justes (90 %)**.
- Règles actuelles, échantillon neuf de 40 tâches, lu par l'agent seul : 35 justes (88 %). Deux erreurs
  nettes (un inventaire qui livrait du code, une installation dite « corriger ») et trois cas discutables
  (travail réparti entre serveur, interface et infrastructure).

Les titres réels restent hors du dépôt. Les limites connues : un bug n'est reconnu que si le titre
le dit, et la couverture dépend des fichiers déclarés au handoff.
