# Desktop P1 — Contrats locaux `studio.local/v1`

Statut : P1 clos (validation humaine 2026-09-20). Décision associée : `DEC-0093`
(**active**, acceptée). Prérequis : `DEC-0091`, `DEC-0092`
(`docs/DESKTOP_P0_ARCHITECTURE_GATE.md`).

P1 ne contient que des contrats, des fixtures et leurs tests. Aucune
implémentation du shell Tauri, du daemon, du bridge ou des providers (P2+).
Aucun contrat serveur n'est modifié.

## Emplacement

| Élément | Chemin |
| --- | --- |
| Contrats | `packages/studio-contracts/src/studio_contracts/local/` |
| Export JSON (schémas, fixtures, allowlist, manifeste) | `contracts/local/` |
| Tests | `tests/contracts/test_local_p1.py` |
| Régénération | `uv run python -m studio_contracts.local.export` |
| Contrôle de dérive | `uv run python -m studio_contracts.local.export --check` |

Les modèles héritent de `LocalContractModel` (Pydantic v2, `extra=forbid`,
gelés). Le package n'importe ni Tauri, ni Graphify, ni Obsidian, ni SDK d'agent.
Les fichiers de `contracts/local/` sont générés : ne pas les éditer à la main ;
un test échoue si l'export diverge des builders Python.

## Modules

| Module | Rôle |
| --- | --- |
| `common` | Protocole, enums communs, URIs `studio-local://`, gardes anti-secret |
| `handshake` | `LocalRuntimeHandshake` et `negotiate()` |
| `bridge` | Protocole Local Bridge, allowlist fermée |
| `daemon_control` | Statut, cycle de vie, reprise sur crash, outbox |
| `workspace` | `LocalWorkspaceConfig`, santé du workspace |
| `identity` | `HumanIdentity`, `MachineIdentity`, `SecretReference` |
| `provider` | Invariant d'état partagé (`check_provider_state`) |
| `knowledge` | `KnowledgeProvider` |
| `code_graph` | `CodeGraphProvider` |
| `harness` | `HarnessAdapter` |
| `graph` | Schéma de graphe commun |
| `skills` | État des skills Library sur le poste (`skills.check`) |
| `publication` | Politique local/partagé |
| `fixtures`, `export` | Fixtures nommées et export JSON |

## Points de conception

- **Aperçu des lancements (additif)** : `harness.launch_preview`, capability
  optionnelle homonyme, requête `HarnessStatusRequest`, réponse
  `HarnessLaunchPreview`. Lecture seule sur un workspace connu, même si les
  intégrations y sont désactivées ; aucun plan, provisioning, renouvellement,
  exécution, écriture de configuration ou répertoire temporaire. Les réponses
  existantes de `harness.status` et `harness.detect` restent identiques pour les
  anciens consommateurs stricts. Un ancien daemon refuse la nouvelle capacité
  et l’interface indique que cet aperçu est indisponible.
  Le résultat décrit la préparation prévue sur **ce poste** : sources de
  réglages, hooks et MCP Studio présents ou manquants, exclusions motivées,
  modes d’accès et nécessité d’une autorisation de production. Ce n’est ni un
  journal d’exécution ni une approbation du contenu des hooks. Noms fixes et
  raisons seules : aucun contenu, chemin absolu, commande, environnement ou
  credential. Claude réutilise les hooks de `isolation_settings`, indépendants
  pour identité et garde ; OpenCode copie seulement son plugin Studio ; Codex
  annonce une isolation non vérifiée. Profil, permissions et politique locale
  continuent d’être contrôlés au lancement, sans repli permissif.

- **Handshake** : négociation par plage de protocole et capabilities, jamais par
  version de paquet. Résultats : `compatible`, `compatible_degraded`,
  `daemon_too_old`, `desktop_too_old`, `capability_missing`,
  `protocol_incompatible`. Échec = fail-closed (`silent_fallback: false`).
  En `compatible_degraded`, la remédiation est `update_daemon` dès qu'une
  capability optionnelle est inconnue du démon (`missing_optional`), et
  `install_optional_component` seulement quand un composant présent n'est pas
  prêt (`degraded`).
- **Bridge** : 35 commandes et 4 événements, table `CommandSpec` par commande
  (capability, mutation, annulation, délai, tailles). Aucune primitive shell,
  filesystem arbitraire, spawn ou proxy HTTP ; `allowlist_violations()` doit
  renvoyer `[]`.
  P12 ajoute `knowledge.init_vault` sous la capability optionnelle
  `knowledge.init` : seul `workspace_id` est adressable, aucune saisie de chemin.
  Il ajoute aussi `harness.verify` sous la capability optionnelle homonyme afin
  de prouver une connexion MCP réelle (authentification et appel d'outil), sans
  muter la configuration du harness. `VerifyState` : `unconfigured`,
  `configured`, `token_missing` (configuration en place, aucun jeton machine
  disponible ; sans `error`, ajout additif DEC-0104), `verified`, `failed`.
  `skills.check` (additif, tâche 167368b1) sous la capability optionnelle
  `skills.read` : lecture seule, requête vide ; le démon résout la Library, le
  profil et le répertoire personnel. Le résultat ne porte que, par skill
  (`stable_key`, `version`), l'état (`current`, `missing`, `outdated`,
  `locally_modified`) de chacune des deux cibles globales, nommées par rôle
  (`agents`, `assistant`) pour rester neutres vis-à-vis des fournisseurs, avec
  des compteurs et `in_sync` cohérents (validés). Ni contenu de skill ni chemin
  absolu ne sortent du démon ; un Desktop sans `skills.read` ignore la commande.
  `outbox.legacy_status` (tâche f34a2732) est retirée : l'écran Synchronisation lit la file
  d'avant l'identité dans `sync.pending` (`legacy`) et la règle par `sync.legacy_action`.
  `improvement.get_account` / `improvement.resume` (additifs, P02-compte) sous la
  capability optionnelle `improvement.account` : compte d'amelioration de
  l'abonnement (periodes de 30 jours, enveloppe, motif d'arret), lu sur le poste et
  jamais envoye. `resume` exige `confirmed: true`.
  `improvement.set_analyst` (additif, P03-analyste), meme capability : accord du
  proprietaire de l'abonnement aux analyses de ce poste, ou retrait (`enabled`), avec
  `confirmed: true`. `analyst_enabled` du compte le restitue ; faux par defaut.
  `improvement.decide_trial` (additif), meme capability : accord ou refus (`accepted`) du
  proprietaire pour le texte montre dans `trial` du compte, avec `confirmed: true`. Un
  `trial_id` qui n'est plus celui montre ne change rien.
  `launch.get_settings` / `launch.save_settings` (additifs, tâche d4c076ab, AIB-J)
  sous la capability optionnelle `launch.settings` : le propriétaire de la machine
  règle localement l'opt-in aux lancements à distance (`opt_in`), la limite de
  concurrence (`max_concurrent`, 1 à 8) et la liste explicite des harnesses
  autorisés (`allowed_harnesses`, vide = aucun : l'opt-in n'autorise jamais un
  harness implicitement). `get` renvoie en plus `detected_harnesses` (identifiants
  seuls). `save` exige `confirmed: true`, refuse un harness inconnu du démon et
  écrit `launch_settings.json` de façon atomique dans le répertoire de données ;
  un fichier illisible retombe sur « pas d'opt-in ». Ni chemin ni inventaire au-delà
  des identifiants ne sortent du démon ; un Desktop sans `launch.settings` ignore
  les commandes.
  `setup.plan` / `setup.apply` (additifs, tâche 695c38a3, tranche Desktop de P3)
  sous les capabilities optionnelles `setup.plan` et `setup.apply` : action
  « Configurer ce poste » sans second moteur (modèles `setup-hooks`, `skill_sync`,
  contrôle de dérive des adapters). `setup.plan` ne modifie rien et renvoie, par
  étape, les harnesses détectés, les hooks/garde/extension (`missing`, `current`,
  `differs` avec diff borné, redacté et sans chemin), l'état des skills, la dérive
  des adapters ; le câblage MCP reste sur `harness.*`. `setup.apply` exige
  `confirmed: true` lié à `plan_id` + `plan_hash` ; un fichier `differs` n'est
  remplacé que s'il est nommé dans `overwrite_items`, après sauvegarde sous
  `~/.studio-os/backups/setup/`. Un fichier relu identique est seul rapporté
  `written` ; une seconde exécution n'écrit rien (`unchanged`). Les skills
  `locally_modified` ne sont jamais écrasées. L'enregistrement des hooks
  Claude/Codex reste manuel (DEC-0096).
  `SetupPlan.versioning` optionnel ajoute un diagnostic Git en lecture seule :
  absent, inexécutable ou vérifié, identité globale configurée, nombre de dépôts
  parmi les workspaces, identité effective par dépôt et présence d'un distant
  comptées séparément. Ni noms/e-mails, ni chemins, ni URL distantes ne sont
  exposés. Les commandes ont un timeout ; un contrôle incomplet reste visible.
  Le parcours manuel explique l'installation, l'initialisation et la différence
  `--local` / `--global`, puis demande de refaire l'aperçu. `setup.apply` n'installe
  pas Git, ne change pas son identité, n'initialise pas de dépôt et n'ajoute aucun
  distant. Un dépôt local fonctionnel n'exige ni GitHub ni une branche nommée `dev`.
  Ajouts additifs DEC-0104 §2 : `HarnessChange.scope` (`workspace` par défaut
  | `user`, cible alors relative au home) et `HarnessPreviewRequest.renew`
  (défaut `false` : renouvelle l'identifiant dédié de l'outil).
- **Daemon / outbox** : partition d'outbox = sha256(origine, profil, machine) ;
  verrou d'instance = sha256(origine, profil). Rejeu sous une autre identité
  refusé (`IDENTITY_MISMATCH`).
- **Workspace** : aucun secret, uniquement `SecretReference`. Six états de santé.
- **Identités** : `HumanIdentity` et `MachineIdentity` sont deux types ; seules
  les références et leur statut traversent la frontière, à une exception près :
  `identity.enroll` (DEC-0130) porte la session humaine en entrée seule
  (`IdentityEnrollRequest.human_session`, `SecretStr`, jamais renvoyée ni
  journalisée) pour enregistrer le poste sans administrateur. `identity.forget`
  (additif, capacité `identity.enroll`) est son inverse à la déconnexion : le
  daemon s'arrête, efface le credential machine du trousseau et le `machine_id`
  en cache ; rien n'est supprimé côté serveur.
- **Hooks de session** : `hooks.check` (additif, lecture seule, capacité
  `setup.plan`) rend, par harnais détecté, l'état `managed` / `missing` /
  `foreign` du hook, de la garde Git et du plugin ; ni chemin ni contenu de
  fichier ne sortent du daemon.
- **Projections de projet en attente** (DEC non requise : même
  capacités que les skills) : `project_projections.status` (capacité
  `skills.read`) liste, par workspace et tous worktrees confondus, les fichiers
  générés qui attendent une décision et des avis en clair (`notices`) ;
  l'état `tracked` signale un fichier suivi par Git, jamais écrit. Un Desktop
  antérieur à ces deux ajouts refuse la réponse entière dès qu'un élément est en
  attente : démon et Desktop doivent être de la même version.
  `project_projections.apply` (capacité `skills.apply`, `confirmed: true`
  obligatoire) écrit ces checkouts, sauvegarde les fichiers remplacés et tient un
  seul bloc géré dans `info/exclude` du dossier Git commun, jamais dans
  `.gitignore`. Aucun chemin absolu ne sort du daemon : le dépôt est désigné par
  son `workspace_id`.
- **Synchro des skills** : `skills.preview` (diff, lecture), `skills.status`
  (état persistant du dernier cycle : en cours / à jour / mis à jour / conflits /
  non synchronisé / désactivé), `skills.apply` (additif, capacité `skills.apply`,
  `confirm` obligatoire ; `overwrite` remplace les copies modifiées à la main
  après sauvegarde dans `~/.studio-os/backups/skills`) et `skills.configure`
  (active ou désactive la synchro auto au démarrage, réglage local persistant).
  Extension additive de résolution ciblée : chaque `SkillPreviewEntry` inclut
  un `diff` propre au skill et un `preview_hash` optionnel (SHA-256 opaque,
  dérivé de la version Library et des empreintes de toutes les copies locales).
  La capacité optionnelle `skills.resolve`, négociée au handshake, autorise
  cette extension : sans elle, le daemon omet réellement `preview_hash` de
  `skills.preview` (y compris la valeur `null`) et refuse un apply ciblé avec
  `capability_missing`. Un ancien Desktop strict conserve sa réponse connue.
  `SkillsApplyRequest.resolutions`, optionnel, contient de 1 à 500 choix
  `{stable_key, choice: local|library|publish, preview_hash}` ; les clés sont uniques
  et ce mode exclut `overwrite: true`. Le daemon résout lui-même les chemins,
  compare chaque token au plan actuel avant toute écriture et refuse une clé
  inconnue ou une comparaison périmée avec `invalid_request`. Un choix
  `library` n'écrit et ne sauvegarde que ce skill ; les entrées du manifeste
  non sélectionnées et les copies dépréciées restent intactes. Un choix
  `local` conserve toutes ses copies pour ce cycle, sans acquittement durable :
  une personnalisation reste signalée aux vérifications suivantes. Les choix
  uniquement `local` ne modifient aucun fichier ni manifeste. Un choix
  `publish` publie la copie locale comme override en scope `user` (visible de
  son seul auteur), puis l'applique comme `library` ; il exige la capacité
  optionnelle `skills.publish` et sinon le daemon répond `capability_missing`.
  Une résolution `publish` ne s'émet qu'à un daemon qui l'a négociée. Les anciennes
  requêtes sans `resolutions` gardent leur comportement global strict.
  Extension additive aux définitions : la capacité optionnelle
  `skills.definitions` ajoute à `skills.preview` les rules et agents globaux
  de la Library, distingués par `kind` (`skill` par défaut, `rule`, `agent`),
  avec leur diff et leur `preview_hash` ; les compteurs et le `diff` global
  restent limités aux skills. Une résolution porte alors `kind` et l'unicité
  vaut pour `(kind, stable_key)`. Sans la capacité, le daemon retire ces
  entrées et le champ `kind`, et refuse une résolution non `skill` avec
  `capability_missing`. Un choix `library` sur une définition sauvegarde la
  copie dans `~/.studio-os/backups/definitions` et ne touche, dans le
  manifeste des définitions, que la ligne choisie ; un échec restaure les
  fichiers et manifestes d'avant l'apply.
  Les listes `added`, `updated`, `conflicts` identifient les copies par chemin
  relatif au dossier utilisateur ; `skills.check` reste sans chemin ni contenu.
  Les diffs et les résultats de `skills.apply` restent réservés à la liaison
  locale Desktop/daemon, sans publication vers le serveur. Le dashboard bloque
  les résolutions ciblées si un ancien daemon ne fournit pas de token.
- **Providers** : Knowledge (Markdown canonique, index dérivé, Obsidian
  optionnel), Code Graph (aucun détail Graphify dans les contrats publics ;
  `graphify` n'apparaît que comme valeur d'identifiant d'adaptateur dans les
  fixtures), Harness (aucun concept propre à un éditeur, aucun identifiant
  fournisseur).
- **Graphe commun** : sources `knowledge` / `code` / `projection`, provenance
  obligatoire, relations autorisées par source, frontière pour les graphes
  partiels, arêtes inter-sources uniquement via une projection.
- **Publication** : tout est `LOCAL_ONLY` ; seul `SharedStatusSummary` peut être
  partagé, jamais automatiquement, toujours après confirmation.

## Durcissements issus de la revue

- Le handshake refuse ou dégrade toute capability dont le composant n'est pas
  `ready`/`stale`, qu'elle soit requise, optionnelle ou simplement offerte ;
  rôles et `protocol_id` doivent correspondre, et la majeure négociée doit être 1.
- Chemins : racines de workspace ni racine système/lecteur ni UNC ; globs relatifs
  sans `..` ni `{ } [ ] ~ $ %` (dialecte `*`, `**`, `?` uniquement) ; les
  chemins absolus sont refusés dans les messages et `details` d'erreur ; `RelativePath` refuse `:`, noms de périphériques Windows, segments
  terminés par un point ou une espace, caractères bidi/invisibles ; les cibles de
  harness protégées (`.git`, `.ssh`, `.env*`, …) sont refusées.
- Confirmation de racine au niveau de la transition : `workspace.save_config`
  porte `current_roots` (racines stockées vues par l'appelant, `null` si aucune
  config). Toute différence avec `config.roots` (racine de workspace ou de dépôt,
  première autorisation comprise) est une transition `old -> new` qui échoue sans
  `root_confirmation_id`, émis par le daemon après sélection native confirmée.
  Sans transition, l'identifiant est refusé : une config stable n'en conserve
  jamais, et `LocalWorkspaceConfig` n'a aucun champ de confirmation. Le contrat
  impose la forme ; le daemon (P2+) émet l'identifiant et vérifie que
  `current_roots` correspond à la config stockée.
- `LocalError.message` refuse chemins absolus et secrets ; les identifiants
  opaques refusent les formes de credential ; `SecretKind` ne contient que le
  credential machine.
- Une réponse de corrélation ne peut être ni une requête ni une annulation.

## Versionnage

Modèles stricts (`extra=forbid`) : tout champ ajouté, même optionnel, n'est
émis à un pair qu'après négociation d'une capability dédiée ; retirer, renommer
ou rendre obligatoire un champ exige un nouveau protocole majeur. Le test de
dérive compare à l'export courant, pas à une référence figée : toute régénération
de `contracts/local/` doit être relue dans le diff.

P4 ajoute `daemon.health` derrière la capability négociée `daemon.health`
(`DEC-0094`, proposed). Cette commande séparée est additive : elle ne modifie
pas les réponses strictes `daemon.status` des pairs P1 existants.

P11 sert `workspace.validate/get_config/save_config` (capability existante
`workspace.config`, formes inchangées) et ajoute deux commandes sous cette
même capability (`DEC-0097`, proposed) : `workspace.confirm_roots` (lie des
racines lisibles choisies dans le dialogue natif à un identifiant opaque
single-use à TTL court, consommé par `save_config`) et `workspace.git_status`
(sonde Git en lecture seule : état, branche, remote, détaché). Les anciens
pairs ignorent ces commandes.

La page Espaces de travail utilise aussi `workspace.list`, ajout local compatible
sous `workspace.config` : requête vide, réponse `WorkspaceListResult { items:
WorkspaceStatus[] }`. Le daemon filtre les associations au profil courant
(origine et identifiant de profil), puis vérifie chaque dossier. La configuration
locale accompagne aussi les dossiers déplacés ou absents pour conserver le nom
du projet et permettre une réparation explicite. Aucun chemin n'est publié sur
le serveur. L'entrée réelle du daemon partage le registre `workspaces/{id}.json`
avec la CLI et la source des watchers ; le web ne sert aucune de ces commandes.

`workspace.detach`, autre ajout local compatible sous `workspace.config` :
requête `WorkspaceScope`, réponse `WorkspaceDetachResult { workspace_id }`. Le
daemon retire seulement la configuration locale du profil courant
(`workspaces/{id}.json`) ; le dossier et son contenu sont conservés. Un profil
étranger ou un identifiant inconnu est refusé.

## Fixtures

Des fixtures valides et invalides nommées couvrent : runtime
compatible/incompatible, daemon running/unavailable/crash-recovery, workspace
valide/absent-déplacé, Knowledge disabled/indexing/ready, Code Graph
absent/indexing/ready, Graphify incompatible, graphes vide / Knowledge / Code /
partiel / projection, harness absent/détecté/configuré, permission refusée,
keyring indisponible, mauvais profil. Elles sont déterministes (horodatage et
UUID fixes) et ne contiennent aucune valeur secrète.

## Écarts et limites assumés

- Le JWT du serveur correspond à la machine du dashboard : la distinction
  humain/machine est portée côté local uniquement ; aucune évolution serveur en P1.
- Le transport de `SharedStatusSummary` est différé
  (`PublicationOutcome.TRANSPORT_UNAVAILABLE`) : il exige un contrat serveur
  versionné, hors périmètre P1.
- Enregistrement, rotation et révocation de machine (R4) et cible d'API serveur
  négociée au-delà de `PeerInfo.server_origin` (informatif) sont différés.
- Résidus connus, à couvrir par l'implémentation : le daemon doit émettre et
  contrôler `root_confirmation_id` et comparer `current_roots` à la config
  stockée ; les cibles de harness sensibles hors liste protégée
  (`.github/workflows`, `.gitmodules`, `package.json`…) restent couvertes par la
  confirmation et le hash du plan ; la détection de secrets et de chemins par
  forme est best-effort ; un consommateur rejoue `negotiate()` au lieu de faire
  confiance à une `HandshakeResponse`.
- Les contrats décrivent le comportement attendu ; aucun n'a été éprouvé contre un
  vrai daemon, Tauri, keyring, Graphify ou harness.

## Décisions humaines (2026-09-20)

1. `DEC-0093` acceptée.
2. Report du transport de publication et de l'identité humaine côté serveur
   validé.
3. `studio.local/v1` est la baseline commune de P2–P10 ; aucune lane ne la
   redéfinit unilatéralement (évolutions additives compatibles seulement).
4. `root_confirmation_id` obligatoire sur la transition de racines, pas sur
   toute config.
