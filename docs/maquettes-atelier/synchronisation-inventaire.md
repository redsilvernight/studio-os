# Synchronisation : inventaire des fonctions et écrans cibles (l8)

Référence : DEC-0528. Maquette : `synchronisation.html`. Maquette validée par le propriétaire ; écrans livrés en l9.

Relevé fait dans le code de la branche, au commit `6fdac5e3`. Chaque ligne donne sa source. Les lignes 94 à 98, ajoutées à la relecture, sont rangées dans leur groupe. « À créer » : la fonction est décidée par DEC-0528 mais n’est pas encore codée ; la source citée est alors le code à étendre.

Préfixes : `sc/` = `packages/studio-client/src/studio_client/` ; `api/` = `services/api/src/studio_api/routers/` ; `mcp/` = `services/mcp/src/studio_mcp/tools/` ; `ct/` = `packages/studio-contracts/src/studio_contracts/local/` ; `ui/` = `dashboard/src/`.

## Écrans cibles

| Écran | Où | Rôle |
|---|---|---|
| S1 Synchronisation | Réglages › Synchronisation (nouvel onglet) | Tout est à jour, ou les seules choses à décider ; le détail par portée est replié |
| S2 Choisir une version | fenêtre ouverte depuis S1 ou S4 | Un fichier modifié à la main ou inconnu : aucun choix coché d’avance, sauf « Garder mon fichier » pour un fichier inconnu |
| S3 Protections | Réglages › Synchronisation › Protections | Hooks : ce qui est actif, ce qui attend un accord |
| S4 Un projet | Réglages › Synchronisation › Projets | Ses dossiers, ses remplacements, ses versions fixées |
| S5 Ranger les fichiers de Studi’OS | étape unique, ouverte depuis S4 | Migration : aperçu, application, vérification, retour arrière |
| S6 Envois | Réglages › Synchronisation › Envois | File hors ligne, refus et échecs |

« Inchangé » : la fonction garde son écran actuel. « Écartée » : aucun écran dans la synchronisation, avec le motif.

## Tableau


### Library par portée (skills, rules, agents)

| N° | Fonction | Source | Écran actuel | Écran cible |
|---|---|---|---|---|
| 1 | Charger ce qui doit être installé (Library active, version gagnante) | `sc/skill_sync.py:163` fetch_skill_projections<br>`sc/projection_source.py:39` bundle_from_resolved<br>`sc/projection_source.py:65` fetch_projection_bundle | Fenêtre « Synchronisation du savoir-faire » | **S1**, liste par portée ; portée gagnante affichée |
| 2 | Priorité entre portées et contenu remplacé | `sc/context/library.py:264` _apply_shadowing<br>`sc/projection_source.py:168` _with_project_skills | aucun | **S1**, mention « remplace la version du studio » ; **S4** dans un projet |
| 3 | Comparer poste et Library (à jour, manquant, ancien, modifié, non géré) | `sc/skill_sync.py:212` plan_skill_sync<br>`sc/drift.py:56` classify_state<br>`sc/drift.py:74` divergence_state | Pastille en pied de barre | **S1**, état de chaque élément |
| 4 | Installer et mettre à jour (écriture protégée, manifeste) | `sc/skill_sync.py:451` apply_skill_sync<br>`sc/skill_sync.py:728` _verify_plan_is_fresh<br>`sc/daemon/skills_bridge.py:1332` apply_skills<br>`sc/daemon/skills_bridge.py:511` apply_definition_sync | Fenêtre « Synchronisation du savoir-faire », bouton de synchronisation | **S1**, automatique ; bouton « Vérifier maintenant » |
| 5 | Aperçu avant écriture et différences | `sc/skill_sync.py:408` diff_skill_plan<br>`sc/daemon/skills_bridge.py:1279` preview_skills<br>`ui/skillsSync.ts:333` loadPreview | Fenêtre « Synchronisation du savoir-faire » | **S2**, seulement s’il y a un choix à faire |
| 6 | Vérification seule | `sc/daemon/skills_bridge.py:797` check_skills<br>`ui/views/integrations.ts:220` skillsHtml | Réglages › Moteurs IA › Connexions IA, « Skills de la bibliothèque sur cet ordinateur » | **S1** |
| 7 | État courant et dates de dernière vérification | `sc/daemon/skills_bridge.py:1573` skills_status<br>`ui/skillsSync.ts:207` skillsDetailHtml | Fenêtre « Synchronisation du savoir-faire » | **S1**, en-tête |
| 8 | Synchronisation automatique : passage, mise en attente, marche/arrêt | `sc/daemon/skills_bridge.py:1648` _AutoSyncRunner<br>`sc/daemon/skills_bridge.py:1830` start_auto_sync<br>`sc/daemon/skills_bridge.py:1842` mark_update_pending<br>`sc/daemon/skills_bridge.py:1619` configure_skills | Fenêtre « Synchronisation du savoir-faire », bouton marche/arrêt | **S1**, « Réglages et sauvegardes » (replié) |
| 9 | Écoute des changements de la Library | `sc/daemon/library_events.py:33` LibraryEventWatcher | aucun | **S1**, implicite : « Vérifié il y a 2 min » |
| 10 | Retrait d’un élément retiré de la Library | `sc/skill_sync.py:351` plan_skill_uninstall<br>`sc/skill_sync.py:833` _plan_removed_files<br>`sc/skill_sync.py:663` _plan_retired_targets | Fenêtre « Synchronisation du savoir-faire » | **S1**, « Derniers changements » (replié) |
| 11 | Pastille, bandeau et message court | `ui/skillsSync.ts:180` skillsIndicatorHtml<br>`ui/skillsSync.ts:271` syncAlert<br>`ui/skillsSync.ts:292` notifyIfChanged | Pied de barre, haut de page, message court | Un seul indicateur en pied de barre, qui ouvre **S1** ; bandeau seulement si une décision est attendue |
| 12 | Voir le contenu d’un élément | `ui/skillsSync.ts:157` nameList | Fenêtre « Synchronisation du savoir-faire » | **S1**, lien vers la fiche dans Connaissances |
| 13 | Lien ou copie de chaque fichier (DEC-0528, points 4 à 6) | `sc/skill_sync.py:780` _assert_no_symlink | aucun (à créer, l2) | **S1**, mention « copie » sans alerte ; jonction ou lien refusé : **S1**, « À régler » |
| 14 | Fichier ouvert ailleurs : « à réessayer » (DEC-0528, point 5) | `sc/skill_sync.py:451` apply_skill_sync | aucun (à créer, l2) | **S1**, « À réessayer », nouvel essai automatique |

### Conflits et fichiers modifiés localement

| N° | Fonction | Source | Écran actuel | Écran cible |
|---|---|---|---|---|
| 15 | Détecter un fichier modifié à la main | `sc/skill_sync.py:212` plan_skill_sync<br>`sc/bootstrap.py:370` plan_divergences | Fenêtre « Synchronisation du savoir-faire » | **S1**, « À décider » |
| 16 | Choisir une version : prendre celle du studio, garder la mienne sur cet ordinateur, garder la mienne pour moi seul | `ui/skillsSync.ts:115` skillRowHtml<br>`sc/daemon/skills_bridge.py:1135` _publish_override (portée personnelle) | Fenêtre « Synchronisation du savoir-faire » | **S2**, les trois choix sont conservés. L’étape « Vérifier les choix » (`ui/skillsSync.ts:200` confirmationGroupHtml) est retirée : elle récapitulait un lot de choix, alors que S2 traite un seul fichier, décrit l’effet sous chaque choix et n’active « Valider » qu’après un choix. À créer : retenir « sur cet ordinateur » jusqu’à la prochaine version (aujourd’hui le fichier reste compté en conflit) |
| 17 | Brouillons de versions personnelles | `sc/daemon/skills_bridge.py:1013` override_drafts | aucun | **S2**, choix « pour moi » |
| 94 | Publier sa version pour tout le studio | `api/library.py:87` création (portée studio : rôle `admin`)<br>`sc/daemon/skills_bridge.py:1135` _publish_override (à étendre) | aucun depuis la synchronisation (à créer) | **S2**, « Publier pour tout le studio… » puis confirmation ; masqué sans le rôle `admin` |
| 95 | Conflit sur un contenu du projet, et publication pour tout le projet | `api/library.py:87` création (portée projet)<br>`sc/daemon/project_projections.py:192` status | aucun (à créer, l3) | **S2** ouverte depuis **S4** : « Prendre celle du projet », « Garder la mienne, pour moi seul », « Publier pour tout le projet… » ; masqué sans droit d’écriture sur le projet ; retour sur **S4** |
| 18 | Revenir à la version commune | `sc/daemon/skills_bridge.py:592` revert_override<br>`sc/cli.py:2218` | CLI `skills revert` | **S1**, portée Personnel, « Revenir à la version du studio » |
| 19 | Contenu illisible (fichier non texte) | `ui/skillsSync.ts:88` unreadablePaths | Fenêtre « Synchronisation du savoir-faire » | **S2**, « Prendre celle du studio » ou « Garder la mienne sur cet ordinateur » seulement, avec le conseil de réenregistrer en UTF-8 |
| 20 | Fichier non géré au même emplacement | `sc/skill_sync.py:212` plan_skill_sync | Fenêtre « Synchronisation du savoir-faire » | **S2**, variante « fichier inconnu » |
| 21 | Fusionner une version personnalisée avec la nouvelle version | `sc/library_merge.py:9` merge_texts<br>`api/library.py:206` get_library_merge_preview<br>`api/library.py:235` apply_library_merge<br>`ui/views/libraryMerge.ts:298` renderLibraryMerge | Connaissances › fiche d’un contenu | Inchangé : Connaissances. **S1**, portée Personnel : « Fusionner dans Connaissances » sur toute version qui remplace celle du studio ou de Studi’OS. Écart : le lien ouvre la liste, pas la fiche, et reste affiché sans nouvelle version de départ ; `sync.overview` ne donne ni l’une ni l’autre, ni les versions de projet |
| 22 | Copie de sécurité avant remplacement | `sc/skill_sync.py:748` _backup_path<br>`sc/projection_backups.py:65` prepare_projection_backup<br>`sc/daemon/skills_bridge.py:1272` _restore_after_failure | aucun | **S1**, « Réglages et sauvegardes » |
| 23 | Restaurer une sauvegarde du poste | `sc/projection_backups.py:104` list_projection_backups<br>`sc/projection_backups.py:112` restore_projection_backup | CLI `library restore` | **S1**, fenêtre « Restaurer une sauvegarde » |

### Projections de projet et bootstrap

| N° | Fonction | Source | Écran actuel | Écran cible |
|---|---|---|---|---|
| 24 | État des dossiers du projet (absent, ancien, modifié) | `sc/daemon/project_projections.py:46` repo_targets<br>`sc/daemon/project_projections.py:192` status<br>`sc/daemon/project_projections.py:70` mark_project_updates_pending | « Dépôts du projet à mettre à jour » | **S4** ; résumé dans **S1**, portée Projet |
| 25 | Mettre à jour un dossier de projet | `sc/daemon/project_projections.py:98` apply_project_update<br>`ui/projectProjections.ts:31` projectProjectionsHtml | « Dépôts du projet à mettre à jour », accord par dépôt | **S4**, automatique (DEC-0528) |
| 26 | Exclusions Git (`.gitignore`, puis `info/exclude`) | `sc/daemon/project_projections.py:128` write_gitignore_block | aucun | **S4**, détails techniques ; changement unique montré dans **S5** |
| 27 | Générer, contrôler et écrire les fichiers du projet | `sc/bootstrap.py:163` make_manifest<br>`sc/bootstrap.py:225` plan_files<br>`sc/bootstrap.py:304` observe<br>`sc/bootstrap.py:435` apply_files<br>`sc/bootstrap.py:570` sync<br>`api/bootstrap_plan.py:41` build_bootstrap_plan | CLI `bootstrap init`, `check`, `sync` | **S4** |
| 28 | Voir les différences | `sc/bootstrap.py:401` diff_text | CLI `bootstrap diff` | **S2** |
| 29 | Annuler la dernière synchronisation du projet | `sc/bootstrap.py:559` list_backups<br>`sc/bootstrap.py:515` rollback | CLI `bootstrap rollback` | **S1**, « Restaurer une sauvegarde » ; **S5** pour la migration |
| 30 | Bloc géré de CLAUDE.md et AGENTS.md | `sc/bootstrap.py:652` _merge_block | CLI `bootstrap sync` | **S5**, étape à part (fichiers suivis par Git) |
| 31 | Rechercher un chemin personnel ou un secret dans les fichiers partagés | `sc/team_rebuild.py:68` scan_committed_files | CLI `bootstrap scan` | **S5**, contrôle avant application |
| 32 | Reconstruire un poste depuis un dépôt cloné | `sc/team_rebuild.py:89` rebuild | CLI `bootstrap rebuild` | Écartée : la synchronisation automatique fait ce travail. La CLI reste pour l’automatisation |
| 33 | Raccorder l’accès Studio OS dans le projet | `sc/bootstrap_workspace.py:105` wire_mcp | CLI `bootstrap sync --wire-mcp` | Écartée : raccordement d’outil, déjà dans Réglages › Moteurs IA › Connexions IA |
| 34 | Contrôler les adaptateurs du projet | `sc/adapters_check.py:20` check_adapters | CLI `adapters check` | **S4** |
| 35 | Lister et exporter un adaptateur | `sc/cli.py:2172`<br>`sc/cli.py:2176` | CLI `adapters list`, `export` | Écartée : outil de développeur, sans décision pour l’utilisateur |
| 36 | Protocole commun | `sc/projection_source.py:204` _fetch_protocol | aucun | **S1**, élément « fourni » comme les autres |
| 37 | Rules sans rattachement | `sc/projection_source.py:141` _with_unbound_rules | aucun | **S1**, même liste |
| 38 | Skill renommé `<clé>-projet`, rule masquée (DEC-0528, point 2) | `sc/projection_source.py:168` _with_project_skills | aucun (à créer, l3) | **S4**, « Remplacements dans ce projet » |
| 39 | Session ouverte dans un sous-dossier (DEC-0528, point 2) | `sc/follow_check.py:80` check_followed | aucun (à créer, l3) | **S4**, avertissement avec le dossier à ouvrir |
| 40 | Fichier généré encore suivi par Git, ou fichier manuel masqué (DEC-0528, point 8) | `sc/daemon/project_projections.py:192` status | aucun (à créer, l3/l4) | **S4**, « À régler » ; renvoi vers **S5** |

### Hooks et consentements

| N° | Fonction | Source | Écran actuel | Écran cible |
|---|---|---|---|---|
| 41 | Lister les protections et leur état | `sc/daemon/hooks_bridge.py:286` list<br>`ui/views/hooks.ts:208` hookListHtml | Réglages › Moteurs IA › Automatismes | **S3** |
| 42 | Lire le détail avant accord (script, moments, commandes) | `sc/daemon/hooks_bridge.py:307` get<br>`ui/views/hooks.ts:186` hookDetailHtml<br>`ui/views/hooks.ts:160` changesHtml | Réglages › Moteurs IA › Automatismes | **S3**, fenêtre d’accord : effet bloquant et délai (`ui/views/hooks.ts:192`), alerte de caractères invisibles (`ui/views/hooks.ts:71` HIDDEN, `ui/views/hooks.ts:138` codeHtml) visibles sans déplier ; script complet replié |
| 43 | Donner son accord à l’empreinte exacte | `sc/hook_sync.py:377` hook_fingerprint<br>`sc/hook_sync.py:300` match_approved<br>`sc/daemon/hooks_bridge.py:347` enable | Automatismes ; CLI `hooks-library sync --consent` | **S3**, « Autoriser » |
| 44 | Refuser ou désactiver | `sc/daemon/hooks_bridge.py:366` disable<br>`sc/hook_sync.py:1092` _load_disabled | Automatismes ; CLI `hooks-library sync --disable` | **S3**, « Refuser », puis « Revoir ma décision ». À créer : redemander à la version suivante ; `_load_disabled` ne garde que la clé, sans version ni empreinte |
| 45 | Nouvelle version en attente d’accord | `sc/hook_sync.py:1081` _load_consents<br>`sc/hook_sync.py:1099` _load_approved | Réglages › Moteurs IA › Automatismes, « à approuver de nouveau » | **S3**, « Modifié » : l’ancienne version reste active |
| 46 | Script modifié sur place | `sc/daemon/hooks_bridge.py:139` _modified<br>`sc/daemon/hooks_bridge.py:122` _on_disk | Réglages › Moteurs IA › Automatismes | **S1**, première alerte de « À décider » ; **S3**, différence visible, « Rétablir la version approuvée » ou « Désactiver » |
| 47 | Protection retirée de la Library | `sc/daemon/hooks_bridge.py:217` _retired | Réglages › Moteurs IA › Automatismes | **Changement de comportement (critère l2)** : retrait automatique, alors qu’aujourd’hui elle reste active jusqu’à une désactivation à la main. Annoncé dans **S1**, « Derniers changements », et **S3**, « Retirée par le studio » |
| 96 | Protection approuvée absente du disque | `ct/library_hooks.py:40` MISSING<br>`sc/daemon/hooks_bridge.py:190` _summary<br>`ui/views/hooks.ts:115` installedNote<br>`ui/views/hooks.ts:217` hookListHtml | Automatismes, « Approuvé, mais non installé », bouton « Réinstaller » | **S3**, « Protection absente » : le contenu approuvé est réinstallé seul (à créer) ; « Réinstaller » si cela échoue |
| 48 | Aperçu, installation et fusion des réglages | `sc/hook_sync.py:441` plan_hook_sync<br>`sc/hook_sync.py:624` diff_hook_plan<br>`sc/hook_sync.py:650` apply_hook_sync<br>`sc/hook_sync.py:918` merge_claude_hooks | Automatismes ; CLI `hooks-library check`, `diff`, `sync` | **S3**, après accord |
| 49 | Refus d’écrire un état versionné | `sc/hook_sync.py:346` _refuse_versioned_state | message d’erreur | **S3**, erreur expliquée ; renvoi vers **S5** |
| 50 | Protection du projet inactive : même nom déjà installé (DEC-0528, point 2) | `sc/hook_sync.py:441` plan_hook_sync | aucun (à créer, l3) | **S4** et **S3**, « À signaler » : texte à copier et destinataire (un administrateur du studio) |
| 51 | Contrôle des hooks du client | `sc/daemon/hooks_check.py:53` check_hooks | Réglages › Moteurs IA › Connexions IA, vérification | **S3**, état de chaque protection |
| 52 | Hooks de suivi et garde du poste | `sc/hooks.py:403` detect_harnesses<br>`sc/hooks.py:443` deploy_hooks<br>`sc/hooks.py:497` guard_state<br>`sc/hooks.py:506` deploy_guard | CLI `setup-hooks` ; Connexions IA | Installation inchangée dans Réglages › Moteurs IA › Connexions IA ; état visible dans **S3** |
| 53 | Dépendances d’un hook entrant | `ui/libraryHooks.ts:89` loadIncomingHookDependencies | Connaissances › contenus | Inchangé : Connaissances (gestion du catalogue) |

### Verrous de version

| N° | Fonction | Source | Écran actuel | Écran cible |
|---|---|---|---|---|
| 54 | Fixer une version pour un projet, la libérer | `api/library.py:478` set_library_lock<br>`api/library.py:513` release_library_lock<br>`api/library.py:453` list_library_locks<br>`ui/views/library.ts:329` locksTableHtml<br>`ui/views/configuration.ts:51` createLibraryLock | Réglages › Avancé › Projet ; Connaissances | Inchangé : Réglages › Avancé ; lien « Régler dans Avancé » depuis **S4**, « Versions fixées » |
| 55 | Effet du verrou sur le poste | `sc/projection_source.py:127` _locks<br>`sc/context/library.py:264` _apply_shadowing | aucun | **S4**, « Versions fixées » |
| 56 | Verrou non appliqué (DEC-0528, point 3) | `sc/projection_source.py:127` _locks | aucun (à créer, l3) | **S4**, « Version fixée non appliquée » et pourquoi |
| 57 | Mises à jour des dépendances fixées | `api/library.py:267` dependency_updates<br>`sc/cli.py:2342` | CLI `library dependency-updates` ; Connaissances | Inchangé : Connaissances (choix d’auteur) |
| 58 | Aperçu d’un profil de travail | `sc/cli.py:2328` | CLI `library profile-preview` | Écartée : préparation d’un contenu, pas de la synchronisation |

### Dossiers de travail et worktrees

| N° | Fonction | Source | Écran actuel | Écran cible |
|---|---|---|---|---|
| 59 | Suivre un dossier, contrôler qu’il est suivi | `sc/daemon/workspace_watch.py:131` WorkspaceWatchSet<br>`sc/daemon/workspace_watch.py:98` probe_repo<br>`sc/follow_check.py:80` check_followed | Réglages › Dossiers ; CLI `workspaces check` | Ajout et réparation inchangés dans Dossiers ; état de synchronisation dans **S4** |
| 60 | Ajout automatique d’un dossier et son accord | `sc/auto_link.py:127` auto_link<br>`sc/auto_link.py:105` grant_consent<br>`sc/auto_link.py:112` revoke_consent | CLI `workspaces auto-link`, `auto-link-consent` | **S1**, « Réglages et sauvegardes » : interrupteur et explication |
| 61 | Dossiers détectés ou ignorés | `ui/views/workspacesPage.ts:145` detectedSectionHtml<br>`ui/views/workspacesPage.ts:177` ignoredSectionHtml<br>`ui/ignoredWorkspaces.ts:15` paintIgnoredAlert | Réglages › Dossiers et alerte | Inchangé : Dossiers |
| 62 | Préparer un worktree au lancement d’une tâche | `sc/daemon/launch_prepare.py:148` ensure_task_worktree | aucun | **S4**, « Copies de travail » : synchronisée avant la première session |
| 63 | Worktree sans ses protections (DEC-0528, point 9) | `sc/daemon/project_projections.py:46` repo_targets | aucun (à créer, l3) | **S4**, « Sans protection » |
| 64 | Nettoyer les worktrees terminés | `sc/daemon/worktree_retention.py:244` plan_cleanup<br>`sc/daemon/worktree_retention.py:283` apply_cleanup | CLI `worktrees prune` | Écartée de la synchronisation : suppression de travail, reste en CLI avec sa confirmation |
| 65 | Mémoire et analyse du code du dossier | `ui/views/workspaceFolderSetup.ts:346` renderFolderSetup | Réglages › Dossiers | Écartée : index local, rien n’est synchronisé ; reste dans Dossiers |

### Migration : ranger les fichiers de Studi’OS (DEC-0528, points 8 à 10)

| N° | Fonction | Source | Écran actuel | Écran cible |
|---|---|---|---|---|
| 66 | Aperçu des fichiers qui changent, et contrôle avant départ | `sc/bootstrap.py:225` plan_files<br>`sc/hook_sync.py:441` plan_hook_sync | aucun (à créer, l4) | **S5**, étape 1 |
| 67 | Installer, vérifier, puis retirer l’ancien réglage | `sc/hook_sync.py:918` merge_claude_hooks<br>`sc/hook_sync.py:650` apply_hook_sync | aucun (à créer, l4) | **S5**, étape 2. Écart : l’étape en cours est dite en texte, sans avancement par dossier (la commande ne le transmet pas) |
| 68 | Vérifier chaque copie de travail avant de la dire terminée | `sc/adapters_check.py:20` check_adapters | aucun (à créer, l4) | **S5**, étape 3 |
| 69 | Retour arrière | `sc/bootstrap.py:515` rollback<br>`sc/projection_backups.py:112` restore_projection_backup | aucun (à créer, l4) | **S5**, « Remettre comme avant » |

### File hors ligne et échecs

| N° | Fonction | Source | Écran actuel | Écran cible |
|---|---|---|---|---|
| 70 | Garder les envois quand le serveur est absent | `sc/outbox/store.py:253` enqueue_event<br>`sc/outbox/store.py:280` enqueue_mutation<br>`sc/outbox/store.py:294` enqueue_marker<br>`sc/outbox/store.py:220` pending_count<br>`sc/outbox/store.py:243` oldest_pending_at | Réglages › Application, « Rejeu de la file hors ligne » | **S6**, « En attente » ; **S1**, bandeau hors ligne |
| 71 | Rejouer les envois | `sc/outbox/replay.py:105` OutboxReplayer<br>`sc/outbox/replay.py:128` replay_ready | CLI `outbox` ; automatique | **S6**, automatique ; « Envoyer maintenant » |
| 72 | Écritures de notes en attente et conflit de version | `sc/knowledge/vault_outbox.py:24` VaultWriteQueue<br>`sc/outbox/replay.py:81` _is_vault_version_conflict | aucun | **S6**, « Note modifiée entre-temps » |
| 73 | Secret refusé dans une note | `sc/outbox/replay.py:88` _is_vault_secret_rejection | aucun | **S6**, « Refusé : contient un mot de passe ou une clé » |
| 74 | Accès au projet refusé | `sc/outbox/replay.py:65` is_project_access_denied<br>`sc/outbox/store.py:226` project_access_denied_since | aucun | **S6**, « Accès au projet retiré » |
| 75 | Envois définitivement en échec | `sc/outbox/store.py:346` move_to_dead_letter | aucun | **S6**, « En échec » |
| 76 | File liée à un autre compte | `sc/outbox/store.py:193` bind_identity<br>`sc/outbox/store.py:205` assert_identity<br>`sc/outbox/store.py:114` OutboxIdentityError | message d’erreur du client | **S6**, « Envois d’un autre compte » |
| 77 | Ancienne file : voir, mettre de côté, exporter, supprimer | `sc/outbox/legacy.py:47` inspect_legacy_outbox<br>`sc/outbox/legacy.py:73` quarantine_legacy_outbox<br>`sc/outbox/legacy.py:92` export_legacy_outbox<br>`sc/outbox/legacy.py:118` discard_legacy_outbox<br>`ui/views/application.ts:235` legacyOutboxHtml | Réglages › Application, « File d’attente héritée » (état seul) | **S6**, « Anciens envois mis de côté » ; suppression confirmée |
| 78 | Santé des services et connexion au serveur | `sc/daemon/heartbeat.py:26` HeartbeatDaemon<br>`ui/views/application.ts:220` healthRowsHtml<br>`ui/shellStatus.ts:162` summarizeShellStatus | Réglages › Application ; pied de barre | Diagnostic inchangé dans Application ; ligne « rejeu » déplacée en S6 |

### Studio Transfer

| N° | Fonction | Source | Écran actuel | Écran cible |
|---|---|---|---|---|
| 79 | Envoyer un fichier, reprendre un envoi interrompu | `sc/transfers.py:72` upload<br>`sc/transfers.py:96` _resume_or_start<br>`sc/outbox/store.py:390` save_multipart_upload<br>`ui/uploadResume.ts:234` findUploadResume<br>`api/transfers.py:205` initiate_upload<br>`api/transfers.py:240` refresh_upload_parts<br>`api/transfers.py:281` complete_upload | Fichiers | Inchangé : Fichiers (E6) |
| 80 | Recevoir et vérifier un fichier | `sc/transfers.py:304` download<br>`sc/transfers.py:383` _verify_sha256<br>`sc/transfers.py:351` _acknowledge_download<br>`api/transfers.py:316` get_download_url | Fichiers | Inchangé : Fichiers (E6) |
| 81 | Lister, voir le quota, supprimer | `api/transfers.py:141` get_consumption<br>`api/transfers.py:373` delete_transfer<br>`sc/cli.py:1820` | Fichiers ; CLI `transfers delete` | Inchangé : Fichiers (E6) |
| 82 | Envoi de fichier interrompu | `sc/outbox/store.py:454` get_multipart_upload | Fichiers | Reprise dans Fichiers ; **S6** montre une ligne « Fichier en cours d’envoi » qui y mène |

### Outils IA, appareils et harnais non pris en charge

| N° | Fonction | Source | Écran actuel | Écran cible |
|---|---|---|---|---|
| 83 | Connecter, vérifier, renouveler, restaurer un outil IA | `sc/harness/service.py:314` detect<br>`sc/harness/service.py:339` preview<br>`sc/harness/service.py:377` apply<br>`sc/harness/service.py:735` verify<br>`sc/harness/service.py:625` rollback<br>`ui/views/integrations.ts:171` harnessHtml | Réglages › Moteurs IA › Connexions IA | Inchangé : Réglages › Moteurs IA › Connexions IA |
| 84 | Première mise en place du poste | `sc/daemon/setup_bridge.py:141` plan<br>`sc/daemon/setup_bridge.py:259` apply<br>`ui/views/machineSetup.ts:167` setupSectionHtml | Réglages › Moteurs IA › Connexions IA | Raccordement inchangé ; la partie fichiers et skills passe à **S1**, les hooks à **S3** |
| 85 | Outil installé mais non pris en charge (OpenCode, autres) | `sc/machine_setup.py:321` detected_harnesses<br>`sc/skill_sync.py:600` _plan_opencode_target<br>`sc/hook_sync.py:770` render_opencode_plugin | Réglages › Moteurs IA › Connexions IA, état brut | **S1**, « Outils IA sur cet ordinateur » : « Non pris en charge », ses fichiers restent en place |
| 86 | Protection non prise en charge par un outil | `sc/daemon/hooks_bridge.py:172` _summary | Réglages › Moteurs IA › Automatismes | **S3**, « Non disponible pour cet outil » |
| 87 | Installation de Git | `sc/machine_setup.py:81` probe_versioning<br>`sc/machine_setup.py:160` configure_versioning<br>`sc/machine_setup.py:212` init_versioning | CLI `versioning status`, `configure`, `init` ; mise en place du poste | Écartée : prérequis d’installation, reste dans Premiers pas et Connexions IA |
| 88 | État rapporté par les autres appareils | `ui/views/aiIntegration.ts:148` aiIntegrationHtml<br>`ui/views/machines.ts:301` machineWorkstationSectionHtml<br>`api/ai_integration.py:13` router | Projet › Intégration IA ; Réglages › Appareils | Inchangé : Appareils et projet ; S1 ne parle que de cet ordinateur |
| 89 | Réglages de lancement | `ui/views/integrations.ts:247` launchSettingsHtml | Réglages › Moteurs IA › Connexions IA | Écartée : exécution des tâches, pas synchronisation |

### Coordination, publication et application

| N° | Fonction | Source | Écran actuel | Écran cible |
|---|---|---|---|---|
| 90 | Synchronisation entre agents (événements, accusés) | `api/sync.py:53` get_sync<br>`mcp/sync.py:19` studio_sync | aucun | Écartée : échange entre agents, aucune action humaine |
| 91 | Publier une définition | `sc/publish.py:41` PublishItem<br>`api/library.py:357` activate_library_version<br>`ct/bridge.py:219` PUBLICATION_PREVIEW | Connaissances (commande du pont réservée, non servie) | Écartée : édition du catalogue, reste dans Connaissances ; S2 publie seulement le choix « garder ma version » |
| 92 | Mise à jour de l’application | `ui/updateAtStart.ts:27` checkUpdateAtStart<br>`ui/clientUpgradeUi.ts:31` upgradePanelHtml | Réglages › Application | Écartée : version du logiciel ; reste dans Application, avec un message dans S1 si elle bloque la synchronisation |
| 93 | Diagnostics et composants | `ui/views/application.ts:325` diagnosticsHtml<br>`ui/views/application.ts:296` componentsHtml | Réglages › Application | Inchangé : Application ; lien « Diagnostic » dans les erreurs de **S1** |
| 97 | Palette de commandes | `ui/paletteCommands.ts:13` SECTIONS | Palette : ni Synchronisation ni Automatismes | Ajouter « Synchronisation », « Protections » et « Envois » vers **S1**, **S3** et **S6** |
| 98 | Assistant local indisponible, session expirée | `ui/views/hooks.ts:73` hooksErrorMessage | messages d’erreur, écran par écran | **S1**, un seul état : « La synchronisation est en pause » |

## Anciens écrans que l9 retire

Les adresses existantes restent valables et redirigent (`ui/routeAliases.ts`, contrôle `ui/migration/routes.matrix.ts`).

| Ancien écran | Fichier | Remplacé par |
|---|---|---|
| Fenêtre « Synchronisation du savoir-faire », sa pastille et son bandeau | `ui/skillsSync.ts` | S1 et S2 ; un seul indicateur en pied de barre |
| « Dépôts du projet à mettre à jour » et son accord par dépôt | `ui/projectProjections.ts` | S4 (application automatique) |
| Page Automatismes (`#/reglages/automatismes`) | `ui/views/hooks.ts` | S3, avec redirection |
| « Skills de la bibliothèque sur cet ordinateur » | `ui/views/integrations.ts` (`skillsHtml`) | S1 |
| Partie skills et hooks de « Connecter les outils IA de cet ordinateur » | `ui/views/machineSetup.ts` | S1 et S3 ; le raccordement des outils reste |
| « File d’attente héritée » et ligne « Rejeu de la file hors ligne » | `ui/views/application.ts` | S6 |

Restent en place : Connexions IA (raccordement des outils), Dossiers, Fichiers, Appareils, Application, Connaissances (catalogue, fusion), Réglages › Avancé (verrous), Projet › Intégration IA.

## Données que l9 devra obtenir

Aucune commande actuelle du pont ne fournit ces données à l’interface. Elles sont à prévoir dans l2 à l6, ou en ouverture de l9 (changement de contrat du pont) :

- portée, outil et mode (lien ou copie) de chaque élément ; état « à réessayer » ;
- état par copie de travail : protections présentes, skill renommé, sous-dossier, version fixée non appliquée, protection inactive ;
- accord des hooks rattaché au dépôt commun, et rétablissement de la version approuvée ;
- aperçu, application et retour arrière de la migration ;
- droit de publier pour le studio ou pour le projet, afin de masquer l’option ;
- choix « garder sur cet ordinateur » et refus d’un hook, retenus avec la version concernée ;
- contenu lisible de la file : en attente, refusé, en échec (`outbox.legacy_status` ne donne que des nombres) ;
- liste et restauration des sauvegardes (CLI seulement).

## Contrôle d’exhaustivité

Tous les points d’entrée ont été passés en revue. Le numéro renvoie au tableau.

**Commandes du pont** (`ct/bridge.py`, énumération `BridgeCommand`)

| Commandes | Lignes |
|---|---|
| `skills.check`, `skills.preview`, `skills.apply`, `skills.status`, `skills.configure` | 6, 5, 4, 7, 8 |
| `project_projections.status`, `project_projections.apply` | 24, 25 |
| `library_hooks.list`, `library_hooks.get`, `library_hooks.enable`, `library_hooks.disable`, `hooks.check` | 41, 42, 43, 44, 51 |
| `setup.plan`, `setup.apply` | 84 |
| `harness.detect`, `harness.status`, `harness.preview`, `harness.apply`, `harness.rollback`, `harness.verify` | 83 |
| `harness.launch_preview`, `launch.get_settings`, `launch.save_settings` | 89 |
| `outbox.legacy_status` | 77 |
| `publication.preview`, `publication.publish` | 91 |
| `workspace.validate`, `workspace.list`, `workspace.adopt`, `workspace.get_config`, `workspace.confirm_roots`, `workspace.git_status`, `workspace.save_config`, `workspace.detach` | 59 |
| `workspace.list_detected`, `workspace.list_ignored` | 61 |
| `knowledge.status`, `knowledge.init_vault`, `knowledge.search`, `knowledge.get_document`, `knowledge.graph_page`, `knowledge.graph_expand`, `knowledge.reindex`, `code_graph.status`, `code_graph.find_symbols`, `code_graph.graph_page`, `code_graph.graph_expand`, `code_graph.reindex` | 65 |
| `runtime.handshake`, `daemon.status`, `daemon.attach`, `daemon.start`, `daemon.stop`, `daemon.restart`, `daemon.health` | 78 |
| `identity.get_view`, `identity.enroll`, `identity.forget` | Écartées : compte de l’appareil, écran Appareils ; effet sur la file en 76 |

**Commandes de l’application** (`desktop/src-tauri/src/command_names.rs`)

| Commandes | Traitement |
|---|---|
| `bridge_request` | porte les commandes du pont ci-dessus |
| `check_for_update`, `install_update`, `restart_desktop` | 92 |
| `get_diagnostics`, `export_diagnostics`, `open_data_folder`, `desktop_info` | 93 |
| `choose_folder`, `choose_file` | utilisées par 59 et 79 |
| `get_server_origin`, `set_server_origin`, `load_session`, `store_session`, `clear_session` | Écartées : connexion au compte |
| `get_presence_settings`, `set_notifications_enabled`, `set_notification_kind`, `set_close_to_tray`, `set_autostart` | Écartées : préférences de l’application |

**Commandes CLI** (`sc/cli.py`)

| Commandes | Lignes |
|---|---|
| `skills check`, `diff`, `sync`, `revert` | 6, 5, 4, 18 |
| `hooks-library check`, `diff`, `sync` ; `setup-hooks` | 48 ; 52 |
| `bootstrap init`, `check`, `diff`, `sync`, `scan`, `rebuild`, `rollback` | 27, 28, 31, 32, 29 |
| `adapters list`, `export`, `check` | 35, 34 |
| `library restore`, `profile-preview`, `dependency-updates` | 23, 58, 57 |
| `workspaces register`, `check`, `auto-link`, `auto-link-consent` ; `worktrees prune` | 59, 60 ; 64 |
| `outbox` (dont `status`) ; `transfers delete` ; `versioning status`, `configure`, `init` | 71, 77 ; 81 ; 87 |
| `login`, `projects`, `capabilities`, `tasks`, `sessions`, `agents`, `claims`, `ai-work`, `review-queue`, `notifications`, `timeline`, `mark`, `context`, `builds`, `producer`, `completion` | Écartées : suivi du travail, rien n’est installé ni copié |

**Routes du serveur** : `api/library.py` (lecture et versions : 1 ; fusion : 21 ; verrous : 54 ; création, activation, retrait : 91), `api/transfers.py` (79 à 81), `api/bootstrap_plan.py` (27), `api/sync.py` (90), `api/ai_integration.py` (88). Les notes (`api/vault.py`) ne concernent la synchronisation que par leurs envois en attente (72).
