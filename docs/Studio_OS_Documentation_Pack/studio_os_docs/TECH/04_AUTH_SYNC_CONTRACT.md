# Auth & Sync Contract

## Identites
- User identity
- Machine identity
- Agent identity

Une machine possede son propre credential revocable. Les agents peuvent heriter d'un contexte machine mais doivent garder leur identite logique.

Mecanisme retenu (DEC-0003, `docs/DECISIONS.md`) : credential machine = token
opaque genere serveur, seul son hash SHA-256 est stocke
(`Machine.credential_hash`). Header `Authorization: Bearer <token>` sur
chaque requete authentifiee machine. Revocation = `credential_revoked_at`
non-null, effective immediatement (pas de rotation/expiration a gerer).

## Authentification humaine dashboard (DASH-4, DEC-0056 amende par DEC-0110)

En plus du token machine, l'API accepte un JWT court-terme pour les utilisateurs
humains accedant au dashboard web. Le JWT est obtenu via `POST /auth/token`
(email + mot de passe) et porte dans son payload l'id d'une machine dashboard
dediee a l'utilisateur. Toute la logique d'autorisation (`auth_role`, ownership,
revocation) continue de s'executer sur cette machine : revoquer la machine
revoque le JWT.

Le mot de passe est gere hors-bande par la CLI serveur `studio-admin set-password`
(ou `--password` lors du `bootstrap-admin` initial). Depuis A4 (DEC-0109,
additif) : `POST /auth/change-password` (principal authentifie, mot de passe
courant exige), `POST /auth/forgot-password` + `POST /auth/reset-password`
(lien e-mail a usage unique, des qu'un backend e-mail est configure) et, si le
flag d'instance `STUDIO_PUBLIC_REGISTRATION_ENABLED` est actif, l'inscription
publique `register`/`resend-verification`/`verify-email` — contrat complet :
`TECH/02_API_CONTRACT.md`, Inscription publique et recuperation de compte.

### Cycle de session (DEC-0110, amende DEC-0012/DEC-0036/DEC-0056 — RUPTURE rattachee a `API_CONTRACT_VERSION` 2)

- **Duree** : JWT d'acces HS256 de 15 minutes au plus
  (`STUDIO_JWT_ACCESS_TOKEN_EXPIRE_MINUTES`, defaut 15 ; une valeur hors
  1..15 empeche le demarrage du serveur, fail-closed), garde en memoire par
  le client. A expiration, le client refait `POST /auth/token`, ou
  `POST /auth/refresh` s'il detient un refresh token (ci-dessous).
- **Session persistante (DEC-0142, additif)** : `POST /auth/token` avec
  `persistent: true` emet en plus un refresh token opaque (256 bits,
  seul son SHA-256 est stocke, table `refresh_tokens`). Reserve a un client
  capable de le garder dans le coffre de secrets de l'OS (Desktop) ; le
  navigateur n'en demande jamais. `POST /auth/refresh` consomme le jeton
  (usage unique) et renvoie un nouveau JWT et un nouveau refresh token de la
  meme famille. Presenter un jeton deja consomme revoque toute la famille
  (detection de vol). Expiration glissante de 30 jours
  (`STUDIO_REFRESH_TOKEN_SLIDING_DAYS`), plafonnee par une duree absolue de
  90 jours depuis le login (`STUDIO_REFRESH_TOKEN_ABSOLUTE_DAYS`) ; valeurs
  hors 1..90 : demarrage refuse. La famille est liee a l'`auth_version` du
  login : toute revocation ci-dessous la tue, comme la revocation de la
  machine dashboard ou un compte desactive ; `user enable` ne la ressuscite
  pas. Tout refus repond le meme
  `401 {"detail": "invalid or expired refresh token"}` ; le client efface
  alors le jeton et renvoie au login, sans retry. `POST /auth/logout`
  (body `refresh_token`) revoque la famille et repond toujours `204`. Ces
  deux routes sont sans `Authorization`.
- **Claims** : exactement `sub` (id User), `machine_id` (machine dashboard),
  `session_id` (UUID aleatoire par login, pour la tracabilite — aucun etat
  serveur), `auth_version` (entier, copie de `User.auth_version` au login),
  `iat`, `exp`, `type="access"`. `email` et `role` ne sont plus emis : un
  client lit son identite via `GET /auth/me`, jamais dans le JWT. Claim
  optionnel additif `studio_id` (UUID, studio actif demande) : les anciens
  jetons sans ce claim restent valides ; un claim present mais illisible
  invalide le jeton (`401` generique). Il est revalide contre les
  memberships du compte a chaque requete.
- **Validation a chaque principal** (HTTP, SSE ; le MCP n'accepte que des
  tokens machine) : signature et `exp` valides, `type == "access"`, machine
  existante et non revoquee, `sub == machine.owner_user_id`, User existant,
  non desactive (`disabled_at` nul), verifie (`email_verified_at` non nul) et
  `auth_version` du claim egale a `User.auth_version`. Un token machine opaque
  est refuse si son proprietaire est desactive ou non verifie ; il n'est pas
  concerne par `auth_version`.
- **Revocation** : incrementent `User.auth_version`, invalidant immediatement
  tous les JWT emis pour ce User : changement ou reinitialisation de mot de
  passe (`studio-admin set-password`, `POST /auth/change-password`,
  `POST /auth/reset-password`), desactivation
  (`studio-admin user disable`), changement de role (toute mutation future de
  `User.role`), revocation globale (`studio-admin user revoke-sessions`). La
  desactivation bloque en outre toutes les machines du User tant que
  `disabled_at` est pose, sans les revoquer definitivement :
  `studio-admin user enable` efface `disabled_at` et rend les machines de
  nouveau utilisables (les JWT anterieurs restent invalides).
- **Credential ephemere de lancement** (AIB P9, additif) : le harnais lance par le
  daemon ne recoit jamais le token machine durable. Le daemon obtient, pour ce
  lancement, un token opaque (hash SHA-256 en base, `POST /task-launches/{id}/credential`)
  qui authentifie la machine cible sous une `LaunchScope` (`launch_id`, `project_id`,
  `task_id`). Valide seulement tant que : non revoque, non expire (au plus
  `TaskLaunch.expires_at`), lancement non terminal, machine et proprietaire actifs ;
  sinon le `401` generique. `Principal.project_scope` est reduit au seul projet du
  lancement. Ouvre uniquement une allowlist : REST `POST /agents/ensure`,
  `POST /agents/resolve-identity`, `GET /capabilities` et
  `GET /agents` ; MCP `prepare_context`, `start_work`, `start_session`, `end_session`,
  `sync`, `coordinate`, `log_ai_work`, `handoff`, `register_agent`,
  `resolve_agent_identity`, `discover_capabilities`, `get_task`,
  `update_task`, `claim_task`, `release_task`, `claim_resource(s)`, `release_resource`,
  `get_resource_claims`, `get_decisions`, `add_decision`. Hors allowlist :
  `403 launch_credential_scope`. Limites connues : la portee tache/session n'est pas
  verifiee appel par appel (seul le projet l'est) ; pas de revocation explicite
  (`DELETE`) hors reemission.
- **Echec** : fail-closed, sans retry automatique cote serveur. Tout echec de
  validation d'un Bearer present repond le `401` generique existant
  `{"detail": "invalid or revoked machine token"}` — la cause (expiration,
  revocation, desactivation) n'est pas revelee ; un Bearer absent garde
  `{"detail": "missing bearer token"}`. Un client qui presentait un JWT
  traite tout `401` comme une session expiree ou revoquee : il efface le
  token et renvoie au login avec un message explicite, sans boucle de
  reconnexion. Un client a token machine (daemon, Desktop) arrete ses appels
  et signale un credential revoque ou un compte bloque, sans boucle de
  retry. Un `403` n'est jamais une erreur de session.
- **Login** : un User desactive, non verifie ou sans mot de passe recoit le
  meme `401 {"detail": "invalid email or password"}` qu'un mauvais mot de
  passe (non discriminant).
- **Identite** : `GET /auth/me` (`TECH/02_API_CONTRACT.md`) remplace la
  lecture des claims `email`/`role` cote client ; route sans projet, jamais
  soumise au `403 resource=project`.
- **SSE** (`GET /events/stream`) : le principal est revalide au plus toutes
  les 30 secondes, en meme temps que l'acces projet (DEC-0103 §9) ; en cas
  d'echec le flux est ferme. Le client reconnecte avec un JWT valide.
- **Cutover** : un JWT emis avant le deploiement (sans `auth_version`) est
  invalide ; les utilisateurs se reconnectent une fois.

`POST /auth/token`, `POST /auth/refresh` et `POST /auth/logout` sont des
exceptions d'authentification Bearer : ils sont sans `Authorization` (comme `/healthz` et `/metrics`). Une fois le JWT obtenu, il
est presente comme `Authorization: Bearer <jwt>` sur les endpoints `/api/v1`.

## Webhook GitHub (etape 9.1, DEC-0059)

`POST /github/webhook` est une exception d'authentification Bearer
volontaire et signee : pas de token machine (GitHub ne peut pas en
detenir un), verification HMAC-SHA256 `X-Hub-Signature-256` en temps
constant sur le corps brut (lu avant tout parsing JSON), secret
process-wide `STUDIO_GITHUB_WEBHOOK_SECRET` (env, prefixe `STUDIO_`,
jamais logue ni renvoye). Signature absente/invalide -> `401` sans
 detail exploitable. Idempotence par `X-GitHub-Delivery` (`event_id` UUID5
 deterministe -> get-or-create par PK, DEC-0006). `X-GitHub-Event`
inconnu -> `202` silencieux, jamais `500`. Corps borne en taille
(`STUDIO_GITHUB_WEBHOOK_MAX_BODY_BYTES`, defaut 1 Mio). Bucket de rate
limiting dedie (le bucket global par token ne doit pas etrangler les
retries GitHub, qui n'ont pas de token).

Le token sortant de reconciliation (`STUDIO_GITHUB_TOKEN`, scope minimal
`actions:read`) et le secret de webhook vivent en variables
d'environnement ; rotation = redemarrage avec les nouvelles valeurs, les
deux etant stateless cote serveur. Aucun secret GitHub n'est stocke en
base (`GitHubIntegration` ne porte que `repo_full_name`,
`default_branch`, `enabled` — voir `TECH/05_DATA_MODEL.md`).

## Roles minimum
admin, developer, agent, readonly.

## Provisioning (DEC-0011, DEC-0012)
L'identite utilisateur d'une requete est derivee de `Machine.owner_user_id` (le
proprietaire de la machine authentifiee), y compris pour la machine dashboard
creee lors du login JWT (DEC-0056). Les endpoints `POST /projects` et
`POST /users` verifient le role de ce proprietaire ; cette verification n'est
pas retroactivement appliquee aux endpoints d'ecriture existants (changement
de contrat separe si necessaire). `POST /machines` et
`POST /machines/{id}/revoke` sont en libre-service (A5, DU-0/A) : un User
cree et revoque ses propres machines, le proprietaire etant toujours derive
du principal pour un non-admin ; `admin` le fait pour tout User ; `agent`
jamais (voir `TECH/02_API_CONTRACT.md`, Machines et Users). Une machine
creee n'augmente jamais les droits de son proprietaire.

Le tout premier `User` (admin) et le tout premier `Machine` n'ont par
definition aucun token pour s'authentifier : ils sont crees hors-bande par la
CLI serveur `studio-admin`, executee sur le VPS (racine de confiance = acces
SSH, deja utilise pour les autres secrets du stack). Aucun endpoint public de
bootstrap, aucun secret d'environnement dedie. Une fois la premiere machine
enrolee, un nouveau developpeur passe par `POST /users` (ou l'inscription
publique, DU-0/A) et un nouveau poste ou outil d'IA par `POST /machines` en
libre-service. Etat et sessions d'un User (A2, DEC-0110) : `studio-admin
user disable|enable|revoke-sessions` (voir Cycle de session), et en HTTP
pour `admin` : `POST /users/{user_id}/disable|enable|revoke-sessions` (A3,
`TECH/02_API_CONTRACT.md`). Aucun endpoint ne permet a un User de modifier
son propre role, etat ou acces projet (`403 self_modification_forbidden`).
L'etat du compte (`pending|active|disabled`) est orthogonal a l'acces
projet : un compte actif sans membership est valide et voit des collections
vides.

## Synchronisation
Chaque ecriture offline-safe transporte un UUID stable et, si approprie, une Idempotency-Key. Le serveur garantit qu'un replay identique ne cree pas un doublon.

Deux mecanismes distincts selon l'endpoint (voir `TECH/05_DATA_MODEL.md`
section Event) :
- Endpoints de creation generiques (tasks, claims, decisions, transfers,
  sessions, ai-work, projects, agents — CC-1/DEC-0045) : header `Idempotency-Key`, le serveur reserve
  atomiquement la paire (`Idempotency-Key`, endpoint) avant de creer la
  ressource metier (une seule ressource metier est creee pour cette paire, y
  compris sous requetes concurrentes reelles, tant que la creation reste sous
  le seuil de reclamation d'une reservation abandonnee — limite connue,
  DEC-0015) puis stocke la reponse associee et la rejoue a l'identique sur
  replay (DEC-0015). Rejouer la meme cle avec un corps de requete different
  est une erreur client explicite (`409 idempotency_key_payload_mismatch`),
  jamais un rejeu silencieux de la premiere reponse — un client qui retente
  apres une reconnexion doit donc renvoyer exactement le meme corps pour la
  meme `Idempotency-Key`, pas une version reconstruite a partir d'un etat
  local modifie entretemps. Si le proprietaire d'une reservation crashe avant
  de la completer, elle est automatiquement reclamee par un retry apres un
  delai borne plutot que de bloquer la cle indefiniment (DEC-0015).
- `POST /events` : l'UUID stable est `event_id` lui-meme (genere client-side),
  pas de header separe — replay du meme `event_id` renvoie l'event deja
  stocke.

## Auth MCP (DEC-0023, additif — roadmap etape 5)

`services/mcp` (DEC-0005 : appelle `studio_api.services.*` directement, pas
de HTTP interne) authentifie chaque appel d'outil individuellement, jamais
un token process-wide : le service `mcp` est un seul conteneur multi-client
en prod (transport `streamable-http` derriere Caddy, `docker/Caddyfile`,
sans auth au niveau du reverse-proxy).

Resolution du token, par ordre de priorite :
1. Transport HTTP : `Authorization: Bearer <token>` sur la requete MCP
   courante (memes header/hash/revocation que ci-dessus).
2. Transport stdio (poste local, pas de requete HTTP) : variable
   d'environnement `STUDIO_MCP_MACHINE_TOKEN`, verifiee par le meme lookup —
   jamais fait confiance sans verification.

Un outil ecrivain derive `machine_id` de cette identite plutot que d'un
parametre fourni par l'appelant. `studio_add_decision` derive de meme le
proposant de `machine.owner_user_id`. Detail d'implementation :
`services/mcp/src/studio_mcp/auth.py`.

## Identite d'un event soumis par un client (DEC-0035)

`POST /events` (HTTP) et `studio_emit_event` (MCP) sont le seul chemin de
creation d'event ouvert a un client ; les deux passent par
`studio_api.services.events.resolve_event_identity` avant `create_event`,
qui applique la meme regle :

- `machine_id` : si omis, derive de la machine authentifiee ; si fourni et
  different, rejet `409 machine_id_mismatch` (jamais un remplacement
  silencieux).
- `actor_type="user"` : `actor_id` doit egaler `machine.owner_user_id`, sinon
  `409 actor_id_mismatch`.
- `actor_type="agent"` : `actor_id` doit referencer un `AgentModel` dont
  `machine_id` est la machine authentifiee pour une fiche historique, ou dont
  `owner_user_id` est le proprietaire de la machine authentifiee pour une
  identite canonique utilisateur ; sinon `409 actor_not_owned`. Ce controle
  central est commun aux events, start_work, handoff, sync, provenance roadmap,
  AIWork et attribution des lancements. Les permissions restent celles du User
  et du projet ; aucune metadonnee de modele ne donne un droit.
- `actor_type="system"` : `actor_id` doit egaler la machine authentifiee
  elle-meme (`actor_id == machine.id`), sinon `409 actor_not_owned`. C'est le
  cas des events emis par les watchers git/godot (DEC-0032, `actor_id =
  machine_id`) qui transitent par ce meme chemin public via l'outbox — pas
  seulement le code serveur interne (`resource.conflict` de
  `routers/claims.py`, qui appelle `create_event` directement et n'est donc
  meme pas soumis a cette validation).

Rejouer un `event_id` deja stocke avec une identite differente ne modifie
jamais l'event original : la validation ci-dessus s'applique a l'identite de
l'appelant courant avant `create_event`, dont le court-circuit d'idempotence
renvoie la ligne existante sans y toucher.

## Identite durable et rapprochement (DEC-0237)

Une identite canonique est scope utilisateur : harnais logique + fournisseur
observe + modele effectif, jamais l'alias de selection. Le meme compte retrouve
le meme `Agent.id` sur ses postes autorises ; `machine_id` ne restreint rien a
l'execution, les sessions et AIWork gardent leur machine effective.

Le rapprochement d'une ancienne fiche vers sa fiche canonique est explicite et
reversible : `superseded_by_agent_id` est un simple pointeur, aucune
provenance n'est reattribuee, aucun effacement n'est possible par ce chemin.
Autorisation : `admin`, ou l'appelant doit posseder la machine de l'ancienne
fiche et la fiche canonique ; `readonly` est refuse. Une fiche canonique ne
peut pas etre liee a une autre et un lien deja pose n'est jamais ecrase
(`409 already_superseded`).

Une machine n'a qu'une presence vive par tache : quand le demarrage resout un
autre agent que celui de la session ouverte (changement de modele), l'ancienne
session est fermee (`session.ended`, `payload.reason=identity_changed`) puis
une nouvelle est creee. Deux sessions actives simultanees pour une meme
machine et une meme tache sont un bug, pas un etat normal.

Fermeture serveur d'une session (tache 63a909ea, `TECH/02` « Task launches ») :
a l'expiration d'un lancement `accepted|preparing|running`, le serveur ferme la
session de travail liee sans passer par `PATCH /sessions/{id}/end` — l'appelant
n'a pas a posseder la machine, c'est le serveur qui agit. L'evenement
`session.ended` porte `actor_type="system"`, `payload.reason="launch_expired"`,
`machine_id` = machine cible du lancement, et le meme `event_id` derive que la
fin de session correspondante : une fin cliente concurrente et l'expiration
convergent sur un seul evenement, jamais deux.

## Autorisation (DEC-0036 amende par DEC-0103 — RUPTURE, `API_CONTRACT_VERSION` 2)

Statut : DEC-0103 acceptee ; enforcement central livre (A0, tache
00397d8d), gestion des membres livree (tache 0324dbb3, `TECH/02_API_CONTRACT.md`).

Trois niveaux, composes par ET logique (jamais OU) :

- **Role transverse** (quoi) : `User.role` du proprietaire (`Machine.owner_user_id`)
  de la machine authentifiee — `admin`/`developer`/`agent`/`readonly`
  (`## Roles minimum` ci-dessus). Charge une seule fois par requete/appel
  MCP dans `studio_api.services.authz.Principal{machine, user, role}`
  (`load_principal`), a partir de la meme identite que le reste de ce
  document.
- **Propriete par ressource** : le lien existant de chaque ressource vers une
  machine/un user — `Task.claimed_by_machine_id`, `ResourceClaim.claimed_by_machine_id`,
  `WorkSession.machine_id`, `AIWorkLog.agent_id` (via `Agent.machine_id` —
  `AIWorkLog.machine_id` est nullable), `Transfer.sender_user_id` /
  `recipient_user_id`.
- **Acces projet** (ou, DEC-0103) : table `project_memberships(project_id,
  user_id)`. Le `User` est l'identite porteuse : une `Machine` herite des
  memberships de son `owner_user_id`, un `Agent` n'en a jamais en propre et
  opere via sa machine. `admin` a une portee globale (`project_scope = ALL`)
  et contourne ce controle ; tout autre role (`agent` compris) n'accede qu'aux
  projets dont il est membre. `Principal` porte `project_scope`, charge une
  fois par requete/appel MCP (`ALL` ou ensemble d'identifiants). Chemins
  serveur de confiance sans `Principal` (webhook GitHub, Producer,
  `resource.conflict`) : exemptes explicitement.

**Studio actif et role de studio (DEC-0382, amende le paragraphe precedent).**
`Principal` porte desormais `studio_id` (studio actif), `studio_role`
(`owner|admin|member|viewer`, `studio_memberships.role`) et `is_operator`.
`project_scope` est toujours borne au studio actif : `StudioWide(studio_id)`
pour `owner`/`admin` (tout projet du studio, y compris futurs) ; pour
`member`/`viewer`, leurs `project_memberships` croisees avec les projets
du studio. Le `Role.ADMIN` global ne donne plus aucune portee implicite ;
`owner`/`admin` de studio le remplacent (`is_studio_manager`).
- **Resolution** (`resolve_active_studio`) : claim JWT, puis `X-Studio-Id`,
  puis `machines.studio_id` (simple preference : le compte n'en est plus
  membre -> defaut), puis defaut. Studio demande non membre ou en-tete mal
  forme : `403 resource=studio`.
- **Defaut** : un seul studio -> celui-la ; sinon le studio interne si le
  compte en est membre ; sinon la plus ancienne adhesion ; aucune adhesion ->
  `403` (fail-closed).
- **Credential de lancement** : lie au studio de son projet ; ignore `X-Studio-Id` ; adhesion absente -> `viewer` a portee vide.
- **`is_operator`** : ouvre les seules operations d'instance (`403 resource=instance` sinon) ; jamais consulte par une clause de lecture de
  contenu (un operateur sans adhesion ne lit rien).
- **Ecriture/provisioning** : `viewer` (ou compte `readonly`) n'ecrit jamais ;
  provisionner (`authz.can_provision` : projets, machines, users, liens de
  depot, grilles de prix, approbation et transitions de roadmap, runtime
  bindings `studio_default`, integration GitHub, initialisation de projet) :
  `owner`/`admin` du studio actif ; le raccourci compte `developer` ne vaut
  que pour un membre non `viewer` du studio interne (un `developer` invite
  `member` ailleurs ne provisionne pas).
- **Nouveaux comptes** (S2) : a la verification de l'e-mail, le compte
  rejoint le studio qui a invite son adresse (invitation valide en attente), sinon cree son propre studio dont
  il est `owner` (il y provisionne son premier projet sans operateur). Avant
  verification, aucune appartenance. Un compte auto-inscrit est `developer`
  (il ecrit dans ses studios, borne par son role de studio ; migration 0060
  pour les comptes S2 existants). Les comptes anterieurs au studio restent
  rattaches au studio interne (backfill 0046).
- **Isolation** (`ensure_project_in_studio`) : un projet/une ressource d'un
  autre studio repond `404 not_found` (comme un id inconnu) a un `owner`/
  `admin` ; `403` inchange pour un non-manager (l'acces est controle d'abord) ;
  un id de projet inexistant passe et garde le comportement habituel de
  l'appelant. Les listes filtrees par projet (taches, claims, sessions,
  evenements) passent par `project_visibility_clause`/`studio_clause` et
  renvoient une collection vide pour un projet etranger.
- **Idempotence** : la cle reservee est `<studio_id>:<endpoint>` (`studio_id`
  obligatoire ; `idempotency_keys` n'a pas de colonne studio) ; inscription,
  verification d'e-mail et reinitialisation de mot de passe utilisent la portee
  d'instance (UUID nul, `INSTANCE_SCOPE`). Une meme `Idempotency-Key` dans deux
  studios ne rejoue jamais la reponse de l'autre.
- **SSE** (`GET /events`) : flux borne au studio actif resolu a l'ouverture et
  fige ; un evenement dont le studio n'est pas resolvable n'est jamais livre
  (fail-closed) ; sans parametre `project`, seuls les evenements globaux sont
  portes.
- **Projets** : slug unique par studio ; les creations posent `studio_id`
  explicitement ; octroi d'acces projet : le compte doit etre membre du studio
  du projet, sinon `404` comme un compte inconnu.
- **Limites connues** : (1) les controles de contenu autrefois portes par
  `Role.ADMIN` (decisions, agents, Library, runtimes, budgets, lancements,
  vault...) passent par `is_studio_manager` ; `principal.role` ne garde que les
  capacites machine/agent ; (2) les routes d'instance (users, machines, infra,
  CLI `admin_cli`) exigent `is_operator`, pose par la migration `0048` sur les
  admins globaux existants ; a la creation, seul le premier admin (amorcage)
  le recoit ; le `downgrade` de `0048` retire le drapeau a TOUS les admins
  globaux (perte volontaire, a reattribuer) ; (3) `GET /users` est reserve a
  l'operateur ; l'annuaire des membres d'un studio est `GET /studio/members`
  (owner/admin du studio actif, comptes de ce studio seulement) ; (4)
  l'attribution d'`is_operator` hors migration/amorcage n'a pas d'interface ;
  (5) note de version : `API_CONTRACT_VERSION` passe a 7 (changement additif
  de contrat, durcissement d'acces des routes d'instance), voir `TECH/02`.

Acces projet — regles (DEC-0103 §7-12) :

- **Ressource rattachee a un projet**, accedee directement ou via son parent
  (`task`, `roadmap`, `build`, `session`→task, version Library→definition,
  claim, decision, event, ai-work, review, timeline, transfer, lock/binding
  Project) : projet inaccessible → `403 {"detail": {"error_code":
  "forbidden", "resource": "project", "action": "read|write"}}`. Ce controle
  passe avant tout `404` non-oracle existant (Library User, resolution),
  avant le controle d'ownership et avant le court-circuit d'idempotence /
  la deduplication `event_id`.
- **Collections** : filtrage silencieux aux projets accessibles
  (`project_visibility_clause`), sans compter les elements invisibles.
  `GET /projects` ne renvoie que les projets accessibles. Un filtre
  `?project_id=` inaccessible **ou** inexistant repond `403` (pas d'oracle
  d'existence).
- **Donnees sans projet** (`project_id` nul : decisions globales, Library et
  bindings Studio, transferts sans projet) : lisibles seulement par `admin`
  ou par un User ayant au moins une membership.
- **Decisions fondatrices** : proposer = droit d'ecriture sur la portee.
  Valider, retirer, ou remplacer une fondatrice validee = `owner`/`admin` du
  studio **en session humaine** (JWT du dashboard). Un jeton machine est refuse
  (`403 foundational_requires_user_session`), meme quand la machine appartient
  au proprietaire du studio ; un agent ne peut donc pas s'imposer une instruction.
  Deploiement : mettre a jour le client de chaque poste **avant** la premiere
  proposition ou validation. Un client anterieur refuse les champs
  `foundational_*`, et `StudioApiClient.list_decisions` rejette alors toute la
  liste, pas seulement la decision concernee.
- **Ressources propres** (profil, machines, agents, runtimes, Library User,
  transferts dont il est emetteur/destinataire) : toujours visibles de leur
  proprietaire, avec ou sans membership. Un compte actif a 0 membership est
  valide et ne voit que celles-ci.
- **Lancement a distance (AIB-J)** : lancer du travail sur une machine = proprietaire de la
  machine, `admin`, ou un User titulaire d'un droit actif de la table
  `machine_launch_grants` (non expire, projet nul ou egal a celui de la tache). Dans tous
  les cas le role n'est pas `readonly` et le projet de la tache est accessible a l'appelant :
  un droit n'elargit jamais l'acces projet, ni ne vaut pour une autre machine. Tout refus =
  un `403 forbidden` unique, sans indiquer la condition en cause.
- **Co-membership non transitive** : une membership ne donne jamais acces aux
  ressources globales d'un co-membre (`GET /machines`, `GET /agents` deviennent
  self/admin en version 2 — rupture, `TECH/02_API_CONTRACT.md`). Une session n'est visible que via `session → task → project`
  ; l'activite d'equipe est filtree par le `project_id` propre de chaque
  enregistrement, jamais par le proprietaire d'une machine.
- **Creation de projet** : le createur (`principal.user`) recoit une
  membership dans la meme transaction (`POST /projects` et initialisation,
  HTTP et MCP), `admin` compris. Slugs projet non secrets (DEC-0105) :
  un slug deja pris repond `409 conflict`, meme invisible de l'appelant
  (oracle accepte, reserve aux roles de provisioning).
- **Attribution** : `admin` uniquement (`/api/v1/projects/{id}/members`,
  `studio-admin project grant|revoke`) ; aucune auto-attribution. Depuis A3
  (rupture de la version 2), `PUT`/`DELETE /projects/{id}/members/{user_id}`
  ciblant l'appelant lui-meme repondent `403 {"detail": {"error_code":
  "self_modification_forbidden", "resource": "user", "action":
  "grant_access|revoke_access"}}` avant toute recherche, comme les actions
  d'etat `POST /users/{user_id}/...` (`TECH/02_API_CONTRACT.md`,
  Administration des comptes).
- **Primitives canoniques** (`studio_api.services.authz`) :
  `ensure_project_access(principal, project_id, action)`,
  `project_visibility_clause(principal, column)` et resolution
  parent→projet. Aucune decision d'autorisation dans les routers ni les
  handlers MCP.
- **Inventaire fail-closed** : toute route HTTP et tout outil MCP est classe
  `project|instance|own|public` ; une route/un outil non classe fait echouer
  la CI.

`readonly` : lecture de l'etat partage des projets accessibles (tous les
`GET`, `GET /library-locks` inclus, filtres par l'acces projet) plus
heartbeat et libre-service de ses propres machines (A5), aucune ecriture
metier nulle part (tasks, claims, sessions, ai-work, decisions, events,
transfers, library). `agent` : memes ecritures que `developer`, jamais
`POST /projects` / `POST /machines` / `POST /machines/{id}/revoke` /
`POST /users` (`## Provisioning` ci-dessus) ni creation
Library en scope studio (admin seul, voir ci-dessous). Heartbeat
est l'exception explicite : ecrit son propre etat (`last_seen_at`) meme sous
`readonly` — jamais gate par `ensure_can_write`.

Ownership (au-dela du role transverse — la machine proprietaire, ou un
`admin`, uniquement) : `POST /tasks/{id}/release`, `POST /claims/{id}/renew`,
`DELETE /claims/{id}`, `PATCH /sessions/{id}/end`, `PATCH /ai-work/{id}`,
`DELETE /library-locks/{id}` (utilisateur createur ou `admin`). Les
mutations Library (`POST /library/{id}/versions`, `POST
/library/{id}/activate`, `POST /library/{id}/deprecate`) suivent leur scope
(P70b) : User = `owner_user_id` (utilisateur createur renseigne depuis
l'appelant a la creation) ou `admin` ; Project = tout membre en role
d'ecriture, pas seulement le createur ; Studio = `admin` seul (P70a). Une
ressource pas encore possedee (`claimed_by_machine_id` nul) reste ouverte a
tout ecrivain passe le role transverse et l'acces projet.

Regle Library (P1, DEC-0063 amende par DEC-0103) : lecture Project
composee avec l'acces projet (membres ou `admin`) ; lecture Studio reservee a
`admin` ou a un User ayant au moins une membership (donnee sans projet, voir
ci-dessus) ; lecture User restreinte au owner ou `admin`, tout autre
acces direct repondant `404` et non `403` (aucune surface — get, liste,
recherche, resolution, erreur, compteur, metadonnee — ne doit reveler
l'existence d'une ressource User d'autrui) ; creation, nouvelle version,
activation et depreciation Studio exigent `admin` (P70a, DEC D3 : `403`
`forbidden`/`provision` pour `developer`, `agent`, `readonly` ; le dashboard
masque ces actions), memes actions Project/User : tout writer — Project
appartient a ses membres, donc toute version, activation ou depreciation
d'une ressource Project est ouverte a tout membre en role d'ecriture
(`developer`/`agent`), pas seulement a son createur (P70b) ; User reste
reservee a son proprietaire (`owner_user_id`) ou `admin` ; `GET /library` et
`GET /library-locks` filtrent silencieusement les lignes invisibles au lieu
de 403. Le droit admin sur User est administratif : une ligne User ne
s'applique qu'a son proprietaire (resolution, projection, liste de decouverte MCP), et
`GET /library` avec `X-Studio-Client: daemon` ne rend que les siennes.

Exception a l'ownership ci-dessus (DEC-0041) : sur `PATCH /ai-work/{id}`, un
`status` cible `approved`/`changes_requested` exige `admin` strictement —
jamais la machine/l'agent proprietaire, qui ne peut pas resoudre sa propre
revue — et seulement depuis `review_requested` (sinon `409
invalid_status_transition`).

Regle Transfer (le defaut concretement exploitable identifie par l'audit) —
`sender_user_id` / `recipient_user_id` (`None` = diffusion, ex. build/asset
projet) :

| Action | sender | recipient | diffusion (`recipient=None`) | admin |
|---|---|---|---|---|
| lecture (liste/metadonnees/download-url) | oui | oui | oui | oui |
| ecriture (upload/initiate, upload/refresh-parts, upload/complete, delete) | oui | non | non | oui |

Un transfert rattache a un projet exige **en plus** l'acces a ce projet (ET
logique) : une diffusion projet n'est visible que des membres (et `admin`) ;
emetteur ou destinataire non membre → `403 resource=project`.

`GET /transfers` filtre silencieusement sur ces 4 conditions (composees avec
`project_visibility_clause` quand `project_id` est renseigne)
(`transfer_visibility_clause`) au lieu de 403 — une liste ne revele jamais
l'existence d'une ressource interdite. Chaque `GET`/action sur un transfert
precis (`GET /{id}`, `download-url`, `upload/*`, `DELETE`) applique
`ensure_transfer_access` : 403 si aucune des 4 conditions (lecture) ou hors
sender/admin (ecriture) — jamais un remplacement silencieux.

Application : la verification vit **dans** les fonctions de service
mutantes elles-memes (`principal` en premier argument apres `session`),
jamais dans les routers HTTP ni les handlers MCP separement — garantit la
parite HTTP/MCP sans dupliquer la logique
(`services/mcp/src/studio_mcp/errors.py::run_tool` charge le `Principal`
juste apres l'authentification machine, avec son `project_scope`, avant
d'appeler le handler). Les services de lecture recoivent aussi le
`Principal`. Les controles de role et d'acces projet s'executent **avant** le
court-circuit d'idempotence
(`run_idempotent`/`create_event`), pour qu'un appelant non autorise ne
puisse jamais consommer ou observer la reponse deja stockee d'un tiers via
un rejeu.

403 partout, jamais de 404 de confidentialite (pas de surface
d'enumeration : UUID v4, pas de lookup par code humain, les listes filtrent
deja). Exceptions explicites, toutes sur des ressources possedees par un
User : Library scope User, `GET /runtime-bindings/{id}`, `GET`/revoke
`/runtimes/{id}` et `POST /machines/{id}/revoke` (A5) repondent `404`
(ressource d'autrui indiscernable d'une ressource absente), coherent avec les
listes filtrees par owner. Enveloppe : `403 {"detail": {"error_code": "forbidden", "resource":
"<project|task|claim|session|ai_work|decision|event|transfer|...>", "action":
"<write|release|renew|end|update|read>"}}`. `resource: "project"` designe
toujours un refus d'acces projet (DEC-0103), distinct d'un refus de role ou
d'ownership ; un client ne doit pas le traiter comme une erreur
d'authentification (pas de deconnexion). SSE : `403` avant l'ouverture du
flux, et flux ferme des que l'acces est retire (revalidation a chaque
keep-alive/evenement, TTL ≤ 30 s).

Cote client (`packages/studio-client`), un `403` reste dans la meme
categorie `ForbiddenError` que le reste de ce document (jamais rejouable,
`retry.is_retryable`) — un appel en attente dans l'outbox rejoue sous un
role/une machine desormais insuffisants part directement en dead-letter au
lieu de bloquer la file.

## Heartbeat
Intervalle nominal: 30 s. Etat derive de `last_seen_at` avec seuils configurables.

`POST /heartbeats` — requete `HeartbeatRequest {machine_id, agent_id?,
client_timestamp, capabilities?}`, reponse `HeartbeatResponse {machine_id,
status, last_seen_at, server_timestamp, capabilities?}`.
`capabilities` (AIB R1, additif — contrat e1963627, etendu DEC-0171)
est le rapport `MachineCapabilities {harnesses[] {harness_id, version?,
detected, configured}, project_ids[] (UUID seuls), accepts_launches,
running_launches, max_launches}` : `harness_id`/`version` sont des
`CapabilityToken` (regex sans separateur ni lettre de lecteur — un chemin
n'y est pas representable), `detected` (outil present) vs `configured`
(cable pour Studio OS) ; jamais un chemin, un secret, une empreinte ni un
contenu de fichier. `bootstrap?` (AIB P6, additif) : liste optionnelle
`ProjectBootstrapStatus {project_id, checked_at, summary}` (comptes
`BootstrapFileSummary` du `bootstrap check` local de la machine, jamais un
chemin ni un nom de fichier), absente quand rien n'est rapporte ; c'est
l'observation de la machine, pas une comparaison avec le plan serveur.
`launch_profiles?` (additif) : `true` quand le daemon applique le profil de
travail porte par un lancement ; seul un poste qui l'annonce recoit un
lancement profile, et un lancement profile n'est jamais remis a un poste
dont le dernier rapport ne l'annonce plus. Un serveur anterieur rejette
(422, `extra=forbid`) un heartbeat qui porte `bootstrap` ou
`launch_profiles` : deployer le serveur avant les clients. Absent, seul `last_seen_at` est mis a jour et le
rapport precedent est conserve ; present, il est persiste
(`machines.capabilities` + `machines.capabilities_reported_at`) et renvoye
en echo (`HeartbeatResponse.capabilities?`, DEC-0171). `machine_id` du
corps doit egaler la machine authentifiee,
sinon `409 machine_id_mismatch` (DEC-0035) — jamais ignore
silencieusement. `status` (`online|idle|offline`) est calcule a la reponse a
partir de `last_seen_at` et des seuils `heartbeat_interval_seconds` (defaut
30s, "online" en dessous de 1.5x) / `heartbeat_offline_after_seconds`
(defaut 90s, "idle" en dessous, "offline" au-dela) — jamais mis en cache tel
quel cote client.

## Conflits de mise a jour
Les objets mutables utilisent `updated_at` et idealement une version entiere. En cas de conflit, le client doit recevoir 409 avec la version serveur courante.

## Offline
La queue locale SQLite conserve payload, event_id, tentative, prochaine tentative, statut et erreur. Backoff exponentiel borne. Les actions critiques non rejouables doivent etre marquees explicitement.


### Autorisation de production des lancements (DEC-0235)

Seule une session dashboard JWT validée peut demander `allow_production=true`.
Un jeton machine ou MCP ne peut pas s’auto-autoriser, même admin ; les credentials
éphémères restent limités à leur lancement. Ce contrôle est commun au service
HTTP/MCP. La confirmation UI concerne un seul lancement ; retry/replay ne
réutilisent pas l’autorisation. Les accès projet, rôle, propriétaire/grant et
idempotence restent nécessaires.
