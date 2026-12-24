# Studio OS v0.19.1 — 24/12/2026

## Améliorations

- Fenêtre des choix de savoir-faire : ce qui sera remplacé par la version du studio et ce qui reste personnel sont séparés avant confirmation ; les détails techniques listent les fichiers réellement différents.
- Dashboard : cette fenêtre n'est chargée qu'à la demande dans Desktop, ce qui allège le chargement initial.

## Corrections

- Un choix est proposé quand seul un fichier annexe d'un skill diffère.
- Une version personnelle (`user`) ne s'installe plus sur les appareils des administrateurs et n'est plus écrasée quand l'identité est inconnue. La consultation et l'édition administratives restent possibles (DEC-0063).
- Un fichier illisible (non UTF-8) ne bloque plus la fenêtre : il est nommé, avec la marche à suivre.
- Fichier trop long ou copies divergentes : message clair au lieu d'une erreur de connexion.
- Publication refusée pour un `SKILL.md` vidé dont une annexe a été modifiée.
- Desktop Dev : exécutable distinct de l'application stable ; l'ancien Dev n'est plus proposé à la désinstallation.

## Notes de mise à jour (contrats, migrations, config)

- Aucune migration, aucun changement de config.
- Contrat (additif, TECH/04) : `GET /library` avec `X-Studio-Client: daemon` ne rend que les versions personnelles de l'appelant.
- Une version personnelle d'un autre membre déjà installée chez un administrateur y reste si le studio n'a pas d'équivalent ; un remplacement déjà effectué n'est pas annulé.

# Studio OS v0.19.0 — 24/12/2026

## Nouveautés

- Dashboard : squelette de la page dès le clic de navigation ; entre deux onglets d'un projet, l'en-tête reste et seul le panneau attend.
- Desktop : une seule instance par canal ; relancer l'application réaffiche la fenêtre existante.
- Paquet Core de la Library : `game-tester`, `asset-2d` et `asset-3d` remplacent `godot-tester` et `pixel-art-direction` ; `graphiste` mis à jour.
- `docker/install-maintenance-cron.sh` : planifie `studios downgrade-overdue` chaque jour et, avec `--with-retention`, la purge de conservation (suppression irréversible).

## Améliorations

- Lectures API du dashboard : requêtes identiques fusionnées, réponses gardées 2 s et oubliées après une écriture, 6 lectures simultanées au plus (une lecture sans réponse rend sa place après 5 s).
- Événements : un seul `GET /events` par cycle côté daemon, quel que soit le nombre de projets ; relectures du dashboard suspendues quand l'onglet du navigateur est masqué.
- Préflights CORS gardés 2 h par le navigateur (`Access-Control-Max-Age: 7200`).

## Corrections

- `studio-admin user set-operator` n'est plus intercepté par la branche `user`.
- `retention-run` relit le plan du studio avant de purger : un réabonnement pendant le préavis est pris en compte.
- Bouton d'action dangereuse lisible au survol.

## Notes de mise à jour (contrats, migrations, config)

- Aucune migration, aucun changement de contrat ni de config.
- Le déploiement n'active pas la maintenance planifiée : lancer `docker/install-maintenance-cron.sh <log_dir>` sur le VPS pour l'installer.

# Studio OS v0.18.0 — 23/12/2026

## Nouveautés

- Onglet Plan : sans plan choisi, liste de tous les plans du projet (actifs en cartes, brouillons, terminés et archivés repliés) ; propositions et révisions à examiner signalées.
- Plan ouvert : retour « Tous les plans » et bande des plans actifs.

## Corrections

- Un seul plan actif était visible quand il y en avait plusieurs.

## Notes de mise à jour (contrats, migrations, config)

- Aucune migration, aucun changement de contrat ni de config.

# Studio OS v0.17.0 — 22/12/2026

## Nouveautés

- `start_work` : sans `objective`, l'objectif vient du titre, des sources et de la description de la tâche ; sans `files`, ils sont déduits des `source_references` et du dernier `ai_work` (`files: []` désactive).
- Contexte préparé : notes du vault restituées (réserve dédiée), seuil de pertinence sur les tâches voisines et l'AI Work, ancienneté prise en compte ; candidats classés par objectif et fichiers.

## Corrections

- `applies_to` : chemins absolus reconnus, glob correspondant listé en premier dans `matched_terms`.
- Rognage du budget MCP : rules et skills survivent, les échos de la demande partent avant notes et décisions, `prepared_context` conservé à 3000 caractères en mode compact.
- `studio-client` : projection et contrôle des skills non rattachés à un agent, verrous de projet respectés ; chemins relatifs au skill pour `studio-task`, `studio-context`, `studio-handoff`.

## Notes de mise à jour (contrats, migrations, config)

- Aucune migration, config inchangée.
- Contrats API/MCP (02, 07) : ajouts de comportement décrits ci-dessus ; les entrées sous le seuil de pertinence ne sont plus renvoyées.

# Studio OS v0.16.0 — 21/12/2026

## Nouveautés

- Library isolée par studio (P01) : index uniques de `library_resources` préfixés par `studio_id` ; deux studios peuvent porter la même clé (`kind`, `stable_key`), un studio ne voit plus les clés d'un autre ; unicité conservée dans un studio pour les portées studio, project et user.
- Harnais d'évaluation du contexte injecté (P02) : 20 scénarios, mesure précision/rappel (`scripts/context_harness_eval.py`), baseline `docs/CONTEXT_BASELINE_P02`.
- `prepare_context` / `start_work` (P03, P05) : racinisation (accents, pluriels) et une variante par racine dans `query_terms`, termes majoritaires pénalisés ; rules retenues par `applies_to` contre `files` ; tranche du budget réservée aux rules/skills ; roadmap détaillée seulement si pertinente, termes génériques du pool de roadmaps ignorés.

## Corrections

- `applies_to` gère les motifs `{a,b}`, normalise les globs et les chemins (`\`, `./`), met les regex en cache.

## Notes de mise à jour (contrats, migrations, config)

- Migration 0068 (`library_unique_studio_id`, révise 0067) : recrée les index uniques de `library_resources`, strictement plus souples, aucune donnée modifiée. Downgrade refusé tant que des clés sont partagées entre studios.
- Contrat 07 : `roadmap.why.reason` vaut `linked_to_task` ou `lexical` (au lieu de `active_roadmap`) et `roadmap` est absent si rien n'est pertinent ; nouvelle raison `applies_to`. Aucun consommateur dans le dépôt.
- Config inchangée.

# Studio OS v0.15.1 — 20/12/2026

## Corrections

- Les réponses 429 du rate limiter gardent leurs en-têtes CORS (CORS en couche externe) : le Desktop affiche « Trop de demandes » au lieu de « Serveur injoignable ».
- Les preflights `OPTIONS` ne consomment plus le quota ; `Retry-After` est exposé en CORS.
- Dashboard : un 429 avec `Retry-After` est rejoué au plus deux fois (attente plafonnée à 10 s, annulable, jamais sur `/auth/`) ; la liste Hooks lit les versions actives en un seul `batch-get`.

## Notes de mise à jour (contrats, migrations, config)

- Aucune migration, contrat inchangé.
- `STUDIO_RATE_LIMIT_BURST` passe à 60 par défaut (settings, compose, `.env.example`) ; une valeur explicite dans le `.env` du VPS reste prioritaire.
- Budget JS initial du dashboard relevé à 61 kB gzip.

# Studio OS v0.15.0 — 20/12/2026

## Nouveautés

- Multi-studios (S1–S3) : `studios`, `studio_memberships` (owner/admin/member/viewer), `studio_id` sur toutes les données, studio actif par machine, invitations à usage unique, export et suppression de studio, suspension motivée, accès d'exception break-glass (DEC-0384).
- Plans et limites déclaratives (`plans`, `plan_limits`, compteurs par studio) : Free et Pro ; réponses 402 explicites à la limite.
- Facturation Stripe (checkout, webhooks, délai de grâce, essai) et inscription publique avec acceptation des conditions : livrées mais désactivées sans configuration.
- Sauvegardes par studio (export, chiffrement `age` optionnel, restauration) ; rétention annoncée avant purge.
- Refonte Atelier (dashboard) : coque, Aujourd'hui, choix du studio, réglages, appareils et fichiers, moteurs IA, plan, résumé et fiche de tâche, activité d'équipe, savoir-faire et notes, palette `Ctrl+K`, modes simple/expert, premiers pas, états système (hors ligne, serveur injoignable, studio suspendu).
- Roadmaps : plusieurs actives par projet, liens entre tâches (`task_links`), responsable de roadmap ; raison de statut sur décisions refusées, tâches et entrées de travail IA.

## Corrections

- « Failed to fetch » remplacé par des états explicites (serveur injoignable, hors ligne).
- Transferts : 409 et suites sur transfert supprimé, reprise d'un transfert interrompu, 403 de consommation.
- Desktop : fermeture instable ; `studio-client` : réparation d'un bootstrap incompatible.

## Notes de mise à jour (contrats, migrations, config)

- Migrations 0046 à 0067. 0067 passe le studio interne en `pro` sur une instance qui a déjà des comptes. Répétition sur un dump de la prod du 20/12/2026 : 13 s, nombres de lignes identiques sur les 45 tables existantes, API saine.
- Revenir avant 0067 remet le studio interne en `free` (rétention 30 j) : pas de rollback de base, seulement du code.
- Contrat d'API v7 (multi-studios), client N-1 couvert par un test de non-régression.
- Config, toutes désactivées par défaut : `STUDIO_STRIPE_*`, `STUDIO_PUBLIC_REGISTRATION_ENABLED`, `STUDIO_BILLING_*`. Compose inchangé.
- Sauvegardes : `install-backup-cron.sh` chiffre si `~/studio-backup.age.pub` existe (relancer le script à la main sur le VPS pour l'activer ; non appliqué par le déploiement).

# Studio OS v0.14.0 — 18/11/2026

## Nouveautés

- Mesures d'infrastructure (M-instrumentation) : table `infra_measurements` et collecteur périodique (tailles des tables, stockage par projet, connexions SSE, mémoire, volume des sauvegardes), sans aucun contenu client.

## Corrections

- Aucune.

## Notes de mise à jour (contrats, migrations, config)

- Migration 0045 (additive, réversible) : table `infra_measurements`.
- Config : `STUDIO_INFRA_MEASURE_INTERVAL_SECONDS` (900 par défaut, 0 désactive), `STUDIO_INFRA_MEASURE_RETENTION_DAYS` (180), `STUDIO_INFRA_BACKUP_DIR`.
- Compose : `/home/ubuntu/studio-backups` monté en lecture seule dans `api` (`STUDIO_BACKUP_HOST_DIR` pour changer).
- Aucun changement de contrat d'API.
