# Modele de donnees v1

## Entites principales
Studio, StudioMembership, User, Machine, Agent, Project, ProjectMembership, MachineProjectConfig, Task, WorkSession, ResourceClaim, Decision, AIWorkLog, Event, Transfer, TransferPart(optional), Notification, Build, Recording, RecordingMarker, MarketingCandidate, LibraryResource, LibraryResourceVersion, LibraryResourceLink, LibraryProjectLock, UsageLedgerEntry, UsageSubscription.

Statut : les entites Phase 1 ci-dessous (User, Machine, Agent, Project, Task,
WorkSession, ResourceClaim, Decision, AIWorkLog, Event, Transfer) ont un
schema de champs figé, implemente dans `packages/studio-contracts` (Pydantic,
source d'enforcement) et `services/api/.../db/models` (SQLAlchemy). Les
entites `Build`, `GitHubIntegration` et `ProducerJob` (etape 9.1, DEC-0059)
sont figees de la meme façon (sections dediees ci-dessous, migration
Alembic `0008`). Le reste
(MachineProjectConfig, Recording, RecordingMarker, MarketingCandidate)
reste a specifier en Phase 4-6, pas encore code cote serveur (le Bloc B
local `RecordingProvider`/`MarketingCandidate` de DEC-0058 n'a ni endpoint
ni table, par conception).

`Notification` (sortie de ce groupe par DEC-0051, sous-etape 8.5) :
**delibrement non persistee**, pas seulement "pas encore codee" — dérivée de
`GET /review-queue` (8.4, DEC-0049 : ce qui a besoin d'une action humaine
maintenant) et `GET /timeline` (8.5 : historique groupe par jour). Une
entite persistee avec etat lu/non-lu par utilisateur et dedup
multi-machines reste differee, pas abandonnee, jusqu'a l'existence d'une
vraie identite/session utilisateur (`TECH/04_AUTH_SYNC_CONTRACT.md` n'a
aujourd'hui qu'une authentification machine — voir aussi DEC-0050).

Toute addition de champ sur les entites deja figées est additive par defaut
(nouveau champ optionnel) ; retirer/renommer un champ ou changer sa
nullabilite est **breaking** et suit `.claude/skills/contract-change`
(cf. `.claude/rules/contracts.md`).

## Relations clefs
- Studio 1-N Project ; User N-N Studio via StudioMembership (0046). Les
  ressources de premier niveau portent aussi un `studio_id` explicite (voir
  section Studio).
- User N-N Project via ProjectMembership (DEC-0103) ; Machine et Agent n'en
  portent jamais en propre (heritage via `Machine.owner_user_id`).
- Project 1-N Task.
- Task 1-N WorkSession / Decision / AIWorkLog / Transfer / Event.
- Machine 1-N Heartbeats / sessions / agents.
- Transfer relie sender, recipient, project/task optionnels et object_key MinIO.
- Project 1-1 GitHubIntegration (au plus une integration GitHub par projet en v1).
- Project 1-N Build / ProducerJob. Build 1-N Transfer (artefacts via `Transfer.build_id`).
- Project 1-N UsageLedgerEntry ; une entree se rattache optionnellement a une
  Task, une WorkSession, un TaskLaunch et un AIWorkLog (DEC-0197).

## Champs communs (mutables)
Tout objet mutable porte `id` (UUID), `created_at`, `updated_at` et `version`
(int, concurrence optimiste — 409 + version serveur sur ecriture perimee,
`.claude/rules/database.md`). `WorkSession`, `Decision`, `AIWorkLog`, `Event`
et `Transfer` sont des journaux append-only : pas de `version` (jamais
modifies apres creation, seulement des transitions de statut explicites).

## User
`id`, `display_name`, `email` (normalise `strip().lower()`, unique sans
tenir compte de la casse : index unique `uq_users_email_lower` sur
`lower(email)`, migration A3 `0016` reversible avec preflight bloquant sur
les doublons), `role` (`admin|developer|agent|readonly`,
`TECH/04_AUTH_SYNC_CONTRACT.md`), `password_hash` (nullable, bcrypt, DASH-4
DEC-0056), + champs communs mutables. Le mot de passe est optionnel : les
utilisateurs crees sans mot de passe ne peuvent pas utiliser le login humain
jusqu'a ce qu'un administrateur execute `studio-admin set-password`.

Etat du compte et session (A2, DEC-0110 — migration Alembic reversible) :
`auth_version` (int, non nul, defaut 0, incremente par chaque revocation —
`TECH/04_AUTH_SYNC_CONTRACT.md`, Cycle de session), `disabled_at` (nullable)
et `email_verified_at` (nullable). Etat derive, non stocke : `disabled` si
`disabled_at` est pose, sinon `pending` si `email_verified_at` est nul, sinon
`active`. Backfill : `email_verified_at = created_at` pour tout User
existant ; la creation par `studio-admin` ou `POST /users` le pose
immediatement. `session_id` du JWT n'est pas persiste ; seules les sessions
persistantes du Desktop ont un etat serveur (`RefreshToken`, ci-dessous).

`is_operator` (bool, NOT NULL, defaut `false`, migration `0046`) est un
drapeau d'operateur independant du `role` global : il n'accorde ni ne retire
aucun droit a lui seul.

## AccountToken (A4, DEC-0109 — migration Alembic `0017`, additive et reversible)
Secret de compte a usage unique : `id`, `user_id` (FK `users`, `ON DELETE
CASCADE`), `purpose` (`email_verification` | `password_reset`), `token_hash`
(SHA-256 du secret aleatoire de 256 bits, unique ; le secret n'est jamais
stocke), `created_at`, `expires_at`, `consumed_at` (nullable). Index
`(user_id, purpose)`. Emettre un secret fait expirer les secrets non consommes
de meme usage ; la consommation est un `UPDATE` conditionnel
(`consumed_at IS NULL AND expires_at > now()`). Un User auto-inscrit est cree
`developer`, `pending` (`email_verified_at` nul, `password_hash` nul,
`display_name` provisoire = partie locale de l'adresse), sans membership ; mot
de passe et nom sont poses a la verification.

## RefreshToken (DEC-0142 — migration Alembic `0018`, additive et reversible)
Table `refresh_tokens` : `id`, `user_id` (FK `users`, `ON DELETE CASCADE`),
`machine_id` (FK `machines`, machine dashboard, `ON DELETE CASCADE`),
`family_id` (UUID commun a toutes les rotations d'un login), `token_hash`
(SHA-256 du secret de 256 bits, unique ; le secret n'est jamais stocke),
`auth_version` (copie de `User.auth_version` au login), `created_at`,
`expires_at` (glissant), `absolute_expires_at` (fixe pour la famille),
`consumed_at` et `revoked_at` (nullables). Index `family_id` et `user_id`.
La rotation est un `UPDATE` conditionnel (`consumed_at IS NULL AND
revoked_at IS NULL AND expires_at > now()`) ; un jeton deja consomme
presente de nouveau revoque la famille.

## Machine
`id`, `owner_user_id` (FK User), `display_name`, `credential_hash` (token
opaque hashe, jamais le token en clair — DEC-0003 `docs/DECISIONS.md`),
`credential_revoked_at` (nullable), `last_seen_at` (nullable, alimente par
`POST /heartbeats`), `capabilities` (JSONB nullable, rapport
`MachineCapabilities` rafraichi par chaque heartbeat qui en envoie un —
harnesses par `harness_id` (`CapabilityToken`), `project_ids` UUID seuls,
opt-in et occupation ; `launch_profiles` (nullable, DEC-0198 : la machine
sait-elle appliquer un pin de profil de travail — `true` seul autorise un
lancement profile, `false`/`absent` le refuse) ; jamais un chemin ni un
secret),
`capabilities_reported_at` (nullable, heure de reception du dernier
rapport — un rapport stale n'est jamais presente comme courant ;
l'eligibilite e1963627 s'en sert), `workstation_id` (FK `machines.id` nullable, DEC-0226 :
poste physique de la machine — la machine du Desktop pour une machine-outil,
`null` pour un poste et pour une machine heritee non rattachee ; un seul
niveau, meme proprietaire ; migration Alembic `0036`, additive, sans
backfill), + champs communs mutables (contrat
e1963627, etendu DEC-0171, migration Alembic `0024`, additive et
reversible). `studio_id` (FK `studios.id`, nullable, `ON DELETE RESTRICT`,
indexe `ix_machines_studio_id`, migration Alembic `0047`, additive et
reversible, sans backfill) : studio actif choisi en dernier par la machine ;
simple preference, `NULL` = defaut resolu depuis les adhesions du proprietaire
(`TECH/04_AUTH_SYNC_CONTRACT.md`). `status`
(`online|idle|offline`) n'est PAS stocke : derive de `last_seen_at` a la
lecture (`TECH/04_AUTH_SYNC_CONTRACT.md`).

## Agent
Identité durable additive (0038, DEC-0237 acceptée) : `owner_user_id` nullable,
FK User, et unicité `(owner_user_id, stable_key)`. Les fiches canoniques ont
une clé `canonical-model-v1:<sha256>` calculée côté serveur depuis le harnais
logique, le fournisseur observé et l'identifiant exact du modèle effectif.
Le scope serveur est celui de la base ; le compte vient du credential.
`machine_id` conserve la machine d'enregistrement, pas une restriction aux
exécutions : WorkSession et AIWork gardent leur machine effective. Les anciennes
fiches restent sans owner_user_id et conservent leur ownership par machine.
Aucune provenance historique ni doublon ancien n'est réécrit ou supprimé.

Rapprochement explicite (0039, DEC-0237) : `superseded_by_agent_id` nullable,
FK `agents.id`, link vers la fiche canonique. Une ancienne fiche ne gagne que
ce pointeur : ni `machine_id`, ni `stable_key`, ni métadonnées, ni historique
ne changent, et aucune ligne n'est supprimée — effacer le pointeur restaure
l'état précédent. `studio-admin reconcile-agents` ne fait qu'un rapport par
défaut (`--apply` pour écrire, `--revert <agent_id>` pour défaire) ; une fiche
canonique ne peut pas être superseded et une fiche déjà liée est refusée.

`id`, `machine_id` (FK Machine, nullable — un agent garde son identite
logique meme sans machine active), `display_name`, `agent_kind` (str libre,
ex: "build-bot", "local-assistant"), `agent_profile`, `harness`, `provider`,
`model` (str libres, nullables), + champs communs mutables. `agent_profile`,
`harness`, `provider` et `model` sont des metadonnees d'observabilite
additives (DEC-0043 amendee, UC-5) : chaines ouvertes jamais whitelistees,
jamais lues par l'autorisation. `stable_key` (AIB-I, additif, nullable) :
cle stable locale posee par `agents ensure` (defaut `agents-ensure-{harness}`),
contrainte unique `(machine_id, stable_key)` (migration Alembic reversible ;
les NULL restent distincts, lignes existantes inchangees) — cle de recherche
idempotente du demarrage de session, jamais entree d'autorisation, jamais
confondue avec `AgentDefinition.stable_key` (parametre de resolution).

## Studio / StudioMembership (migration Alembic `0046`)

`studios` : `id`, `slug` (unique), `name`, `plan` (defaut `free`), `status`
(defaut `active`), `is_internal` (bool, defaut false ; un seul studio interne,
index partiel unique `uq_studios_one_internal`), + champs communs mutables. La
migration cree le studio interne `00000000-0000-0000-0000-000000000001` (slug
`studio-os`), qui possede toutes les donnees anterieures. La migration `0067`
passe ce studio interne en `pro` si l'instance a deja des utilisateurs ; une
installation neuve le garde en `free` (le downgrade le remet en `free`).

`studio_memberships` : `studio_id` (FK Studio, `ON DELETE CASCADE`), `user_id`
(FK User, `ON DELETE CASCADE`), `role` (`owner|admin|member|viewer`, NOT NULL,
CHECK `ck_studio_memberships_role`, defaut `member`), `granted_by_user_id`
(FK User, nullable, `ON DELETE SET NULL`), `created_at`. Cle primaire
`(studio_id, user_id)`, index `user_id`. Backfill 0046 : chaque User existant
devient membre du studio interne — `owner` si `User.role = admin`, `member`
sinon, provenance systeme (`granted_by_user_id` nul) ; toute attribution
applicative enregistre l'auteur.

`studio_id` (FK `studios.id`, NOT NULL, indexe) est porte par `projects`,
`decisions`, `vault_notes`, `library_resources`, `runtimes`, `agents`,
`transfers` et `budget_policies` ; `tasks`, `events` et `roadmaps` en heritent
via leur `project_id`. La FK est `ON DELETE RESTRICT` : un studio qui porte
encore des ressources ne peut pas etre supprime, jamais de cascade implicite.
Ajout 0046 : colonne nullable, backfill vers le studio interne, puis NOT NULL.
Le `server_default` vers le studio interne etait temporaire : la migration
`0049` le retire (reversible, le downgrade le restaure). Toute insertion pose
desormais `studio_id` explicitement, sinon NOT NULL la refuse au lieu de la
ranger en silence dans le studio interne.

Portee `platform` (0069, DEC-0517) : `library_resources.studio_id` est nullable,
NULL exactement quand `scope = 'platform'` (`ck_library_resource_platform_studio`),
unique par `(kind, stable_key)` (`uq_library_resource_platform`). Catalogue
partage sans copie, lisible par tout studio, ecrit seulement par l'outil
operateur (`services.library.publish_platform_resource`). Le downgrade refuse
tant que des lignes `platform` existent.

Exception assumee : `studio_memberships` est une table de jointure sans
`version` ni `updated_at` (seul `created_at`).

### Studio invitations (migration Alembic `0050`)

Table `studio_invitations` : `id`, `studio_id` (FK `studios.id`,
`ON DELETE CASCADE`, indexe), `email` (adresse normalisee : coupee et
minuscule, indexee), `role` (`admin|member|viewer`, NOT NULL, CHECK
`ck_studio_invitations_role`, defaut `member` — `owner` n'est jamais accorde
par invitation), `token_hash` (SHA-256 du secret, unique : le secret en clair
n'existe que dans l'e-mail), `expires_at` (7 jours), `consumed_at` (nullable),
`invited_by_user_id` (FK `users.id`, nullable, `ON DELETE SET NULL`),
`created_at`. Migration reversible (index et table supprimes au downgrade).

Le secret suit la regle des jetons de compte : valeur aleatoire 256 bits,
seul son hash est stocke, expiration et usage unique. La consommation est un
seul `UPDATE ... WHERE consumed_at IS NULL AND expires_at > now RETURNING` :
deux consommateurs concurrents du meme secret ne peuvent pas reussir tous les
deux. Une invitation est liee a une adresse : l'accepter exige un compte
authentifie dont l'e-mail correspond (l'adresse d'un compte pending est
activee par la verification). Un lien inconnu, expire ou deja consomme repond
`410` (`invitation_unknown`, `invitation_expired`, `invitation_used`), jamais
`404`, pour ne pas distinguer un lien brule d'un lien inexistant. Une nouvelle
invitation pour la meme adresse expire la precedente.

`POST /invitations/preview` (public, non consommante) ne renvoie que
`state` (`valid|expired|used|unknown`), le nom du studio, le role invite et le
nom d'affichage de l'inviteur — tous nuls si le secret est inconnu — ainsi que
l'adresse invitee (`email`), uniquement quand `state` vaut `valid`. Les
gestionnaires du studio (`owner`/`admin`) invitent et listent/revoquent les
invitations ; seul `owner` transfere la propriete (le cede en `admin` dans le
meme commit, donc jamais zero owner). `GET /studios/{id}/members` est lisible
par tout membre. Un compte auto-inscrit recoit son propre studio (`owner`,
slug derive du nom d'affichage, unicite par suffixe) a la verification de son
e-mail, sauf si une invitation en attente vise cette adresse : il rejoint
alors le studio invitant avec le role invite.
## Client Stripe d'un studio (migration Alembic `0056`)

Additive et reversible : `studios.stripe_customer_id` (`String(64)`, nullable),
pose au premier Checkout, unique quand present (index partiel
`uq_studios_stripe_customer_id`). Identifiant opaque Stripe : aucune donnee de carte.

## Webhooks Stripe (migration Alembic `0057`)

Additive et reversible. Table `stripe_events` (`id` = id d'evenement Stripe en
cle primaire, `type`, `processed_at`) : journal immuable d'idempotence, sans
`version` ni `updated_at`. `studios.billing_past_due_since` (nullable) marque le
debut du delai de grace d'impaye ; apres `stripe_grace_days`, la commande
`studios downgrade-overdue` ramene le studio au plan `free` sans rien supprimer.

### Planification (`docker/install-maintenance-cron.sh`)

Aucune commande du cycle de vie des plans ne tourne d'elle-meme : un merge ou un
deploiement ne planifie rien. Un operateur installe la crontab sur l'hote :

```bash
./docker/install-maintenance-cron.sh ~/studio-logs                   # downgrade-overdue seul
./docker/install-maintenance-cron.sh ~/studio-logs --with-retention  # + retention-run
```

`downgrade-overdue` passe a 03:15 et ne supprime rien. `retention-run` passe a
03:30, apres la sauvegarde de 02:00 : le premier passage annonce, les suivants
purgent les annonces de plus de 7 jours, **sans retour possible**. Il concerne
tous les studios, studio interne compris. Il n'a pas de mode a blanc : compter
les donnees concernees avant de l'activer. La duree du plan est relue au moment
de purger (un reabonnement protege les donnees). Relancer sans
`--with-retention` retire la tache de purge.
Journal : `<log_dir>/maintenance.log` et table `retention_purge_log`.

La tache est rattachee au chemin reel du checkout : relancer depuis le meme
checkout, et controler avec `crontab -l` apres un deplacement. Une annonce deja
ouverte (lancement manuel, ou tache desactivee puis reactivee) et echue est
purgee des le premier passage, sans nouveau preavis : lire
`retention_purge_notices` avant d'activer. Les annonces ne sont visibles que par
`GET /studios/{studio_id}/retention` et le journal : aucun ecran du dashboard ni
message aux membres.

## Statut d'abonnement miroir (migration Alembic `0058`)

Additive et reversible : `studios.billing_status` (nullable, statut Stripe de
l'abonnement) et `studios.billing_trial_ends_at` (nullable, fin d'essai). Ecrits
uniquement par le webhook signe ; lus par `GET /studios/{id}/billing` et la
console operateur.

## Export complet et suppression d'un studio (migration Alembic `0051`)

Additive et reversible (deux colonnes nullables, une table et deux index).

`studios` gagne deux colonnes nullables, `deletion_requested_at` et
`deletion_scheduled_at` (index partiel `ix_studios_deletion_scheduled_at` sur
les studios planifies). Les deux valent NULL tant qu'aucune suppression n'est
demandee. Une demande pose `deletion_requested_at = now`,
`deletion_scheduled_at = now + STUDIO_DELETION_GRACE_DAYS` (defaut 7 jours) et
`status = pending_deletion` : le studio est **en lecture seule** (`409
studio_pending_deletion` sur toute ecriture via `ensure_can_write` /
`ensure_can_provision`), la lecture, l'export et l'annulation restant ouverts.
L'annulation efface les deux dates et repasse `status` a `active`, ou a
`suspended` si `suspension_reason` est renseigne. `status = suspended` (pose et
leve par la console operateur) met le studio dans la meme lecture seule, avec
`409 studio_suspended`.

`studio_exports` : `id`, `studio_id` (FK Studio, `ON DELETE CASCADE`),
`requested_by_user_id` (FK User, nullable, `ON DELETE SET NULL` : supprimer le
compte demandeur ne detruit pas la trace), `object_key` (cle MinIO de
l'archive), `created_at`, `expires_at`. Index `studio_id`. Une archive est un
ZIP construit par le serveur (`studio-export.json` + `files/<transfer_id>/…`),
depose sous `studios/{studio_id}/exports/{export_id}/studio-{slug}-{date}.zip`.
`studio-export.json` (schema `studio.export/v1`) contient le studio, ses
projets, taches, decisions, roadmaps, membres et les metadonnees de chaque
fichier. L'archive n'est jamais refusee pour depassement de plan ou de quota
(chemin de recuperation en lecture seule), et n'est accessible qu'a l'`owner`
du studio (`403 owner_only` pour tout autre role, `404` pour un studio d'un
autre tenant). Le lien de telechargement est pre-signe et court
(`STUDIO_EXPORT_URL_TTL_SECONDS`, 900 s maximum) ; `expires_at` de la ligne
borne la duree de vie de l'archive (`STUDIO_EXPORT_RETENTION_DAYS`).

`purge_due_studios()` (`services/studio_deletion.py`, expose par
`studio-admin studios purge-due [--dry-run]`) supprime reellement les studios
dont `deletion_scheduled_at` est passe : objets MinIO (fichiers des transfers et
prefixe `studios/{studio_id}/`), archives d'export, puis toutes leurs lignes.
La suppression des lignes est pilotee par le catalogue PostgreSQL : toute table
portant `studio_id`, et toute table atteignant une ligne condamnee par une cle
etrangere, est supprimee enfant-avant-parent (ordre calcule, cycle refuse) ;
une table ajoutee plus tard est donc couverte sans modifier le service. Le
studio interne (`is_internal`) n'est jamais selectionne, meme planifie a la
main. La retention des sauvegardes est annoncee par
`STUDIO_DELETION_BACKUP_RETENTION_DAYS` et la date de purge prevue est
journalisee a chaque suppression.

## Project
`id`, `studio_id` (FK Studio, voir section Studio), `slug` (unique **par
studio** : `uq_projects_studio_slug` sur `(studio_id, slug)` ; l'unicite
globale `uq_projects_slug` est restauree au downgrade), `name`, `description`
(nullable), `archived` (bool, defaut false), + champs communs mutables.
Les creations posent `studio_id` explicitement (defaut interne seulement pour
le CLI operateur) ; un octroi d'acces projet exige un compte membre du studio
du projet. `idempotency_keys` n'a pas de colonne studio : le studio est dans
la cle reservee (`<studio_id>:<endpoint>`, UUID nul pour les operations
d'instance).

## ProjectMembership (DEC-0103, additif — migration Alembic reversible)
Table `project_memberships` : `project_id` (FK Project, `ON DELETE CASCADE`),
`user_id` (FK User, `ON DELETE CASCADE`), `granted_by_user_id` (FK User,
nullable, `ON DELETE SET NULL`), `created_at`. Cle primaire `(project_id,
user_id)`. Pas de niveau par projet en V1 (le role global `User.role` reste
seul juge du « quoi ») ; pas de `version` : une membership est accordee ou
retiree, jamais modifiee.

- `granted_by_user_id` nul **uniquement** pour le backfill systeme de la
  migration ; toute attribution applicative (`PUT
  /projects/{id}/members/{user_id}`, `studio-admin project grant`) enregistre
  l'admin qui l'accorde.
- Creation de projet : la membership du createur est inseree dans la meme
  transaction que le `Project` (flush, jamais de commit interne au service).
- Migration : preflight bloquant (chaque `Machine` a un `owner_user_id`
  valide, aucun orphelin), puis backfill de chaque couple (User existant ×
  Project existant), ensemble exact des couples archive. Downgrade = suppression
  de la table.

Regles de lecture des `project_id` nullables (`Decision`, `Event`,
`Transfer`, `LibraryResource` scope studio/user, bindings) : `project_id`
renseigne → acces projet requis (membership ou `admin`) ; `project_id` nul →
donnee partagee sans projet, lisible par `admin` ou par un User ayant au moins
une membership, sauf ressource propre (Transfer emetteur/destinataire,
Library User, runtimes, bindings User) dont la regle existante s'applique
seule (`TECH/04_AUTH_SYNC_CONTRACT.md` section Autorisation).

## ProjectRepository (additif — migration Alembic reversible)
Table `project_repositories` : `id`, `project_id` (FK Project,
`ON DELETE CASCADE`), `normalized_url` (texte, cle normalisee du depot),
`created_at`, `created_by` (FK User, nullable,
`ON DELETE SET NULL`). Cle primaire `id` ; contrainte unique globale sur
`normalized_url` (un depot n'est lie qu'a un seul projet, serveur-wide) ;
index `(project_id)`. Pas de `version` : un lien est ajoute ou retire,
jamais modifie.

Forme normalisee `host/owner/repo` : minuscules ; `SSH` et `HTTPS`
unifies (meme cle) ; suffixe `.git` retire ; slash final retire ;
identifiants (`user@`, token) et port supprimes ; chemin reduit a
`owner/repo` (sous-groupes et chemins supplementaires refuses en `422`).
Exemples : `git@github.com:Org/Repo.git` et
`https://github.com/org/repo` -> `github.com/org/repo`.

## MachineLaunchGrant (AIB-J, additif — migration Alembic reversible)
Table `machine_launch_grants` : `machine_id` (FK Machine, `ON DELETE CASCADE`), `user_id`
(FK User, `ON DELETE CASCADE`), `project_id` (FK Project, nullable, `ON DELETE CASCADE`),
`expires_at` (nullable), `granted_by_user_id` (FK User, `ON DELETE CASCADE`), `created_at`.
Cle primaire `(machine_id, user_id)` ; pas de `version` : un droit est accorde ou retire,
jamais modifie. Ne remplace ni la membership projet ni l'opt-in local de la machine.

## TaskLink (additif, migration 0061)
Table `task_links` : `id`, `project_id` (FK Project), `from_task_id`,
`to_task_id` (FK Task, `ON DELETE CASCADE`), `kind` (`follows|related`),
colonnes de provenance, `created_at`. Unicite `(from_task_id, to_task_id, kind)`,
`from_task_id <> to_task_id`, les deux taches dans le meme projet (verifie par le
service). `follows` est acyclique (verrou consultatif par projet) ; `related`
est non oriente. Non inclus dans l'export/restauration de studio.

## Task
`id`, `readable_id` (nullable, unique — ID lisible optionnel a cote de l'UUID
per `TECH/02_API_CONTRACT.md`), `project_id` (FK Project), `title`,
`description` (nullable), `status` (`created|in_progress|blocked|completed|abandoned`, `abandoned` =
close sans livraison, additif DEC-0359,
miroir des event types `task.*`), `claimed_by_machine_id` (FK Machine,
nullable), `claimed_by_agent_id` (FK Agent, nullable), + champs communs
mutables.

## WorkSession
`id`, `task_id` (FK Task), `machine_id` (FK Machine), `agent_id` (FK Agent,
nullable), `started_at`, `ended_at` (nullable). Append-only : pas de
`version`. `last_activity_at` (C1, additif, nullable, backfill =
`started_at`, migration Alembic reversible) : ecrit par `touch_session`
depuis les appels authentifies rattaches (pas de heartbeat) ; `status` et
`expires_at` derives a la lecture, jamais stockes.

## Decision
`id`, `readable_id` (unique, format `DEC-XXXX`), `project_id` (FK Project,
nullable — une decision peut etre globale), `task_id` (FK Task, nullable),
`title`, `body`, `status` (`proposed|accepted|superseded|refused`),
`proposed_by_type` (`user|agent|system`), `proposed_by_id`, `created_at`.
Append-only. Niveau fondateur (migration 0070, additif, colonnes nullables) :
`foundational_status` (`proposed|validated`, NULL = ordinaire),
`foundational_summary` (<=500), `foundational_validated_by` (User),
`foundational_validated_at`. Plafond de 10 `validated` par
`(studio, project_id)`, tenu par le service sous verrou consultatif.

## VaultNote
Vault serveur a deux portees (contrat `studio_contracts.vault`, additif : le
contrat `Decision` reste inchange et valide). `id`, `scope` (`studio|project`),
`project_id` (requis ssi `project`, null ssi `studio`), `slug` (minuscules,
chiffres, `-`, `_`, `/` ; <=200 ; unique par `(scope, project_id)` hors notes
archivees), `readable_id` (attribue par le serveur, uniquement pour
`note_type=decision`, sinon null), `note_type`
(`decision|rule|convention|procedure|reference|lesson|note`), `title` (<=200),
`summary` (<=600), `body` (<=262144), `status`
(`draft|proposed|validated|superseded|archived` ; decision `accepted` =
`validated`), `tags` (<=20), `links` (<=200, `{target_note_id,
kind: links_to|relates_to|derived_from|supersedes}`, unique par couple),
`content_hash` (SHA-256 hex du contenu), `author_type|author_id`, `version`
(+1 par ecriture acceptee ; ecriture avec `expected_version`, 409 + version
serveur si perimee), `created_at`, `updated_at`. Portee et slug ne changent
jamais : deplacer une note = nouvelle note + lien `supersedes`.
Precedence : pour un meme `slug`, la note projet l'emporte sur la note studio
dans ce projet (`effective_notes`), quel que soit son statut hors archive ; une note archivee n'est jamais effective ;
hors projet, seule la portee studio est visible.
`VaultNoteVersion` : historique append-only (une entree par ecriture,
creation incluse). `VaultNoteCreate` : statut initial `draft|proposed` ;
`VaultNoteUpdate` : `expected_version` obligatoire, au moins un champ change,
`tags`/`links` remplacent la liste entiere.

Stockage PostgreSQL (migration 0028) : tables `vault_notes` (contraintes
scope/projet, valeurs, `readable_id` reserve aux decisions et unique ; slug
unique par portee hors archive via index partiels ; `search_vector` tsvector
genere `french` titre A / resume B / corps C, index GIN ; `tags` ARRAY + GIN),
`vault_note_links` (cle `(source, target, kind)`, pas d'auto-lien, cascade) et
`vault_note_versions` (cle `(note_id, version)`, snapshot tags/liens JSONB).
Colonne `decisions.status_reason` (texte, nullable, migration 0064) : motif
facultatif du refus (`supersede`), NULL sinon.
Colonnes `tasks.status_reason` et `ai_work_logs.status_reason` (texte, nullable,
migration 0065) : motif facultatif du dernier changement de statut, NULL sinon.
Colonnes `tasks.objective`, `tasks.out_of_scope` (texte) et `tasks.acceptance_criteria`,
`tasks.files`, `tasks.source_references` (JSONB, liste de textes), toutes nullable
(migration 0071, sans remplissage) : cadre de la tache, NULL quand le champ est vide.
Colonne `tasks.kind_override` (texte, nullable, migration 0072) : type choisi par une
personne, NULL = type calcule a la lecture (`docs/TASK_PROFILES.md`).
`missing_launch_fields` (`TECH/02`) en est deduit a la lecture : aucune colonne.

Le `readable_id` DEC reste fourni par la sequence `decisions_readable_id_seq`,
commune aux tables `decisions` et `vault_notes` : aucune collision possible.

## AIWorkLog
`id`, `task_id` (FK Task, nullable), `project_id` (FK Project), `agent_id`
(FK Agent), `machine_id` (FK Machine, nullable), `session_id` (FK
WorkSession, nullable, `ondelete=SET NULL`, indexe — L3, DEC-0163 : le lien
vers la session qui a produit le travail, valide a l'ecriture — meme
tache/projet/machine — pour la tracabilite du handoff), `summary`, `status`
(`started|completed|failed|review_requested|approved|changes_requested`,
miroir des event types `ai_work.*`), `changed_files` (liste de strings),
`tests_run` (liste de strings), `started_at`, `ended_at` (nullable),
`agent_profile`, `harness`, `provider`, `model` (str libres, nullables).
Ces quatre derniers sont des metadonnees d'observabilite additives (UC-5,
DEC-0043 amendee) : instantane du runtime qui a produit le travail, chaines
ouvertes jamais whitelistees, jamais lues par l'autorisation (`authz.py`).
Append-only. `approved`/`changes_requested` (DEC-0041) sont les seules
sorties valides de `review_requested`, et exigent le role `admin` — jamais
la machine/l'agent proprietaire du travail, qui ne peut pas resoudre sa
propre revue (voir `services/ai_work.py::_ensure_can_resolve_review`).

## Event
Voir `TECH/03_EVENT_CONTRACT.md` — l'enveloppe y est deja completement figée
(`event_id`, `event_type`, `project_id`, `task_id`, `machine_id`,
`actor_type`, `actor_id`, `client_timestamp`, `server_timestamp`, `payload`,
`schema_version`). `event_id` est genere client-side et sert lui-meme de cle
d'idempotence pour `POST /events` (DEC-0006) — distinct du header
`Idempotency-Key` utilise par les autres endpoints de creation.

Contrat v2 (`EVENT_SCHEMA_VERSION = 2`, migration Alembic `0043` reversible,
CHECK `ck_events_project_scope` pose `NOT VALID` puis valide — pas de verrou
long sur table peuplee) : `events.project_id` est nullable et `project_id`
l'est dans `EventEnvelope`/`EventCreate`, mais uniquement pour les events
`library.*` de scope Studio — un evenement Studio unique, sans projet,
visible par tout principal authentifie (lecture : sans filtre, projets
accessibles + sans-projet ; avec filtre projet, opt-in
`include_global=true`). Le chemin public (`POST /events`)
exige toujours un projet (`422 project_required` si null).

## Transfer
Champs minimum: id, transfer_code, sender_user_id, recipient_user_id, project_id, task_id, category, filename, object_key, content_type, size_bytes, sha256, content_md5, status, expires_at, created_at, uploaded_at, downloaded_at, deleted_at.

`content_md5` (DEC-0025, base64 RFC 1864) : md5 presigne dans le PUT du
chemin petit fichier — seul champ reellement verifie serveur (MinIO/S3
rejette le PUT en cas de mismatch via `BadDigest`, `head_object` re-verifie
a la completion en defense en profondeur). `sha256` reste une valeur
declarative du client, non verifiee (en particulier pour le multipart, ou
MinIO/S3 n'offre pas de checksum d'objet complet via URL pre-signee).

`category` (DEC-0007) : enum ferme `temporary|build|asset|raw_recording`,
retention respective 7j / 30j / manuel-long / local-uniquement
(`.claude/rules/storage-transfers.md`). `status` : `created|uploading|ready|
downloaded|expired|deleted` (miroir des event types `transfer.*`).
`TransferPart` reste optionnel et non implemente : les parts/`upload_id`
multipart en cours sont tracees cote client, pas persistees serveur
(`.claude/rules/storage-transfers.md`) — le client les renvoie explicitement
a l'appel `upload/complete`.

## ResourceClaim
TTL obligatoire. Un claim expire n'est plus considere actif. Un claim de dossier entre en conflit avec un claim de fichier descendant.

Champs : `id`, `project_id` (FK Project), `task_id` (FK Task, nullable),
`resource_path`, `resource_type` (`file|folder`), `claimed_by_machine_id`
(FK Machine), `claimed_by_agent_id` (FK Agent, nullable), `status`
(`active|released|expired` — indicatif seulement : un claim est considere
inactif des que `expires_at` est depasse, quel que soit `status`
stocke), `ttl_seconds`, `created_at`, `renewed_at` (nullable), `expires_at`,
`released_at` (nullable). Append-only hors renouvellement/liberation.

## GitHubIntegration (etape 9.1, DEC-0059)

Cablage GitHub d'un projet. `id`, `project_id` (FK Project, unique — au
plus une integration par projet en v1), `repo_full_name` (`owner/repo`),
`default_branch` (defaut `main`), `enabled` (bool, defaut true),
`created_by_user_id` (FK User), + `created_at`/`updated_at`. Le secret de
webhook n'est jamais stocke ici : variable d'environnement process-wide
(`STUDIO_GITHUB_WEBHOOK_SECRET`, voir `TECH/04_AUTH_SYNC_CONTRACT.md`).

## Build (etape 9.1, DEC-0059)

Build CI observe sur le depot GitHub d'un projet. `id`, `project_id` (FK
Project), `task_id` (FK Task, nullable — association explicite fournie au
dispatch ou a la creation, jamais devine), `github_integration_id` (FK
GitHubIntegration, nullable), `workflow_run_id` (id GitHub du run),
`workflow_name`, `run_number`, `branch`, `commit_sha`, `pr_number`
(nullable), `status` (`queued|in_progress|succeeded|failed`, miroir des
event types `build.*`), `conclusion` (nullable), `html_url`,
`actor_login`, `started_at`/`completed_at` (nullables),
+ `created_at`/`updated_at`. Ecrit uniquement par le serveur (webhook
GitHub, worker de reconciliation) — aucun endpoint PATCH client.
Contrainte unique `(project_id, workflow_run_id)` : une redelivraison du
webhook et le worker de reconciliation font un upsert sur la meme ligne,
jamais un doublon.

## ProducerJob (etape 9.1, DEC-0059)

Calcul borne et synchrone du Studio Producer sur l'etat partage d'un
projet. `id`, `project_id` (FK Project), `kind`
(`priority_analysis|blocker_detection|parallelization|decomposition`),
`status` (`requested|running|completed|failed`), `task_id` (FK Task,
nullable — entree d'une `decomposition`), `result` (objet borne),
`error` (nullable), `created_at`, `completed_at` (nullable).
Append-only : jamais modifie apres completion, pas de `version`. Le
Producer ne mute jamais `Task`/`ResourceClaim` : une `decomposition` est
une proposition, l'appelant cree les sous-taches via `POST /tasks`.

## Transfer (complement 9.1)

`build_id` (FK Build, nullable, additif optionnel) relie un artefact a
son build. Quotas (DEC-0019) et autorisation Transfer inchanges.

## TaskLaunch (AIB R2, DEC-0173, migration Alembic `0026`)

Demande typee de demarrer une tache sur une machine cible, donnees seules
jamais une commande. `id`, `project_id` (FK Project), `task_id` (FK Task),
`machine_id` (FK Machine cible), `requested_by_user_id` (FK User, demandeur
AIB-J fixe a la creation), `harness_id`, `agent_stable_key` (nullable),
`status` (`requested|accepted|preparing|running|succeeded|failed|cancelled|
rejected|expired`, miroir des transitions `ALLOWED_TRANSITIONS`),
`reason_code` (vocabulaire ferme), `session_id` (FK WorkSession, nullable,
lie par la machine), `output_excerpt` (borne, expurge par la machine),
`expires_at`, `finished_at` (nullable), + `created_at`/`updated_at`/
`version` (concurrence optimiste, `409` + version serveur si perime).
`replay_basis` (JSONB nullable, migration `0034`, DEC-0214) : base de rejeu acceptee
(`TaskLaunchReplayBasis`) sur la tentative creee par un retry confirme, ecrite une fois.
`profile_key` (nullable), `profile_contract_version` (nullable) et `profile_digest`
(nullable, `sha256:` + 64 hex) forment le pin de profil de travail (P04, DEC-0198,
migration `0035`, additive et reversible) : trois colonnesrequisables cote requetes,
assemblees en `LaunchProfilePin` par la propriete `TaskLaunchModel.profile`, seule forme que
`TaskLaunch.profile` lit. Les trois sont nulles ensemble ou renseignees ensemble : un
lancement sans profil ne les porte pas et la reponse omet alors la cle `profile`. Le pin est
fige a la creation et jamais reecrit ; un retry herite `profile_key` et recalcule son digest
depuis la Library du moment.

## LaunchCredential (AIB P9, migration Alembic `0027`, table `launch_credentials`)

Table interne, sans modele de contrat (le modele de reponse `TaskLaunchCredential` de
TECH/02 n'expose que `token` et `expires_at`). Credential ephemere du harnais d'un lancement. `id`, `launch_id` (FK TaskLaunch),
`machine_id` (FK Machine cible), `project_id` (FK Project), `task_id` (FK Task),
`credential_hash` (SHA-256, index unique ; le token n'est jamais stocke),
`expires_at` (au plus `TaskLaunch.expires_at`), `revoked_at` (nullable, pose par la
reemission), `created_at`. Valide seulement si non revoque, non expire et lancement
non terminal.

## UsageLedgerEntry (Mission Control P03, DEC-0197, migration Alembic `0031`, table `usage_ledger_entries`)

Contrat `studio_contracts.usage`, ingestion HTTP et corrections decrites dans
`TECH/02_API_CONTRACT.md` (P03-ingest). Une mesure de ce
qu'un run a consomme, jamais une estimation presentee comme un fait ; AIWorkLog
et TaskLaunch restent inchanges. `id`, `project_id` (FK Project, isolation : toute
lecture filtre par projet), `machine_id` (FK Machine emettrice), liens optionnels
`task_id` (FK Task), `session_id` (FK WorkSession, `SET NULL`), `task_launch_id`
(FK TaskLaunch), `ai_work_id` (FK AIWorkLog).

- Provenance : `collector` (requis), `collector_version`, `harness`,
  `harness_version`, `provider`, `model` (jetons bornes, jamais une entree
  d'autorisation).
- Periode : `period_start <= period_end`, horodatages avec fuseau.
- Mesures : `tokens_in`, `tokens_out`, `tokens_cached` (BigInteger),
  `cost` (Numeric 18,8 + `cost_currency` ISO 4217), `duration_seconds`
  (Numeric 14,3). Chacune a sa colonne `*_coverage` ∈ `measured|estimated|
  unknown` : `unknown` ⇔ valeur NULL, jamais 0 fabrique (contrainte CHECK).
- Cache : `cached_tokens_scope` ∈ `included_in_input` (deja compte dans
  `tokens_in`, donc `tokens_cached <= tokens_in`) | `additional_to_input`
  (disjoint) ; le total n'ajoute le cache que dans le second cas.
- Tarification datee : `price_list_id` + `price_effective_from` (ensemble ou
  absents) ; requis pour un cout `estimated`, optionnel pour un cout `measured`
  (montant facture), interdit sans cout.
- Ingestion dedupliquee : unique `(machine_id, source_event_id)` ; un evenement
  rejoue ou en retard renvoie l'entree existante. Une correction
  (`UsageLedgerCorrection`) remplace le bloc de mesures en entier avec
  `expected_version` (`409` si perimee) et ne peut deplacer l'entree (projet,
  machine, liens, collecteur fixes).
- `created_at`/`updated_at`/`version`. Index `(project_id, period_start)`,
  `session_id`, `task_launch_id`.
- Base du cout (DEC-0361, migration `0041`) : `cost_basis` ∈
  `measured_billed|api_equivalent`, NULL ⇔ cout NULL ; un payload sans base
  est lu `api_equivalent`. La migration a reetiquete USD les estimations
  locales d'une grille `public-eur-*` (prix publics USD, montants inchanges).

## UsageSubscription (DEC-0361, migration Alembic `0041`, table `usage_subscriptions`)

Forfait paye par un projet : `id`, `project_id` (FK Project), `label`,
`monthly_price` (Numeric 12,2), `currency` (ISO 4217), `harnesses` et
`providers` (tableaux, au moins un non vide), `starts_on`, `ends_on` (inclus,
NULL = en cours, `>= starts_on`), `created_at`/`updated_at`/`version`. Index
`project_id`. Aucune part n'est stockee : la repartition est calculee a la
lecture par GET /usage/summary.

## UsagePriceList (DEC-0362, migration Alembic `0042`, table `usage_price_lists`)

Grille de prix d'usage versionnee et immuable : `id`, `price_list_id` (unique),
`project_id` (FK Project, NULL = globale), `currency` (ISO 4217),
`effective_from` (timestamptz), `models` (JSONB : prefixe -> tarifs au million),
`created_at`. Index `(project_id, effective_from)`. Une nouvelle grille remplace
la precedente par sa date d'effet, jamais par mise a jour.

## ExecutionSnapshot (Mission Control P04, DEC-0199, migration Alembic `0032`, table `execution_snapshots`)

Contrat `studio_contracts.execution_snapshot` ; detail dans
`docs/mission-control/snapshot-contract.md`. Routes POST/GET
`/task-launches/{id}/snapshot` ; capture par le daemon (P04-snapshot-capture).
`id`, `project_id` (FK Project), `task_launch_id` (FK TaskLaunch, unique : un
snapshot par lancement), `content_hash` (`sha256:<hex>` du JSON canonique),
`schema_version`, `capture_status` ∈ `ok|partial|failed` (`capture_reason`
requise ⇔ statut different de `ok`), `payload` (JSONB : references, versions et
empreintes seulement, ni prompt ni secret ni chemin absolu), `created_at`,
`retention_until`.

- Immuable cote service : meme empreinte → snapshot existant ; empreinte
  differente pour le meme lancement → `409`.
- Aucune FK vers Library ni RuntimeBinding : supprimer une ressource courante
  n'efface pas la provenance archivee.
- Retention : `execution_snapshot_retention_days` (defaut 90) ; la purge
  supprime les snapshots expires. Index `content_hash`, `retention_until`,
  `(project_id, created_at)`.

## BudgetPolicy / BudgetReservation (Mission Control P03-budgets, migration Alembic `0033`, tables `budget_policies`, `budget_reservations`)

Contrat `studio_contracts.budgets`. Additif : aucune table existante modifiee.

- `budget_policies` : une ligne par projet (unique `project_id`), versionnee.
  `mode` ∈ `alert_only|enforce` (defaut `alert_only`), `period` ∈
  `day|month|lifetime` (fenetre UTC), `currency`, `cost_limit`, `token_limit`,
  `max_active_launches`, montant reserve par lancement (`reservation_cost`,
  `reservation_tokens`), `unknown_cost` ∈ `charge_reservation|ignore`,
  `late_usage` ∈ `hold_reservation|release`, `settle_after_seconds`,
  `alert_thresholds` (JSONB), `proposed_by_user_id`, `approved_by_user_id`,
  `approved_at` (les deux nuls ensemble). `enforce` n'est effectif qu'approuve
  par un admin ; toute ecriture efface l'approbation. La ligne sert de verrou
  d'admission (`SELECT ... FOR UPDATE`).
- `budget_reservations` : une ligne par lancement admis (unique
  `task_launch_id`), `status` ∈ `held|settled|released` (`settled_at` nul ⇔
  `held`), `settle_basis` ∈ `measured|reservation|none`, montants reserves,
  `alerts` (JSONB), `version`. Index `(project_id, created_at)`,
  `(project_id, status)`, `(policy_id)`.
- `version` a `server_default 1` dans les deux tables, `mode` a
  `server_default 'alert_only'`.
- Consommation recalculee a la lecture depuis `usage_ledger_entries` : l'usage
  mesure remplace toujours la reservation, meme tardif. Garantie affichee
  `admission_only` en `enforce` effectif, `none` sinon : jamais de plafond de
  depense, l'usage n'arrivant qu'apres le run (DEC-0197).

## AI Library — P1 (DEC-0062/0063/0064, migration Alembic `0009`)

Definitions IA reutilisables (`rule|skill|agent_definition|model_profile|
workflow`), partagees et versionnees sans RBAC/ACL parallele. `AgentDefinition`
n'est jamais confondu avec `Agent` (provenance operationnelle, seul acteur
valide `actor_type="agent"`, DEC-0062).

`LibraryResource` : pointeur actif par definition. `id` (UUID, identite
canonique toutes kinds/scopes confondus), `kind`, `stable_key`, `scope`
(`studio|project|user`), `status` (`draft|active|deprecated`),
`active_version` (0 = rien d'active), `owner_user_id` (FK User — toujours le
createur : gate les lectures en scope User, les mutations dans tous les
scopes), `project_id` (FK Project, scope projet uniquement),
`created_by_user_id` (FK User, nullable), + champs communs mutables
(`version` optimiste, `409` + version serveur). Unicite : index partiels
`(kind, stable_key)` en scope studio, `(kind, stable_key, project_id)` en
scope projet, `(kind, stable_key, owner_user_id)` en scope user.

`LibraryResourceVersion` : snapshot immuable (`resource_id` FK,
`version`, `title`, `description` nullable, `content` JSONB, `created_by_user_id`,
`created_at`) — jamais modifie apres creation, sans `updated_at`/`version`.
Contrainte unique `(resource_id, version)`.

`LibraryResourceLink` : arete de dependance epinglee (`from_version_id` FK
version, `to_resource_id` FK ressource, `to_version`) — des references, jamais
de contenu duplique. Contrainte unique `(from_version_id, to_resource_id)`.

## AI Library — P50 derived_from (D1, migration Alembic `0040`, additive)

`library_resource_versions` gagne `derived_from_resource_id` (FK
`library_resources`, nullable) et `derived_from_version` (int, nullable),
poses ensemble ou pas du tout (CHECK `ck_library_version_derived_from_pair`).
Une version de ressource scope `user` peut nommer la version commune (scope
`studio`, meme `(kind, stable_key)`) dont elle derive ; sinon 404
`derived_from_not_found` / 422 `invalid_derived_from` (`not_user_scope`,
`not_common_scope`, `key_mismatch`). Contrat : champ optionnel `derived_from`
(`{resource_id, version}`) sur `LibraryResourceCreate`, `LibraryVersionCreate`
et `LibraryVersion` ; les clients existants l'ignorent. Migration reversible
(`downgrade` retire contrainte, FK et colonnes), sans backfill ni verrou long.

## AI Library — P5 bindings (DEC-0067, migration Alembic `0010`, additive)

> Library Bindings uniquement (arêtes entre définitions). Les User/Runtime
> Bindings (choix runtime/model par utilisateur, vrai P4) sont une couche
> distincte et ne sont jamais stockés dans `library_resource_links`.

`library_resource_links` gagne `relation` (vocabulaire ferme :
`requires_model_profile`/`uses_skill`/`applies_rule`/`composes_agent`/
`references_workflow`/`refines_skill_rule`/`uses_hook` (DEC-0194), un par
couple autorise — `rule`, `model_profile` et `hook` ne sourcent jamais) +
index inverse
`(to_resource_id)`. Backfill deterministe depuis les kinds (couple
autorise = relation unique) ; ligne legacy hors matrice = echec fort de
migration, jamais d'invention. Unicite `(from_version_id,
to_resource_id)` conservee ; `agent_definition → model_profile` 0..1 par
version ; scope structurel : partage ne depend jamais de prive ;
validation apres gates 404/409 (`422 invalid_binding`), echec = rollback
complet. Pins immuables, resolution P2 inchangee (profondeur 1),
`check_compatibility` non branche par le P5, aucun RuntimeBinding introduit
par le P5 (voir la section P4 ci-dessous).

`LibraryProjectLock` : `(project_id` FK, `resource_id` FK, `locked_version`,
`created_by_user_id`, `created_at`) — la cle est l'UUID canonique, jamais
`stable_key` seul (DEC-0064 precision 2). Contrainte unique
`(project_id, resource_id)`. Advisory comme les claims : avertit la
resolution, ne bloque aucune ecriture.

Traçabilite : mutations projet-scope et Studio emettent `library.*` (types
additifs, `TECH/03_EVENT_CONTRACT.md` ; contrat v2 : Studio = un evenement
unique sans projet, `project_id` null, visible par tout principal
authentifie — migration Alembic `0043` + CHECK `ck_events_project_scope`) ;
le scope User sans projet reste audite par les lignes de version
(`created_by_user_id`, `created_at`) et l'AIWorkLog explicite de l'agent. Aucun credential provider dans ces tables.

## AI Library — P3 semantic content (DEC-0066, validation applicative, sans DDL)

`content` (JSONB) valide par kind a l'ecriture, sans migration :
`RuleContent` / `SkillContent` (`content_schema`
`studio.library.rule/v1` / `studio.library.skill/v1`, `text` 1 a
65_536 caracteres — budget propre a Library, distinct du budget 256 Kio
du Context Package DEC-0057) ; `ModelProfileContent`
(`studio.library.model_profile/v1`, `requirements:
CapabilityRequirement` vendor-neutral, `description?` — aucun
provider/modele/harness/endpoint/secret/ranking/whitelist) ;
`AgentDefinitionContent` (`studio.library.agent_definition/v1`,
`summary?`/`intended_use?` — aucune capability inline, aucun runtime
concret ; les exigences passent par un lien vers `model_profile`, un
AgentDefinition sans lien n'exprime aucune exigence) ; `WorkflowContent`
(P11/DEC-0075, `studio.library.workflow/v1`, section dediee ci-dessous).
Champs inconnus interdits (`extra="forbid"`).
Versions additives (v1 reste valide, lue telle quelle) : `rule/v2` ajoute
`applies_to` (globs, vide = regle globale) ; `skill/v2` ajoute
`disable_model_invocation` (booleen, defaut faux : skill invocable par
l'utilisateur seulement, projete par chaque harnais dans sa syntaxe) ;
`agent_definition/v2` ajoute `instructions`, `triggers`, `edit_policy`,
`tools` (besoins d'outils neutres). Les lecteurs passent par
`parse_rule_content` / `parse_skill_content`, jamais par le modele v1 seul.
`content_schema` versionne la forme de l'artefact stocke, jamais les
payloads MCP/API (DEC-0048 inchange). Matcher fige : `coding`,
`context_window_min` (>=), `tools_required` (subset),
`local_compatible`, plus `reasoning`/`multimodal`/`cost`/`latency` en
egalite stricte de tags sans ranking ; `unknown != compatible`,
requirement vide compatible avec tout, dimension future inconnue
fail-closed.

## AI Library — P4 User/Runtime Bindings (DEC-0068, migration `0011`, additive)

`runtime_bindings` : choix runtime stockés par clé logique (`target_kind`
`agent_definition|model_profile`, `target_stable_key` — jamais de pin, la
préférence suit la définition), `level` (`user|project_override|
project_default|studio_default` — `session` jamais persisté),
`owner_user_id` (toujours le créateur : bénéficiaire en `user`, auteur
sinon), `project_id` (niveaux projet), `target` JSONB (`machine_id?`,
`provider_ref?`/`model_ref?` open strings, `capabilities?` — aucun champ
secret par construction). Unicités partielles par niveau (`already_bound`
en 409). Visibilité : `user` owner-ou-admin en 404 masqué, niveaux
partagés lisibles comme les ressources projet. Résolution déterministe
`session > project_override > user > project_default > studio_default`
(clé agent avant clé profil, définition effective P2 + lien
`requires_model_profile`) ; machine supprimée/révoquée = niveau traversé ;
`check_compatibility` rapporté, jamais silencié. `LibraryProjectLock`
(pin de version) distinct de l'override runtime projet. HTTP canonique
P7/DEC-0071 (`POST/GET /runtime-bindings`,
`GET/DELETE /runtime-bindings/{id}`).

## AI Library — P6 Runtime Registry (DEC-0070, migration `0012`, additive)

`runtimes` : runtimes déclarés (`id` identité stable — jamais une
concaténation `machine/provider/model`), `owner_user_id` (toujours le
déclarant, server-derived), `machine_id?` (FK optionnelle : attaché local
vs distant/cloud, même abstraction), `harness_ref?`/`provider_ref?`/
`model_ref?` (chaînes ouvertes, au moins une ancre, aucune unicité sur le
couple provider/modèle, aucun catalogue vendor), `capabilities` JSONB
(snapshot déclaré, `unknown != compatible` via `check_compatibility`
inchangé), `capability_source` (`declared`, point d'extension), `runtime_metadata` JSONB (non secrets, clés secrètes rejetées au contrat),
`status` (`active`/`revoked` — révocation logique, jamais de delete),
`version` (concurrence optimiste : `expected_version`, 409
`version_conflict` sur écriture périmée, jamais d'écrasement silencieux).
Runtimes toujours privés (owner-ou-admin, 404 masqué). `RuntimeTarget`
gagne `runtime_id?` (référence canonique exclusive à l'entrée) et
`harness_ref?` ; bindings P4 sans `runtime_id` inchangés (migration
no-op). Non-live = révoqué ou machine attachée supprimée/révoquée
(liveness Machine réutilisée) → niveau traversé. Cœur P5 intact
(acquisition enrichie uniquement). HTTP canonique P7/DEC-0071
(`POST/GET /runtimes`, `PATCH /runtimes/{id}`,
`POST /runtimes/{id}/revoke`) ; `RuntimeRegistration` expose `version`
(additif P7, miroir de la colonne, requis pour `expected_version`) ;
aucun adaptateur (P10).

## AI Library — P2 resolution (DEC-0065, service pur, sans endpoint)

Depuis DEC-0517 le rang est `User > Project > Studio > Platform` ; un brouillon
jamais active ne masque pas la definition `platform` de meme cle.

`resolve_definition(principal, kind, stable_key, project_id?)` : filtre
visibilite d'abord, shadowing `User > Project(project_id) > Studio` sur rang
explicite, version effective = lock `(project, resource UUID)` sinon
`active_version` (0 = echec), `deprecated` resolue avec flag. Dependances =
liens UUID exacts reverifies en visibilite, sans re-shadowing. Echec public
unique `definition_not_found` (absente, invisible, sans version utilisable,
dependance absente/invisible confondues) ; raisons internes jamais exposees.
Provenance minimale (`LibraryResolution` : scope, UUID, version, origine
`lock`/`active`, flag deprecated). Resolution et compatibilite (`unknown !=
compatible`) restent separees. (Le P5 n'introduit aucun RuntimeBinding ;
voir la section P4 ci-dessus.)

## AI Library — P5 Resolution Engine (DEC-0069, sans DDL ; HTTP canonique P7/DEC-0071)

`ResolvedAgentDefinition` (`studio_contracts/resolution.py`, coeur pur
sans SQL/HTTP/LLM/horloge) : agent + rules + skills + model_profile 0..1
aux versions exactes epinglees, `CapabilityRequirement` exacte (aucune
exigence implicite sans profil), `references_workflow` preserve sans
expansion (workflow = definition declarative P11/DEC-0075, jamais executee
par le resolver), runtime gagnant + niveau + verdict. Seule transitivite
structurelle directe : `skill → rule` un niveau (aucune arete sortante sur
`RULE`, c'est le seul niveau possible) ; meme rule par deux chemins = un
objet + un `RulePath` par chemin, localement a chaque noeud (aucune fusion
entre arbres). `composes_agent` est resolu recursivement depuis P2/DEC-0164
(`ResolvedComposedAgent{reference: PreservedReference, resolved:
ResolvedAgentDefinition}`) : chaque agent compose porte son propre arbre
resolu independant, produit par le meme coeur pur qui recurse sur son
sous-graphe — jamais un second moteur. Garde-fous fermes : identite deja
visitee sur le chemin de composition → `composition_cycle_detected`,
profondeur > `MAX_COMPOSITION_DEPTH` (8) → `composition_depth_exceeded`.
Provenance structuree (`source`, `resource_id`, `stable_key`,
`scope`, `version`, `version_origin` — dont `pin` additif emis par la
seule sortie P5 — `locked`, `relation`, `binding_level`, `via`).
Precedence unique et partagee avec P4 (`select_runtime` : `session >
project_override > user > project_default > studio_default`, cle agent
avant cle profil ; `resolve_runtime` refactoré dessus, comportement
inchange). Selection puis jugement : incompatible explicite =
`runtime_incompatible`, jamais de fallback vers un niveau inferieur,
jamais de `null` silencieux ; sans choix `runtime = null` valide ;
`unknown != compatible`. Erreurs fermees
(`definition_not_found`/`unresolvable_dependency`/`runtime_incompatible`/
`invalid_resolution_input`/`composition_cycle_detected`/
`composition_depth_exceeded`), dependances invisibles toujours
`404 definition_not_found` (non-oracle), les deux nouveaux codes composition
en `422` (meme famille que `invalid_resolution_input`). Acquisition
(`resolve_full`) : racine P2, visibilite/liveness P4, chargement transitif
du sous-graphe `composes_agent` borne/garde-cycle (defense en profondeur,
le coeur pur revalide), puis coeur pur — exposee par `POST /resolutions`
(body `AgentResolutionRequest`, `session_overrides` ephemeres, reponse
`ResolvedAgentDefinition` complete). Limite connue (DEC-0164) : les
candidats runtime charges par `resolve_full` restent scopes a l'agent
racine (et son propre profil) — un agent compose n'a pas ses propres
candidats charges, donc `resolved.runtime` est toujours `null` pour un
noeud compose via ce chemin (sortie valide, pas une erreur), jusqu'a un
suivi qui etend le chargement des candidats par noeud. Harness-neutral et
provider-neutral (`provider_ref`/`model_ref` opaques). Frontiere P6 :
aucun catalogue, aucune discovery.

## AI Library — P11 Workflow definition (DEC-0075, sans DDL)

`WorkflowContent` (`studio.library.workflow/v1`) : definition declarative
du `content` d'une version `workflow`, validee a l'ecriture au meme point
unique `_create_version_row` que P3. Elle possede l'identite des
participants (`participant_id` local stable, syntaxe portable
`^[A-Za-z][A-Za-z0-9_-]{0,127}$`), leur `description?`, leur
`agent_stable_key`, leur `depends_on` (DAG valide statiquement) et leurs
declarations `inputs`/`outputs`, plus les `inputs`/`outputs` du workflow.
Les references AgentDefinition/Rule/Skill restent la propriete des pins
versionnes (`library_resource_links`, relations `composes_agent`/
`applies_rule`/`uses_skill`), jamais copiees dans le content. Un meme
AgentDefinition peut jouer plusieurs roles : un seul pin partage, plusieurs
`participant_id`. Validation structurelle pure
(`workflow_validation_errors`, sans acces aux ressources stockees) :
`duplicate_participant`, `unknown_dependency`, `dependency_cycle`,
`unknown_participant_agent`, `unused_agent_dependency`,
`duplicate_io_declaration`, `invalid_io_reference` → `422 invalid_workflow`
avant les gates 404/409, echec = rollback complet. Aucun run, aucun etat
d'execution, aucun scheduler, aucun appel LLM cote serveur : Studi'OS
decrit le graphe, le harness le parcourt. Toute orchestration serveur
future exige une nouvelle DEC.

## AI Library — Hook (DEC-0194, sans DDL)

Kind additif `hook` (colonne `kind` texte, aucune migration).
`HookContent` (`studio.library.hook/v1`) : `event` (vocabulaire ferme et
neutre vis-a-vis du harness : `session_start`, `session_end`,
`user_prompt`, `pre_tool`, `post_tool`, `stop`, `subagent_stop`,
`notification`, `pre_compact`), `matcher?` (1 a 200), `mode`
(`blocking`/`advisory`, defaut `advisory`), `timeout_seconds` (1 a 600,
defaut 30), `scripts` (1 a 8 `HookScript{os: any|windows|linux|macos,
shell: pwsh|bash|sh|python|node, body}` ; corps inline 1 a 65_536
caracteres, jamais un chemin ni une URL), `description?`. Validation
statique `hook_validation_errors` au point unique `_create_version_row` :
`duplicate_script_target` (`(os, shell)` duplique),
`matcher_not_supported` (matcher hors `pre_tool`/`post_tool`),
`blocking_not_supported` (blocking hors `pre_tool`/`user_prompt`/`stop`),
`secret_material` (corps contenant un secret) → `422 invalid_hook`.
Relation `uses_hook` depuis `agent_definition` et `workflow` ; un hook ne
source jamais et n'est pas bindable runtime. Le serveur stocke et
distribue ; l'execution locale exige un consentement explicite par poste
sur l'empreinte du contenu (cote client).

## Roadmap (Roadmaps P1, DEC-0084/DEC-0085 ; persiste en P2/P3, DEC-0086, migration Alembic `0013` reversible)
Nouveau domaine additif ; **aucune colonne `roadmap_id` sur `tasks`**. Tables :
- `roadmaps` : `id`, `project_id` (FK Project), `title`, `objective`, `context`,
  `status` (`draft|proposed|active|completed|archived`), `metadata` (JSONB
  borne), `revision_no`, `approved_revision_no`, provenance (`origin`,
  `actor_type`, `actor_id`, `agent_id` FK Agent nullable, `machine_id`),
  + champs communs mutables. Plusieurs roadmaps `active` peuvent coexister dans
  un projet (DEC-0453, remplace la regle « une seule active » de DEC-0084 §8) :
  la migration `0062` supprime l'index unique partiel d'origine. Son
  downgrade echoue sans rien modifier tant qu'un projet a plus d'une roadmap `active`.
  `assignee_user_id` (FK User nullable, `ON DELETE SET NULL`, migration `0063`) :
  attribution facultative (T5), sans effet sur les droits.
- `roadmap_phases` / `roadmap_steps` : `id`, `roadmap_id`, (`phase_id`), `key`
  (unique par roadmap), `position`, champs de `PhaseContent`/`StepContent`,
  `state_override` (`done|skipped|null`) + `state_override_reason`,
  `criteria_checked` (indices, remis a zero si `acceptance_criteria` change),
  provenance, champs communs mutables. L'etat d'etape et la progression sont
  **derives** (`derive_step_state`, `compute_progress`), jamais persistes.
- `roadmap_step_dependencies` : `(step_id, depends_on_step_id)`, meme roadmap,
  DAG (`find_dependency_cycle`).
- `roadmap_step_task_links` : `(step_id, task_id)` unique, `hydration_key`
  (unique par etape quand non nul), `origin`, provenance ; Task du meme projet.
- `roadmap_revisions` : append-only, `revision_no`, `kind`
  (`proposal|snapshot|review`), `status` (propositions), `base_revision_no`,
  `content` (JSONB, `RoadmapDocument`), provenance, `reviewed_by_user_id`,
  `reviewed_at`, `review_comment`.
Aucun champ `provider`/`model`/`harness` : joignable uniquement via `agent_id`.
Pas de suppression physique hors brouillon ; archivage.
Provenance d'une proposition approuvee (P10, DEC-0090) : la ligne `roadmap_revisions`
de la proposition **est** la revision resultante (`revision_no` = `approved_revision_no`) ;
sa provenance d'auteur n'est jamais reecrite par la relecture, qui ajoute seulement
`status`, `reviewed_by_user_id`, `reviewed_at`, `review_comment`. La provenance d'une
phase/etape/lien est celle de sa **creation** (une edition est attribuee par la revision).


### TaskLaunch : autorisation de production (DEC-0235)

`allow_production` : booléen non null, défaut serveur false (migration 0037).
Fixé à la création par une session utilisateur JWT ; attribution via
`requested_by_user_id` et `created_at`. Une nouvelle tentative repart à false.
La migration est réversible ; aucune donnée existante n’est autorisée par défaut.

## Acceptation des conditions (migration Alembic `0059`)

`users.terms_accepted_at` : horodatage nullable, pose par `verify-email` quand
`accept_terms` vaut true. Aucune valeur retroactive. Reversible.

## Suggestions d'amelioration (DEC-0537, migration Alembic `0073`, reversible)

- `improvements` : `studio_id`, `scope` (`user|project|studio`), `owner_user_id`
  (portee personnelle seulement) ou `project_id`, `state`, `cause`, `action`,
  textes, `change` et `evidence` (JSONB), montants, `dedup_key` (unique tant que
  la suggestion est ouverte), `change_hash` (memoire des refus),
  `managers_seen` (owners et admins comptes depuis le depot). Le deposant d'une
  suggestion partagee n'est pas stocke.
- `improvement_approvals` : une ligne par validation, supprimee avec la
  suggestion.

Douze mois apres la fin, la retention vide `change` et `evidence` par lots. Le
depart d'un membre supprime ses suggestions personnelles ; l'export d'un studio
ne contient que les partagees.
