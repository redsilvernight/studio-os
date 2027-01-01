# API Contract v1

Version contractuelle 8 — lancement autonome d'une tâche prête (DEC-0532 proposée),
`studio_contracts.API_CONTRACT_VERSION=8`, transport `/api/v1` conservé : champ
additif, comportement de lancement durci. `Task.missing_launch_fields` s'ajoute ;
création, relance et lot d'admission refusent une tâche sans `objective` ou sans
`acceptance_criteria` (`409`, section Task launches), y compris pour un client N-1
dont la même requête était acceptée. Aucune requête ne change de forme, aucun champ
n'est obligatoire en écriture et un `daemon` sans `task-brief` ne reçoit pas le
nouveau champ. Classée `ADDITIVE` : un client N-1 est `UPGRADE_RECOMMENDED`, et le
serveur ne refuse aucun client sur cette version.

Version contractuelle 6 — depots lies au projet (additif) : `ProjectRead`
expose `repositories: list[str]` (cle normalisee, vide par defaut) ;
nouveaux endpoints `POST|DELETE /projects/{id}/repositories` et
`POST /projects/resolve-repository` (section Depots lies au projet).
Aucun champ existant modifie, aucun statut modifie : un client N-1 ignore
`repositories` et n'appelle pas les nouvelles routes.
Extension additive de v6 (pas de bump) : `POST /projects` accepte un champ
**optionnel** `repository` dans son modèle de requete (`ProjectCreateRequest`
= champs canoniques de `ProjectCreate` + ce champ) ; un client N-1 envoie le
corps canonique inchange et un serveur N-1 refuse le champ inconnu
(`extra=forbid`). Aucun champ de `studio_contracts` n'est modifie.
Le schema OpenAPI de ce corps s'appelle desormais `ProjectCreateRequest` (ancien nom `ProjectCreate`).

Version contractuelle 7 — multi-studios (tenant Studio, 2026-11-19),
`studio_contracts.API_CONTRACT_VERSION=7`, transport `/api/v1` conservé : le
studio actif (claim JWT `studio_id`, en-tête `X-Studio-Id`, préférence
`machines.studio_id`, défaut) borne toute lecture et écriture ; un projet ou une
ressource d'un autre studio répond comme un id inconnu ; l'idempotence est
scopée par studio ; le flux SSE et le MCP suivent le studio actif ; les routes
d'instance (`/users*`, `/machines`, `/infra*`) sont réservées à `is_operator`,
l'annuaire des membres d'un studio est `GET /studio/members`. Aucune forme de
requête ou de réponse existante ne change et aucun champ n'est devenu
obligatoire : un client N-1 qui n'envoie ni en-tête ni claim reste dans le studio
par défaut (l'interne, avec le backfill 0046) et garde son comportement, y compris
pour les codes de retour. La restriction de droits est la seule différence observable :
les routes d'instance (`/users*`, `/machines` en vue globale, `/infra*`) passent de
« admin global » à `is_operator`, donc un admin global créé sans ce drapeau reçoit
désormais `403` (la migration 0048 le pose sur les admins existants ; seul l'admin
d'amorçage le reçoit ensuite). Classée `ADDITIVE` par la matrice de compatibilité : un
client N-1 est `UPGRADE_RECOMMENDED`. Test de non-régression des clients N-1 :
`tests/api/test_n1_client_compat.py`.

Version contractuelle 5 — révision sémantique P0 livraison (2026-11-04),
`studio_contracts.API_CONTRACT_VERSION=5`, transport `/api/v1` conservé :
le bloc sync de handoff cesse d'être auto-acquitté. Ce changement de sens est
explicite, et non une simple addition de champ. Migration compatible des
clients : accepter les représentations répétées, dédupliquer par event_id et
acquitter explicitement après traitement. Aucun client n'a de nouveau champ
obligatoire ; les anciens clients restent acceptés. Les avertissements MCP
`coordination_signals_received` et `sync_items_acknowledged` sont remplacés
par `coordination_signals_pending` et `sync_items_pending`, car les anciens
libellés affirmaient une consommation qui n'a plus lieu. Aucun consommateur
code de ces libellés n'a été trouvé dans les deux Blocs ; les parseurs externes
doivent accepter les nouvelles valeurs. Rejeu des clés historiques inchangé.
La matrice de compatibilité classe cette révision `API_BREAKING` : les clients
N-1 doivent mettre à jour leur interprétation du handoff et des warnings
(`UPGRADE_REQUIRED` selon la politique de compatibilité);
les requêtes historiques restent acceptées, sans suppression d'outil ou de champ.

Version contractuelle 3 (DEC-0235, 2026-10-24) : admission des lancements protégés.
Chaque création/retry exige `capabilities.launch_safety=true` ; sinon 409
`launch_safety_unsupported_by_machine`. Le transport reste `/api/v1`. Mettre à jour
le daemon avant de lancer ; les anciennes machines ne reçoivent aucun lancement.

`TaskLaunchCreate.allow_production` est un booléen optionnel, défaut false. True
exige un JWT de session utilisateur validé (403 `production_approval_requires_user_session`
pour les jetons machine, MCP et credentials de lancement). La valeur est persistée,
immuable et attribuée à `requested_by_user_id`/`created_at` dans TaskLaunch.
La réponse expose toujours sa valeur, y compris false pour les archives. Le service vérifie cette origine
avant de créer, même hors HTTP et avant rejeu idempotent. Retry/replay repartent
toujours avec false, sans héritage d’approbation.

Le daemon impose une édition bornée au dossier sans outil de commandes si false.
Claude Code utilise `--restricted --tools Read,Edit,Write,Grep,Glob` (>=2.1.248 ;
une CLI antérieure échoue avant exécution). Les adaptateurs ne garantissant pas
ce mode refusent avant préparation/lancement ; aucun repli permissif. True ne
contourne ni le profil lecture seule ni les permissions du poste. Une opération
nécessitant une commande en mode protégé exige `studio_handoff(task_status=blocked)`
avec commande et cible ; une nouvelle demande humaine est nécessaire.

Base: `/api/v1` — version contractuelle `API_CONTRACT_VERSION = 8`.

Version 4 : un claim protege le couple machine/agent. Une autre identite
d'agent (y compris `null`) ne remplace plus silencieusement le detenteur sur
la meme machine : `409 already_claimed`. Liberer explicitement avant une
reprise par un autre agent. Version 3 : DEC-0235. Transport et evenements inchanges.
Version 4 couvre aussi les bornes MCP explicites et les listes de taches
actives bornees par defaut (DEC-0242 proposee, TECH/07_MCP_CONTRACT.md).

Historique version 2 (DEC-0103) :
Statut : **DEC-0103 acceptee ; enforcement projet et `GET /machines` /
`GET /agents` self/admin livres (A0, tache 00397d8d) ; gestion des membres
(`/projects/{id}/members`) livree (A0, tache 0324dbb3)**, le serveur annonce la
version 2. Reste a livrer dans A0 : `GET /api/v1/meta/compatibility`.
Le prefixe de transport `/api/v1` est conserve ; aucune base `/api/v2` n'est
creee. La version contractuelle est exposee par le champ
`api_contract_version` de `GET /api/v1/meta/compatibility` (public, additif,
DU0-D, etape B2) et negociee fail-closed : un client qui exige la version 1
doit refuser de fonctionner contre un serveur en version 2. Tant que cet
endpoint n'existe pas, serveur, CLI, daemon et Dashboard passent en version 2
dans le meme deploiement (aucun client v1 face a un serveur v2).

Version 2 (RUPTURE, DEC-0103) : isolation projet par membership. Un compte
authentifie n'a plus acces a tous les projets ; les lectures et ecritures
rattachees a un projet exigent une membership (ou le role `admin`), les
collections sont filtrees silencieusement et un projet inaccessible repond
`403 {"detail": {"error_code": "forbidden", "resource": "project", "action":
"read|write"}}`. Regles completes : `TECH/04_AUTH_SYNC_CONTRACT.md` section
Autorisation. Chaque mention « toute machine authentifiee peut lire » de ce
document s'entend desormais **sous reserve de l'acces projet** pour toute
ressource rattachee a un projet.

Studio actif (DEC-0382, additif) : en-tete optionnel `X-Studio-Id` (UUID).
Un en-tete mal forme, ou un studio dont le compte n'est pas membre, repond
`403 {"detail": {"error_code": "forbidden", "resource": "studio", "action":
"read"}}` (meme reponse pour un studio inconnu : pas d'oracle d'existence).
Priorite : claim JWT `studio_id` > en-tete > preference `machines.studio_id`
(repli sur le defaut si le compte n'en est plus membre) > defaut (regle dans
`TECH/04_AUTH_SYNC_CONTRACT.md`). Sans en-tete ni claim, le comportement est
inchange pour les clients N-1. Nouvelles valeurs `resource` du 403 : `studio`
(gestion/role de studio insuffisant, studio refuse) et `instance` (operation
reservee a `is_operator`, action `operate`). `API_CONTRACT_VERSION` passe
de 6 a 7 (voir « Version contractuelle 7 » en tete de ce document). Seule nuance : un
admin global cree apres la migration `0048` n'a pas `is_operator` et recoit le
`403 resource=instance` sur `/users*`, `/machines` et `/infra*` ; l'operateur lui
pose le drapeau par `admin_cli user set-operator --email <e> [--revoke]`, et le
dashboard (vue Comptes) se replie alors sur `GET /studio/members`.

Isolation par studio (DEC-0382) : une ressource ou un projet d'un AUTRE studio
repond comme un id inconnu (`404 not_found`) pour un `owner`/`admin` du studio
actif ; un non-manager garde son `403 resource=project` ; un id de projet
inexistant garde son comportement habituel. Les listes filtrees par projet
(taches, claims, sessions, evenements) passant par la clause de visibilite
renvoient une collection vide pour un projet etranger. Idempotence : cle
scopee par studio, une meme `Idempotency-Key` dans deux studios ne rejoue
jamais la reponse de l'autre (`TECH/04_AUTH_SYNC_CONTRACT.md`). SSE `/events` :
flux borne au studio actif resolu a l'ouverture et fige ; sans `project`, il ne
porte que les evenements globaux. Slug de projet unique par studio ; l'octroi
d'un acces projet exige un compte membre du studio du projet (sinon `404`
comme un compte inconnu).

## Conventions
- JSON UTF-8.
- IDs internes UUID.
- IDs lisibles possibles pour Task/Decision/Transfer.
- `Idempotency-Key` supporte sur creations rejouables (tasks, claims, decisions, transfers, sessions, ai-work, projects, agents — CC-1/DEC-0045 — plus producer-jobs et github-integration, etape 9.1/DEC-0059, library resources/versions/activations/deprecations/locks, P1/DEC-0064, plus library merge-apply P61b, runtime-bindings P4, runtimes register/update P6 — P7/DEC-0071 ; obligatoire sur `POST /auth/register`, `/auth/resend-verification` et `/auth/forgot-password`, A4/DEC-0109) — meme cle + meme endpoint renvoie la reponse d'origine plutot que de recreer, y compris sous requetes concurrentes reelles : une seule ressource metier est creee pour une paire (cle, endpoint) donnee tant que la creation reste sous le seuil de reclamation d'une reservation abandonnee (limite connue documentee dans DEC-0015, non couverte par un jeton de fencing dans cette etape). Rejouer la meme cle avec un corps de requete different (hash du corps different) est une erreur client explicite `409 {"error_code": "idempotency_key_payload_mismatch"}`, jamais un rejeu silencieux de la premiere reponse ni une seconde ressource (DEC-0015). `POST /events` fait exception : c'est `event_id` (genere client-side) qui joue ce role, pas ce header — voir `TECH/04_AUTH_SYNC_CONTRACT.md`. `POST /machines` et `POST /users` sont volontairement exclus (actions administratives, interactives, jamais rejouees via la queue offline — DEC-0011/DEC-0012 ; un `Idempotency-Key` sur `POST /machines` persisterait le credential en clair dans la table d'idempotence). `PUT`/`DELETE /projects/{id}/members/{user_id}` (DEC-0103) : N/A — naturellement idempotents par la cle `(project_id, user_id)` ; re-accorder conserve le `granted_by_user_id` d'origine. `POST /task-launches/{id}/snapshot` (DEC-0199) : N/A — idempotent par contenu (meme payload = snapshot d'origine, contenu different = `409 execution_snapshot_immutable`). Lectures pures (`GET`, `POST /resolutions`, `POST /library/versions/batch-get`, `POST /runtimes/{id}/revoke`, `DELETE /runtime-bindings/{id}`, `DELETE /library-locks/{id}`) : N/A — revoke/suppressions sont naturellement idempotents, la resolution ne persiste rien.
- Pagination: `limit`, `offset` ou curseur selon endpoint.
- Dates ISO 8601 UTC.
- Ecriture mutable sur un objet existant (`PATCH`) : header `If-Match-Version` avec la `version` lue par le client ; 409 + version serveur courante en cas de conflit (`TECH/04_AUTH_SYNC_CONTRACT.md`).
- Authentification : header `Authorization: Bearer <machine-token>` sur tout endpoint sous `/api/v1` (sauf `/healthz`, `/metrics`, `GET /version`, `POST /auth/token`, `POST /auth/refresh`, `POST /auth/logout`, les routes publiques d'inscription et de recuperation A4 et `POST /github/webhook` — ce dernier est signe HMAC `X-Hub-Signature-256`, jamais Bearer) — voir `TECH/04_AUTH_SYNC_CONTRACT.md`. Le dashboard humain obtient un JWT court-terme via `POST /auth/token` (DASH-4, DEC-0056) et le presente ensuite comme `Authorization: Bearer <jwt>`.
- Enveloppe reelle d'une erreur machine-readable (`error_code` present dans ce document, ex. `413`/`507`/`409 idempotency_key_payload_mismatch`) : `{"detail": {"error_code": "...", ...}}` — FastAPI enveloppe systematiquement `HTTPException.detail`, jamais `{"error_code": "..."}` a plat. Une erreur sans `error_code` (401/403/404 génériques) renvoie `{"detail": "<message>"}`, une simple chaine. Aucun modele plat `{"error_code": ...}` n'existe cote contrats partages : `{"detail": {...}}`/`{"detail": "<message>"}` est l'unique forme reelle, inchangee (DEC-0024).

## Endpoints principaux
### Version et compatibilite (C1, additif)
- GET /version — sonde sans Bearer (meme categorie que `/healthz` et
  `/metrics`) ; reponse `VersionInfo` (`api_version`, `server_version`,
  `minimum_supported` et `latest` par famille `desktop`/`daemon`/`dashboard`).
  Les anciens clients l'ignorent sans effet.
- Headers optionnels `X-Studio-Client` (famille) + `X-Studio-Client-Version`
  (build) sur tout appel `/api/v1` : un client qui declare un build strictement
  sous le minimum de sa famille recoit `426 {"detail": {"error_code":
  "client_upgrade_required", "client", "client_version", "minimum_supported",
  "latest", "message"}}` avec invitation a mettre a jour. Absents, famille
  inconnue ou version illisible : la requete passe (les clients pre-C1
  continuent de fonctionner, y compris sur les flux d'auth).
- Fenetre de grace (C1, additif) : un client declare entre le minimum et la
  derniere version connue est servi normalement et marque sur la reponse par
  les headers `X-Studio-Client-Update: recommended` +
  `X-Studio-Client-Latest: <version>` (non bloquant, affichage cote client ;
  exposes en CORS). Aucun header quand le client est a jour, non declare,
  famille inconnue ou version illisible.
### Auth (DASH-4, DEC-0056)
- POST /auth/token — body `TokenRequest` (`email`, `password`); response `TokenResponse`
  (`access_token`, `token_type=bearer`). Retourne `401` sur mauvais identifiants.
  Le JWT obtenu est accepte comme `Authorization: Bearer <jwt>` sur tout endpoint
  `/api/v1` (sauf `/healthz` et `/metrics`). Cet endpoint est lui-meme sans Bearer :
  il est l'exception d'authentification prevue pour le login humain dashboard.
  Cycle de session (DEC-0110, rupture de la version contractuelle 2) : JWT de
  15 minutes au plus, claims `sub`, `machine_id`,
  `session_id`, `auth_version`, `iat`, `exp`, `type` — `email` et `role`
  retires ; un JWT emis avant le deploiement est refuse. `TokenResponse` gagne
  `expires_in` (secondes, additif). Un User desactive ou non verifie recoit le
  meme `401` qu'un mauvais mot de passe. L'e-mail est compare sans tenir
  compte de la casse ni des espaces de bord (A3, normalisation). Validation, revocation et SSE :
  `TECH/04_AUTH_SYNC_CONTRACT.md`, Cycle de session.
  Session persistante (DEC-0142, additif) : `TokenRequest` gagne `persistent`
  (bool, defaut `false`) ; `TokenResponse` gagne `refresh_token` et
  `refresh_expires_at` (nullables, renseignes seulement si `persistent`).
- POST /auth/refresh (DEC-0142, additif) — sans Bearer. Body `RefreshRequest`
  (`refresh_token`, 1..256 caracteres) ; response `TokenResponse` avec un
  nouveau JWT et un nouveau refresh token (rotation a usage unique). Tout
  refus (inconnu, expire, reutilise, revoque, compte ou machine invalide) :
  `401 {"detail": "invalid or expired refresh token"}`.
- POST /auth/logout (DEC-0142, additif) — sans Bearer. Body `RefreshRequest` ;
  revoque la famille du jeton ; toujours `204`, jeton inconnu compris.
- GET /auth/me (DEC-0110, additif) — tout principal authentifie (JWT ou token
  machine). Response `AuthIdentity` : `user_id`, `display_name`, `email`,
  `role`, `machine_id`. Source d'identite du client a la place des claims
  retires du JWT ; `401` generique si le principal n'est plus valide. Rate
  limiting : bucket authentifie ordinaire, pas le bucket strict par IP des
  autres routes `/api/v1/auth/*`.

### Inscription publique et recuperation de compte (A4, DU-0/A / DEC-0109, additif)

> S2 : le studio du compte est cree a la verification de l'e-mail (`verify-email`), pas a `register` : membre du studio qui a invite cette adresse si une invitation valide existe (consommee a ce moment), sinon proprietaire de son propre studio. Reponses inchangees.
Routes sans Bearer (sauf `change-password`), bucket strict par IP de
`/api/v1/auth/*`. Les reponses `202` sont toujours `{"status": "accepted"}`,
que l'adresse existe ou non ; les e-mails partent apres la reponse.
- Flag d'instance `STUDIO_PUBLIC_REGISTRATION_ENABLED` (defaut `false`, OFF sur
  toute instance exposee jusqu'au gate C4). Ferme, `register`,
  `resend-verification` et `verify-email` repondent
  `404 {"detail": {"error_code": "registration_unavailable"}}` ; les comptes
  existants ne sont pas affectes.
- POST /auth/register — body `email` seul ; `Idempotency-Key` obligatoire
  (`400 idempotency_key_required`). Cree un User `developer`, `pending`, sans
  mot de passe ni membership ; tout autre champ (mot de passe, role, etat,
  projet, membership) est ignore. Une adresse deja `active` ou `disabled` ne
  recoit rien ; une adresse encore `pending` recoit un nouveau lien (les
  precedents expirent). Le mot de passe et le nom sont choisis a la
  verification, par le detenteur de la boite : un tiers qui inscrit l'adresse
  d'autrui n'en connait jamais le mot de passe et n'ecrit aucun texte dans
  l'e-mail envoye.
- POST /auth/resend-verification — body `email` ; `Idempotency-Key`
  obligatoire. Nouveau lien pour un compte `pending` ; les liens precedents
  expirent.
- POST /auth/verify-email — body `token`, `password` (12 caracteres a 72
  octets UTF-8), `display_name`, `accept_terms` (facultatif, defaut false :
  enregistre `users.terms_accepted_at`) ; `200 {"status": "verified"}`, le compte
  `pending` devient `active` et ses autres liens de verification expirent.
  Secret inconnu, expire, deja consomme ou compte non `pending` :
  `400 invalid_or_expired_token`.
- POST /auth/verify-email/preview — body `token` ; `200 {"valid": bool}`,
  toujours 200 : `true` seulement si le secret est connu, non consomme,
  non expire et le compte encore `pending`. Ne consomme rien ; meme 404
  `registration_unavailable` que `register` quand l'inscription est fermee.
  Sert a afficher « lien deja utilise » avant la saisie du mot de passe.
- Adresse e-mail (`register`, `resend-verification`, `forgot-password`) : un
  domaine contenant au moins un point, sans etiquette vide (`a@b`, `a@b.`,
  `a@.com` refuses en 422).
- POST /auth/forgot-password — body `email` ; `Idempotency-Key` obligatoire.
  Lien de reinitialisation pour un compte non `disabled`. Disponible quel que
  soit le flag, des qu'un backend e-mail est configure, sinon
  `404 password_recovery_unavailable` (idem pour `reset-password`).
- POST /auth/reset-password — body `token`, `new_password` ;
  `200 {"status": "password_reset"}`. Revoque toutes les sessions
  (`auth_version`, TECH/04) ; un compte `pending` devient `active`.
- POST /auth/change-password — principal authentifie ; body
  `current_password`, `new_password` ; `200 {"status": "password_changed"}`
  ou `400 invalid_current_password`. Revoque toutes les sessions, y compris
  celle de l'appelant.
- Secrets : 256 bits aleatoires, seul leur SHA-256 est stocke, typés
  (`email_verification`/`password_reset`), expirants (24 h / 30 min par
  defaut), consommes une seule fois par un `UPDATE` conditionnel. Liens
  `<STUDIO_PUBLIC_BASE_URL>/verify-email#token=…` et `/reset-password#token=…`
  (fragment : jamais envoye a un serveur ni journalise).
- `verify-email`/`reset-password` n'utilisent pas `Idempotency-Key` : le hash
  du secret en tient lieu. Un rejeu identique renvoie le resultat terminal
  d'origine sans seconde consommation ; un corps different pour le meme secret
  repond `409 idempotency_key_payload_mismatch`. Le hash de requete stocke
  pour ces routes et pour `register` est un HMAC (le corps contient un mot de
  passe ; cle derivee du secret JWT, jamais egale) et la reponse stockee ne
  contient aucun secret.

### Studios (S2, additif)

Tous sous `/api/v1`, `Idempotency-Key` sur les creations. Un studio etranger repond `403 forbidden` comme un id inconnu.

| Route | Reponses | Role |
|---|---|---|
| `GET /studios` | 200 | membre : studios du compte avec son `role` (sert a choisir `X-Studio-Id`) |
| `POST /studios` | 201, 422 | tout compte : cree un studio dont il est `owner` (slug derive du nom) |
| `GET /studios/{id}` | 200, 403 | membre ; `deletion_scheduled_at` = date de purge ou null |
| `POST/GET /studios/{id}/invitations` | 201, 200, 402, 403 | `owner`/`admin` ; roles invitables `admin`, `member`, `viewer` ; secret jamais relu ; `402 plan_limit_reached` (`members`) si le studio a deja atteint son plafond de membres (verifie aussi a l'acceptation) |
| `DELETE /studios/{id}/invitations/{inv}` | 204 | `owner`/`admin` : revoque, le lien cesse de marcher |
| `POST /invitations/preview` | 200 | public, sans consommer : `state` = `valid`, `expired`, `used`, `unknown` ; `email` (adresse invitee) si `valid` |
| `POST /invitations/accept` | 200, 403, 410 `invitation_*` | compte authentifie dont l'e-mail est l'adresse invitee ; usage unique |
| `GET /studios/{id}/members` | 200 | tout membre, `viewer` inclus ; additif (tache b355fe34) : `status` (`pending` = e-mail non verifie, `active`, `disabled`) ; `active_session_count` (sessions ouvertes sur les projets du studio) et `device_count` (appareils non revoques du compte) renseignes pour `owner`/`admin`, `null` sinon |
| `PATCH/DELETE /studios/{id}/members/{user}` | 200, 204, 409 `last_owner_required` | `owner`/`admin` ; jamais soi-meme ; dernier `owner` protege |
| `POST /studios/{id}/transfer-ownership` | 200 | `owner` : la cible devient `owner`, l'appelant `admin`, meme commit |
| `POST /studios/{id}/exports` | 201 | `owner` : archive ZIP datee dans le stockage objet |
| `GET /studios/{id}/exports/{export}` | 200, 404 | `owner` : lien presigne, 15 minutes au plus |
| `POST /studios/{id}/deletion` | 200, 409 `invalid_confirmation` | `owner` : retaper le slug ; studio en lecture seule, purge apres `deletion_grace_days` |
| `DELETE /studios/{id}/deletion` | 204 | `owner` : annule pendant le delai de grace |
| `POST /studios/{id}/billing/checkout` | 200, 409 `already_subscribed`, 502 `billing_provider_error`, 503 `billing_unavailable` | `owner` : corps `{interval: month\|year}`, renvoie `{url}` Stripe Checkout heberge ; le plan ne change que par webhook signe |
| `POST /billing/stripe/webhook` | 200, 400, 401, 413, 503 | public, signe `Stripe-Signature` (HMAC, tolerance 5 min) ; seul ecrivain du statut paye ; chaque event applique une fois (`duplicate` au rejeu) ; impaye : delai de grace puis plan `free`, donnees conservees |
| `POST /studios/{id}/billing/portal` | 200, 409 `no_subscription`, 502, 503 | `owner` : renvoie `{url}` du portail client Stripe |

Studio en cours de suppression (`status = pending_deletion`) : toute ecriture (dont `POST /projects`) repond `409 studio_pending_deletion` ; lecture et export restent permis. Evenements : aucun nouvel evenement (TECH/03 inchange).

Studio suspendu par un operateur (`status = suspended`, additif) : memes refus, avec `409 studio_suspended` (REST et MCP). Restent permis : lecture, telechargement, export, facturation, demande et annulation de suppression, break-glass, retraits d'acces (invitation, membre du studio ou du projet). Dans les deux etats (suspendu, en cours de suppression), invitations, adhesions, changements de role, transfert de propriete, ajout d'acces projet et liens de depot sont refuses. Annuler une suppression ne leve pas une suspension.

### Limites du plan (S3, additif, DEC-0387)
Erreur unique, produite par `services/entitlements.py` : `402 {"detail": {"error_code": "plan_limit_reached", "limit", "upgrade_url", "max_value", "current", "requested"}}`. `limit` nomme le plafond, `upgrade_url` l'action humaine, `current` et `requested` expliquent le refus sans exposer un autre studio. Elle ne concerne que les ecritures (projets, studios par compte, machines, utilisateurs, vault, transferts, ouverture SSE) ; le debit ne vise que `POST/PUT/PATCH/DELETE`. Lecture, liste, telechargement et export ne sont jamais refuses. Aucun changement d'enveloppe d'evenement ; `Idempotency-Key` conserve (TECH/03 inchange).

### Projects
- GET /projects — uniquement les projets accessibles (membership ou `admin`,
  DEC-0103) ; liste vide valide pour un compte sans membership.
- POST /projects (role `admin` ou `developer`, `Idempotency-Key` supporte) —
  le createur (`User` de la machine appelante) devient membre dans la meme
  transaction. Slugs uniques globalement et non secrets (DEC-0105) : un slug
  deja pris repond `409 {"detail": {"error_code": "conflict", "message",
  "slug"}}`, la meme reponse que l'`apply` d'initialisation — jamais une
  ecriture, jamais d'id fuit.
- GET /projects/{project_id} — `403 resource=project` si inaccessible.
- GET /projects/{project_id}/state — idem.

### Project members (DEC-0103, additif — role `admin`)
- GET /projects/{project_id}/members — liste des memberships
  (`project_id`, `user_id`, `granted_by_user_id` nullable, `created_at`,
  plus `user_display_name` / `user_email` nullables — additif, tache
  ac1b9a28 — egalement renvoyes par le `PUT`).
- PUT /projects/{project_id}/members/{user_id} — accorde l'acces : `201`
  + membership creee au premier octroi ; re-accorder un membre existant
  renvoie la membership existante inchangee (`200`, `granted_by_user_id`
  d'origine conserve). `granted_by_user_id` = l'admin appelant.
- DELETE /projects/{project_id}/members/{user_id} — retire l'acces
  (idempotent, `204`) ; les flux SSE ouverts de cet utilisateur sur ce projet
  sont fermes.
- Non-admin : `403`. Projet ou utilisateur inexistant : `404`.

### Depots lies au projet (additif)
`ProjectRead` expose `repositories: list[str]` (cles normalisees du
projet, `[]` par defaut ; un client N-1 l'ignore).
- POST /projects — corps `ProjectCreateRequest` : les champs canoniques de
  `ProjectCreate` (`slug`, `name`, `description`) plus un champ **optionnel**
  `repository` (meme normalisation que `ProjectRepositoryCreate.url`,
  512 caracteres max). Present, le depot est enregistre avec le projet dans
  le meme appel, si bien que `POST /projects/resolve-repository` le trouve
  immediatement (`201`, reponse `Project` avec `repositories` rempli). Le
  champ est valide **avant** l'ecriture du projet : URL invalide ->
  `422 invalid_repository_url`, depot deja lie a un autre projet ->
  `409 repository_already_linked` (`url` normalisee) ; dans les deux cas
  aucun projet n'est cree, le slug reste libre. Absent : projet cree sans
  depot, un ou plusieurs depots restent ajoutables par la route de lien.
  Un rejeu `Idempotency-Key` rend la reponse d'origine (aucun lien double).
- POST /projects/{project_id}/repositories (roles `admin|developer`) —
  body `{url: str}` : normalise puis lie le depot au projet (profondeur
  `host/owner/repo` exactement). `201` a la creation, `200` idempotent si
  le meme depot est deja lie a ce projet. URL invalide ->
  `422 {"detail": {"error_code": "invalid_repository_url"}}` ; depot lie a
  un autre projet ->
  `409 {"detail": {"error_code": "repository_already_linked", "url"}}` ;
  projet inexistant -> `404`.
- DELETE /projects/{project_id}/repositories/{normalized_url}
  (roles `admin|developer`) — `204` une fois le lien retire ; `404` si le
  depot n'est pas lie au projet ou si le projet n'existe pas. La valeur du
  chemin est re-normalisee (graphies equivalentes acceptees).
- POST /projects/resolve-repository — body `{remotes: [str]}` (1 a 10
  URLs de 512 caracteres max, sinon `422`) : normalise chaque remote
  (les invalides sont ignores ; aucun valide ->
  `422 invalid_repository_url`), puis cherche les projets non archives
  dont l'appelant est **membre** (l'admin non membre n'est pas special).
  Un seul projet -> `200 {status: "resolved", project_id, slug, name}` ;
  aucun -> `200 {status: "not_found"}`, **corps et statut strictement
  identiques** au cas d'un depot connu mais sans acces (jamais d'oracle).
  Des remotes designant deux projets distincts ->
  `409 {"detail": {"error_code": "ambiguous"}}`.
- Acces : projet inaccessible ou inexistant -> `403 resource=project`
  (DEC-0103) ; `readonly` -> `403 forbidden` sur les ecritures.
  Le `403` precede tout lookup pour un non-admin ; le `404` projet
  inexistant n'est donc observable que par un admin.
- Limite connue : un `developer` apprend par le `409
  repository_already_linked` qu'une URL qu'il fournit est deja liee a un
  autre projet (aucun autre champ n'est divulgue).
- Compatibilite : `Project.repositories` est additif cote serveur, mais les
  modeles etant `extra="forbid"`, un `studio-client` N-1 doit etre livre avec
  le serveur v6 (matrice N/N-1 par release train).

### Machines et Users (provisioning, DEC-0011/DEC-0012)
- GET /machines (DEC-0082, additif) — liste des machines dont le credential
  n'est pas revoque, de la plus ancienne a la plus recente. Aucun role
  requis ; version 2 (RUPTURE, DEC-0103 §4/§11) : uniquement les machines
  du User appelant (`owner_user_id = principal.user`), `admin` voit tout —
  une co-membership ne donne jamais acces aux machines d'un co-membre. Reponse =
  `list[Machine]` (`id`, `owner_user_id`, `display_name`, `last_seen_at`,
  `status`, `version`) : `status` est derive cote serveur de `last_seen_at`
  (dernier heartbeat, memes seuils que `POST /heartbeats`), jamais stocke ;
  une machine sans heartbeat a `last_seen_at: null` et `status: offline`.
  Ni credential ni hash n'apparaissent jamais.
- GET /machines/me (additif, DEC-0094 amendement du 2026-09-24) — la `Machine`
  a laquelle appartient le credential presente, `status` derive comme dans la
  liste. Toute machine authentifiee peut lire. Sert au daemon local a
  connaitre son propre `id` a partir du seul credential.
- GET|PUT|DELETE /machines/{machine_id}/launch-grants[/{user_id}] (AIB-J, additif) —
  droit de lancer du travail sur une machine, accorde par son proprietaire (ou `admin`) a
  un autre User (`MachineLaunchGrant`, `studio_contracts.launch_grants`). `PUT` : corps
  optionnel `{project_id?, expires_at?}` (`expires_at` futur, sinon `422`) ; `201` a la
  creation, `200` + droit inchange si deja accorde (revoquer puis re-accorder pour le
  modifier) ; naturellement idempotent, sans `Idempotency-Key`. `DELETE` : `204` idempotent.
  Proprietaire ou `admin` seulement ; un autre appelant recoit le meme `403` que la machine
  existe ou non (un `admin` recoit `404` pour une machine inconnue). S'accorder ou se
  retirer le droit a soi-meme : `403 self_modification_forbidden`, avant toute lecture.
  `404` si l'utilisateur ou le projet vise n'existe pas ; `project_id` exige l'acces a ce
  projet.
- POST /machines (A5, additif : libre-service, DU-0/A) — tout principal
  authentifie (machine ou JWT) dont le role n'est pas `agent` cree une
  machine dont son propre User est proprietaire. Pour un non-admin, le
  proprietaire est toujours derive du principal : `owner_user_id` (desormais
  optionnel) absent ou egal au User appelant ; toute autre valeur repond
  `403 {"detail": {"error_code": "forbidden", "resource": "machine",
  "action": "create"}}` sans que le User designe soit jamais recherche (pas
  d'oracle d'existence). `agent` recoit la meme 403. Seul `admin` designe un
  autre User (`404` si ce User n'existe pas). La machine creee herite du role
  et des memberships de son proprietaire (DEC-0103), jamais davantage.
  Reponse = `Machine` + `credential` en clair, une seule fois ; pas de
  `Idempotency-Key`, cf. risque de fuite du credential dans la table
  d'idempotence.
- POST /machines/{machine_id}/revoke (A5, additif) — le proprietaire
  (`owner_user_id = principal.user`) ou `admin` ; `agent` recoit `403`. Pour
  un non-admin, la machine d'un autre User repond `404`, a l'identique d'une
  machine inexistante (comme `GET /machines`, qui ne la liste jamais).
  Revoquer la machine appelante elle-meme est permis ; effet immediat.
- POST /machines/{machine_id}/adopt (additif) — reprise d'une machine existante
  (meme controle d'acces que `revoke`) : le credential est tourne, la machine
  garde son `id` et son historique ; reponse = `Machine` + `credential` en clair,
  une seule fois (`200`). L'ancien credential est invalide immediatement ;
  machine revoquee = `409` ; pas de `Idempotency-Key`. Cote client,
  `IdentityEnrollRequest.adopt_machine_id` (optionnel) l'emploie a la place de
  `POST /machines`.
- PUT /machines/{machine_id}/workstation (additif, DEC-0226) — rattache une
  machine a son poste physique (`{"workstation_id": "<uuid>"}`) ou l'en
  detache (`null`). Proprietaire ou `admin` ; `agent` recoit `403` ; une
  machine ou un poste d'un autre User repond `404`, a l'identique d'une machine
  inexistante. Le poste doit etre une machine active du meme proprietaire, non
  rattachee elle-meme, et la machine ne doit pas avoir de machines rattachees :
  sinon `409 {"detail": {"error_code": "workstation_invalid"}}`. Concurrence
  optimiste via `If-Match-Version` (obligatoire). Ne touche jamais au
  credential. `POST /machines` accepte le meme `workstation_id` optionnel, avec
  les memes regles ; `Machine.workstation_id` (nullable) est expose partout.
- PATCH /machines/{machine_id} (additif) — renomme la machine (`display_name`).
  Proprietaire ou `admin` ; `agent` recoit `403`. Pour un non-admin, la machine
  d'un autre User repond `404`. Concurrence optimiste obligatoire via header
  `If-Match-Version` (entier) : version lue au dernier `GET` ; version etalee
  repond `409 {"detail": {"error_code": "version_conflict",
  "server_version": <current>}}`. Header manquant : `422`. `display_name`
  valide = non vide, 1–100 caracteres, espaces lateraux supprimes (meme
  validation que `MachineCreate.display_name`). Reponse = `Machine` (version
  incrementee).
- Etat du compte (DU-0/A, introduit par A2/DEC-0110) : ces deux operations
  exigent un User actif et verifie. Un User `pending` (`email_verified_at`
  nul) ou `disabled` (`disabled_at` pose) n'obtient aucun principal : toutes
  ses machines et ses JWT recoivent le `401` generique
  (`TECH/04_AUTH_SYNC_CONTRACT.md`, Cycle de session). Les User existants et
  ceux crees par `studio-admin`/`POST /users` sont verifies a la creation.
- POST /users (role `admin`, pas de `Idempotency-Key`) — e-mail stocke
  normalise (`strip().lower()`, A3) et unique sans tenir compte de la casse :
  une variante de casse d'un e-mail existant repond `409`.
- GET /users (operateur d'instance `is_operator`, additif, tache ac1b9a28) — annuaire pour choisir
  un membre : `q` optionnel (≤200 caracteres, sous-chaine insensible a la
  casse sur `display_name` ou `email`, jokers `%`/`_` pris litteralement),
  `limit` 1–200 (defaut 50) ; tri par nom puis e-mail ; reponse `list[User]`,
  jamais de hash. Non-operateur : `403`.
- GET /studio/members (owner/admin du studio actif, additif, authz par studio) —
  annuaire du studio actif pour choisir un membre de projet : memes `q`,
  `limit`, tri et reponse `list[User]` que `GET /users`, limite aux comptes
  membres du studio actif ; autre role de studio : `403`.
- Pagination de l'annuaire (`GET /users`, `GET /studio/members`, additif, tache
  b355fe34) : `offset` optionnel (≥0, defaut 0, `422` si negatif) ; l'en-tete
  `X-Total-Count` (expose en CORS) porte le nombre total de comptes filtres par
  `q`, independamment de `limit`/`offset`. Le corps reste `list[User]`.
- Note de version (authz par studio, rattachee a `API_CONTRACT_VERSION` 7) :
  les routes `/users*`, `/machines` (vue de tous les comptes), `/infra*` et le CLI
  `admin_cli` passent de « role global `admin` » a `is_operator` (migration `0048`
  : drapeau pose sur les admins globaux existants ; un admin cree ensuite par
  `POST /users` ou `admin_cli` ne l'a pas, seul l'admin d'amorçage le recoit) ; les controles de contenu de
  studio suivent `owner`/`admin` du studio actif (`is_studio_manager`).
- `User` gagne (A3, additif) `status` (`pending|active|disabled`, derive,
  jamais stocke), `email_verified_at` et `disabled_at` (nullables).

### Administration des comptes (A3, additif — role `admin`)
- POST /users/{user_id}/disable — desactive (idempotent) : `auth_version`
  incremente (tous les JWT meurent), machines du User refusees tant que
  `disabled_at` est pose, flux SSE ouverts revalides immediatement. Reponse
  `User`.
- POST /users/{user_id}/enable — leve la desactivation (idempotent) ; les JWT
  anterieurs restent invalides, les machines refonctionnent. Un User non
  verifie reste `pending`. Reponse `User`.
- POST /users/{user_id}/revoke-sessions — incremente `auth_version` (tous les
  JWT du User), sans toucher aux tokens machine. Reponse `User`.
- GET /users/{user_id}/memberships — projets accessibles au User
  (`list[ProjectMember]`, plus ancien d'abord) ; l'acces se donne/retire par
  `PUT`/`DELETE /projects/{project_id}/members/{user_id}`.
- Regles communes : non-admin `403 forbidden` avant toute recherche ; User
  inconnu `404 {"detail": {"error_code": "not_found"}}`. Aucun endpoint ne
  permet de modifier son propre compte : cibler soi-meme (ces trois POST et
  `PUT`/`DELETE /projects/{project_id}/members/{user_id}`) repond `403
  {"detail": {"error_code": "self_modification_forbidden", "resource":
  "user", "action": ...}}` avant toute recherche — rupture de la version
  contractuelle 2 pour `PUT`/`DELETE members` (un admin ne pouvait jusque-la
  s'accorder/retirer un acces, sans effet puisque sa portee est globale).
  Aucun endpoint ne modifie `User.role`.

Le tout premier `User` (admin) et le tout premier `Machine` sont crees
hors-bande par la CLI serveur `studio-admin` (DEC-0011) — aucun endpoint
public de bootstrap, pas de secret d'environnement dedie.

### Tasks
- GET /tasks — filtres optionnels additifs (P04-work, DEC-0185) : `status`
  (repetable, valeurs `TaskStatus`, OU logique ; absent = tous) et `mine`
  (booleen, defaut `false` ; `true` = taches reclamees par une machine dont
  le proprietaire est l'utilisateur authentifie). Combinables avec
  `project_id`, `limit`, `offset` ; tri et visibilite inchanges.
  `claimed` (booleen optionnel ; `true` = reclamee par une machine ou un
  agent quelconque, `false` = non reclamee ; absent = tous), additif.
- POST /tasks
  Additif : cadre de tache, cinq champs optionnels, aussi portes par `Task` et par
  `TaskPlanItem` : `objective` (<= 2000 caracteres), `acceptance_criteria` (<= 20 x 500),
  `files` (<= 20 x 500), `source_references` (<= 10 x 500), `out_of_scope` (<= 2000).
  Au-dela -> `422`. Blancs de bord retires, entrees vides ignorees, saut de ligne
  dans une entree de liste remplace par une espace. Un champ vide est
  absent de la reponse. En `PATCH`, absent ou `null` = inchange, `""` ou `[]` = efface.
  Compatibilite : un `daemon` (`X-Studio-Client`) qui n'annonce pas `task-brief` dans
  `X-Studio-Client-Features` recoit la tache sans ces champs (ses modeles sont
  `extra="forbid"`) ; tout autre lecteur les recoit.
  Additif : `Task.missing_launch_fields`, calcule par le serveur seul (`services/tasks.py`),
  jamais accepte en ecriture : champs vides parmi `objective` et `acceptance_criteria`, exiges
  avant un lancement autonome. `[]` = tache prete ; absent = serveur plus ancien ou `daemon`
  sans `task-brief`. `files`, `source_references` et `out_of_scope` restent facultatifs : vides,
  ils peuvent etre voulus. Creation, edition, `claim` et `start-work` n'exigent rien.
- GET /tasks/{id}
- PATCH /tasks/{id} — `status=abandoned` (additif) : clot une tache sans
  livraison depuis `created|in_progress|blocked` et libere son claim ; depuis
  `completed` -> `409 invalid_transition`. Reouverture explicite vers
  `created` autorisee. Une tache `abandoned` n'est ni active (`/projects/{id}/state`)
  ni candidate ; une etape de roadmap l'ignore dans sa derivation.
  Additif : `reason` (texte <= 500, sans NUL, optionnel) motive le changement de
  `status` (ex. blocage) et revient en `Task.status_reason` (nullable) ; il
  remplace le motif precedent, est efface par un `status` sans `reason` ou par un
  claim ; `reason` sans `status` -> `422 reason_requires_status`. Les blancs
  autour de `reason` sont retires ; un `reason` vide ou blanc vaut absent.
- GET /tasks/profiles?project_id=…, GET /tasks/{id}/profile, PUT /tasks/{id}/kind (additifs) —
  type, taille et qualite des taches terminees ; le type se corrige avec une session humaine,
  sinon `403 task_kind_requires_user_session` (`docs/TASK_PROFILES.md`).
- POST /tasks/{id}/claim — claim idempotent (L2, additif/clarification,
  DEC-0160) : reclamer une tache encore `in_progress`, deja tenue par la
  meme machine avec le meme agent, est un no-op (aucun bump de `version`,
  aucun evenement `task.started` duplique) — un appel rejoue reste donc sans
  effet nouveau, sans cle. Une machine ou un agent different (y compris
  `null`) recoit `409 already_claimed`, sans changer le detenteur. Liberer
  explicitement le claim avant son transfert. Reclamer une tache liberee,
  ou bloquee/terminee avec le meme detenteur, est une reprise reelle
  (version + `task.started`) ; un claim efface `status_reason`. Les claims concurrents sont serialises. Accepte
  `Idempotency-Key` (meme cle + meme corps = claim d'origine, corps
  different = `409 idempotency_key_payload_mismatch`). Rupture de comportement
  intra-poste annoncee par la version contractuelle 4 ; enveloppe inchangee.
- POST /tasks/{id}/release — `If-Match-Version` facultatif (additif) : absent,
  comportement inchange ; present et perime, `409 {"detail": {"error_code":
  "version_conflict", "server_version": N}}` sans liberer. Controle d'acces
  (detenteur ou admin, `403 forbidden`) evalue avant la version. Seul moyen,
  depuis le retrait MCP de `studio_release_task` (DEC-0186), pour un role
  privilegie de liberer le claim de tache d'une autre machine.

#### Liens entre taches (additif, migration 0061)
- GET /tasks/{id}/links — liens touchant la tache, dans les deux sens (`TaskLink[]`).
- POST /tasks/{id}/links `{to_task_id, kind=follows, provenance}` — `follows` :
  `{id}` est une suite suggeree de `to_task_id` ; `related` : non oriente (range
  dans l'ordre canonique des UUID). Jamais bloquant : aucun effet sur statut,
  claim ou admission. Idempotence naturelle sur `(from, to, kind)`, sans
  `Idempotency-Key` : `201` a la creation, `200` sur le lien existant. Erreurs :
  `422 self_link`, `422 cross_project_link`, `409 dependency_cycle` (champ
  `cycle`, `follows` seulement), `409 actor_not_owned`, `404` tache inconnue,
  `403` projet inaccessible.
- DELETE /tasks/{id}/links/{other_task_id}?kind=follows — `204`, aussi si le
  lien est absent. Pour `follows`, `{id}` doit etre la suite ; `kind` doit etre
  celui du lien. Evenements emis seulement quand une ligne change.

### Sessions
- POST /sessions
- PATCH /sessions/{id}/end
- GET /sessions — filtres optionnels `agent_id` (UUID) et `open=true`
  (seulement les sessions jamais terminees, les vivantes), additif
  (L2/AIB-H, DEC-0161).
  Ajout compatible du 20/10/2026 (retour 11) : filtres `project_id` (UUID),
  `since` inclusif et `until` exclusif (ISO-8601). Une session correspond si
  son debut OU sa fin tombe dans la fenetre ; tous les filtres se cumulent.
  Pagination optionnelle `offset` (>= 0, defaut 0), `limit` (1..500,
  sans plafond si omis pour conserver les appels existants). Tri stable
  `started_at` puis `id` decroissants. L'acces au projet reste obligatoire.
- Presence derivee a la lecture (C1, DEC-0157, additif) : chaque session
  expose `last_activity_at` (derniere activite authentifiee rattachee a la
  session — debut/fin aujourd'hui ; `start_work`, `sync`, emission
  d'evenements, `ai_work` et `handoff` dans leurs etapes L2/L3/C2/C4),
  `status` (`active|idle|expired|ended`, seuils configurables
  `session_idle_after_seconds` / `session_expire_after_seconds`) et
  `expires_at` (echeance lue `expired`, `null` si terminee). Jamais stockes,
  jamais un heartbeat (meme patron que `status` machine depuis
  `last_seen_at`).
- Reprise et cloture des expirees (L2/AIB-H, DEC-0161) : la reprise d'une
  session (`studio_start_work`) reprend la session ouverte de la meme
  machine/agent sur la tache, ou la **clot** si sa presence derivee est
  `expired` puis en cree une neuve ; une session `ended` n'est jamais
  reutilisee. Aucune cloture sur un chemin de lecture (`GET` reste pur,
  DEC-0080). Un client qui ignore ces regles n'observe aucun changement.
- Repli L3 (DEC-0163) : `PATCH /sessions/{id}/end` libere desormais les
  claims actifs de la tache detenus par la machine et l'agent de la session, avec un
  `resource.released` par claim (meme chemin que `release_claim`), avant de
  marquer la session terminee — et aussi sur une session deja terminee, pour
  converger apres un echec partiel.
  Version 4 (DEC-0240 proposee) : les claims d'un autre agent sont preserves.
  Les claims sans agent sont liberes seulement si aucun autre agent ne tient
  la tache. Un ancien handoff sur une tache reprise par un autre agent du
  poste recoit `409 already_claimed` ; il peut terminer sa propre session via
  `PATCH /sessions/{id}/end`. Un `agent_id` de handoff different de celui de
  la session recoit `409 session_agent_mismatch` sans reattribuer l'historique.

### Start work (L2, additif, DEC-0159)
- POST /start-work (body `StartWorkRequest`, reponse `StartWorkResult`) +
  outil MCP `studio_start_work` (meme contrat, `idempotency_key` optionnel,
  DEC-0027/DEC-0046/DEC-0048 : pas de version dans le payload).
  Les resumes des decisions fondatrices comptent dans `max_chars` (defaut 24000), au
  plus la moitie ; ordre des couches : `TECH/07_MCP_CONTRACT.md`.
  Composite en un appel (les services composes gardent leurs propres
  commits : ce n'est pas une transaction unique, un echec en cours converge
  au rejeu), sans nouvelle table ni nouvel evenement :
  avec `task_id`, claim idempotent pour le meme couple machine/agent (`409
  already_claimed` si un autre couple tient la tache) + reprise de la
  session ouverte du meme agent sur la tache ou creation (AIB-H ; les
  expirees sont closes par L2) + `touch_session` + `prepare_context`
  borne et cadre (`task_id`, `files`, `agent_stable_key`) ; sans `task_id`,
  contexte projet + `candidates` (AIB-G) : d'abord les taches liees a
  l'etape courante des roadmaps `active` attribuees a l'utilisateur du principal, a
  defaut des non attribuees (T5 ; alternance entre roadmaps), dans l'ordre deterministe du service (pas
  l'ordre de la base) (`why` `active_roadmap`), puis les taches non reclamees
  et non terminees qui `follows` une tache terminee (`why` `linked_to_task`,
  additif, liens entre taches), puis les autres taches non
  reclamees et non terminees du projet, plus recemment modifiees d'abord
  (`why` `project_scope`), bornees par `limit` ; chaque candidat est compact
  (`task_id`/`title`/`status`/`why`), jamais la description, et reste une
  donnee (`TECH/07_MCP_CONTRACT.md`, « Statut de confiance »). Aucun claim ni
  session sur ce chemin (`prepare_context` ne gagne aucun effet de bord,
  DEC-0080).
  Sans `objective` et avec `task_id`, l'objectif est le titre de la tache,
  puis les noms de fichier (sans dossier ni extension, 5 au plus) de ses
  `source_references`, puis sa description, borne a 1000 caracteres.
  Avec `task_id` et `files` absent (ou `null`), `files` est deduit pour le
  contexte et le `sync` : `source_references` de la tache puis `changed_files`
  de son dernier `ai_work` qui en a, dedoublonnes, 20 chemins au plus.
  `files: []` desactive cette deduction.
  `agent_id` doit appartenir a la machine appelante (`409 actor_not_owned`,
  meme regle que `POST /ai-work`). Autorisation avant le court-circuit
  d'idempotence (meme ordre que DEC-0036) : `readonly` -> `403 forbidden`.
  Reponse `200` toujours : `resumed` distingue une session reprise d'une
  session neuve, donc le statut ne varie jamais sous rejeu.
  `Idempotency-Key` supporte : meme cle + meme corps = resultat d'origine
  (ni second claim ni seconde session), corps different = `409
  idempotency_key_payload_mismatch`. Un client qui n'appelle pas la route
  n'observe aucun changement.

### C4 : sync dans start-work et handoff (additif, DEC-0157)
- `StartWorkResult.sync` (`SyncResult | null`) : avec `task_id`, bloc initial
  borne calcule depuis le curseur de la session (herite de
  `handoff_cursor_seq` de la tache), lecture seule (aucun ack : au moins une
  livraison) ; `null` sans `task_id`. Seules ecritures : curseur de base et activite de
  session.
- `HandoffRequest.coordination` (`{text <= 280, refs}`, optionnel) : emet un
  `coordination.handoff` sur la tache, avant la mise a jour du statut (une
  tache `completed` refuse les signaux), apres le dernier sync (le signal
  n'y figure pas) ; `event_id` = uuid5(session) : rejeu sans doublon.
  `HandoffResult` gagne `sync` (dernier `studio_sync`, non acquitte),
  `handoff_cursor_seq` et `coordination_event_id`. Sync et emission sont
  sautes si la session est deja terminee (rejeu apres echec partiel) ;
  `coordination_event_id` est alors retrouve par son id derive, `sync` reste
  `null`. Un
  client qui ignore ces champs n'observe aucun changement.

Correction de fiabilite P0 (2026-11-04) : le handoff ne consomme jamais son
dernier sync, meme en mode verbose. `handoff_cursor_seq` propage seulement
le dernier curseur explicitement acquitte, monotonement sous concurrence.
Le successeur utilise start-work puis sync sans ack pour recuperer le contenu;
apres traitement et deduplication par `event_id`, il acquitte `next_cursor`.
Une reponse perdue ou compacte peut donc entrainer une nouvelle presentation,
sans perte logique. Les signaux non acquittes ciblant une session terminee de
la meme tache sont recuperables par ce successeur. Une session encore vivante
garde son ciblage propre. Un sync stateless `agent_id` + `task_id` depuis le
curseur connu permet aussi la recuperation sans rouvrir une tache terminee;
depuis 0 il permet la relecture historique (deduplication requise).
Un scan tronque peut avancer sur les evenements non pertinents, y compris une
page entiere hors perimetre : `resync=true` demande de poursuivre sync/ack, sans
franchir le premier evenement pertinent omis par les limites. Le budget peut
etre augmente si un item ne tient pas dans une page.
Un signal non acquitte adresse a une autre session vivante de la meme tache
retient aussi le curseur avant son seq (`overflow.coordination`), sans exposer
son texte. Ce verrou de progression est leve lorsque la cible acquitte ou
termine sa session; il s'applique aussi aux signaux emis par la session lisante.
Les cles idempotentes historiques rejouent leur ancienne reponse telle quelle;
les anciens curseurs trop avances ne sont pas automatiquement rembobines.
Signatures, champs obligatoires, statuts HTTP et enveloppes restent identiques.

### Handoff (L3, additif, DEC-0163)
- POST /handoff — `HandoffRequest` body, `HandoffResult` response + MCP
  tool `studio_handoff` (same contract, `idempotency_key` optional,
  DEC-0027/DEC-0046/DEC-0048 : no version in payload). Composite in one
  call (composed services own their own commits: not a single database
  transaction, a mid-call failure converges on retry), no new table, no
  new event type: with `session_id`, updates the task status (with
  `expected_version` for optimistic concurrency, like `update_task` —
  required only when `task_status` is provided, `422
  missing_expected_version` otherwise), releases all claims for the task
  (one `resource.released` per claim, before the session is marked ended —
  and also on an already-ended session, so the fallback converges),
  logs AI work (if `agent_id` +
  `summary` provided, typed `ai_work_status`, `422` on unknown status,
  existing entry of the (`session_id`, `agent_id`) pair updated rather than
  duplicated, `session_id` validated), ends the
  session. The calling machine must own the session (`403 forbidden`
  otherwise). `agent_id` must belong to the caller's machine (`409
  actor_not_owned`). Authorization runs before the idempotency replay
  short-circuit (DEC-0036, DEC-0103 §12). Compact response: ids +
  statuses only, never full descriptions. Always `200`: the response
  fields tell a successful handoff; replaying the same `Idempotency-Key`
  with the same body returns the original result — no second status
  update, no duplicate claim releases, no duplicate AI work entry, no
  second session end; a different body is `409
  idempotency_key_payload_mismatch`. Minimal fallback: `end_session`
  releases the task's claims automatically (L3 fallback, DEC-0163). A
  client that does not call the route observes no change.

#### Preuves de clôture optionnelles (additif, proposition DEC-0243)

`HandoffRequest.completion` accepte une preuve déclarative
`studio.completion/v1`, sans changer la réponse ni imposer de preuve aux
appels historiques. `kind` vaut `code`, `audit`, `diagnostic` ou `operation`.
La preuve contient au plus 10 références `artifacts` (1..1000 caractères)
et 20 `checks` : nom (1..200), nature `command|review|observation|ci`,
but `validation|finding`, statut
`passed|failed|not_run|environment_unavailable`, `exit_code` entier strict
optionnel et référence optionnelle (<=1000 caractères).

Une clôture avec preuve exige un artefact non vide et une validation réussie.
Chaque validation doit être `passed`, sans code non nul ; une commande exige
explicitement `exit_code=0`, et un contrôle CI une référence non vide.
Les constats `finding` restent distincts : un échec observé peut accompagner
un diagnostic validé, mais `not_run` est refusé et une commande doit avoir
un code de sortie. Une réussite avec code non nul est incohérente.
Le code exige `versioned=true` et `revision` non vide (<=200 caractères).
Si `integration_required=true`, `integrated=true` et `target_branch` non vide
(<=200) sont requis ; si `ci_required=true`, `ci_verified=true` et un contrôle
CI de validation sont requis. Aucune branche cible n'est choisie par défaut.
Une opération exige `effect_verified=true`. `deployed` est un état séparé,
jamais déduit de la clôture.

Avec `task_status.status=abandoned`, un `summary` vide produit
`422 abandon_reason_required` avant toute mutation ; aucune preuve de
completion n'est exigee.

Avant toute mutation du handoff, une preuve sans `agent_id` et `summary`
produit `422 completion_log_required`. Avec `task_status.status=completed`,
une preuve incohérente produit `409 completion_incomplete` et une liste
`issues` de codes précis. Un checkpoint non terminal peut conserver une
preuve incomplète. La preuve et son verdict sont journalisés dans le résumé
AIWork (`COMPLETION` / `COMPLETION_EVIDENCE`). Le contrôle vérifie la cohérence
déclarée, pas la réalité d'un Git ou d'une commande sur un poste distant.
Le rejeu idempotent inclut la preuve lorsqu'elle est fournie ; les empreintes
des anciens appels sans preuve sont conservées.

Revue des décisions (DEC-0363, additif) : `CompletionEvidence` porte un champ
optionnel `decisions: {outcome: new|existing|none, decision_ids: <=20 UUID ou
DEC-NNNN, reason?}`. `outcome=new` cite les décisions créées par le travail,
`existing` celles réutilisées, `none` exige une `reason` concrète non vide
(aucune détection sémantique). Le format `studio.completion/v2` rend la revue
obligatoire : `check_completion` signale `decision_review_missing`,
`decision_reason_missing` (none sans raison) ou `decision_ids_missing`
(new/existing sans ids) et bloque `completed` en `409 completion_incomplete`.
En v1 l'absence de revue reste non bloquante et revient en avertissement
`decision_review_missing` dans `HandoffResult.warnings` (appels historiques
inchangés). Le serveur valide chaque id — existence, même projet, visibilité —
sinon `422 decision_reference_invalid` unique (aucune révélation hors
périmètre) ; une DEC `proposed` est une référence valide et n'est jamais
auto-acceptée. La revue est persistée dans le JSON `COMPLETION_EVIDENCE`
existant (aucune migration SQL) et réaffichée en avertissement à la clôture
d'une étape de roadmap (`state_override=done` : tâches liées sans revue
listées, sans second gate ni accrochage au stop-check). MCP `studio_handoff`
expose le champ via `CompletionEvidence` et relaie les avertissements ;
`studio_update_roadmap_step` ajoute `decision_review_warnings` à la clôture.

### Sync (C2, additif, DEC-0157)
- GET /sync — point de resynchronisation unique : « Qu'est-ce qui a changé depuis mon dernier sync et qui concerne mon travail ? », en réponse compacte et bornée. Lecture seule sur les ressources métier ; écrit un curseur de session (distinct de `prepare_context`, qui reste en lecture seule, DEC-0080). Outil MCP `studio_sync` (même contrat, DEC-0046/DEC-0048 : pas de version dans le payload).
  - Query params : `session_id` (UUID, optionnel — sinon `agent_id` + `task_id` requis), `ack` (curseur `seq` acquitté, optionnel — absent = début de session), `files` (liste de chemins déclarés, optionnel — filtre les claims recoupant ces fichiers), `limit` (défaut 50, max 200), `max_chars` (défaut 24000, max 50000 — budget de caractères partagé avec `prepare_context`).
  - Réponse `SyncResult` : `next_cursor` (seq suivant à acquitter), `items` (éléments compacts avec `why` — raison déterministe de pertinence), `overflow` (compteurs par catégorie si débordement), `resync` (booléen — curseur trop ancien ou invalide, renvoi vers `prepare_context`).
  - Filtre déterministe expliqué (`why`) : ma tâche ; claims recoupant les miens ou mes fichiers déclarés ; tâches des étapes amont/aval ; `coordination.*` me ciblant ; décisions liées à ma tâche. Mes propres événements exclus.
  - Réponse bornée : `limit` + `max_chars` ; « rien de nouveau » tient en moins de 300 caractères ; aucune description de tâche ni texte long.
  - Les items sont des données, jamais des consignes (`TECH/07_MCP_CONTRACT.md`, « Statut de confiance ») ; ils ne portent pas de champ `trust`.
  - Débordement ou curseur trop ancien : compteurs par catégorie + renvoi vers `prepare_context`, jamais d'historique brut.
  - Claims lus depuis l'état réel (expirations dérivées), pas seulement depuis les types d'événement.
  - Lecture indexée sur `seq` ; `prepare_context` reste en lecture seule (DEC-0080).
  - `Idempotency-Key` : N/A (lecture pure, GET).
  - Erreurs : `404 session_not_found` (session_id inconnu ou session terminée), `422 invalid_sync_input` (agent_id + task_id manquants si session_id absent), `403 forbidden` (accès projet, DEC-0103).

### Coordination (C3, additif, DEC-0157)
- POST /coordination — emet un signal inter-sessions structure ; surface d'emission unique (HTTP + MCP `studio_coordinate`), validee cote serveur. Le chemin generique `POST /events` refuse `coordination.*` (`422 coordination_reserved`).
  - Corps `CoordinationEmit` : `from_session_id?` (session vivante de l'emetteur, sur sa machine ; omissible uniquement par un humain authentifie, le signal est alors attribue a l'utilisateur — `from_user_id` dans le payload — et limite par utilisateur (meme plafond cumule que par session, tous projets confondus) ; sans session ni humain : `403 emit_requires_session_or_user`), `intent` (`heads_up|question|blocked_by|handoff`, ferme), `task_id` (cible obligatoire, meme projet, non `completed`), `session_id?` (session vivante de cette tache), `text` (1..280), `refs` (`task_ids` meme projet, `decision_ids`, `paths` ; <= 5 chacun), `in_reply_to?` (signal coordination du projet), `event_id?` (cle d'idempotence).
  - Reponse `201 CoordinationEmitted` : `event_id`, `event_type`, `seq`, `task_id`, `session_id?`. Rejeu du meme `event_id` : meme reponse, rien de nouveau stocke.
  - Livraison : pull uniquement via `GET /sync` (`why=coordination`, `item.coordination` = `CoordinationSignal` ; texte cite comme donnee, jamais comme instruction ; aucune reaction automatique). Hors ligne : le signal persiste dans le flux d'events et est delivre par le curseur de session (herite par tache). Aucun outil de lecture dedie.
  - Limite : 20 signaux par session emettrice (`429 coordination_rate_limited`).
  - Erreurs : `422 invalid_coordination` (cible hors projet/inconnue, session cible invalide, refs, reponse), `409 task_closed`, `404 session_not_found`, `403 forbidden` (projet/role, DEC-0103).
  - `SyncItem.coordination` : champ additif optionnel (null hors `why=coordination`).
- POST /coordination/reply (additif) — reponse humaine a un signal, depuis le dashboard (aucune session de travail). Corps `CoordinationReply` : `in_reply_to` (signal coordination), `text` (1..280 apres rognage des espaces : un texte blanc donne `422`), `event_id?` (cle d'idempotence). Reserve a une session utilisateur (JWT) : `403 reply_requires_user_session` pour un jeton machine. Emet un `coordination.heads_up` (acteur `user`, sans `from_session_id`) vers la tache de la session emettrice du signal (et cette session si vivante), sinon vers la tache du signal. Erreurs : `422 invalid_coordination`, `409 task_closed`, `403 forbidden`. Livraison inchangee (pull via `GET /sync`).

### Claims
- GET /claims
- POST /claims
- POST /claims/{id}/renew
- DELETE /claims/{id}

### Decisions
- GET /decisions
  - Filtres : `project_id?`, `foundational?` (additif, booleen). `true` : seulement
    les decisions proposees ou validees comme fondatrices ; avec `project_id`,
    celles du projet **et** celles du studio (portee nulle), avec les memes droits
    de lecture. `false` : seulement les autres. Absent : inchange.
- POST /decisions
- POST /decisions/{id}/accept (additif, DEC-0098) — `proposed -> accepted`,
  role admin uniquement. Transition d'etat, pas une creation : pas
  d'`Idempotency-Key` ; une relecture apres succes repond
  `409 invalid_decision_transition`.
- POST /decisions/{id}/refuse (additif) — `proposed -> refused` (terminal,
  aucune transition n'en sort ; une decision `accepted` ne peut pas etre
  refusee). Role admin uniquement, memes regles de non-idempotence et memes
  reponses (401/403/404/409) que `accept`. Emet `decision.refused` ; la note
  vault miroir passe `archived`. REST uniquement (pas d'outil MCP).
  Corps facultatif `{reason?}` (500 caracteres au plus, sans octet NUL ; vide ou
  blanc = `null`), stocke dans `status_reason`, comme pour `supersede`.
- POST /decisions/{id}/supersede (additif, DEC-0098) — `proposed|accepted ->
  superseded` (terminal, aucune transition n'en sort). Role admin
  uniquement, memes regles de non-idempotence que `accept`.
- `POST /decisions/{id}/supersede` accepte en plus un corps JSON **optionnel**
  `DecisionSupersede` (`{"superseded_by": "<uuid>", "reason": "<texte>"}`) ;
  corps absent = comportement actuel inchange. `reason` (additif, optionnel,
  500 caracteres au plus, limite verifiee avant le retrait des espaces de bord ; chaine vide = absent) est
  le motif du refus : renvoye en `status_reason` (nullable) dans `Decision`,
  `422` natif s'il depasse 500 caracteres. `superseded_by` est l'UUID de la decision
  **remplacante** : les deux sont reliees par un lien `supersedes`, donc le
  remplacement et ce qu'il remplace restent tracables dans les deux sens. Le
  lien est une declaration d'intention, jamais une porte de validite de la
  transition ; un `superseded_by` mal forme est le `422` natif du framework
  et rien n'est ecrit. La decision et ses transitions sont refletees dans une
  note vault `note_type=decision` de meme `readable_id` (DEC-0193).
- **Decisions fondatrices** (additif) : une decision `accepted` peut devenir
  fondatrice pour sa portee (projet, ou studio si `project_id` est nul). Elle
  est alors injectee en tete de chaque contexte
  (`TECH/07_MCP_CONTRACT.md`). `Decision` porte `foundational_status`
  (`proposed|validated`), `foundational_summary`, `foundational_validated_by`,
  `foundational_validated_at`, absents tant qu'ils sont nuls. Trois transitions,
  non idempotentes, sans outil MCP, qui repondent `200 Decision` :
  - `POST /decisions/{id}/foundational/propose` — corps `{summary}` ; tout
    membre qui peut ecrire dans la portee ; decision `proposed` ou `accepted`.
    Remplace une proposition precedente. Une proposition n'est jamais injectee.
  - `POST /decisions/{id}/foundational/validate` — corps `{summary}`, le texte
    exact que le valideur a sous les yeux ; decision `accepted`, proposee ou non.
    Sur une fondatrice, remplace le resume.
  - `POST /decisions/{id}/foundational/withdraw` — sans corps ; retire le
    niveau (propose ou valide), la decision reste `accepted`.
  `summary` : 1 a 500 caracteres, blancs de bord retires, sans octet NUL ;
  sinon `422`. `validate` et `withdraw` : droits dans
  `TECH/04_AUTH_SYNC_CONTRACT.md`, sinon `403 forbidden` ou
  `403 foundational_requires_user_session`. Au plus 10 fondatrices validees par
  portee : `409 foundational_limit_reached` (`limit`, `scope`). Statut
  incompatible : `409 invalid_foundational_transition`. `refuse` et `supersede`
  effacent le niveau ; remplacer une fondatrice validee exige les droits de
  `withdraw`. Une archive restauree rend une fondatrice validee a l'etat
  `proposed`.

### Vault (roadmap vault serveur P03, additif, DEC-0187)
Notes a deux portees (`studio`, `project`) ; schemas `studio_contracts.vault`.
- POST /vault/notes (`Idempotency-Key`) — `VaultNoteCreate` -> `201 VaultNote`.
  Le serveur fixe `id`, `version=1`, `content_hash`, l'auteur (principal) et,
  pour `note_type=decision`, le `readable_id` (sequence commune aux DEC). Slug
  deja pris par une note non archivee de la meme portee -> `409 vault_slug_conflict`.
- GET /vault/notes/{id} -> `VaultNote` (liens inclus).
- PATCH /vault/notes/{id} — `VaultNoteUpdate` (`expected_version` obligatoire) ->
  `VaultNote`. Version perimee -> `409 version_conflict` + `server_version`.
  Portee, projet et slug immuables ; pas de DELETE (archivage = `status`).
- GET /vault/notes/{id}/versions?limit&cursor -> `VaultVersionPage` ;
  GET /vault/notes/{id}/versions/{version} -> `VaultNoteVersion`. Chaque
  ecriture acceptee (creation incluse) ajoute une version immuable.
- GET /vault/tree?scope&project_id&prefix&status&note_type&include_archived&limit&cursor
  -> `VaultTreePage` (resumes sans `body`, tri par slug, curseur opaque ;
  `limit` 1..200, defaut 50 ; archivees exclues par defaut). Additif :
  `note_type` (un `VaultNoteType`) filtre par type ; `total` (entier) compte
  toutes les notes correspondant aux filtres, hors `limit` et `cursor`.
- Droits : portee `project` = memberships (`403 forbidden` sinon). Portee
  `studio` : lecture pour tout compte actif ; creation/modification en
  `draft|proposed` pour tout role autorise a ecrire ; `validated`,
  `superseded`, `archived` reserves au role admin. Un lien cible une note
  lisible de la portee studio ou du meme projet (`422` sinon).
- Ancres (P04, additif) : `anchors` (<= 20, uniques) sur `VaultNoteCreate`,
  `VaultNoteUpdate` (remplace la liste), `VaultNote` et `VaultNoteVersion` ;
  forme `task:<uuid>` ou `path:<chemin>` (`path:dir/` = repertoire). Liste
  vide = `content_hash` inchange.
- Secrets (P05) : toute ecriture (`POST`, `PATCH`) dont `title`, `summary`,
  `body`, `tags` ou `change_summary` contient un secret apparent est refusee
  `422 {"detail": {"error_code": "secret_detected", "details": [{"field", "pattern"}]}}`
  (motifs : cles AWS/GitHub/Slack/`sk-…`/Google/Stripe, JWT, bloc PEM,
  URL a identifiants, affectation `password|secret|token|... = valeur`), sans
  jamais renvoyer ni journaliser la valeur ; rien n'est persiste.
- GET /vault/search?q&scope&project_id&note_type[]&status[]&include_superseded
  &path[]&task_id&limit&max_chars -> `VaultSearchResult` (`items`, `total`,
  `truncated`). Au moins un critere (`q`, `path`, `task_id`), sinon
  `422 missing_search_criteria` (apres le controle d'acces). Ordre : notes
  ancrees au chemin (ou un repertoire parent) / a la tache (`reason=anchor`),
  puis notes liees a un saut (`linked`), puis correspondances plein texte
  (`lexical`) ; a raison egale, rang, statut, recence. `archived` toujours
  exclues ; `superseded` exclues sauf `include_superseded=true` ou `status`
  explicite. `limit` 1..50 (defaut 10) ; `max_chars` 500..20000 (defaut 6000)
  plafonne titre+resume+extrait cumules (`truncated=true` si coupe) ;
  `snippet` <= 280.

### Decouverte produit (additive)
`GET /capabilities?intent=overview|start_project|configuration&key=&limit=`
renvoie `ProductDiscovery` (`studio.capabilities/v1`), sans ecriture. Authentifie,
lecture autorisee a tous les roles. Resume de 6 capacites, limite 1..24 ; `key`
(80 caracteres max) charge une capacite avec exemple, prerequis et restrictions.
Chaque capacite porte `available`, `needs_configuration`, `not_authorized` ou
`unsupported`, la raison et `write_allowed`. Les droits sont informatifs : ils
ne remplacent jamais les controles de service. Les projets/CI invisibles ne
sont ni comptes ni nommes. Les etats utilisent la configuration declaree et les
rapports machine recents, sans sonde reseau : Git reste verifie localement par
le setup. Aucun contenu de bibliotheque ni capacite seulement prevue n'est lu
ou annonce. `additional_available` permet la lecture progressive.

### Agents and AI work

- `POST /agents/resolve-identity` (additif) : `AgentIdentityRequest` porte
  `harness`, `provider`, `effective_model`, `selection_alias` facultatif.
  Writer requis ; `readonly` refuse. Le fournisseur est trim/minuscule, le
  modele effectif est trim sans fusion de variantes ni changement de casse.
  `codex[-cli|-desktop]`, `claude[-code|-cli|-desktop]` et
  `opencode[-cli|-desktop]` partagent chacun un harnais logique ; les autres
  identifiants restent distincts apres trim/minuscule et `_` -> `-`.
  Ces alias sont exacts : `custom-cli`, `codex-code` et les suffixes
  empiles ne sont pas fusionnes. Les anciennes fiches creees avec une
  normalisation plus large restent intactes ; leur rapprochement est explicite.
  Alias seul, modele absent/default/auto/unknown ou fournisseur inconnu :
  `200`, `state=unknown`, `reason`, `agent=null`, aucune creation. Sinon
  `201` a la creation, `200` a la reutilisation, `AgentIdentityResult` ;
  `selection_alias` est une trace de selection et ne participe pas a la cle.
  Unicite utilisateur/harnais/fournisseur/modele garantie en base sous
  concurrence. La fiche retrouve le meme ID sur les postes autorises du meme
  compte, les sessions gardent la machine effective. Le changement de modele
  doit resoudre son identite observee ; un modele demande au lancement n'est
  pas une observation. Les anciennes fiches restent intactes et visibles
  comme anciennes identites, sans fusion automatique de provenance.
  Matrice des interfaces : `codex`, `claude` et `opencode` partagent chacun un
  harnais logique entre Desktop, CLI et (`claude`) `-code` ; les autres
  identifiants restent distincts. Un harnais qui n'expose ni fournisseur ni
  modele donne `state=unknown` avec `reason`, jamais une fiche inventee.
- POST /agents/{agent_id}/supersede (additif, DEC-0237) — rapprochement
  explicite d'une ancienne fiche vers sa fiche canonique. Body
  `AgentIdentityLinkRequest.canonical_agent_id`. La fiche `{agent_id}` ne gagne
  que `superseded_by_agent_id` : `machine_id`, `stable_key`, metadonnees et
  historique restent inchanges, aucune ligne n'est fusionnee ni supprimee, et
  effacer le pointeur restaure l'etat precedent (reversible). `admin` peut lier
  n'importe quel utilisateur ; sinon l'appelant doit posseder la machine de
  l'ancienne fiche et la fiche canonique. `404 not_found` si l'une des deux est
  absente ; `409 invalid_identity_link` si la cible est la fiche elle-meme, une
  fiche sans `owner_user_id`, ou une fiche canonique deja liee ; `409
  already_superseded` (avec `superseded_by_agent_id`) si le lien existe deja.
  `readonly` -> `403 forbidden`. Cote exploitation, `studio-admin
  reconcile-agents` produit le rapport des doublons historiques, ecrit avec
  `--apply` et defait avec `--revert <agent_id>`.
- Session et changement de modele (DEC-0237) : une machine n'a qu'une presence
  vive par tache. Quand le demarrage resout une autre identite agent que celle
  de la session ouverte, l'ancienne est fermee explicitement (`session.ended`
  avec `payload.reason=identity_changed`) et une nouvelle session est creee —
  jamais deux sessions actives en parallele pour un changement de modele.
- GET /agents — version 2 (RUPTURE, DEC-0103 §4/§11) : uniquement les agents
  canoniques dont `owner_user_id` est le User appelant, ou les anciennes fiches
  sans owner_user_id dont la machine (`Agent.machine_id`) appartient au User appelant
  (`Machine.owner_user_id = principal.user`) ; `admin` voit tout. Un agent
  sans machine n'est visible que de `admin`. Une co-membership ne donne
  jamais acces aux agents d'un co-membre.
  `include_identity_owner=true` (optionnel, defaut false) expose le champ
  `owner_user_id` aux clients recents. `include_identity_link=true` (optionnel,
  defaut false, additif) expose `superseded_by_agent_id` du rapprochement
  explicite. Sans opt-in, la forme JSON historique
  est conservee pour les lecteurs stricts N-1. POST /agents et /agents/ensure
  conservent aussi leur forme historique ; le nouveau resolve-identity porte
  l'identite complete. Ces parametres ne changent jamais le filtre de visibilite.
- POST /agents (CC-1, additif) — enregistrement public d'une identite
  Agent de provenance operationnelle pour la machine authentifiee.
  Body `AgentCreate` : `display_name` requis, `agent_kind` optionnel
  (chaine libre, defaut `""`), plus `agent_profile`, `harness`, `provider`,
  `model` optionnels (UC-5, additif : chaines ouvertes d'observabilite,
  defaut `null`, aucune valeur rejetee, jamais lues par l'autorisation).
  `machine_id` toujours derive de la machine
  authentifiee (regle DEC-0035), jamais fourni par le client (champ
  supplementaire -> `422`). Reponse `201` = `Agent` (`id` genere serveur,
  seule identite canonique). `Idempotency-Key` supporte (meme cle + meme
  corps = meme `Agent`, corps different = `409
  idempotency_key_payload_mismatch`). Autorisation : `ensure_can_write`
  avant le court-circuit d'idempotence (DEC-0036) — `readonly` -> `403
  forbidden`, sans RBAC specifique aux Agents. Ne confere aucun droit
  supplementaire : `auth_role` + ownership restent la seule autorite.
  `stable_key` (AIB-I, additif, optionnel) : une collision `(machine, stable_key)`
  sur cette route est `409 duplicate_stable_key` (meme precedent que la Library),
  jamais un doublon silencieux — le chemin idempotent est `POST /agents/ensure`.
- POST /agents/ensure (AIB-I, additif) — `agents ensure` cote serveur :
  trouve l'agent de la machine appelante pour `AgentCreate.stable_key` ou
  l'enregistre. Meme machine + meme cle + memes metadonnees = agent existant
  (`created=false`, `200`) ; meme cle + metadonnees differentes = `409
  idempotency_key_payload_mismatch` (meme condition qu'un rejeu `Idempotency-Key`
  au corps different) ; sans `stable_key` = enregistrement simple
  (`created=true`, `201`). La `stable_key` elle-meme est la cle de rejeu
  (meme patron que `event_id` pour `POST /events` et que la cle naturelle de
  `PUT /projects/{id}/members/{user_id}`) : pas de `Idempotency-Key` ici, et
  une course d'enregistrements concurrents se resout par la contrainte unique
  `(machine_id, stable_key)` (le perdant relit la ligne du gagnant).
  `AgentCreate`/`Agent` portent `stable_key` (optionnel, defaut `null`) :
  chaine ouverte d'observabilite, jamais lue par l'autorisation, et jamais
  `AgentDefinition.stable_key` (parametre de resolution, pas identite).
  Un client qui ne l'envoie pas n'observe aucun changement.
- POST /ai-work — `AIWorkLogCreate` accepte, en plus de `summary`, les
  champs optionnels `agent_profile`, `harness`, `provider`, `model` (UC-5,
  additif, memes regles que sur `Agent` : chaines ouvertes d'observabilite,
  defaut `null`, jamais des entrees d'autorisation). Additif (tache
  c5c20c90) : `status` (defaut `started`), `changed_files` et `tests_run`
  (defaut `[]`) sont aussi acceptes a la creation, pour journaliser en un
  appel un travail deja termine — `completed`/`failed` renseigne
  `ended_at`, et l'evenement `ai_work.started` est suivi de l'evenement du
  statut (`ai_work.completed`, etc., memes identifiants deterministes que
  `PATCH`). `approved`/`changes_requested` ne sont jamais un statut initial :
  `409 invalid_status_transition` (DEC-0041, on ne s'auto-approuve pas). Un
  client qui omet ces champs n'observe aucun changement. `Idempotency-Key`
  inchange : ces champs font partie du corps hache. Additif (L3, DEC-0163) :
  `session_id` (FK WorkSession, nullable) lie l'entree a la session qui a
  produit le travail ; `ai_work_status` du handoff est type `AIWorkStatus`
  (`422` sur statut inconnu, jamais `500`). Resserrement (L3, DEC-0163) :
  un `session_id` fourni est valide — session inexistante `404`, session
  d'une autre machine `403`, d'une autre tache ou d'un autre projet `409
  invalid_session` ; les clients existants qui envoyaient un `session_id`
  arbitraire doivent le corriger.
- PATCH /ai-work/{id} — additif : `reason` (texte <= 500, sans NUL, optionnel)
  motive le changement de `status` (ex. retouche demandee) et revient en
  `AIWorkLog.status_reason` (nullable) ; memes regles que `PATCH /tasks/{id}`
  (`reason` sans `status` -> `422 reason_requires_status`).
- GET /ai-work

Durcissement documente (CC-1, meme categorie que DEC-0025/DEC-0036) :
`POST /ai-work` exige desormais un `agent_id` attaché a la machine
authentifiee, sinon `409 {"detail": {"error_code": "actor_not_owned"}}`
(meme regle que `actor_type=agent` de DEC-0035, appliquee au service donc
paritaire HTTP/MCP). Avant : ligne inexistante -> `500` (violation FK),
ligne d'une autre machine -> `201` silencieux. Les appelants existants
n'utilisant que leurs propres agents n'observent aucun changement.

### Usage ledger (Mission Control P03-ingest, additif, DEC-0197)

- POST /usage — `UsageLedgerEntryCreate` -> `UsageLedgerEntry`, `201`.
  `Idempotency-Key` supporte. L'unicite `(machine_id, source_event_id)`
  deduplique aussi des envois portant des cles HTTP differentes : une
  observation deja recue renvoie l'entree existante, sans ajouter ni remplacer
  ses mesures. Un changement de projet, de liens ou de collecteur sous cette
  identite est refuse avec `409 usage_identity_conflict`.
- POST /usage/corrections — `UsageLedgerCorrection` -> `UsageLedgerEntry`,
  `200`. `Idempotency-Key` supporte, y compris pour le rejeu d'une correction
  dont l'accuse de reception a ete perdu. Avec cette cle, mutation du ledger
  et reponse memorisee sont validees dans la meme transaction PostgreSQL.
  `expected_version` doit correspondre
  a la version courante, sinon `409 version_conflict` avec `server_version`.
  La correction remplace tout le bloc de mesures, periode, tarification et
  provenance ; le collecteur et les liens restent fixes. Snapshot cumulatif
  puis mesure finale corrigent la meme entree ; leurs valeurs ne s'additionnent
  jamais. Une mesure inconnue reste NULL avec couverture `unknown`.
- GET /usage — liste bornee, filtree par `project_id`, `task_id`, `session_id`,
  `task_launch_id` et `since` (date de mise a jour, corrections incluses),
  limitee aux projets accessibles. `limit` : defaut 100, maximum 500. Cette lecture
  fournit les entrees du ledger ; elle ne calcule pas de totaux ni de budgets.
- GET /usage/summary (P03-usage-ui, additif) — `UsageSummary`, `200`.
  `project_id` requis ; `task_id`, `since`, `until` (filtre `period_start`
  dans `[since, until)`) et `group_by` (`none`, `task`, `configuration` =
  harness/provider/model, `day` UTC) optionnels. Chaque fait compte une fois,
  dans sa derniere forme corrigee. Chaque metrique porte un `status` :
  `exact`, `estimated`, `partial` (`known_sum` = borne inferieure), `unknown`
  (`known_sum` null), `none` (aucune entree). Des couts en plusieurs devises
  ne sont jamais additionnes : `mixed_currency`, `known_sum` et `currency`
  null, detail dans `by_currency`. Un client doit traiter un `status` inconnu
  comme non exact (borne inferieure ou inconnu) ; de nouvelles valeurs de
  `status` et de `group_by` sont additives. Groupes plafonnes a 100 (`truncated`) ;
  `total` couvre tout le perimetre. `until < since` -> `422
  invalid_usage_period`. Lecture refusee aux credentials ephemeres (`403`).
  Base du cout (DEC-0361, additif) : a l'ingestion (POST /usage et
  /usage/corrections), `cost.basis` ∈ `measured_billed|api_equivalent` ; absent
  avec une valeur -> `api_equivalent` ; present sans valeur ou egal a
  `subscription_share` -> `422`. Une estimation `EUR` sur une grille
  `public-eur-*` (prix publics USD mal etiquetes) est stockee en `USD`.
  Deploiement : serveur avant daemons (un ancien serveur refuse le champ
  `basis` envoye par un daemon a jour). En lecture, `cost.bases` liste les bases des couts
  connus (`measured_billed`, `api_equivalent`) ; un client ne presente jamais
  un `api_equivalent` comme une facture. `subscription_share` (null si le
  projet ne declare aucun abonnement) : pour chaque abonnement et chaque mois
  UTC actif, le prix mensuel complet est reparti au prorata du cout des
  entrees couvertes du mois (tout le projet, toutes machines) ; un agregat
  recoit la part de ses entrees. Mois non repartissable (cout inconnu,
  plusieurs devises, somme nulle) -> entrees `unknown_entries` ;
  `provisional` = mois en cours. Calcule a la lecture, jamais stocke.
- GET/POST /usage/subscriptions, PUT/DELETE /usage/subscriptions/{id}
  (DEC-0361, additif) — `UsageSubscription` : `label`, `monthly_price`,
  `currency`, `harnesses` et/ou `providers` couverts (au moins un), `starts_on`,
  `ends_on` (inclus, null = en cours). GET filtre par `project_id` (lecture du
  projet) ; POST `201` (Idempotency-Key) ; PUT remplace les termes avec
  `expected_version`, DELETE prend `expected_version` en query (`204`) ;
  version perimee -> `409 version_conflict` + `server_version`. Ecriture du
  projet requise, refusee aux credentials ephemeres (`403`).
- GET/POST /usage/price-lists, GET /usage/price-lists/effective (DEC-0362,
  additif) — `UsagePriceList` : `price_list_id` (unique, immuable), `project_id`
  (null = grille globale), `currency`, `effective_from`, `models` (1 a 500
  prefixes de modele -> prix au million `input`/`output`/`cache_read`/
  `cache_write`). GET liste les grilles globales et celles du projet ;
  `/effective?project_id&at` rend la grille en vigueur a `at` (defaut
  maintenant) : celle du projet prime sur la globale, `404 price_list_not_found`
  si aucune. POST `201` (Idempotency-Key) ; id deja pris -> `409
  price_list_conflict`. Publication globale reservee aux admins, grille projet
  aux admins/developpeurs avec ecriture du projet ; credentials ephemeres `403`.
  Le daemon s'en sert pour `PricingRef` (cache local, repli sur la grille
  embarquee).
- GET /usage/configuration-history (P06-history-option, additif, DEC-0221) —
  `ConfigurationHistory`, `200`. `project_id` requis ; `since`, `until`
  (filtre `created_at` du TaskLaunch dans `[since, until)` ; defauts
  `until` = maintenant, `since` = `until` - 30 jours, contrairement a
  /usage/summary ; `until < since` -> `422 invalid_usage_period`).
  Population : TaskLaunch.
  Cle de groupe : `harness` et `profile_*` epingles sur le lancement ;
  `harness_version`, `provider`, `model` tires du ledger lie par
  `task_launch_id` (`null` = jamais rapporte, `"mixed"` = valeurs distinctes).
  Chaque taux (`succeeded`, `session_linked`, `usage_measured`) porte
  `definition`, `numerator`, `denominator` (n), `covered`/`launches` ;
  `value` (fraction 0..1) null si n = 0. Groupes tries par cle (`null` en
  dernier), jamais par un taux : `ranking = "none"`, `comparable = false`.
  `unattributed` compte les entrees ledger sans `task_launch_id` (filtre
  `period_start`) et les AIWork (filtre `started_at`) hors session d'un
  lancement de la periode. `caveats` contient toujours `tests_not_quality`,
  `not_ranked`, `no_minimum_sample`, `ledger_derived_fields`. Aucun effectif
  minimum. Groupes plafonnes a 100 (`truncated`). Meme acces que /usage/summary.

Les ecritures exigent un role autorise et la machine authentifiee comme
`machine_id`, y compris pour un admin. Le projet doit etre accessible en
ecriture ; les liens optionnels doivent designer des objets compatibles du
meme projet et de la meme machine. Une machine etrangere est refusee
(`409 actor_not_owned`) ; un projet hors scope est refuse (`403`).
Les credentials ephemeres de TaskLaunch autorisent
seulement les deux POST, pour leur propre tache et leur propre lancement ;
ils n'autorisent pas GET /usage. Les controles d'acces sont revalides avant
une reponse d'idempotence memorisee.

Capacites du stockage : chaque compteur de tokens est au plus
`9223372036854775807` ; le cout est au plus `9999999999.99999999`
(`Numeric(18,8)`) et la duree au plus `99999999999.999` secondes
(`Numeric(14,3)`). Les deux POST refusent un depassement avec
`422 invalid_usage_measurement` et le nom de la metrique. Cette erreur
definitive reste inspectable en dead-letter ; elle ne devient pas une erreur
SQL rejouee comme un incident transitoire.

Bloc B : `studio_client.usage.UsageWriteQueue` met creation et correction dans
`pending_mutations` avec un UUID fourni par le collecteur et conserve ce meme
UUID pendant le rejeu. L'appelant persiste observation locale et ligne outbox
dans la meme transaction SQLite. Aucun envoi ni commit interne ; le replayer
generique gere ordre, backoff et erreurs definitives en `dead_letter`, avec
corps et motif conserves pour inspection. Une correction perimee doit etre
relue puis reproposee, jamais appliquee de force.

### Budgets (Mission Control P03-budgets, additif)

- GET /projects/{project_id}/budget — `BudgetStatus` : politique, mode
  effectif, `ceiling_guarantee`, compteurs (`consumed`, `held`,
  `unknown_entries`), lancements actifs, reservations recentes (≤ 50).
- PUT /projects/{project_id}/budget-policy — `BudgetPolicyUpdate` ->
  `BudgetPolicy`. Creation sans `expected_version`, sinon `409
  version_conflict`. Ecriture projet, refusee a `readonly` et aux credentials
  de lancement. `enforce` est stocke en attente d'approbation. Une creation
  (sans `expected_version`) qui trouve une politique deja creee, en course ou
  en rejeu, recoit `200` seulement si cette politique est encore en version 1,
  du meme auteur et de corps identique ; sinon `409 version_conflict`, jamais
  un corps perdu en silence.
- POST /projects/{project_id}/budget-policy/approve — admin seulement ;
  `409 budget_approval_not_pending` hors attente. L'admin auteur de la
  politique peut l'approuver lui-meme (auto-approbation autorisee) : choix a
  confirmer par l'humain.
- PUT et approve ne prennent pas d'`Idempotency-Key` : la concurrence passe
  par `expected_version`, et un rejeu d'une ecriture versionnee deja appliquee
  repond `409 version_conflict` (avec la version serveur).
- POST /projects/{project_id}/budget/reconcile — solde les reservations des
  lancements termines ou en retard selon la politique ; idempotent.

Admission : POST task-launches et retry reservent sous verrou de la politique
du projet, dans la transaction du lancement. Sans politique ou en
`alert_only`, tout est admis et les depassements deviennent des `alerts` de la
reservation. En `enforce` approuve : `409 budget_refused` avec `reason` ∈
`budget_cost_exhausted|budget_tokens_exhausted|budget_slots_exhausted`, rien
n'est cree. Un refus n'est pas mis en cache sous l'`Idempotency-Key` du
lancement : un rejeu avec la meme cle reevalue l'admission. `TaskLaunch` et
les evenements sont inchanges.

### Suggestions d'amelioration (additif, DEC-0537)

Regles : `docs/IMPROVEMENT_CONTRACT.md`. Une suggestion que l'appelant ne peut
pas lire repond `404 improvement_not_found`, comme une inconnue ; celle d'une
personne reste cachee a l'owner, a l'admin et a l'operateur.

- GET /improvements — `scope`, `project_id`, `state`, `limit` (≤ 100),
  `offset`. Page de resumes, sans le changement.
- GET /improvements/totals — cout et gain attendu des suggestions `project` et
  `studio` que l'appelant peut lire. Un cout inconnu est compte a part, jamais
  comme zero, un gain inconnu aussi (`unknown_gains`) ; deux suggestions sur la meme cause comptent un seul gain, le plus
  bas. Rien sur le budget de l'abonnement ni sur les suggestions personnelles.
- POST /improvements — depot, ouvert aux agents. `201` creee, `200` deja
  ouverte a l'identique : seules les preuves et les montants sont mis a jour,
  jamais le texte, le changement ni les validations.
- GET /improvements/{id} — changement, preuves, validations et `review`
  (mots d'alerte, definitions masquees, base modifiee, texte avant et apres,
  nombre de membres et de postes touches, accords manquants et responsables qui
  peuvent encore valider) calculee a la lecture.
- PATCH /improvements/{id} — modifie le changement ou les textes ; toute
  validation deja donnee est effacee.
- POST /improvements/{id}/approve — `confirm_warning` exige si `review` porte
  des mots d'alerte. Portee studio : deux owners ou admins des que le studio en
  a compte deux depuis le depot.
- POST /improvements/{id}/refuse — motif obligatoire ; le meme changement
  redepose repond `409 improvement_already_refused`.
- POST /improvements/{id}/defer, /reopen — report date ; il se termine seul.
- POST /improvements/{id}/share — cree une suggestion partagee, relue et sans
  lien avec la personnelle.

PATCH et les decisions exigent une session utilisateur (`403
improvement_requires_user_session` pour une machine) et `expected_version`.
Plus de 64 Kio : `413 improvement_too_large`, jamais tronquee. Changement
interdit : `422 improvement_change_forbidden` avec un `reason` ferme, sans
repeter le texte refuse. Aucun evenement n'est emis.

### AI Library (P1, additif, DEC-0062/0063/0064)

Portee `platform` (DEC-0517) : valeur supplementaire de `LibraryScope`,
rendue par toutes les lectures a tous les studios. Changement non retrocompatible
pour les anciens clients : `LibraryScope` est strict, un `studio-client`
anterieur rejette le listing entier des qu'il contient une ligne `platform`.
Ordre impose : API et clients mis a jour, puis publication du catalogue
(`RELEASE.md`). Aucune route publique ne
l'ecrit : creation, nouvelle version, `activate` et `deprecate` repondent
`403 forbidden` (`reason: platform_read_only`). Le lock d'une version `platform`
est permis pour un projet du studio : configuration du projet, catalogue intact.

- GET /library — liste filtree (`kind`, `scope`, `project_id`, `limit`,
  `offset`). Les lignes User d'autrui sont exclues avant exposition (ni
  comptage, ni indice) ; lecture Studio/Project ouverte a toute machine
  authentifiee.
- POST /library — creation + version draft 1 (n'active jamais). Scope
  studio : role `admin`/`developer` ; scope projet (`project_id` requis) et
  scope user : tout writer (owner = appelant). `Idempotency-Key` supporte.
- GET /library/{id} — `404` si inexistante OU User-scope d'autrui (jamais
  `403`, pour ne pas reveler l'existence).
- GET /library/{id}/versions — snapshots immuables, ordre croissant.
  Chaque version expose `title` et `description` (optionnelle, `null` par
  defaut). Le client conserve la description de la version effective
  (verrou projet, sinon active) dans `LibraryContextItem.description`.
  `studio-client skills sync` utilise cette description dans le frontmatter
  `SKILL.md`, avec repli sur `title` si absente, vide ou composee uniquement
  d'espaces ; les espaces et retours a la ligne sont normalises.
- POST /library/versions/batch-get (additif, lecture seule, DEC-0315 proposee) — body `LibraryVersionBatchGet` :
  1 a 500 couples `{resource_id, version >= 1}` (50 avant P11-scale ; releve additive, un ancien client reste valide, un client recent contre un ancien serveur doit rester a 50) (`422` au-dela ; les doublons sont
  dedupliques, jamais rejetes). Reponse 200 `LibraryVersionBatchResult` alignee sur la
  requete : `{resource_id, version, status: ok|not_found, detail}`. `not_found` =
  ressource absente, User-scope d'autrui ou version absente (indiscernables).
  `403 forbidden` pour tout le lot si une ressource releve d'un projet illisible.
  Aucune resolution de cle ni masquage (DEC-0065 reste cote client) ; 1 jeton du
  bucket general par lot. Pas de migration ; `API_CONTRACT_VERSION` inchange (ajout).
- POST /library/{id}/versions — version draft N+1 (ne deplace jamais
  `active_version`). `Idempotency-Key` supporte. Autorisation par scope
  (P70b) : Project = tout membre en role d'ecriture (`developer`/`agent`),
  meme si un autre membre a cree la ressource ; User = proprietaire ou
  `admin` ; Studio = `admin` seul. Dependances epinglees
  resolues a l'ecriture : pin inconnue = `404 pin_not_found`, version
  epinglee inexistante = `404 pin_version_not_found`, pin
  ambigue (meme cle dans plusieurs scopes visibles) = `409 pin_ambiguous`.
  Face a une ligne `platform` de meme cle, seule peut la remplacer une ligne
  que la source a le droit de lier (jamais une ligne `user` pour une source
  partagee, jamais celle d'un autre projet) ; sinon `platform` est retenue.
- Les entrees de dependance acceptent aussi `resource_id` (UUID explicite),
  en plus de `kind`, `stable_key`, `version` et `relation`. L'UUID, le type
  et la cle doivent correspondre a une ressource visible ; sinon
  `404 pin_not_found`. Les regles de scope restent appliquees. Les anciennes
  entrees et sorties `DependencyPin` conservent leur forme.
- GET /library/{id}/versions/{version}/dependency-updates — lecture seule,
  `limit` 1..100 (20 par defaut), `offset` >= 0. Retourne `mutates=false`,
  versions epinglees/actives, scope, statut obsolete et `suggested_pin`
  portant l'UUID. Une version active plus recente est proposee si la cible
  n'est pas obsolete. Aucune version, activation, projection ou dependance
  n'est modifiee. `additional_available` permet de paginer. Meme service
  via MCP `studio_preview_dependency_updates` et CLI
  `studio-client library dependency-updates UUID VERSION`.
- Bindings types (P5, DEC-0067) : chaque dependance porte une `relation`
  (`requires_model_profile`/`uses_skill`/`applies_rule`/`composes_agent`/
  `references_workflow`/`refines_skill_rule`/`uses_hook` (DEC-0194 :
  `agent_definition → hook` et `workflow → hook`), omise = inferee sans
  ambiguite depuis le couple kind, explicite fausse ou couple interdit =
  `422 {"error_code": "invalid_binding", "reason": ...}` apres les gates
  404/409 — jamais un oracle sur des ressources invisibles ;
  `agent_definition → model_profile` 0..1, autres couples N ; un partage
  `agent_definition → model_profile` 0..1, autres couples N ; un partage
  (studio/project) ne depend jamais d'un prive (user). Echec = rollback
  complet (ni version ni lien partiels). Les reponses `dependencies`
  incluent desormais toujours `relation` (renseignee). Aucun endpoint
  intermediaire dedie, aucun outil MCP : creation atomique avec la version
  uniquement.
- Contenu semantique (P3, DEC-0066 ; P11, DEC-0075) : `content` valide par
  kind sur `POST /library` et `POST /library/{id}/versions`
  (`content_schema: studio.library.<kind>/v1`, champs inconnus interdits,
  prose `rule`/`skill` bornee a 65_536 caracteres, `model_profile`
  exigences vendor-neutral uniquement, `agent_definition` descriptif
  uniquement, `workflow` declaratif uniquement — participants, DAG,
  inputs/outputs, aucun champ d'execution/runtime). Rejet = `422
  {"error_code": "invalid_content", "details": [...]}` apres les gates
  d'autorisation — jamais un oracle sur des ressources invisibles.
  Note : `content` reste optionnel au transport (defaut `{}`), mais le
  contenu valide est exige pour les six kinds ; `Idempotency-Key` reste
  supporte sur ces ecritures et un rejet 422 libere la reservation
  (rejeu identique = nouveau 422, jamais de doublon).
- Workflow declaratif (P11, DEC-0075) : un `content` de kind `workflow`
  schema-valide mais structurellement incoherent (participant duplique,
  `depends_on` inconnu, cycle de dependances, `agent_stable_key` sans pin
  `composes_agent`, pin `composes_agent` inutilise, nom d'I/O duplique,
  reference dataflow irresolvable) est rejete `422 {"error_code":
  "invalid_workflow", "reason": "...", "field": "..."}` (reasons fermes :
  `duplicate_participant`, `unknown_dependency`, `dependency_cycle`,
  `unknown_participant_agent`, `unused_agent_dependency`,
  `duplicate_io_declaration`, `invalid_io_reference`). Validation statique
  de definition : aucun endpoint dedie, aucun `WorkflowRun`, aucune
  orchestration serveur — l'execution appartient au harness, et toute
  orchestration serveur future exigerait une nouvelle DEC.
- Hook (DEC-0194, kind additif `hook`, `studio.library.hook/v1`) : script
  local declenche par un `event` abstrait (`session_start`, `session_end`,
  `user_prompt`, `pre_tool`, `post_tool`, `stop`, `subagent_stop`,
  `notification`, `pre_compact`), `matcher?`, `mode`
  (`blocking`/`advisory`), `timeout_seconds`, `scripts` (1 a 8 variantes
  `os`/`shell`/`body` inline). Un contenu schema-valide mais incoherent est
  rejete `422 {"error_code": "invalid_hook", "reason": "...", "field":
  "..."}` (reasons fermes : `duplicate_script_target`,
  `matcher_not_supported`, `blocking_not_supported`, `secret_material`).
  Un hook ne source jamais de binding (`invalid_binding`
  `forbidden_kind_pair`) et n'est pas bindable runtime. Le serveur stocke
  et distribue, il n'execute jamais un hook.
- POST /library/{id}/activate — body `LibraryActivate`
  (`version`, `expected_resource_version`) : deplace explicitement
  `active_version` (passe `status` a `active`), `409 version_conflict` sur
  version perimee, no-op si deja active. `Idempotency-Key` supporte. Meme
  autorisation par scope que la creation d'une version (P70b : Project
  ouvert a tout membre en role d'ecriture).
- POST /library/{id}/deprecate — body `LibraryDeprecate`
  (`expected_resource_version`) : remplace la suppression (historique et
  `active_version` conserves), no-op si deja depreciee. `Idempotency-Key`
  supporte (rejeu d'une reponse non vue). Meme autorisation par scope
  (P70b). Une override `user` depreciee ne
  masque plus la version commune : la resolution (serveur et client) et la
  synchro reviennent a la version studio/project visible (DEC-0324).
- Provenance (P50, DEC-0323, additif) : `derived_from` optionnel
  (`LibraryVersionRef` : `resource_id`, `version`, defaut `null`) sur
  `POST /library`, `POST /library/{id}/versions` et les reponses de version.
  Seule une version `user` derive, d'une version commune (`studio`) de meme
  `(kind, stable_key)`. Reference inexistante ou invisible = `404
  {"error_code": "derived_from_not_found"}` ; autre cas = `422
  {"error_code": "invalid_derived_from", "reason": "not_user_scope" |
  "not_common_scope" | "key_mismatch"}`.
- GET /library/{id}/merge-preview — le propriétaire d’un override actif
  peut comparer le texte commun d’origine (`derived_from`), son texte actif
  et le texte commun actif. `inputs` contient `base`, `ours`, `theirs`.
  `result` contient le texte fusionné (`content`) et les `conflicts`.
  Chaque conflit contient les trois fragments et leurs positions
  (`start_line` à partir de 1, `base_start` inclus et `base_end` exclu à
  partir de 0). `404` si l’override est invisible, sans changement de base
  ou sans texte comparable. `422 merge_preview_too_many_lines` si l’un des
  textes dépasse 1 000 sauts de ligne. Cet aperçu ne crée aucune version.
- POST /library/{id}/merge-apply — même périmètre que l’aperçu. Corps :
  `choice` (`keep_override` | `merge` | `revert_to_common`),
  `expected_resource_version`, `base_active_version` (version commune
  prévisualisée) et `content` (texte résolu, accepté seulement avec `merge`).
  `keep_override` et `merge` créent puis activent une version dérivée de la
  version commune active ; `revert_to_common` déprécie l’override. `merge`
  sans `content` exige une fusion sans conflit, sinon
  `409 merge_conflict` (`conflicts` = nombre) et rien n’est écrit ; un
  `content` contenant encore des marqueurs → `422 unresolved_merge_conflict`.
  `409 base_moved` (`base_active_version` = version commune active) si le
  commun a changé depuis l’aperçu, `409 version_conflict`
  (`server_version`) si l’override a changé. `422 invalid_content` si le
  texte ne respecte pas le schéma du kind, `422
  merge_preview_too_many_lines` comme l’aperçu. Création et activation de
  la version sont atomiques. La version précédente reste
  réactivable par POST /library/{id}/activate. Accepte `Idempotency-Key`.
- GET /library-locks (`project_id` optionnel), POST /library-locks
  (`Idempotency-Key` supporte, `409 already_locked` si un lock existe deja
  pour `(project, resource)`), DELETE /library-locks/{id} (createur ou
  `admin`, sinon `403 forbidden`).
- User/Runtime Bindings (P4, DEC-0068 ; HTTP canonique P7/DEC-0071) :
  `POST /runtime-bindings` (body `RuntimeBindingCreate`, owner toujours
  l'appelant, `Idempotency-Key` supporte, `409 already_bound` si la cle
  `(level, scope, kind, stable_key)` est deja prise), `GET
  /runtime-bindings` (filtres `level`, `project_id`, `kind`,
  `stable_key`, `limit`/`offset` ; bindings `user` d'autrui filtres avant
  exposition), `GET /runtime-bindings/{id}` (`404` masque pour le `user`
  d'autrui), `DELETE /runtime-bindings/{id}` (snapshot retourne, regles
  de mainlevee miroir des locks). Choix runtime concrets non secrets par
  cle logique (`agent_definition`/`model_profile` + `stable_key`, jamais
  un pin de version). Niveaux `session` (ephemere, non stocke — rejete
  ici par `422 ephemeral_level_not_stored`, a passer a `POST
  /resolutions`) > `project_override` > `user` > `project_default` >
  `studio_default`, cle agent avant cle profil ; ecriture `user`/`project`
  tout writer (owner = appelant, machine cible possedee par l'appelant),
  `studio_default` `admin`/`developer` ; erreurs `422
  invalid_runtime_binding`, `404 runtime_target_not_found` (machine
  inconnue) / `404 runtime_not_found` (`runtime_id` inconnu), `403
  forbidden` (machine ou runtime d'autrui), `404 project_not_found`,
  `409 already_bound`. Choix stocke vers machine supprimee/revoquee ou
  runtime revoque = niveau traverse ; override session invalide (donnee
  de l'appelant) = erreur explicite. Compatibilite toujours rapportee
  (`unknown != compatible`), jamais silenciee.

- Resolution Engine P5 (DEC-0069 ; HTTP canonique P7/DEC-0071) : `POST
  /resolutions` (body `AgentResolutionRequest` : `stable_key`,
  `project_id` optionnel, `session_overrides` optionnels ; reponse
  `ResolvedAgentDefinition` complete, jamais simplifiee) delegue a
  `resolve_full` (acquisition : racine P2, visibilite/liveness P4) + coeur
  pur `resolve_agent` (`studio_contracts`, sans SQL/HTTP/LLM) et produit
  `ResolvedAgentDefinition` (versions exactes, provenance structuree,
  runtime gagnant + niveau, verdict). `session_overrides` : contexte
  ephemere de requete (valide comme un choix stocke, gagnant selon P4,
  trace en provenance, jamais persiste — DB inchangee). Doublon
  volontairement absent : `resolve_definition` P2 n'a pas de route
  dediee, la resolution P5 est l'unique surface canonique. Precedence partagee avec P4
  (`select_runtime`, ordre et semantique inchanges). Incompatible
  explicite = `422 runtime_incompatible` (niveau/cle/`unsatisfied`,
  sans fallback vers un niveau inferieur) ; dependance
  absente/invisible = `404 definition_not_found` ; entree incoherente
  = `422 invalid_resolution_input`. Sans choix : `runtime = null`
  valide. Harness-neutral et provider-neutral ; frontiere P6 (aucun
  catalogue/discovery) et P10 (aucun adaptateur) hors scope.
- Plan de bootstrap agrege (AIB-B, DEC-0144 ; AI Bootstrap P2) : `POST /bootstrap-plan` (body `BootstrapPlanRequest` : `project_id`, `agent_keys` optionnel — vide = tous les agents actifs visibles du projet, max 50 ; reponse `BootstrapPlan`) compose `resolve_full` par agent (composes_agent inclus) sans aucune decision de resolution propre : artefacts (agents, profils de modele, skills, regles) dedoublonnes par `(resource_id, version)`, version exacte, provenance ou `paths` (regles), `segment` `common`/`project` (derive du scope), `required_by` et `content_hash` (SHA-256 du JSON canonique), plus `plan_hash`. Deterministe (tri stable, aucun horodatage), agnostique du harness, aucun chemin ni secret. `agent_keys` : 50 cles max, 1..200 caracteres chacune (sinon `422` de validation). Un agent en echec fait echouer tout le plan avec l'erreur de `POST /resolutions` (`404 definition_not_found`, `422 runtime_incompatible`) ; projet inaccessible = `403` ; `422 invalid_resolution_input` (`too_many_agents`) au-dela de 50 agents decouverts. Lecture pure, pas d'`Idempotency-Key`, HTTP seul (pas d'outil MCP). Les workflows references ne sont pas expanses (P11).

- Runtime Registry P6 (DEC-0070 ; HTTP canonique P7/DEC-0071) : `POST
  /runtimes` (body `RuntimeRegistrationCreate`, `Idempotency-Key`
  supporte), `GET /runtimes` (`status`, `include_revoked`), `GET
  /runtimes/{id}` (`404` masque cross-user, revoque lisible), `PATCH
  /runtimes/{id}` (body `RuntimeRegistrationUpdateRequest` : patch +
  `expected_version`, `409 version_conflict` + version serveur,
  `Idempotency-Key` supporte — garde en body comme
  `LibraryActivate`/`LibraryDeprecate`, pas de header `If-Match-Version`
  sur ces routes), `POST /runtimes/{id}/revoke` (logique,
  idempotent, sans delete). Reponse `RuntimeRegistration` expose
  desormais `version` (additif P7, miroir `VersionMixin`, requis pour
  l'`expected_version`). Generique — aucune route provider-specific.
  Runtimes declares (owner toujours l'appelant, machine attachee possedee
  par l'appelant, `machine_id` null = distant/cloud, meme abstraction).
  Identite stable UUID (aucune unicite sur `provider_ref`/`model_ref`,
  chaines ouvertes, aucun catalogue vendor) ; capabilities declarees
  (`declared`, `unknown != compatible`) ; metadata non secrets (cles
  secretes rejetees) ; revocation logique (revoque = non-live, niveau
  traverse, jamais re-cible silencieusement). Bindings P4 : `target`
  accepte `runtime_id` exclusif (canonique Registry, `404
  runtime_not_found`, `403` cross-user) ou forme inline P4 inchangee
  (migration no-op) ; `harness_ref` additif separe du provider.
  Erreurs `422 runtime_id_must_be_exclusive` (sous
  `invalid_runtime_binding`), `422 invalid_runtime`.

### Review Queue (sous-etape 8.4, additif, DEC-0049)
- GET /review-queue — vue agregee, lecture seule, de tout ce qui attend une
  action humaine : `AIWorkLog` en `review_requested` (resoudre via
  `PATCH /ai-work/{id}`), `Decision` en `proposed` (actionable depuis
  DEC-0098 : `POST /decisions/{id}/accept` ou `.../supersede`, role admin),
  et evenements `resource.conflict` recents (best-effort, borne dans le
  temps : aucun etat de conflit persiste n'existe). Query params : `project_id` (UUID,
  optionnel), `conflict_window_hours` (defaut 24, max 168). Reponse
   `ReviewQueue{items: [...], generated_at}`, chaque item discrimine par
   `kind` (`ai_work_review`/`decision_proposal`/`resource_conflict`, plus
   `build_failure`/`pr_ready` depuis l'etape 9.1/DEC-0059 — voir section
   GitHub/Builds/Producer ci-dessous —, plus `roadmap_proposal` depuis
   Roadmaps P8 : une roadmap `proposed` (`scope=roadmap`) ou une revision
   `pending` sur une roadmap `active` (`scope=revision`) ; la file reste une
   vue, les transitions vivent sur les routes Roadmap), triee
   par `requested_at` decroissant. Sert aussi de surface "notifications"
   (DEC-0051, sous-etape 8.5) — il n'existe pas d'endpoint notifications
   separe. Toute machine authentifiee peut lire. Les clients doivent
   tolerer un `kind` inconnu.

### Timeline (sous-etape 8.5, additif, DEC-0051)
- GET /timeline — activite d'un projet groupee par jour calendaire UTC
  (jour le plus recent d'abord, evenements croissants dans le jour),
  **non filtree** : c'est l'historique, pas un signal actionnable (voir
  `GET /review-queue` pour ça — les "notifications" au sens de
  `HUMAN/02_FONCTIONNALITES_FINALES.md` sont `GET /review-queue`, il
  n'existe pas d'endpoint notifications separe). Query params : `project_id`
  (UUID, requis), `since` (ISO-8601, optionnel), `limit` (defaut 200, max
  500 ; `0` conserve une page vide), `until` (ISO-8601, borne superieure exclusive, optionnel),
  `offset` (entier >= 0, defaut 0). La pagination porte sur les evenements
  ordonnes par `server_timestamp` decroissant puis `seq` decroissant avant
  regroupement ; le tri historique dans chaque jour reste croissant.
  Reponse `Timeline{project_id, days: [{date, events: [EventEnvelope]}]}`.
  Herite directement l'honnetete "not claimed exhaustive" de `GET /events`
  (meme requete sous-jacente) : plusieurs types d'evenements n'ont aucune
  emission serveur a ce jour (question ouverte n°9,
  `docs/ROADMAP_STEP8_BREAKDOWN.md`). Toute machine authentifiee peut lire.
- GET /timeline/dates — index exhaustif des dates UTC des evenements et
  des debuts/fins de sessions enregistrees du projet, sans limite de lot
  recent. `project_id` (UUID, requis), reponse tableau de dates ISO-8601
  distinctes, decroissantes. Les deux routes exigent l'acces au projet
  (`403 forbidden` sinon). Ajout compatible du 20/10/2026 (retour 11).

### Mission Control (read model, additif, DEC-0196/DEC-0201)
Revision de verdict v2 (2026-10-14, DEC-0213) : un lancement `cancelled`
avec session liee non terminee (`active`, `idle`, `expired`) passe de
`cancelled` a `needs_attention`, avec nouvelle raison
`launch_cancelled_session_open` puis `launch_cancelled`. Sans session ou
avec session terminee, le verdict reste `cancelled`. Le statut du lancement,
la session, la tache et les claims ne sont pas modifies par cette projection.
La demande d'annulation n'est jamais une preuve de handoff.
- GET /api/v1/projects/{project_id}/mission — projection de lecture
  bornee des executions d'un projet, calculee a la lecture (aucun etat
  persiste) : un `MissionRun` par `TaskLaunch`, plus un par
  `WorkSession` manuelle (`source: session`). Sources existantes
  uniquement : lancements, sessions, `AIWorkLog`, claims actifs
  (expirees exclues), machines et decisions proposees. Query params :
  `window_hours` (defaut 168, max 720), `limit` (defaut 20, max 50),
  `cursor` (opaque, optionnel). Reponse `ProjectMission{project_id,
  generated_at, window_hours, runs, counts, next_cursor, truncated}` :
  `runs` = page courante (`MissionRun` : verdict, raisons, etat du
  protocole, ecarts de donnees), `counts` = comptes par verdict sur
  toute la fenetre (pas seulement la page), `next_cursor` null en fin
  de liste. Le serveur applique seul la table de verite
  (`packages/studio-contracts/.../mission.py`, detail :
  `docs/mission-control/read-model.md`) et renvoie le verdict ; les
  clients affichent le verdict et ne le re-derivent jamais. `exit_code
  == 0` seul ne donne jamais `done` : `done` exige une session terminee
  avec entree de handoff (`handed_off`, DEC-0201). Donnees incompletes
  explicites (`data_gaps` : `machine_unknown`/`session_not_found`/
  `task_not_found`), jamais comblees. Sans Bearer : `401` ; projet
  inaccessible ou inexistant : `403` (pas d'oracle d'existence,
  DEC-0103) ; `cursor` invalide : `422` (`invalid_cursor`). Les clients
  doivent tolerer un `verdict`, une `reason`, un `protocol_state` ou un
  `data_gaps` inconnus (vocabulaires additifs uniquement).

### Roadmaps (Roadmaps P1, additif, DEC-0084/DEC-0085 ; implemente P2/P3, DEC-0086)
Contrat fige par P1 (`packages/studio-contracts/.../roadmaps.py`) ; routes
**implementees** par P2/P3 (canoniques, memes services que le MCP, DEC-0046).
- `GET /projects/{project_id}/roadmaps` (`?status=`, `?limit=` 1..100 defaut 50,
  `?offset=`) -> `list[RoadmapSummary]`
- `POST /roadmaps` (`RoadmapCreate`, `Idempotency-Key`) -> `Roadmap` `draft` vide
- `POST /roadmaps/import` (`RoadmapImport`, `Idempotency-Key`) -> `Roadmap`
  `draft` (ou `proposed` si `submit`), jamais de Task creee
- `GET /roadmaps/{id}` -> `Roadmap` ; `PATCH /roadmaps/{id}` (`RoadmapUpdate`,
  `If-Match-Version`)
- `PUT /roadmaps/{id}/assignee` (`RoadmapAssign` : `assignee_user_id` nullable,
  `expected_version`) -> `Roadmap` (additif, T5) : attribution facultative d'un plan
  (`null` la retire), `admin`/`developer`, jamais `agent`. Meme valeur = succes sans
  ecriture ; version perimee `409 version_conflict` ; `completed`/`archived`
  `409 invalid_state` ; utilisateur inconnu ou sans acces au projet `404`.
  `RoadmapSummary.assignee_user_id` expose la valeur. N'ouvre ni ne ferme aucun droit
- `POST /roadmaps/{id}/transitions` (`TransitionRequest`) -> `Roadmap` ; table
  fermee `ROADMAP_TRANSITIONS`, autorite `transition_requires_provision`
  (`draft->proposed` et `draft->archived` : writer ; le reste `admin`/`developer`) ;
  `comment` obligatoire pour `request_changes`, `reject` et `reopen`
  (`TRANSITIONS_REQUIRING_COMMENT`, valide par le contrat) ; `approve` d'une
  roadmap `proposed` = premiere validation, distinct de `ProposalReview`
  (revision proposee sur une roadmap approuvee) — les deux emettent
  `roadmap.approved|changes_requested|rejected`, `payload.scope` =
  `roadmap|revision`. `approve` et `activate` (et l'approbation d'une revision
  via `ProposalReview`) hydratent les Tasks prevues dans la meme transaction
  (`hydrate=true` par defaut sur `TransitionRequest` et `ProposalReview` ;
  `hydrate=false` = ancien flux en deux temps). Un echec de creation annule la
  validation. Reject, replace et archive ne creent rien. `Step.tasks` expose
  `PlannedTask` : `task_id` nul tant que la Task n'existe pas
- Ecritures permises par statut (`ALLOWED_WRITES`, sinon `409 invalid_state`) :
  `draft` = contenu, avancement, liens ; `active` = idem + hydratation +
  proposition de revision ; `proposed` (gele pour relecture),
  `completed`, `archived` = lecture seule (`request_changes` / `reopen`
  d'abord). Sur `active`, une ecriture de contenu `is_agent_write` (role
  `agent`, `agent_id` declare ou `origin=ai_proposal` ; `origin=manual`
  ne declasse jamais) est refusee `409 invalid_state` et doit passer par
  `POST .../proposals` (elle devient une revision `pending`, jamais appliquee
  directement) ;
  l'avancement (`StepProgressUpdate` : override, notes, `criteria_checked`)
  reste direct
- `PATCH` : champ omis ou `null` = inchange ; chaine vide efface un texte optionnel ; `{}` efface
  `metadata`
- `GET /roadmaps/{id}/export` (`?format=json|pdf`) -> `RoadmapDocument`
  (`studio.roadmap/v1`) ; `format=pdf` repond `501 not_implemented` (le PDF reste
  une preoccupation cliente : impression navigateur, jamais une source de verite)
- Phases/etapes : `POST /roadmaps/{id}/phases`, `PATCH .../phases/{key}`,
  `DELETE .../phases/{phase_key}` (brouillon, sans liens), `POST .../phases/reorder`,
  `POST .../phases/{phase_key}/steps`, `PATCH .../steps/{key}` (contenu),
  `DELETE .../steps/{step_key}` (brouillon, sans liens),
  `PATCH .../steps/{key}/progress` (avancement borne),
  `POST .../phases/{phase_key}/steps/reorder`
  (`Reorder` : permutation complete des cles, atomique)
- Dependances : `POST .../dependencies` et `POST .../dependencies/remove`
  (`DependencyChange`) ; cycle -> `409 dependency_cycle` + `path`
- Liens Task : `POST .../steps/{key}/links` (`LinkTask`),
  `DELETE .../steps/{key}/links/{task_id}` ; meme projet sinon
  `422 task_project_mismatch` ; aucun `task.roadmap_id`
- Propositions (**implementees, P8** ; contrats P1 figes) : `POST .../proposals`
  accepte aussi un `draft` : `base_revision_no` doit correspondre a sa
  `revision_no` courante (sinon `409 version_conflict`, `server_revision_no`).
  Le document est reconcilie par cle sur le meme ID, liens conserves ; retirer
  une etape liee reste refuse (`409 step_has_links`). `submit` optionnel (defaut
  `true`) soumet le brouillon ; `false` conserve un snapshot draft. La revision
  augmente dans les deux cas. Sur `proposed`, `409 invalid_state` indique la
  transition `request_changes` par un reviewer habilite ; commentaires et
  anciennes revisions restent conserves. Extension additive, aucune permission
  d'approbation accordee aux agents. Pour une roadmap active, comportement inchange :
  (`ProposalCreate`, `Idempotency-Key`, `201`, roadmap `active` requise) enregistre
  une revision `proposal` `pending` (`base_revision_no` = revision lue) **sans
  modifier la roadmap** ; une proposition `pending` precedente devient `superseded` ;
  `GET .../revisions` (filtres `kind`/`status`, `RoadmapRevisionSummary` sans contenu),
  `GET .../revisions/{revision_no}` (`RoadmapRevision` complet),
  `GET .../proposals/{revision_no}/diff` (`RoadmapDiff`, calcule a la lecture
  par cle), `POST .../proposals/{revision_no}/review` (`ProposalReview`,
  `admin`/`developer`, la roadmap doit toujours etre `active`) ; `approve` applique
  la proposition atomiquement en appariant les etapes par `key` (ids, liens et
  dependances des etapes conservees preserves) et repond la `Roadmap` resultante ;
  `request_changes`/`reject` exigent un commentaire et ne touchent pas la roadmap ;
  la route de review n'accepte pas `Idempotency-Key` : un rejeu apres decision
  repond `409 invalid_state` (la proposition n'est plus `pending`) ;
  base perimee (`base_revision_no` != `approved_revision_no`) -> `409
  base_revision_stale` + `server_revision_no`. Les numeros de revision sont uniques
  par roadmap, toutes sortes confondues (`snapshot`/`proposal`/`review`) : un
  `revision_no` ne designe jamais deux lignes.
- Frontiere de review et provenance (P10, DEC-0090) : la frontiere de securite est le
  **role** (`admin`/`developer` relisent ; `agent`/`readonly` jamais). Il n'existe **pas**
  de regle de separation proposant/relecteur : `origin`/`agent_id` sont declares, garde-fou
  de workflow et non frontiere de securite (DEC-0085) — un jeton `developer` peut relire
  une proposition deposee sous une identite d'agent de sa propre machine ; la tracabilite
  reste entiere. Une proposition approuvee conserve la provenance de son auteur (`origin`,
  `actor_type`, `actor_id`, `agent_id`, `machine_id`, `at`, `base_revision_no`, `summary`)
  et gagne `reviewed_by_user_id`, `reviewed_at`, `review_comment` ; son `status`
  (`approved|changes_requested|rejected`) est l'action de review ; la revision
  resultante est la proposition elle-meme (`revision_no` = `approved_revision_no`).
  Une etape *creee* par l'approbation garde la provenance de la proposition ; une etape
  *modifiee* garde son createur (l'edition est attribuee par la revision).
- Hydratation : `POST .../hydration/preview` (aucune ecriture, tout statut non
  archive) et `POST .../hydration/apply` (`HydrationRequest`,
  `Idempotency-Key`, `HydrationApplyRequest` : `expected_version` requis, roadmap `active`)
  -> `HydrationResult` (`create`/`reuse`/`skip` ; preview d'une roadmap non active :
  `applicable=false` + `not_applicable_reason`) ; rejeu avec une autre cle retrouve les liens
  via `hydration_key`, jamais de doublon ; une Task existante n'est jamais modifiee ni
  supprimee, un item de plan retire laisse son lien en place. Additif : la Task creee
  reprend le cadre de son item ; `objective` et `acceptance_criteria`
  absents viennent de l'etape, dont le `context` est ajoute a la description
- Lecture : toute machine authentifiee ayant acces au projet (y compris
  `readonly` ; membership ou `admin`, DEC-0103) ; ecriture : `readonly` -> `403 forbidden`.
- Erreurs (`{"detail": {"error_code": ...}}`, vocabulaire ferme
  `RoadmapErrorCode`) : `404 not_found|reference_not_found` ; `409
  version_conflict|base_revision_stale|active_roadmap_exists (deprecie, jamais
  renvoye, retire a la version suivante : plusieurs roadmaps `active` sont admises,
  DEC-0453)|invalid_state|
  dependency_cycle|step_has_links|duplicate_key|
  idempotency_key_payload_mismatch|actor_not_owned` ; `422
  invalid_roadmap` (document soumis ; `reason` : `duplicate_phase_key`, `duplicate_step_key`,
  `duplicate_hydration_key`, `unknown_dependency`, `self_dependency`,
  `duplicate_dependency`, `dependency_cycle`, `limit_exceeded`,
  `invalid_reorder`)`|task_project_mismatch|limit_exceeded`. Une erreur de
  forme (schema) reste le `422` natif du framework. `dependency_cycle` apparait deux fois
  volontairement : `422 invalid_roadmap` + `reason` pour un document soumis, `409` +
  `path` pour l'edition d'un graphe persiste ; de meme `limit_exceeded` = `reason` (totaux
  du document) ou code `422` (bornes par requete, ex. `MAX_LINKS_PER_STEP`).
- `RoadmapDocument` : `extra=forbid`, `format=studio.roadmap/v1` ; un champ additif
  est optionnel et livre avec `studio_contracts` (un lecteur plus ancien refuse
  explicitement plutot que tronquer) ; `exported_at`/`revision_no` = estampilles
  informatives ignorees a l'import.
- Bornes (constantes `MAX_*`) : titre 200, objectif 2000, contexte 4000,
  instructions 8000, notes 4000, 20 criteres de 500, 30 phases, 50 etapes par
  phase, 300 etapes, 20 dependances et 20 taches prevues par etape, 500 taches
  prevues au total, metadonnees plates (20 cles, scalaires JSON, chaines 500).

### Roadmap admission dry-run (Mission Control P05, additif, lecture seule)
Contrat fige (`AdmissionDryRun` +
`AdmissionSnapshot`/`compose_dry_run` dans
`packages/studio-contracts/.../admission.py` et
`services/api/.../services/admission_rules.py`).
- `GET /roadmaps/{roadmap_id}/admission/dry-run` (`?harness_id=`, optionnel) ->
  `AdmissionDryRun` : lecture pure, aucune ecriture, aucun `TaskLaunch` cree.
  Liste les Tasks liees lancables (`launchable`, avec leurs `machine_ids`
  eligibles) et les autres (`excluded`, avec la liste fermee `reasons`),
  `steps_without_tasks` (etape sans Task liee), `machines` (eliguibilite par
  projet), `plan_digest` (stable : meme etat serveur = meme digest, seul
  `evaluated_at` bouge).
- `reasons` : `roadmap_not_active`, `dependency_pending`, `task_data_missing`,
  `task_completed`, `task_blocked`, `task_abandoned`, `task_incomplete` (avec
  `missing_fields`), `review_pending`, `launch_active`,
  `task_claimed_elsewhere`, `claims_held_elsewhere`, `no_eligible_machine`.
- Lecture ouverte a toute machine authentifiee ayant acces au projet (y compris
  `readonly`, DEC-0103) ; `404 not_found` (roadmap inconnue), `403 forbidden`
  (projet inaccessible). Le `harness_id` filtre les machines comme
  `GET /tasks/{id}/eligible-machines`.
- `POST /roadmaps/{roadmap_id}/admission` (`AdmissionBatchRequest`,
  `Idempotency-Key`) -> `201 AdmissionBatchResult` : admet tout le lot ou rien.
  Sous verrou transactionnel (roadmap puis Tasks triees), le serveur recalcule le
  dry-run ; `plan_digest` different -> `409 admission_plan_changed` avec le
  `plan` frais. Sinon chaque item doit etre `launchable` sur une machine de ses
  `machine_ids`, sans doublon, et passer l'admission budget ; tout refus ->
  `409 admission_refused` avec `refusals` (`duplicate_item`, `not_launchable`
  + `exclusion_reasons`, vide pour une Task hors roadmap, + `missing_fields` si
  `task_incomplete`, `machine_not_eligible`,
  `budget_refused` + `budget`).
  `TaskLaunch`, reservations budget et evenements `task_launch.requested` sont
  ecrits dans une seule transaction : un crash avant commit ne laisse rien, un
  rejeu avec la meme cle rend le resultat original, un second onglet ou un
  second utilisateur recoit `admission_plan_changed` (Tasks devenues
  `launch_active`). Ecriture : roles writer ayant le droit de lancer sur chaque
  machine visee. Aucune migration.

### Project initialization (Roadmaps P5, additif, DEC-0087) — contrat fige, routes implementees
Contrat `studio.initialization/v1` (`ProjectInitializationPlan` +
`ProjectInitializationRequest` dans `packages/studio-contracts/.../initialization.py`).
Plan neutre : `project` (slug, name, description), `roadmap` **optionnelle**
(`RoadmapDocument`), `tasks` (clefs locales, `roadmap_step_key` optionnel),
`resources` (refs Library `kind`/`stable_key`/`scope`/`version`, `required`),
`bindings` (niveau runtime persistant + cible Library + `RuntimeTarget`, jamais
`session`). Aucun champ fournisseur/modele/harness ; `extra=forbid` ; roadmap
absente = etat valide. Le serveur ne decide rien : il valide et applique.
- Routes HTTP canoniques **implementees** (convergence P3/P5, meme service que
  le MCP, DEC-0046) : `POST /projects/initialization/preview`
  (`ProjectInitializationPlan`) -> `InitializationPreview` (aucune ecriture) ;
  `POST /projects/initialization/apply` (`ProjectInitializationRequest`,
  `Idempotency-Key`) -> `InitializationResult` (provenance derivee du
  `Principal`, `origin` agent si role `agent` ou `agent_id` declare).
- Resultat : `actions` (`section`, `key`, `create|reuse|skip`, `reason`) +
  `summary` (`created/reused/skipped`) + `problems` + provenance derivee du
  `Principal`.
- Erreurs : `422 invalid_initialization` avec `problems` (liste structuree,
  `blocking=true`) — tout probleme bloquant refuse l'apply avant ecriture ;
  ressources optionnelles absentes -> `problems` non bloquants + `skip`.
  `409 actor_not_owned` (`agent_id` declare non rattache a la machine).
  Slug deja pris par un autre projet (meme invisible de l'appelant) ->
  `409 {"detail": {"error_code": "conflict", "message", "slug"}}` via le point
  commun `create_project` (oracle accepte, slugs non secrets, DEC-0105).
- `project.repository` (additif, optionnel, 512 car. max) : remote enregistre avec le projet
  cree, comme `POST /projects` (`ensure_remote_available` avant ecriture puis `link_repository`).
  `preview` et `apply` creant le projet : `422 invalid_repository_url` ou
  `409 {"detail": {"error_code": "repository_already_linked"}}`, aucun projet cree. Projet
  reutilise (slug existant) : champ ignore, aucun depot lie. Le manifeste
  `studio.bootstrap/v1` reutilise le modele : la cle `project.repository` n'y figure que si
  renseignee (remote `origin` lu par `studio-client bootstrap init`), `format` inchange.
  Un `studio-client` anterieur refuse un manifeste portant cette cle (`extra=forbid`, DEC-0181) :
  mettre les clients a jour avant de regenerer les manifestes de depots ayant un `origin`.
- Permissions : `ensure_can_write` ; creation du projet = `ensure_can_provision`
  (`admin`/`developer`). Idempotence : `Idempotency-Key` + reutilisation par
  slug/titre/clef.
- Ordre d'application du `mode=proposed` (P10) : la roadmap est creee `draft`, les Tasks
  sont liees a leurs etapes, puis la roadmap est soumise (`submit`) — une roadmap
  `proposed` est gelee et refuse tout *nouveau* lien. Un lien deja present reste un no-op
  meme sur une roadmap gelee : le rejeu d'un plan `proposed` n'echoue pas sur ses liens.
  Observable : la sequence d'evenements est `roadmap.created`, un `roadmap.updated` par lien
  cree, puis `roadmap.proposed` (dernier) ; `roadmap.version` = 1 + liens crees + 1 apres
  l'apply. Chaque service commit seul (finding UoW) : une panne entre les liens et la
  soumission laisse une roadmap `draft`, que le rejeu du meme plan soumet (no-op hors `draft`) ;
  la roadmap etant retrouvee par titre, un brouillon humain de meme titre est lui aussi
  soumis en `mode=proposed` (reversible par la relecture).
- Details, port `InitializationTarget` et convergence P3/P5 : DEC-0087
  (adaptateurs `preview/apply_hydration` et `link_task_by_step_key` exposes par
  `services.roadmaps`, `update_step_progress` avec `expected_version`,
  variante F1 `add_task` utilisee par l'initialisation, verdict reel
  `BINDING_INCOMPATIBLE` via `resolve_runtime`).

### Heartbeats
- POST /heartbeats

### AI integration status (AIB P6, additif, lecture seule)
- GET /projects/{project_id}/ai-integration -> `AiIntegrationStatus` (`studio_contracts.ai_integration`).
  `desired` = resume du plan de bootstrap (P2 : `plan_hash`, `agent_keys`, compte d'artefacts par
  kind) ou `desired_error` (code public) si le plan est impossible a construire. `machines` = les
  machines de l'appelant (toutes pour `admin`) avec le dernier rapport de capacites (R1) :
  `freshness` (`fresh` | `stale` | `never_reported`), `reported_at`, `project_registered`,
  `harnesses` (revendications `detected`/`configured` de la machine). `bootstrap?` (`checked_at`, comptes par etat, `in_sync`) = dernier `bootstrap check` local du poste pour ce projet, absent tant qu'il n'a rien rapporte ; `in_sync` = tous les fichiers observes a jour, y compris quand `freshness` vaut `stale` (a lire avec `freshness`). Aucune ecriture n'est
  affirmee par le serveur (les champs sans valeur sont absents de la reponse, pas `null`) ; un poste sans rapport ou perime est signale comme tel. Acces projet
  identique aux autres routes (`403` unique, pas d'oracle d'existence).

### Task launches (AIB R2, additif, contrat fige — implemente)
Ressource `TaskLaunch` (`studio_contracts.task_launch`) : demande typee de demarrer une tache sur
une machine cible. Donnees seules, jamais une commande : ids et cles stables uniquement
(`task_id`, `machine_id`, `harness_id`, `agent_stable_key?`, `profile_key?`, `expires_in_seconds`) ; champs
inconnus refuses, donc ni ligne de commande, argument, chemin, ni variable d'environnement
representables. `reason_code` = vocabulaire ferme, jamais du texte libre.
- POST /projects/{project_id}/task-launches (`Idempotency-Key`, `TaskLaunchCreate`) -> `TaskLaunch`
  `requested`. Rejoue = meme lancement ; corps different = `409 idempotency_key_payload_mismatch`.
  Autorisation (AIB-J) : proprietaire de la machine cible ou droit explicite accorde par lui,
  sinon `403` unique. Tache, projet et machine doivent correspondre ; machine sans opt-in ou
  rapport perime (R1) = `409` explicite.
- Tache incomplete (DEC-0532 proposee ; champ additif, comportement de lancement durci) : creation et relance refusees, rien stocke,
  `409 {"detail": {"error_code": "task_incomplete", "missing_fields": ["objective",
  "acceptance_criteria"]}}` (seulement les champs vides). Meme regle pour le lot d'admission
  (`not_launchable`) et l'apercu de rejeu (`target_not_admissible`, `subject: "task_incomplete"`).
  Relance avec `replay` : l'apercu est recalcule avant la creation, donc une tache incomplete rend
  `409 replay_refused` (`codes` contient `target_not_admissible`) et non `task_incomplete` ; un apercu
  confirme alors que la tache a change depuis (completee entre-temps, par exemple) rend
  `409 replay_preview_stale`.
  La tache est jugee a l'admission : un lancement deja accepte (`requested`) est toujours remis
  a la machine, meme si la tache est videe ensuite ; un rejeu de la meme cle rend l'original.
- Pack metier (additif, DEC-0241 proposee) :
  `POST /resolutions/work-profile-pack` valide et previsualise un document
  `studio.work-profile-pack/v1`, compose du `WorkProfile` existant, d'une
  `base` studio et de `adaptations` (0..16 pins UUID/version d'agent_definition,
  UUID uniques). La derniere adaptation, ou la base seule, est la racine du
  profil. Pas de texte de definition, de commande ni de secret dans le format.
  Le corps porte aussi `machine_policy` (non autoritaire) et `project_id?`.
  Les references sont controlees en visibilite avant la resolution commune ;
  ressource inconnue/invisible/mauvais type ou cle = `404 pin_not_found`,
  version absente = `404 pin_version_not_found`, base non studio =
  `422 pack_base_must_be_studio`, format inconnu = validation 422.
  La composition effective doit correspondre exactement aux references
  declarees ; sinon `accepted=false` avec `composition_mismatch`.
  Plus de 17 agents effectifs = `composition_too_large`, apercu borne.
  La reponse porte `mutates=false`, `authoritative=false`, le `ProfilePreview`
  existant et les references observees. Aucune publication, activation,
  projection ou configuration locale n'est changee. Les permissions restent
  intersectees avec la politique machine ; l'apercu n'autorise aucun lancement.
  MCP : `studio_preview_work_profile_pack` (erreurs structurees, entree 128 KiB).
  CLI : `library profile-preview fichier.json [--policy politique.json]`,
  `--validate-only` valide hors ligne sans lire les credentials ni contacter
  le serveur (cela ne verifie pas l'existence des references).
  Desktop/dashboard : Bibliotheque, Verifier un pack metier ; fichiers limites
  a 128 KiB, politique restrictive par defaut. Aucun pack metier n'est fourni
  par ce changement de format.
- Profil de travail sur un lancement (P04, DEC-0198, additif) : `profile_key?` nomme un profil de
  reference (`REFERENCE_PROFILES` de `studio_contracts.profiles`, ex. `coding`,
  `architecture-read-only`) ; le serveur materialise ce profil pour l'agent demande et l'epingle
  dans `TaskLaunch.profile` (`LaunchProfilePin` : `stable_key`, `contract_version`, `digest`
  `sha256:`), calcule par `pin_profile(reference_work_profile(profile_key, agent_stable_key),
  profile_elements(<ResolvedAgentDefinition>))` — l'agent passe par le resolver serveur
  commun (P5, visibilite/versionnage/precedence runtime inclus), donc le digest que la machine
  recalcule est celui-la. Trois refus, tous sur le corps de l'appelant :
  `profile_key` sans `agent_stable_key` =
  `422 {"detail": {"error_code": "profile_requires_agent"}}` ; cle hors `REFERENCE_PROFILES` =
  `422 {"detail": {"error_code": "unknown_profile", "profile_key": ...}}` ; machine dont le
  dernier rapport de capacites n'a pas `launch_profiles: true` =
  `409 {"detail": {"error_code": "profile_unsupported_by_machine"}}` (un `false` ou un rapport
  sans le champ valent refus : une machine qui ne dit pas qu'elle sait appliquer un profil ne
  peut pas en recevoir un). `profile` est absent de la reponse — et de `TaskLaunchPull` — d'un
  lancement sans profil : un daemon N-1 lit alors exactement le meme JSON qu'avant.
  Le retry herite `profile_key` de la tentative qu'il remplace et recalcule son pin depuis la
  Library du moment : une version d'element qui bouge change le `digest` au lieu de faire
  tourner le profil d'une tentative fermee. La machine revalide le pin au demarrage et refuse
  le run (`profile_version_changed`) plutot que d'executer un profil que personne n'a vu.
  Contrat profil v2 : le digest inclut aussi les UUID des ressources resolues (agent,
  rules, skills, model profile). Deux scopes partageant cle/version/origine ne peuvent
  plus produire le meme pin. `ProfileElement.resource_id` expose cette identite ; un
  element v2 sans UUID est refuse. Le daemon v2 relit les pins v1 en recalculant
  exactement leur ancien digest ; il utilise la version du pin, jamais sa version
  par defaut. Un daemon v1 refuse un profil v2 avec `profile_version_changed` : mise
  a jour du daemon requise pour les nouveaux lancements profiles, sans effet sur
  les lancements sans profil. Aucun pin v1 existant n'est reecrit.
- GET /task-launches/{id} ; GET /projects/{project_id}/task-launches (page) — lecture.
- POST /task-launches/{id}/cancel (`TaskLaunchCancel`) — demandeur seul, lancement non terminal.
- GET /machines/{machine_id}/task-launches/pending -> `TaskLaunchPull` — tirage par le daemon de
  la machine cible seule ; lancements non terminaux, plus anciens d'abord, au plus 20 ; sans effet
  de bord.
- POST /task-launches/{id}/report (`TaskLaunchMachineReport`) — machine cible seule ;
  `expected_version` obligatoire (`409` + version serveur si perime) ; `session_id` lie la session.
- POST /task-launches/{id}/snapshot (`ExecutionSnapshotPayload`) -> `ExecutionSnapshot`, `201`
  (P04-snapshot-capture, DEC-0199, additif) — machine cible seule (regles du report), envoye par
  l'outbox. `Idempotency-Key` : N/A, idempotent par contenu : meme payload = meme snapshot ;
  contenu different pour le meme lancement = `409 execution_snapshot_immutable`. Payload
  refuse (secret, chemin absolu, nom de champ secret, ou non conforme au schema) =
  `422 {"detail": {"error_code": "execution_snapshot_refused", "details": [{"path", "pattern"}]}}`
  (meme principe que `secret_detected`) : jamais la valeur refusee, rien stocke. GET /task-launches/{id}/snapshot -> `ExecutionSnapshot` (portee projet
  en lecture), `404` si aucun. Voir `docs/mission-control/snapshot-contract.md`.
- GET /task-launches/{id}/replay-preview -> `TaskLaunchReplayPreview` (P04-replay-option, DEC-0214,
  additif) — lecture seule, rien cree : compare le snapshot du lancement a ce qu'un retry utiliserait
  aujourd'hui (harness, ressources Library par `(role, stable_key)`, runtime ; `change` ∈
  `unchanged|changed|added|removed|unavailable`). `verdict` ∈ `ready|limited|refused` derive de
  `limitations` (vocabulaire ferme `ReplayLimitationCode`, `severity` `refusal|limitation`).
  `preview_digest` (`sha256:`) couvre tout sauf `generated_at`. Le retry (`TaskLaunchRetry`) accepte
  `replay: {snapshot_content_hash, preview_digest}` optionnel : apercu recalcule, refus =
  `409 {"error_code": "replay_refused", "codes": [...]}`, apercu different =
  `409 {"error_code": "replay_preview_stale", "preview_digest"}`, rien cree ; lancement deja
  relance : meme apercu confirme = tentative existante, sinon `409 replay_refused`
  `codes: ["already_retried"]` ; sinon la nouvelle tentative porte `replay_basis` (`TaskLaunchReplayBasis`, additif sur la vue, `null` hors rejeu).
  Le snapshot source n'est jamais reecrit ; branche et profil ne sont pas re-epingles.
- POST /task-launches/{id}/credential -> `TaskLaunchCredential` (`token`, `expires_at`), `201`
  (AIB P9, additif) — machine cible seule, authentifiee par son token durable (jamais par un
  credential ephemere) ; lancement `accepted|preparing|running` et non expire, sinon
  `409 launch_not_active`. Le token est rendu une seule fois ; une nouvelle demande revoque le
  precedent. Sans `Idempotency-Key` : volontairement non rejouable (un rejeu emettrait un
  second token). Avec un credential ephemere, toute route hors allowlist repond
  `403 {"detail": {"error_code": "launch_credential_scope"}}`. Voir
  `04_AUTH_SYNC_CONTRACT.md` (credential ephemere de lancement).
Cycle : `requested -> accepted -> preparing -> running -> succeeded|failed`, plus
`requested -> rejected` (machine), `cancelled` (demandeur) et `expired` (serveur seul, jamais
rapporte par la machine). Etats terminaux sans sortie ; toute paire non listee dans
`ALLOWED_TRANSITIONS` = `409 invalid_launch_transition`, mauvais acteur = `403`. Seule la machine
cible rapporte l'execution ; `output_excerpt` borne (4000 car.) et expurge par la machine.
Confinement local OpenCode : la configuration privee du lancement impose
`permission.external_directory=deny`, y compris sous `run --auto` ; les outils
soumis a cette permission refusent les dossiers externes, sauf la zone de
sortie d'outils explicitement autorisee par OpenCode. Cela ne
constitue pas une sandbox OS : les commandes shell, plugins et serveurs MCP
s'executent avec les droits du compte local et peuvent lire ailleurs ; la
decouverte interne des skills n'est pas couverte par cette permission. Le
mode `workspace_write` ne garantit donc pas une isolation des lectures shell.
Les variables systeme Windows sont conservees sans distinction de casse
(`SYSTEMDRIVE` inclus). Le dossier litteral `%SystemDrive%` observe en demo
n'est pas reproduit par les probes isolees avec ou sans cette variable ;
sa cause reste non confirmee.
Expiration serveur (defaut `LAUNCH_DEFAULT_TTL_SECONDS` = 7200 s (2 h), max 86400 s,
choisi a la creation via `expires_in_seconds`) : `expired_unpulled` si jamais tire,
`expired_timeout` sinon. Prolongation par activite (tache 63a909ea) : un lancement
non terminal perime dont la session de travail liee est encore ouverte avec une
activite plus recente que `STUDIO_LAUNCH_ACTIVITY_GRACE_SECONDS` (defaut 900 s) est
prolonge de cette fenetre ; `expires_at` est reecrit sans changer `version` (ce
n'est pas un changement d'etat versionne) et sans evenement, et la prolongation est
bornee par `created_at + LAUNCH_MAX_TTL_SECONDS` : le max de 86400 s borne la duree
totale, pas seulement le TTL initial. Sur un appel qui tient deja la ligne sous
verrou (`report`, `cancel`), la prolongation n'est pas commise separement : leur
propre commit la persiste et `expected_version` reste valide. Arret propre a
l'expiration (tache 63a909ea) : quand le serveur expire un lancement
accepte/preparing/running, il ferme la session de travail liee (`session.ended`,
acteur `system`, `payload.reason = "launch_expired"`, `machine_id` = machine cible,
id d'evenement identique a celui d'une fin de session — d'ou jamais un doublon) et
libere les claims de la tache tenus par la machine cible (`resource.released`,
acteur `system`, `machine_id` = machine cible, id d'evenement deterministe par
claim) ; le tout commis atomiquement avec le `task_launch.expired`. Evenements
(additif) : `task_launch.requested|accepted|rejected|
cancelled|expired|finished`, charge utile = ids + statut + `reason_code`, aucun texte libre.

### GitHub, Builds & Producer (etape 9.1, additif, DEC-0059)
- POST /github/webhook — ingress webhook GitHub (`push`, `pull_request`,
  `workflow_run`). **Sans Bearer** : authentifie par `X-Hub-Signature-256`
  (HMAC-SHA256 du corps brut, temps constant, secret process-wide
  `STUDIO_GITHUB_WEBHOOK_SECRET`). Signature absente/invalide -> `401`
  (message generique, sans `error_code` — volontaire, pour ne rien
  apprendre a un sondeur) ; secret non configure ->
  `503 webhook_not_configured` ; corps > 1 Mio ->
  `413 webhook_body_too_large` ; headers `X-GitHub-Event` /
  `X-GitHub-Delivery` manquants -> `400 webhook_missing_headers` ; JSON
  invalide -> `400 webhook_invalid_json`. Evenement inconnu,
  depot non configure ou integration desactivee -> `202` (ignore,
  jamais `500`). Redelivraison du meme `X-GitHub-Delivery` : ni second
  evenement ni second build (upsert `(project_id, workflow_run_id)` +
  `event_id` deterministes).
- POST /projects/{id}/github-integration (roles `admin|developer`,
  `Idempotency-Key` supporte) — body `GitHubIntegrationCreate`
  (`project_id` == path, `repo_full_name`, `default_branch`/`enabled`
  optionnels) ; doublon -> `409 integration_exists`.
- GET /projects/{id}/github-integration — toute machine authentifiee.
- PATCH /projects/{id}/github-integration (roles `admin|developer`).
- GET /builds — `project_id` (optionnel), `status`
  (`queued|in_progress|succeeded|failed`, optionnel), `limit` (defaut 100,
  max 500). Toute machine authentifiee.
- GET /builds/{id} — toute machine authentifiee.
- POST /producer-jobs (ecriture, `Idempotency-Key` supporte) — body
  `ProducerJobRequest` (`project_id`, `kind`
  `priority_analysis|blocker_detection|parallelization|decomposition`,
  `task_id` requis pour `decomposition` sinon `422 task_required`).
  Synchrone et borne en v1 : la reponse est deja `completed`/`failed`.
  Le Producer ne mute jamais taches ni claims.
- GET /producer-jobs — `project_id` (optionnel), `limit`. Toute machine
  authentifiee.
- GET /producer-jobs/{id} — toute machine authentifiee.
- `POST /transfers` accepte `build_id` (UUID, optionnel, additif) : inconnu
  -> `404 build_not_found`, sinon l'artefact est relie a son build
  (quotas et autorisation Transfer inchanges).

### Events
- POST /events
- GET /events — sans filtre `project_id`, limite aux projets accessibles
  (DEC-0103) ; filtre sur un projet inaccessible ou inexistant : `403`.
  Filtre `task_id` (idem `GET /ai-work`) : tache d'un projet inaccessible
  → `403` (DEC-0103 §8) ; tache inexistante → liste vide.
- GET /events/stream (Server-Sent Events, DEC-0018)

### Transfers
- POST /transfers — quotas verifies avant creation (DEC-0019) : taille max
  par transfert depassee -> `413 {"detail": {"error_code": "transfer_too_large",
  "size_bytes", "max_size_bytes"}}` ; quota cumule du projet (ou du bucket
  non-scope si `project_id` absent) depasse -> `507 {"detail": {"error_code":
  "quota_exceeded", "project_id", "consumed_bytes", "requested_bytes",
  "quota_bytes"}}` (voir l'enveloppe reelle documentee plus haut). Verifie
  avant toute ecriture DB et tout presigning MinIO.
- GET /transfers — filtre silencieusement sur la visibilite de l'appelant
  (DEC-0036 : sender, recipient, diffusion `recipient_user_id=None`, ou
  admin) plutot que de lister tous les transferts existants ; voir
  `TECH/04_AUTH_SYNC_CONTRACT.md` section Autorisation.
- GET /transfers/{id} — `403 forbidden` (pas `404`) si l'appelant n'a aucun
  des 4 acces ci-dessus sur ce transfert precis.
- GET /transfers/consumption?project_id={id} — vue de consommation
  (DEC-0019) : `project_id` optionnel (bucket non-scope si absent),
  reponse `TransferConsumption` (`consumed_bytes`, `quota_bytes`,
  `remaining_bytes`), calculee en direct sur `transfers.size_bytes`, plus
  le plafond de stockage du plan du studio (`plan_storage_limit_bytes`,
  `null` = illimite ; `plan_storage_used_bytes`, la lecture appliquee par le
  `402 plan_limit_reached`). Le client affiche la limite la plus proche des
  deux. Sans `project_id`, lisible par tout membre du studio (y compris
  `viewer` sans projet) ; avec `project_id`, acces au projet requis. Un
  client Bloc B doit traiter `transfer_too_large`/`quota_exceeded` comme des
  erreurs actionnables (afficher `remaining_bytes`, pas un echec generique) ;
  appeler cet endpoint avant un gros upload pour eviter un aller-retour
  rejete est recommande mais jamais garanti (fenetre de concurrence entre la
  lecture et le `POST /transfers` reel).
- POST /transfers/{id}/upload/initiate — body optionnel `UploadInitiateRequest`
  (`content_md5`, base64 RFC 1864). Requis pour le chemin single-PUT (taille
  <= seuil multipart), sinon `422 {"detail": {"error_code":
  "missing_content_md5"}}` (DEC-0025) ; ignore pour le chemin multipart.
  Rejoue sur un transfert deja `ready` -> `409 {"detail": {"error_code":
  "transfer_already_ready"}}` (l'objet/`content_md5` d'un upload complete ne
  sont jamais remplacables par un second appel initiate). Voir
  `TECH/06_STORAGE_TRANSFER_SPEC.md`.
  **Note de compatibilite (DEC-0025)** : ces deux reponses (`422`/`409`) sont
  un durcissement de comportement pour cet endpoint (required-ness/etat),
  pas un ajout purement additif — sans bump de version d'API distinct,
  exempte ici uniquement parce qu'aucun consommateur Bloc B n'implemente
  encore l'upload (`packages/studio-client` n'a pas de methode transfert a
  ce jour). A traiter comme requis des la conception, pas comme un
  changement de contrat en cours de route, pour la sous-etape 6.7
  (`TransferClient`).
- POST /transfers/{id}/upload/refresh-parts — additif (DEC-0037, roadmap etape
  7 P2). Body `UploadPartsRefreshRequest` (`upload_id` requis,
  `part_size_bytes`/`part_numbers` optionnels). Re-presigne uniquement les
  parts multipart encore manquantes selon `ListParts` (verite serveur — cette
  API ne persiste jamais l'etat multipart en cours). Autorisation identique a
  `upload/initiate`/`upload/complete` (sender/admin, `TECH/04_AUTH_SYNC_
  CONTRACT.md`). `409 {"detail": {"error_code": "unknown_upload_id"}}` si
  `upload_id` inconnu ou n'appartient pas a l'`object_key` du transfert
  (client : purger l'etat local, relancer `upload/initiate`) ; `409
  {"error_code": "part_size_mismatch"}` si `part_size_bytes` differe de la
  constante serveur ; `409 {"error_code": "transfer_already_ready"}` ; `422
  {"error_code": "invalid_part_number"}` hors bornes. Reponse
  `UploadPartsRefreshResponse` : `part_urls` (parts manquantes seulement),
  `uploaded_parts` (record `ListParts`, a adopter localement), `expires_at`.
  Voir `TECH/06_STORAGE_TRANSFER_SPEC.md`.
- POST /transfers/{id}/upload/complete — `size_bytes` doit correspondre a la
  valeur declaree a la creation (`Transfer.size_bytes`, verifiee contre le
  quota DEC-0019), pas seulement a l'objet reel dans le stockage ; toute
  divergence (corps de completion, objet reel absent, ou taille reelle) est
  `422 {"detail": {"error_code": "size_mismatch"|"object_not_found", ...}}`
  (DEC-0025). Chemin single-PUT : re-verification `content_md5` en defense en
  profondeur -> `422 {"detail": {"error_code": "content_md5_mismatch"}}` si
  l'objet reel ne correspond pas a ce qui a ete presigne.
- Transfert `deleted` sur `upload/initiate`, `upload/refresh-parts` et
  `upload/complete` -> `409 {"detail": {"error_code": "transfer_deleted"}}` :
  un envoi ne ressuscite jamais un transfert supprime. Les URLs presignees
  survivent a la suppression, donc le serveur purge au passage l'objet et les
  multipart pendants (`503 storage_unavailable` si la purge echoue ; rejouer).
  Durcissement d'etat : l'erreur est definitive, le client abandonne l'envoi.
  Client N-1 : une reprise multipart sur un transfert supprime recoit
  `transfer_deleted` au lieu de `unknown_upload_id`.
  Des octets arrives sans aucun appel API ulterieur sont purges par le passage
  suivant de `studio-admin transfers expire` (voir `TECH/06`).
- POST /transfers/{id}/download-url — `403 forbidden` (DEC-0036) si
  l'appelant n'a aucun des 4 acces de la regle Transfer sur ce transfert
  precis (voir `TECH/04_AUTH_SYNC_CONTRACT.md` section Autorisation).
  Transfert `deleted` -> `409 {"detail": {"error_code": "transfer_deleted"}}`,
  aucune URL emise (auparavant : URL vers un objet absent).
- POST /transfers/{id}/downloaded — accuse de reception emis par le client
  apres un telechargement reussi via l'URL presignee (les octets ne transitent
  jamais par l'API) ; c'est cet appel qui renseigne `downloaded_at` et fait
  passer le statut a `downloaded`. Reserve a un lecteur autorise du transfert
  en role d'ecriture (expediteur, destinataire, diffusion, admin — `readonly`
  refuse par `403 forbidden`) ; inconnu -> `404`, supprime ->
  `409 {"detail": {"error_code": "transfer_deleted"}}` (un accuse ne ressuscite
  jamais un transfert supprime). Idempotent : un rejeu renvoie le transfert
  inchange avec le `downloaded_at` d'origine. Aucune precondition d'etat
  (hormis `deleted`) : l'accuse est recevable des `created`.
- DELETE /transfers/{id}
  - Suppression explicite par l'expediteur ou un administrateur disposant de l'acces
    projet en ecriture ; destinataire seul et role `readonly` refusés (`403 forbidden`).
  - Accepte `created`, `uploading`, `ready`, `downloaded`, `expired` : abandonne
    les multipart pendants puis supprime les octets S3 avant de persister
    `status=deleted` et `deleted_at`. Les metadonnees restent consultables.
  - `204` aussi au rejeu autorise d'un transfert `deleted`, sans nouvel acces
    stockage ni modification du `deleted_at` initial. L'autorisation est toujours verifiee.
  - `503 storage_unavailable` si le stockage refuse ou ne peut executer l'operation :
    le statut et `deleted_at` ne sont pas marques supprimes. L'absence de succes
    ne garantit pas que les sous-operations S3 n'ont eu aucun effet ; le rejeu est sur.

## Realtime
`GET /api/v1/events/stream?project={id}` (Server-Sent Events, DEC-0018) pousse
les events du projet demande a mesure qu'ils sont crees. Meme authentification
que le reste de l'API (`Authorization: Bearer <machine-token>`) ; `project`
est obligatoire (pas de flux global tous projets).

Acces projet (DEC-0103, version contractuelle 2) : un projet inaccessible
(sans membership ni role `admin`) ou inexistant repond `403
{"detail": {"error_code": "forbidden", "resource": "project", "action":
"read"}}` **avant** l'ouverture du flux. Le serveur emet un commentaire SSE
de keep-alive periodique (`: keep-alive`, additif, ignore par tout client SSE
standard) ; a chaque keep-alive ou event, la membership est revalidee (TTL ≤
30 s) et le flux est ferme par le serveur si l'acces a ete retire. Un client
ne doit pas reconnecter en boucle apres une fermeture suivie d'un `403
resource=project`.

Reprise apres coupure sans perte ni doublon : chaque event porte un champ SSE
`id:` egal a son `seq` (entier strictement croissant, distinct du
`server_timestamp` de `TECH/03_EVENT_CONTRACT.md`). A la reconnexion, le
curseur est resolu dans l'ordre `Last-Event-ID` (envoye automatiquement par
un client SSE standard) puis le query param `since_seq` (reprise explicite
pour un client non-navigateur) ; sans aucun des deux, seuls les events crees
a partir de la connexion sont livres — `GET /events?since=` reste le canal
de rattrapage explicite pour l'historique.
