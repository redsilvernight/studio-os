# Studio OS v0.22.4 — 02/01/2027

## Corrections

- Synchronisation et Protections : `setup.plan`, la demande la plus longue (5,4 à 7,6 s sur un poste à 7 projets), part après l'affichage. Le daemon traite une demande à la fois : elle retardait toutes les lectures de l'écran. Rejeu avec les durées relevées dans le daemon installé : 11,7 s avant, 5,0 s après.
- Les deux écrans rejoignent à l'ouverture la lecture déjà lancée par la pastille au lieu d'en lancer une autre (même rejeu : environ 16 s avant, 5,0 s après).
- Les certificats racines sont chargés une fois par processus, et non à chaque client de l'API Studio OS (environ 0,3 s par client, 11 clients par ouverture de l'écran).

## Notes de mise à jour (contrats, migrations, config)

- Correctif côté poste : mettez à jour l'application Desktop. Ni migration, ni changement de contrat, ni changement du serveur.
- Limites connues : une action cliquée pendant `setup.plan` attend sa fin. Un changement des certificats racines est pris en compte au redémarrage du daemon.

# Studio OS v0.22.3 — 02/01/2027

## Corrections

- Synchronisation et protections : la bibliothèque est lue en un seul appel par passage, tous types confondus. Une ouverture de l'écran passe de 20 à 13 appels au serveur (7 projets).
- Git n'est interrogé qu'une fois par question et par dossier (238 appels avant, 133 après), et les dossiers d'un même projet sont lus en parallèle. Lecture des deux listes mesurée hors application sur 7 projets : 4,7 s avant, 2,6 s après.
- La pastille de synchronisation rejoint la lecture en cours de l'écran au lieu d'en lancer une autre.
- Un projet refusé par le serveur n'empêche plus de lire les protections des autres.

## Notes de mise à jour (contrats, migrations, config)

- Correctif côté poste : mettez à jour l'application Desktop. Ni migration, ni changement de contrat, ni changement du serveur.
- Limite connue : le serveur accepte 120 requêtes par minute et par jeton ; au-delà, chaque appel refusé ajoute environ 1 s d'attente.

# Studio OS v0.22.2 — 02/01/2027

## Corrections

- Synchronisation : verrous et versions de la bibliothèque sont lus en appels groupés pour tous les projets, hooks et heartbeat compris. Avec 7 projets sur un serveur de test local : aperçu en 1,6 s au plus lors de la review, liste des hooks entre 2,4 et 4,7 s selon l'essai, sans arrêt du daemon ; la 0.22.1 dépassait le délai de 20 s du Desktop.
- États Git des projets lus en parallèle (8 au plus).
- Un projet dont l'accès est perdu pendant la lecture reste refusé : ses fichiers ne sont pas retirés.

## Notes de mise à jour (contrats, migrations, config)

- Correctif côté poste : mettez à jour l'application Desktop. Ni migration, ni changement de contrat, ni changement du serveur.
- Limites connues : à 20 projets, l'aperçu a pris de 4 à 19 s selon la charge de la machine, parfois proche du délai de 20 s ; un projet refusé fait encore échouer toute la liste des hooks.

# Studio OS v0.22.1 — 01/01/2027

## Corrections

- Synchronisation : la bibliothèque et ses versions sont lues une seule fois par passe, pour tous les projets. Avec 7 projets sur un serveur de test local : 24 requêtes au lieu de 231, aucun refus `429`, 5 s au lieu de 80 s.
- Le heartbeat et la vérification des adaptateurs ne relisent plus la bibliothèque pour chaque projet.

## Notes de mise à jour (contrats, migrations, config)

- Correctif côté poste : mettez à jour l'application Desktop. Ni migration, ni changement de contrat.
- Serveur : `STUDIO_RATE_LIMIT_BURST` doit valoir 60 (valeur par défaut) ou être absent de `docker/.env`.

# Studio OS v0.22.0 — 31/12/2026

## Nouveautés

- Synchronisation : un écran unique remplace les anciens, avec choix de version, restauration et envois en attente.
- Contexte par couches : décisions fondatrices, tâche, projet, puis bibliothèque ; chaque élément indique s'il est une consigne ou une donnée.
- Tâches : cadre structuré (objectif, critères, fichiers, références, hors périmètre), repris par les étapes de roadmap.
- `studio-client library migrate` : retire les copies gérées par Studi'OS devenues inutiles, avec aperçu et retour arrière.
- Protections : l'accord avant l'exécution d'un hook partagé s'étend aux hooks de projet.

## Corrections

- Une tâche sans objectif ou sans critères n'est plus lancée automatiquement (`409 task_incomplete`).
- Les envois en attente sont conservés quand l'accès de la machine a expiré.

## Notes de mise à jour (contrats, migrations, config)

- Migrations `0070` (décisions fondatrices) et `0071` (cadre de tâche), additives.
- Mettez à jour l'application Desktop et `studio-client` ensemble, puis publiez le catalogue (`library_import.py platform`).
- Ne validez une décision fondatrice qu'une fois tous les postes à jour.
- Contexte : le budget par défaut passe de 12 000 à 24 000 caractères ; `max_chars` permet de le réduire.
- `start_work` rejoué avec une clé d'idempotence d'avant la mise à jour répond `409` : utilisez une nouvelle clé.

# Studio OS v0.21.0 — 29/12/2026

## Nouveautés

- Catalogue `platform` : deux compétences de plus (`studio-analyse`, `studio-execution`), 35 définitions.
- Script opérateur `scripts/library_reset.py` : reset de la Library en base, en simulation par défaut.

## Corrections

- `studio-client bootstrap sync` projette les agents et rules plateforme et studio ; un agent non résoluble ne bloque plus.

## Notes de mise à jour (contrats, migrations, config)

- Aucune migration, aucun changement de contrat ni de config.
- Mettez à jour l’application Desktop et `studio-client`, puis publiez le catalogue (`library_import.py platform`).

# Studio OS v0.20.1 — 29/12/2026

## Corrections

- L’assistant local ne tombe plus quand le serveur refuse deux fois le même envoi.
- La consommation d’une session n’est plus renvoyée quand son historique change de dossier.

## Notes de mise à jour (contrats, migrations, config)

- Aucune migration, aucun changement de contrat ni de config.
- Mettez à jour l’application Desktop et `studio-client`.
