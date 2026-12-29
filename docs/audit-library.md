# Audit de la Library partagée (roadmap 5a49ff3e, étape s0a)

Relevé du 2026-12-27, production en lecture seule. Le relevé n'a rien modifié. La suppression a été faite le 2026-12-29 (section « À supprimer »). Les sections d'inventaire décrivent l'état du 2026-12-27.

## Résultat

- 122 ressources, 279 versions, 149 liens, 4 liaisons d'exécution, 0 verrou, 3 snapshots. Un seul studio (14 projets, 3 membres).
- Aucun secret détecté par motifs (clés API, jetons, clés privées, mots de passe) dans les versions actives. Les anciennes versions n'ont pas été scannées.
- Des détails personnels sont stockés en base (section « Détails personnels »).
- Les snapshots d'exécution ne tracent aucune définition (`no_agent_definition` sur les trois) : Studi'OS ne sait pas aujourd'hui dire ce qui sert.

## Verdicts

| Verdict | Sens | Nombre |
|---|---|---|
| garder | conservée telle quelle | 24 |
| réécrire | conservée, texte à refaire pour le public | 30 |
| fusionner | contenu repris ailleurs, puis ressource supprimée | 9 |
| personnel | gardée chez nous, hors catalogue public | 33 |
| supprimer | effacée de la base | 26 |

## Méthode et limites

- Usage : appels de skills, commandes `/` et lancements de sous-agents comptés dans les transcripts de ce poste sur 30 jours. Ce sont des occurrences (les reprises de session peuvent compter deux fois).
- **L'usage du poste de l'associé n'est pas mesuré.** Ses ressources récentes sont classées « personnel » plutôt que « supprimer ».
- Rules et hooks : présence dans la configuration, pas de preuve d'effet.
- Les contenus n'ont pas été relus un par un : verdicts fondés sur titre, liens, usage, taille et motifs.

## Détails personnels à sortir du catalogue public

| Ressource | Contenu |
|---|---|
| rule user `workstation` | IP du VPS, utilisateurs système, chemins de clé SSH, nom de la seconde machine |
| skill user `laptop`, `workstation-setup` | chemins `C:\Users\…`, nom d'utilisateur, nom de machine |
| hook studio `session-start` ; hooks user `session-start`, `memory-recall` | chemins Windows (`AppData`) |
| rules user `memory`, `sandbox-recette` ; rules projet `offline-sync` ; agent `migration-reviewer` | noms de services internes |
| 3 hooks, 2 agents, plusieurs profils et skills | références à OpenCode |

## Inventaire complet

### agent_definition (23)

| Clé | Portée | Version | Usage prouvé | Verdict | Motif |
|---|---|---|---|---|---|
| contract-guardian | project | 3 | liaison ; 218 lancements | garder | projet studio-os, hors catalogue |
| dashboard-a11y | project | 3 | 11 | garder | projet studio-os |
| migration-reviewer | project | 3 | 44 | garder | projet studio-os |
| studio-architect | project | 3 | liaison ; 30 | garder | projet studio-os |
| studio-tester | project | 3 | liaison ; 116 | garder | projet studio-os |
| sync-debugger | project | 3 | liaison ; 0 lancement | supprimer | aucun usage sur 30 jours |
| chef-marketing | studio | 1 | 16 | personnel | marketing, cite des outils du poste |
| devops | studio | 1 | 0 | supprimer | aucun usage |
| game-tester | studio | 1 | 0 (créé le 24/12) | personnel | remplace godot-tester |
| godot-tester | studio | 1 (deprecated) | obsolète | supprimer | déjà déprécié, remplacé par game-tester |
| graphiste | studio | 3 | 29 | personnel | production créative, pas une feature Studi'OS |
| monteur-video | studio | 1 | 8 | personnel | production créative |
| reader | studio | 1 | 59 | réécrire | catalogue : lecture |
| reviewer | studio | 2 | 1329 | réécrire | catalogue : relecture |
| sound-designer | studio | 2 | 17 | personnel | production créative |
| technical-artist | studio | 2 | 0 (créé le 24/12) | personnel | pack jeu de l'associé, trop récent pour juger |
| verifier | studio | 1 | 12 | réécrire | catalogue : vérification |
| worker | studio | 1 | 374 | réécrire | catalogue : exécution |
| haiku-reader-fallback | user | 1 | 0 et 8 | supprimer | repli d'OpenCode, abonnement résilié |
| haiku-worker-fallback | user | 1 | 0 et 8 | supprimer | repli d'OpenCode, abonnement résilié |
| reader | user | 1 | couvert par la version studio | fusionner | variantes liées à l'outillage du poste |
| verifier | user | 1 | couvert par la version studio | fusionner | variantes liées à l'outillage du poste |
| worker | user | 1 | couvert par la version studio | fusionner | variantes liées à l'outillage du poste |

### hook (14)

| Clé | Portée | Version | Usage prouvé | Verdict | Motif |
|---|---|---|---|---|---|
| protect-files | project | 1 | présents dans le dépôt | garder | projet studio-os |
| ruff-on-edit | project | 1 | présents dans le dépôt | garder | projet studio-os |
| git-guard | studio | 1 | projetés sur le poste | réécrire | catalogue ; retirer OpenCode et les chemins Windows |
| session-start | studio | 2 | projetés sur le poste | réécrire | catalogue ; retirer OpenCode et les chemins Windows |
| stop-check | studio | 1 | projetés sur le poste | réécrire | catalogue ; retirer OpenCode et les chemins Windows |
| git-guard | user | 1 | projetés sur le poste | fusionner | doublon de la version studio |
| graphify-post-tool | user | 5 | branchés | personnel | dépend d'une installation locale de Graphify |
| graphify-pre-tool | user | 5 | branchés | personnel | dépend d'une installation locale de Graphify |
| graphify-session-start | user | 2 | branchés | personnel | dépend d'une installation locale de Graphify |
| graphify-stop | user | 5 | branchés | personnel | dépend d'une installation locale de Graphify |
| memory-recall | user | 7 | branché | personnel | dépend d'AI-Memory |
| rtk-gate | user | 1 (deprecated) | non branché | supprimer | déjà déprécié |
| session-start | user | 1 | projetés sur le poste | fusionner | doublon de la version studio |
| stop-check | user | 1 | projetés sur le poste | fusionner | doublon de la version studio |

### model_profile (17)

| Clé | Portée | Version | Usage prouvé | Verdict | Motif |
|---|---|---|---|---|---|
| architecture-deep | project | 1 | aucun lien | supprimer | orphelin |
| coding-standard | project | 1 | aucun lien | supprimer | orphelin |
| contract-guardian-profile | project | 1 | lié à un agent gardé | garder | projet studio-os |
| dashboard-a11y-profile | project | 1 | lié à un agent gardé | garder | projet studio-os |
| migration-reviewer-profile | project | 1 | lié à un agent gardé | garder | projet studio-os |
| studio-architect-profile | project | 1 | lié à un agent gardé | garder | projet studio-os |
| studio-tester-profile | project | 1 | lié à un agent gardé | garder | projet studio-os |
| sync-debugger-profile | project | 1 | lié à un agent supprimé | supprimer | sans objet |
| single-agent | studio | 1 | 4 agents liés | réécrire | catalogue |
| light-reader | user | 1 | aucun lien | supprimer | orphelin |
| local-hub | user | 1 | aucun lien | supprimer | orphelin |
| opencode-code | user | 1 | aucun lien | supprimer | OpenCode résilié |
| opencode-debug | user | 1 | aucun lien | supprimer | OpenCode résilié |
| opencode-design | user | 1 | aucun lien | supprimer | OpenCode résilié |
| opencode-docs | user | 1 | aucun lien | supprimer | OpenCode résilié |
| opencode-refactor | user | 1 | aucun lien | supprimer | OpenCode résilié |
| opencode-tests | user | 1 | aucun lien | supprimer | OpenCode résilié |

### rule (20)

| Clé | Portée | Version | Usage prouvé | Verdict | Motif |
|---|---|---|---|---|---|
| contracts | project | 2 | liées aux agents ; projetées | garder | projet studio-os |
| database | project | 2 | liées aux agents ; projetées | garder | projet studio-os |
| mcp-tools | project | 2 | liées aux agents ; projetées | garder | projet studio-os |
| offline-sync | project | 2 | liées aux agents ; projetées | garder | projet studio-os |
| python-conventions | project | 2 | liées aux agents ; projetées | garder | projet studio-os |
| storage-transfers | project | 2 | liées aux agents ; projetées | garder | projet studio-os |
| testing | project | 2 | liées aux agents ; projetées | garder | projet studio-os |
| code-minimal | studio | 2 | chargée à chaque session | garder | déjà générique |
| core | studio | 3 | chargées à chaque session | réécrire | catalogue, version courte et générique |
| git-flow | studio | 10 | chargées à chaque session | réécrire | catalogue, version courte et générique |
| memory | studio | 2 | chargées à chaque session | réécrire | catalogue, version courte et générique |
| routing | studio | 2 | chargées à chaque session | réécrire | catalogue, version courte et générique |
| studio-protocol | studio | 1 | chargées à chaque session | réécrire | catalogue, version courte et générique |
| studio-workflow | studio | 6 | chargée à chaque session | fusionner | à fondre dans studio-protocol |
| adhd-mode | user | 2 | chargées à chaque session | personnel | préférences et poste |
| graphify-routing | user | 5 | chargées à chaque session | personnel | préférences et poste |
| memory | user | 6 | chargées à chaque session | personnel | préférences et poste |
| routing | user | 8 | chargée à chaque session | personnel | préférences ; retirer OpenCode |
| sandbox-recette | user | 1 | chargées à chaque session | personnel | préférences et poste |
| workstation | user | 14 | chargées à chaque session | personnel | préférences et poste |

### skill (42)

| Clé | Portée | Version | Usage prouvé | Verdict | Motif |
|---|---|---|---|---|---|
| alembic-migration | project | 2 | lié à migration-reviewer | garder | projet studio-os |
| contract-change | project | 2 | 24 | garder | projet studio-os |
| graphify | project | 2 | 20 ; lié | fusionner | 92 000 caractères, doublon de la version user |
| offline-sync-testing | project | 2 | 3 ; lié | garder | projet studio-os |
| openapi-sync | project | 2 | 14 | garder | projet studio-os |
| studio-context | project | 2 | doublon | supprimer | masque la version studio |
| studio-decision | project | 1 | doublon | supprimer | masque la version studio |
| studio-handoff | project | 2 | doublon | supprimer | masque la version studio |
| studio-task | project | 3 | doublon | supprimer | masque la version studio |
| asset-2d | studio | 2 | 11, 3, 5, 4 | personnel | production créative |
| asset-3d | studio | 3 | 11, 3, 5, 4 | personnel | production créative |
| delegate | studio | 1 | 5 | réécrire | catalogue |
| game-design | studio | 1 | 2, 2, 3, 0, 0 | personnel | pack jeu de l'associé |
| game-engine | studio | 1 | 2, 2, 3, 0, 0 | personnel | pack jeu de l'associé |
| game-feel | studio | 1 | 2, 2, 3, 0, 0 | personnel | pack jeu de l'associé |
| game-localization | studio | 1 | 2, 2, 3, 0, 0 | personnel | pack jeu de l'associé |
| game-ux | studio | 1 | 2, 2, 3, 0, 0 | personnel | pack jeu de l'associé |
| itch-io-publish | studio | 1 | 0 | supprimer | aucun usage |
| new-project | studio | 4 | 4 | réécrire | catalogue |
| next | studio | 9 | 561 | réécrire | catalogue |
| phase | studio | 3 | 121 | réécrire | catalogue |
| pixel-art-direction | studio | 1 (deprecated) | obsolète | supprimer | déjà déprécié |
| release | studio | 5 | 56 | réécrire | catalogue |
| retour-sandbox | studio | 5 | 0 | personnel | propre à la Binaweb Sandbox |
| review-pr | studio | 2 | 0 | réécrire | revue de PR, utile au public |
| roadmap-builder | studio | 3 | 21 | réécrire | catalogue |
| sound-design | studio | 3 | 11, 3, 5, 4 | personnel | production créative |
| studio-context | studio | 1 | 0 appel nommé | réécrire | cœur du protocole |
| studio-decision | studio | 1 | 0 appel nommé | réécrire | cœur du protocole |
| studio-handoff | studio | 1 | 10 et 24 | réécrire | cœur du protocole |
| studio-task | studio | 3 | 10 et 24 | réécrire | cœur du protocole |
| tiktok-pipeline | studio | 1 | 11, 3, 5, 4 | personnel | production créative |
| triage | studio | 2 | 0 | supprimer | aucun usage |
| workstation-setup | studio | 1 | 1 | réécrire | accueil d'un nouvel utilisateur |
| delegate | user | 1 | 5 | fusionner | dans la version studio |
| delegate-local | user | 1 | 6 | personnel | hub local |
| dispatch-team | user | 1 | 35 (avant résiliation) | supprimer | OpenCode résilié |
| graphify | user | 5 | 20 et 42 | personnel | outillage local |
| graphify-workstation | user | 8 | 20 et 42 | personnel | outillage local |
| i-have-adhd | user | 1 | 0 appel nommé | personnel | préférence |
| laptop | user | 1 | 30 | personnel | seconde machine |
| workstation-setup | user | 4 | 1 | personnel | poste ; chemins et nom personnels |

### workflow (6)

| Clé | Portée | Version | Usage prouvé | Verdict | Motif |
|---|---|---|---|---|---|
| feature-validation | project | 1 | aucune résolution tracée | supprimer | inutilisé |
| hotfix | studio | 2 | aucune résolution tracée | réécrire | catalogue, aligné sur les skills |
| new-project | studio | 1 | aucune résolution tracée | réécrire | catalogue, aligné sur les skills |
| phase | studio | 2 | aucune résolution tracée | réécrire | catalogue, aligné sur les skills |
| release | studio | 2 | aucune résolution tracée | réécrire | catalogue, aligné sur les skills |
| task | studio | 2 | aucune résolution tracée | réécrire | catalogue, aligné sur les skills |

## À supprimer — liste finale, exécutée le 2026-12-29 (55)

Liste triée par le propriétaire. Elle remplace la liste de 35 validée le 2026-12-27.

| Verdict | Type | Portée | Clé | Identifiant |
|---|---|---|---|---|
| supprimer | agent_definition | project | dashboard-a11y | `46f642f2-f530-4dcb-9e61-f0408577ba90` |
| supprimer | agent_definition | project | studio-tester | `c79ed806-05e4-40d8-90b0-ed4a7fc0168e` |
| supprimer | agent_definition | project | sync-debugger | `321c27ba-862e-4925-8e63-42fb775c95b1` |
| supprimer | agent_definition | studio | chef-marketing | `eea538d7-7f01-4853-854e-35a9a67f0dfd` |
| supprimer | agent_definition | studio | devops | `d12449f7-24b1-4d44-82ba-4d34caf4f889` |
| supprimer | agent_definition | studio | godot-tester | `1851c54a-6b40-42ad-9704-b3eab5bc0a65` |
| supprimer | agent_definition | studio | monteur-video | `66cb1d65-9f8e-40fd-a7a7-b40874a46a8b` |
| supprimer | agent_definition | user | haiku-reader-fallback | `39e9406d-9d69-449b-ad9b-5a0ea9cef81f` |
| supprimer | agent_definition | user | haiku-worker-fallback | `c4c6a72d-5e22-4cd6-bcbf-dc2f80d6b909` |
| supprimer | agent_definition | user | reader | `d9df9c32-ddee-43d7-9b18-6f49065d8cee` |
| supprimer | agent_definition | user | verifier | `6f563242-e5f0-4220-b55f-1a4c2543bf77` |
| supprimer | agent_definition | user | worker | `410d4b39-ffed-437e-b347-b76a442f374b` |
| supprimer | hook | studio | stop-check | `b1996845-7a9d-4ee1-8d69-ba0f4a4ea4bd` |
| supprimer | hook | user | git-guard | `5bd7a38b-c27c-4b44-a38e-62dc9390f3f3` |
| supprimer | hook | user | rtk-gate | `47d6ded5-5077-4097-96c5-b4db3bb0e321` |
| supprimer | hook | user | session-start | `4b940b0c-c9d6-45ff-8e19-a48c2fd4e14f` |
| supprimer | hook | user | stop-check | `622ffeca-f6b2-4330-a183-08006cddee7b` |
| supprimer | model_profile | project | architecture-deep | `aba4924b-d620-4162-ba78-10c9de342b5e` |
| supprimer | model_profile | project | coding-standard | `50fcf0b2-c135-4026-8116-0a4dd8c7476b` |
| supprimer | model_profile | project | studio-tester-profile | `e88633cd-cb6c-4fd7-b598-fa0bf182cf21` |
| supprimer | model_profile | project | sync-debugger-profile | `0cdbcbe4-c0ff-41cd-98d6-261985dd2650` |
| supprimer | model_profile | user | light-reader | `c288f46f-3274-47c1-ac11-4f4e63c0289b` |
| supprimer | model_profile | user | local-hub | `d52c34fe-75b0-488b-9699-2dfb42895acc` |
| supprimer | model_profile | user | opencode-code | `44059cbb-6d33-4fcc-9198-21eb204f4eb2` |
| supprimer | model_profile | user | opencode-debug | `a36c3618-e92c-4b4c-9673-a62b010196b1` |
| supprimer | model_profile | user | opencode-design | `5eada241-638d-45c6-821e-63aad96ac122` |
| supprimer | model_profile | user | opencode-docs | `89459758-9b3c-49a6-9f80-7b348702c9fd` |
| supprimer | model_profile | user | opencode-refactor | `3953eacf-2bbf-4c9c-9a9e-154d1c792986` |
| supprimer | model_profile | user | opencode-tests | `9dd6bb56-f8e0-47c1-b9eb-96a1537c63a2` |
| supprimer | rule | project | offline-sync | `4a2ed425-07f1-45b7-afe5-6ece87891dba` |
| supprimer | rule | project | storage-transfers | `d68b1a67-028d-49ff-9c19-be662d1746f1` |
| supprimer | rule | studio | memory | `de67da2d-07a4-4d26-a091-5831a0be2c56` |
| supprimer | rule | studio | routing | `59f6acd2-b2ab-419f-9f3a-ddad799fbcbc` |
| supprimer | rule | studio | studio-workflow | `6df54d97-e131-45f7-80c5-06b1399635c4` |
| supprimer | rule | user | routing | `ca5f62c1-ec46-47a5-9f85-d6f718c7dd15` |
| supprimer | rule | user | workstation | `befe709b-98bd-4e9a-94bc-cd4b7e2eca1b` |
| supprimer | skill | project | studio-context | `8ee7a565-b47d-4862-b853-0bf47af94929` |
| supprimer | skill | project | studio-decision | `7f9a9b16-9979-4130-89c4-5e9aeb6b7e9c` |
| supprimer | skill | project | studio-handoff | `a3ffd1a9-df35-411b-865d-fe3191dbc000` |
| supprimer | skill | project | studio-task | `b841a35d-f7c6-487a-8052-a1604c8001ea` |
| supprimer | skill | studio | itch-io-publish | `ecb40d86-7573-4fe4-9029-759baa395328` |
| supprimer | skill | studio | new-project | `a79864cb-98f6-45a9-bf25-6bea70cbce30` |
| supprimer | skill | studio | pixel-art-direction | `ececd58b-8bd5-426f-84da-41a05e24b84b` |
| supprimer | skill | studio | review-pr | `3c17c243-0753-425d-bd45-0448731e6b41` |
| supprimer | skill | studio | roadmap-builder | `b4224766-f5e4-4a9c-a056-169a402177c7` |
| supprimer | skill | studio | tiktok-pipeline | `9c52e976-179e-4418-887b-7c89f54964a3` |
| supprimer | skill | studio | triage | `5715cb6a-11d4-4349-980f-584723b17085` |
| supprimer | skill | studio | workstation-setup | `5b1ae469-4a7a-4af5-ba60-acd55e9072ba` |
| supprimer | skill | user | dispatch-team | `b1a4e50e-0a96-4f2e-aefe-5458c6421e42` |
| supprimer | skill | user | graphify | `329a60fd-5834-4c9a-a955-fc4a1b580ece` |
| supprimer | skill | user | graphify-workstation | `e79097a0-b368-4fc4-a182-661f4c8147b5` |
| supprimer | skill | user | retour-sandbox | `c21a9a77-5c7d-4333-a6a5-07bcc4072079` |
| supprimer | skill | user | workstation-setup | `36927bf4-e62e-4a82-ab63-a21784ac0532` |
| supprimer | workflow | project | feature-validation | `5b06d2b8-6085-4a29-a6b6-eb988ee3447a` |
| supprimer | skill | user | delegate | `b6271ab9-98de-407c-8006-355b0eb6d583` |

### Exécution du 2026-12-29

- Sauvegarde `20261229T152128Z` restaurée à blanc (156 ressources, 313 versions, 161 liens, 0 verrou, 4 liaisons, schéma 0069), puis répétition sur la copie : 0 référence orpheline.
- Sauvegarde `20261229T164337Z` prise juste avant la purge.
- `--apply 235` : 235 lignes, 0 blocage, 55 ressources ; liaisons `studio-tester` et `sync-debugger` retirées.
- Après purge : 101 ressources, 195 versions, 101 liens, 0 verrou, services sains.
- Depuis : `workstation`, `delegate`, `workstation-setup`, `git-guard`, `session-start` et `stop-check` republiés en portée user.

## Vigilances pour la suppression en base (s0c)

- Ordre : liaisons d'exécution (`runtime_bindings`, par clé), liens, verrous, versions, puis ressources. `derived_from_resource_id` référence aussi les ressources.
- La liaison d'exécution `sync-debugger` disparaît avec l'agent.
- Supprimer les skills projet `studio-*` fait résoudre la version studio dans ce dépôt : resynchroniser les adaptateurs ensuite.
- Re-projeter les postes, sinon les fichiers locaux supprimés restent actifs.
- Sauvegarde de la base avant toute suppression.

### Procédure (`scripts/library_reset.py`)

Sur le serveur, à la racine du dépôt déployé. `<studio>` = identifiant du studio audité.

Prérequis : image `api` reconstruite avec ce script (déploiement, ou `docker compose -f docker/docker-compose.yml build api`).

1. Sauvegarde : `docker/backup.sh <dossier>`, puis restauration à blanc dans une base jetable, depuis `docker/` avec `.env` chargé :
   `docker compose exec -T postgres createdb -U "$POSTGRES_USER" reset_copy`
   `docker compose exec -T postgres pg_restore -U "$POSTGRES_USER" -d reset_copy --no-owner < <dossier>/<horodatage>/postgres/studio.dump`
2. Répétition sur la copie : commandes des étapes 3 et 5 avec `-e STUDIO_DATABASE_URL=<URL du compose, base reset_copy>` avant `api`. Sans cette option, elles visent la production. Supprimer ensuite la copie (`dropdb ... reset_copy`).
3. Simulation en production :
   `docker compose -f docker/docker-compose.yml run --rm --no-deps -v "$PWD/docs/audit-library.md:/app/audit-library.md:ro" api python scripts/library_reset.py audit-library.md --studio-id <studio>`
4. Accord explicite du propriétaire sur la sortie de la simulation.
5. Même commande avec `--apply <total>` (le total affiché par la simulation).
6. Re-projeter les postes (`studio-client bootstrap sync`), puis `studio-client adapters check`.

Un `BLOQUANT` arrête tout : version conservée et utilisée (active, verrouillée, ou épinglée par une version utilisée) qui dépend d'une ressource listée (publier une version sans cette dépendance, déplacer le verrou), ou liaison d'exécution dont l'auteur est membre d'un autre studio.

Les liens des versions conservées non utilisées sont supprimés : réactiver l'une d'elles ne rétablit pas la dépendance.

## Couverture des features

Features : catalogue produit de `studio_discover_capabilities` (19). Couverture : outils MCP cités dans les rules, skills et agents **projetés sur ce poste** (recherche par nom d'outil). Un outil cité ne prouve pas que le texte suffit.

| Feature | Couverte par | État | À faire |
|---|---|---|---|
| Projets | new-project | partiel (initialisation) | — |
| Tâches | studio-task, next | partiel : créer, modifier et lier des tâches n'est cité nulle part | ajouter à studio-task (étape s5) |
| Roadmaps | roadmap-builder, phase, studio-workflow | couverte | — |
| Sessions et contexte | studio-task, studio-context, studio-handoff, studio-protocol | couverte | — |
| Vault | rule memory seule | partiel | **nouveau skill `studio-vault`** |
| Décisions | studio-decision | couverte, sauf « décisions fondatrices » (pas encore dans le produit) | compléter après s3 |
| Coordination | studio-task, next | couverte | — |
| Bibliothèque IA | studio-context (lecture) ; publication citée par la seule rule personnelle workstation | manque | **nouveau skill `studio-library`** (découvrir, personnaliser, publier) |
| Packs métier | aucune | manque | plus tard (lecture seule aujourd'hui) |
| Identités d'agents | aucune | manque | aucune définition nécessaire (géré au démarrage) |
| Runtimes et liaisons | aucune | manque | plus tard |
| Lancements | aucune | manque | à couvrir avec le blocage des tâches incomplètes (étape s4) |
| Transferts | aucune | manque | **nouveau skill `studio-transfer`** |
| Builds et CI | release | partiel | — |
| Configuration du poste | workstation-setup | couverte, à rendre générique | réécrire |
| Revue | studio-decision (file de revue), review-pr, agent reviewer | couverte | — |
| Activité | studio-context | partiel (chronologie non citée) | — |
| Consommation | aucune | manque | aucune définition (usage humain, dashboard) |
| Analyses de projet | aucune (le skill triage, à supprimer, ne l'appelle pas) | manque | plus tard |

## Catalogue public cible — validé le 2026-12-27 (34)

| Type | Définitions | Nombre |
|---|---|---|
| Rules | core, studio-protocol (reprend studio-workflow), git-flow, code-minimal, memory, routing | 6 |
| Skills existants | studio-task, studio-context, studio-decision, studio-handoff, next, phase, release, roadmap-builder, new-project, review-pr, delegate, workstation-setup | 12 |
| Skills nouveaux | studio-vault, studio-transfer, studio-library | 3 |
| Agents | reader, worker, verifier, reviewer | 4 |
| Hooks | session-start, stop-check, git-guard | 3 |
| Profil de modèle | single-agent | 1 |
| Workflows | task, phase, release, hotfix, new-project | 5 |

Hors catalogue : définitions du projet studio-os et définitions personnelles. `git-flow` et `routing` imposent une méthode de travail : à publier comme choix par défaut remplaçable, pas comme obligation. Hooks : désactivés par défaut, avec une interface de gestion à créer.

Ajout proposé le 2026-12-29 pour la couverture des features : skills `studio-execution` (runtimes, lancements) et `studio-analyse` (analyses, consommation), packs métier dans `studio-library` (36 définitions au lieu de 34).

## Risques des hooks distribués au public

Un hook est du code exécuté sur le poste de l'utilisateur.

- En place : consentement local par empreinte avant installation (`hook_sync.py`) ; portée studio modifiable par un admin seulement (`services/library.py`).
- Risque : un admin de studio hostile ou compromis publie un hook que ses membres acceptent sans le lire.
- Risque : le catalogue fourni par la plateforme n'a ni portée propre ni signature (la distribution reste à concevoir, étape s0b).
- Proposition : catalogue public limité aux 3 hooks ci-dessus, désactivés par défaut, avec script lisible affiché au consentement et sans accès réseau hors Studi'OS. Aucun de ces contrôles n'a été vérifié dans le code.
