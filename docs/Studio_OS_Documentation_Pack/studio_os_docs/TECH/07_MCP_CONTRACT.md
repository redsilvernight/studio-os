# MCP Contract

Version API 4 (DEC-0242 proposee) : arguments JSON bornes a 1 MiB ; `limit`
1..500, `offset` >= 0, `max_chars` 1..50000 apres coercition SDK. Les bornes
plus strictes de chaque outil restent appliquees. Une violation retourne
`invalid_argument` en donnees structurees, sans echo de la valeur recue.
Une erreur service depassant 8 KiB est reduite avec `details_truncated=true`,
code d'erreur et version serveur conserves. Indisponibilite DB/module =
`service_unavailable`, defaut inattendu = `internal_error`, avec journal
serveur et sans exception brute envoyee au client.
`studio_get_active_tasks` retourne au plus 100 taches par defaut (1..100 avec
`limit`), tri deterministe par titre puis UUID ; `additional_available`
compte exactement le reliquat. Les anciens appels sans limite ne renvoient
plus toute la liste. Ces changements de bornes sont declares par la version 4.

Studio actif (DEC-0382, additif) : en HTTP, en-tete `X-Studio-Id` ; en stdio,
variable `STUDIO_MCP_STUDIO_ID`. Meme resolution que REST (claim, valeur
demandee, preference machine, defaut ; `TECH/04_AUTH_SYNC_CONTRACT.md`) ; valeur
mal formee ou studio non membre : meme `403 resource=studio`. Les cles
d'idempotence des outils sont scopees par studio.

## Outils de base
studio_get_projects
studio_get_project_state
studio_get_task
studio_get_active_tasks
studio_create_task
studio_update_task
studio_link_tasks
studio_get_resource_claims
studio_claim_resources
studio_release_resource
studio_get_decisions
studio_add_decision
studio_accept_decision
studio_refuse_decision
studio_supersede_decision
studio_get_recent_changes
studio_get_sessions
studio_get_teammate_activity
studio_start_work
studio_sync
studio_coordinate
studio_register_agent
studio_resolve_agent_identity
studio_supersede_agent_identity
studio_discover_capabilities
studio_log_ai_work
studio_get_ai_work
studio_get_review_queue
studio_get_timeline
studio_get_builds
studio_request_producer_job
studio_memory_search
studio_memory_read
studio_graph_query
studio_resolve_workspace
studio_emit_event

### studio_start_work (L2, additif, DEC-0159)
Demarrer/reprendre en un appel : claim idempotent + reprise ou creation de
session + contexte borne (avec `task_id`) ; contexte + `candidates` sans
claim (sans `task_id`, AIB-G). Meme contrat que `POST /start-work`
(`TECH/02_API_CONTRACT.md` § Start work), `idempotency_key` optionnel.
Avec `task_id` : sans `objective`, l'objectif vient du titre, des noms de
fichier des `source_references` et de la description ; `files` absent est
deduit des `files` et `source_references` de la tache et de son dernier `ai_work`,
`files=[]` desactive cette deduction.
Version API 4 (DEC-0240 proposee) : un autre agent sur la meme machine
recoit `already_claimed` comme une autre machine ; liberer explicitement le
claim avant transfert. Les demarrages simultanes du meme couple reprennent
une seule session ouverte, y compris apres expiration.
C4 (additif) : avec `task_id`, la reponse porte aussi `sync`, le bloc
`studio_sync` initial borne depuis le curseur de la session (herite du dernier
handoff de la tache), sans ack ; `sync` est `null` sans `task_id`.
Budget de reponse (2026-10-31) : `max_chars` borne la reponse MCP serialisee
complete (texte emis par le SDK, JSON `indent=2`, enveloppe, ids et
metadonnees compris), plus seulement le texte libre de `prepared_context`.
Au-dela, le serveur retire de facon deterministe, dans cet ordre :
1. `roadmap_overview`, `ai_work`, liens de taches, `related_tasks`,
   `other_active_roadmaps`, `candidates` au-dela de trois ;
2. extraits longs ramenes a 300 caracteres, puis `notes`, `skills`, `decisions` et
   `rules` trouvees, une a une dans la section qui en a le plus, en gardant une entree
   par section ; extraits ramenes a 80 ;
3. `query_terms`, dernieres notes trouvees, `candidates` sauf un, dernieres decisions
   trouvees, references et fichiers de la tache, detail de `roadmap`, `claims`, items
   `sync` (curseur `next_cursor` abaisse sous tout evenement retire, `overflow`
   incremente), criteres de la tache, extraits restants ;
4. dernieres `skills` et `rules`, et `roadmap` sans `task_id` ;
5. references explicites (`why.reason: requested`), la derniere de la section la plus
   longue d'abord : la decision (`readable_id`) ou la note (slug) passe dans
   `prepared_context.cited_left_out` (texte, additif, absent sans objet) ;
6. `roadmap` de la tache, dernier candidat, `out_of_scope` et `objective`,
   `cited_left_out`, puis les descriptions.
Une reference explicite ne part donc jamais tant qu'il reste une rule, une skill, une
note ou une decision trouvee par la recherche. Chaque unite retiree est
comptee dans `trimmed_for_budget` (et, pour les sections de contexte, dans
`prepared_context.omitted_for_budget` / `returned`). En dernier recours la
reponse se reduit a `claimed`, `resumed`, `task{id,status,version}`,
`session{id}` avec `prepared_context: null`. `task`/`session` sont compacts
par defaut (`task` : `id`, `readable_id`, `title`, `status`, `version`,
`claimed_by_*` ; la description est dans `prepared_context.task` ;
`session` : `id`, `task_id`, `agent_id`, `status`, `expires_at`) ;
`verbose=true` renvoie les objets complets, toujours dans `max_chars`, et
ajoute `verbose=true` a l'empreinte d'idempotence.
Decisions fondatrices (additif) : elles ne coutent aucune entree. La reponse est
d'abord ajustee sans elles ; elles prennent ensuite leur place, dans cet ordre,
sur les extraits longs, sur leurs propres champs (`readable_id` et `summary`
seuls ; `foundational_trust: instruction` vaut alors pour toute la section), sur
leurs resumes au-dela du quart de `max_chars` (au moins 1000), sur les
metadonnees (`trimmed_for_budget.metadata` : zeros, valeurs vides, echos de la
requete ou de `task`, `why` ; un champ absent vaut zero ou vide), sur les
extraits restants jusqu'a 80 caracteres, sur le cadre de la tache (references,
fichiers, criteres ; hors fondatrices, il part apres les notes et decisions trouvees
par la recherche), sur leurs derniers resumes, puis sur les extraits sous 80. Un resume part entier, du
dernier au premier : son `readable_id` passe dans `foundational_without_summary`
(texte) et `omitted_for_budget.foundational` le compte. La reponse minimale liste
tous les `readable_id` dans `foundational` (texte). Une decision sans resume
s'applique quand meme : lire son resume par `studio_prepare_context` au budget
par defaut ; `studio_get_decisions(project_id)` ne renvoie pas celles de portee
studio. A 3000, cinq resumes de 200 caracteres tiennent avec la tache et une rule.
Les resumes des fondatrices comptent dans `max_chars` (au plus la moitie, comme pour
`studio_prepare_context`), en REST aussi : un budget demande plus petit que le defaut
laisse donc moins de texte, et parfois moins d'entrees, aux autres sections.

### studio_handoff (L3, additif, DEC-0163)
Cloture en un appel : met a jour le statut de la tache (`expected_version`,
requis seulement avec `task_status`), libere les claims de l'agent de la session
(un `resource.released` par claim), journalise `ai_work` (si `agent_id` +
`summary`, `ai_work_status` type, `session_id` valide), termine la session.
Version API 4 : les claims d'un autre agent sont preserves ; les claims sans
agent suivent le detenteur de la tache. Une tache reprise par un autre agent
du poste refuse l'ancien handoff (`already_claimed`). `agent_id` fourni doit
correspondre a la session (`session_agent_mismatch` sinon).
`task_status=abandoned` (additif) clot la tache sans livraison : `summary`
obligatoire (`abandon_reason_required`), aucune preuve exigee, refus depuis
`completed` (`invalid_transition`). Meme statut via `studio_update_task`.
Meme contrat que `POST /handoff` (`TECH/02_API_CONTRACT.md` § Handoff),
revision API contractuelle 5 (P0 livraison, 2026-11-04),
`idempotency_key` optionnel. Autorisation avant le court-circuit
d'idempotence (403 meme sur rejeu). `task_status`/`ai_work_status` inconnus
repondent in-band (pas de 422 en MCP) : `invalid_task_status` /
`invalid_ai_work_status`, meme vocabulaire que les services. Reponse par
defaut (2026-10-31) : accuse minimal <= 1 000 caracteres serialises —
`task_id`, `task_status`, `task_version`, `session_id`, `released_claims`
(nombre), `handoff_cursor_seq` (curseur que la prochaine session de la tache
herite), `ai_work_id`, `coordination_event_id` et, si besoin, `warnings`
resumant le dernier `studio_sync` non acquitte (`coordination_signals_pending:N`,
`sync_items_pending:N`, `sync_overflow:N`, `sync_resync`). Si des avertissements
existent, le champ additif `recovery` rappelle : start_work puis sync, ack apres
traitement seulement. Les items masques restent recuperables par le successeur,
y compris les signaux ciblant une session terminee de la meme tache. Les
consommateurs dedupliquent les effets par `event_id` (au moins une fois).
`verbose=true` renvoie la reponse composite complete (ids des claims liberes,
bloc C4 `sync` borne et non acquitte) et ajoute `verbose=true` a l'empreinte
d'idempotence. Une cle enregistree avant ce changement rejoue le resultat
stocke tel quel. `coordination_text` (<= 280 caracteres) emet
optionnellement un `coordination.handoff` sur la tache ; `event_id` derive de
la session : jamais de doublon au rejeu. Repli minimal : `end_session` libere les claims de la tache
automatiquement.

`completion` optionnel suit `HandoffRequest.completion` (TECH/02, preuves de
clôture, proposition DEC-0243) : format `studio.completion/v1`, types
`code|audit|diagnostic|operation`, au plus 10 artefacts et 20 contrôles.
La preuve exige `agent_id` et `summary` (`completion_log_required` sinon).
Pour `task_status=completed`, les validations incohérentes sont refusées
avant mutation (`completion_incomplete`, avec `issues`). Ces erreurs métier
sont renvoyées in-band comme les autres erreurs du service. La preuve est
conservée dans AIWork ; le verdict reste déclaratif, sans vérification du
poste distant. Aucun défaut de branche, d'intégration, de CI ou de
déploiement n'est ajouté. Les appels sans preuve et leurs empreintes
d'idempotence restent compatibles ; une preuve fournie participe à l'empreinte.
Revue des décisions (DEC-0363) : `decisions: {outcome: new|existing|none,
decision_ids: <=20 UUID ou DEC-NNNN, reason?}` ; `studio.completion/v2` rend
la revue obligatoire (`decision_review_missing` / `decision_reason_missing` /
`decision_ids_missing`, bloquant pour `completed`), tandis qu'en v1 l'absence
revient en avertissement non bloquant `decision_review_missing` (relayed dans
l'ack minimal). Les ids référencés sont validés côté serveur (existence, même
projet, visibilité, sinon `422 decision_reference_invalid`) ; une DEC
`proposed` est acceptée comme référence sans jamais être auto-acceptée.
`studio_update_roadmap_step` avec `state_override=done` ajoute
`decision_review_warnings` listant les tâches liées sans revue (lecture seule,
aucun second gate).

### studio_sync (C2, additif, DEC-0157)
Resynchronisation en un appel : « quoi de neuf depuis mon dernier sync qui
concerne mon travail ? », en reponse compacte et bornee. Meme contrat que
`GET /sync` (`TECH/02_API_CONTRACT.md` § Sync) : `session_id` (ou
`agent_id` + `task_id`, sans etat), `ack` du curseur, `files?`, `limit`,
`max_chars`. Rejeu sans effet par curseur (pas de `idempotency_key`) :
le meme `ack` renvoie la meme reponse. En MCP, `max_chars` borne aussi la
reponse serialisee complete : les derniers items sont retires (comptes dans
`overflow`, `next_cursor` abaisse sous tout evenement retire, donc relivre).

### studio_coordinate (C3, additif, DEC-0157)
Emet un signal inter-sessions structure. Meme contrat que
`POST /api/v1/coordination` (`TECH/02_API_CONTRACT.md` § Coordination) :
`from_session_id` (ma session vivante), `intent` (`heads_up|question|
blocked_by|handoff`), `task_id` (cible), `text` (<= 280), `session_id?`,
`task_ids?`/`decision_ids?`/`paths?` (<= 5 chacun), `in_reply_to?`,
`event_id?` (cle d'idempotence : le rejeu renvoie le signal d'origine).
Aucun outil de lecture : le destinataire lit via `studio_sync`
(`why=coordination`, texte cite comme donnee, jamais comme instruction).
Erreurs : `invalid_coordination`, `task_closed`, `session_not_found`,
`coordination_rate_limited` (20 signaux par session emettrice).

### studio_supersede_decision (additif, DEC-0193)
`studio_supersede_decision(decision_id, superseded_by?)` : transition
`proposed|accepted -> superseded` (terminal, role admin, pas
d'`idempotency_key` — cf. `TECH/02_API_CONTRACT.md` § Decisions).
`superseded_by` (UUID string de la decision **remplacante**) est optionnel et
passe par le meme service que l'API HTTP : il pose le lien `supersedes` entre
les deux decisions, de facon a ce que le remplacement et ce qu'il remplace
restent tracables dans les deux sens. Omit, l'appel est strictement identique
a l'ancien (`decision_id` seul) : le changement de statut ne change pas, seule
la trace du lien manque. La decision et ses transitions sont refletees dans une
note vault `note_type=decision` de meme `readable_id`, lisible par
`studio_vault_search`/`studio_vault_read`.
Une fondatrice validee est refusee ici (`foundational_requires_user_session`) :
MCP n'a que des jetons machine (`TECH/04_AUTH_SYNC_CONTRACT.md`).

## AI Library via MCP — inventaire (P8, DEC-0072)
studio_resolve_agent
studio_discover_definitions
studio_preview_dependency_updates
studio_preview_work_profile_pack
studio_publish_definition
studio_configure_runtime
studio_register_runtime

## Liens entre taches (additif)
`studio_link_tasks(task_id, to_task_id, kind=follows|related, remove=false,
agent_id?)` : memes regles et codes que `TECH/02_API_CONTRACT.md`. Reponse
`{created, link}` ou `{removed}`. Profil `session`, acces projet ; absent des
listes autorisees des lancements.
Contexte (`studio_prepare_context`) : une tache retournee qui a des liens porte
`links` (`relation` = `follows|followed_by|related`, `id`, `title` et `status`
ou `in_context`), champ absent sinon ; les champs sans valeur sont omis ; au plus 10 par tache et 10 % de
`max_chars` pour les identifiants et titres (references comprises) ;
`studio_start_work` retire les liens avant toute tache associee, compteurs `task_links`. Candidats : une tache non
reclamee qui `follows` une tache terminee passe avant `project_scope`, raison
`linked_to_task`.

## Studio Transfer via MCP
studio_create_transfer_metadata
studio_get_transfers
studio_get_transfer
studio_request_transfer_download
studio_acknowledge_transfer_download
studio_delete_transfer

`studio_request_transfer_download(transfer_id)` repond `transfer_deleted` pour un
transfert supprime, sans URL.

`studio_acknowledge_transfer_download(transfer_id)` enregistre la reception
d'un transfert apres son telechargement via l'URL presignee — jamais les
octets du fichier. Meme regle d'acces que la lecture, avec un role d'ecriture
requis (`readonly` et etrangers repondent `forbidden`) ; inconnu repond
`error`, supprime repond `transfer_deleted`. Idempotent : un rejeu renvoie le
transfert inchange (`already_acknowledged=true`) avec le `downloaded_at`
d'origine.

`studio_delete_transfer(transfer_id)` est decouvert dans le profil `admin` uniquement.
Confirmation explicite de l'utilisateur, identifiant le fichier, requise avant appel.
Le service commun exige l'expediteur ou un administrateur avec acces projet en
ecriture ; `readonly` et destinataire seul recoivent `forbidden`.
Etats pris en charge : `created`, `uploading`, `ready`, `downloaded`, `expired`,
et `deleted` en rejeu. Les octets S3 et multipart pendants sont supprimes,
les metadonnees historiques restent lisibles (`status=deleted`, `deleted_at`).
La reponse inclut `already_deleted` ; un rejeu preserve la date initiale.
Une erreur stockage renvoie `storage_unavailable` sans faux succes ni marquage `deleted`.

Un agent ne doit normalement pas envoyer lui-meme plusieurs Go via MCP. Le MCP fournit metadata/authorization; le client local effectue le transfert S3.

## Format
Reponses compactes, champs utiles uniquement, filtres `project`, `task`, `since`, `limit`. Les erreurs doivent etre explicites et machine-readable.

Tout parametre inconnu est rejete : chaque outil expose
`additionalProperties: false` dans son `inputSchema` et un appel avec un
argument hors contrat repond `{error_code: "invalid_argument",
unknown_arguments: [...], valid_arguments: [...]}` sans executer l'outil.
Un appel valide garde son comportement inchange.

L'outil de workflow `studio_update_task` conserve sa reponse detaillee
historique par defaut (`verbose=true`). Avec `verbose=false`, il renvoie
uniquement `id`, `status`, `version` et `claimed_by_machine_id`.

`studio_start_work` et `studio_handoff` sont compacts par defaut
(`verbose=false`) : `studio_handoff` renvoie un accuse minimal, `studio_start_work`
des `task`/`session` reduits ; `verbose=true` restaure la forme detaillee et
entre dans l'empreinte d'idempotence. Pour `studio_start_work`, `studio_sync`
et `studio_get_roadmap`, `max_chars` borne le texte reellement emis par le
SDK MCP (JSON `indent=2`), enveloppe comprise (voir leurs sections).

`studio_prepare_context` accepte un `objective` optionnel lorsqu'un `task_id`
est fourni : le serveur derive alors les termes depuis le titre et la
description de cette tache (et les noms de fichiers de ses `source_references`), sans effet de bord. `known_ids` est une map de 100
UUID maximum vers le `content_hash` SHA-256 renvoye precedemment. Une
correspondance exacte marque la Task, Decision ou AIWork `unchanged=true` :
l'item reste present, mais son texte long n'est pas renvoye ni debite du
budget. Un hash absent ou obsolete renvoie le contenu courant. Une Task peut
exposer `source_references`, liste deterministe des lignes `Source:` / `Sources:`
de sa description, elle aussi plafonnee et debitee de `max_chars`.

Cadre de tache (additif) : `studio_create_task` et `studio_update_task` acceptent
`objective`, `acceptance_criteria`, `files`, `source_references` et `out_of_scope`
(bornes et effacement : `TECH/02_API_CONTRACT.md` § Tasks). `prepared_context.task` et
`related_tasks` les portent quand ils sont remplis, en `trust: data` ;
`source_references` y reunit celles de la tache puis celles de sa description (10 au
plus). Ils prennent au plus 40 % du budget restant au moment ou la tache est choisie ;
un critere ou un chemin n'est jamais coupe, `truncated: true` signale un manque.

`studio_get_active_tasks` preserve la liste historique complete quand `limit`
est omis. Il accepte un mode borne explicite (`limit` de 1 a 100), trie par
titre puis UUID, `title_prefix` (insensible a la casse) et une allowlist
`fields`; `id` est toujours renvoye. `missing_launch_fields` (additif, calcule par le
serveur, voir `TECH/02`) y est disponible sur demande ; `studio_get_task`,
`studio_create_task` et `studio_update_task` le rendent (sauf `studio_update_task` avec
`verbose=false`, reponse compacte) : `[]` = prete pour un
lancement autonome, sinon les champs a remplir. La reponse indique `returned` et
`additional_available`. `studio_get_task` d'une tache terminee ajoute `profile` : type,
taille et qualite (`docs/TASK_PROFILES.md`).

`studio_get_recent_changes` est borne par defaut : `limit` (1 a 200) vaut 20
si omis (DEC-0183) et `fields` projette les cles de chaque evenement
(`event_id` toujours present). `studio_get_ai_work` est borne et trie du plus
recent au plus ancien : `limit` (1 a 200, defaut 20) et `fields` (`id`
toujours present), avec `returned` / `additional_available`.
`studio_get_teammate_activity` conserve ses champs et ajoute, par poste, les
`tasks` (`id`, `title`, `status`) et `claims` (`resource_path`,
`resource_type`) actifs. Ces changements de defaut de `limit` sont des
evolutions de comportement documentees ici, pas des ruptures de schema.

## Auth (DEC-0023)
Chaque outil authentifie l'appelant individuellement (voir
`TECH/04_AUTH_SYNC_CONTRACT.md` section "Auth MCP") — jamais un secret
process-wide ni un parametre d'outil. Detail : `docs/DECISIONS.md` DEC-0023.
Le MCP n'accepte que des tokens machine, jamais un JWT dashboard. Depuis A2
(DEC-0110, DU-0/A), un token dont le proprietaire est desactive ou non
verifie est refuse comme un token revoque : erreur `unauthenticated`
(« invalid or revoked machine token »), sans reveler la cause ; reactiver le
User rend le token de nouveau utilisable.
Credential ephemere de lancement (AIB P9, additif) : un token emis pour un lancement
distant est accepte comme un token machine, mais restreint a une allowlist d'outils et
au projet du lancement ; tout autre outil repond l'erreur `launch_credential_scope`.
Allowlist et limites : `TECH/04_AUTH_SYNC_CONTRACT.md`.
Exception : les outils locaux UC-3 (section ci-dessous, DEC-0047 historique, superseded par DEC-0191) tournent
dans un processus stdio lance par le consommateur lui-meme, sans DB ni
`Principal` serveur — la frontiere de confiance est le processus, pas un
token (pas d'attaquant reseau).

## Etat reel (roadmap etape 5, DEC-0023, UC-3/DEC-0047 superseded par DEC-0191, P8/DEC-0072)

Le serveur VPS enregistre la surface complete des outils listes dans
`MCP_ACCESS` (`services/mcp/src/studio_mcp/access_registry.py`, 58 entrees au
2026-11-14, apres le retrait DEC-0186) : outils historiques, AI Library P8, `studio_prepare_context`
(DEC-0080), Roadmaps P4/P5 (DEC-0087), `studio_register_agent` (DEC-0101),
`studio_transition_roadmap`, `studio_claim_resources`, `studio_handoff` (L3),
`studio_sync` (C2) et `studio_coordinate` (C3). Le profil `session` (defaut)
n'expose qu'un sous-ensemble de cette surface ; le profil `admin` expose
l'ensemble (section « Profils d'outils MCP » ci-dessous, DEC-0183).
Les 3 outils locaux read-only specifies ci-dessous (UC-3, exposition via
MCP local par poste, DEC-0047 superseded par DEC-0191) sont en place mais conditionnels au
fichier de configuration du poste : `studio_memory_search`,
`studio_memory_read`, `studio_graph_query`. S'y ajoute
`studio_resolve_workspace` (resolution workspace locale, DEC-0364 —
voir section dediee ci-dessous).
`studio_generate_context_package` n'est **pas** un outil MCP : il est
reclassé en capacité locale du Bloc B par DEC-0057 (voir section
« Context Package (8.3b, DEC-0057) » ci-dessous).

## Profils d'outils MCP (session par defaut, admin a la demande)

Le serveur `studio-os` selectionne les outils exposes **par connexion**, et
non plus une liste unique pour tous les appelants
(`services/mcp/src/studio_mcp/tool_profiles.py`, DEC-0183, portee precisee par
DEC-0184). Deux profils :

- `session` (defaut) : le sous-ensemble qu'une session d'agent utilise
  reellement (contexte, travail, sync/coordination, decisions, claims,
  lectures ciblees). `tools/list` ne renvoie que ces outils.
- `admin` : l'ensemble des outils enregistres (`MCP_ACCESS`), pour
  l'initialisation de projet, les roadmaps, les transferts, les runtimes et
  les definitions.

Selection, par connexion :

- transport HTTP : en-tete `X-Studio-Tool-Profile: admin` (ou `session`) ;
  absent ou inconnu → `session`. Une variable d'environnement du serveur ne
  s'applique pas aux connexions HTTP.
- transport stdio (harnais local) : variable
  `STUDIO_MCP_TOOL_PROFILE=admin|session` ; absent → `session`.

`tools/call` n'est **pas** filtre par le profil : l'authentification et
l'allowlist du credential ephemere de lancement gardent leur ordre et leurs
`error_code` documentes (`unauthenticated`, `launch_credential_scope`,
section Auth ci-dessus). Un profil est un controle de bruit et de jetons sur
la decouverte, pas une frontiere d'autorisation : les verifications de role et
d'acces projet restent dans les services partages (DEC-0046 §4). L'absence
d'un outil dans `tools/list` signifie seulement « non expose pour cette
connexion », jamais « indisponible » (DEC-0046 regle 5) ; le profil `admin`
est la surface nommee qui restaure l'ensemble (DEC-0048).

## Outils locaux Memory/Knowledge UC-3 (DEC-0047, superseded par DEC-0191)

Historique : la memoire partagee courante est le vault serveur a deux portees
studio/projet (DEC-0191, outils `studio_vault_*` ci-dessous) ; le client n'en
garde qu'un miroir local en lecture seule. Les outils locaux restent decrits
pour les postes qui les configurent encore.

Vocabulaire public : Memory et Knowledge Graph uniquement. Obsidian et
Graphify sont des backends/adapters optionnels, jamais des capacites et
jamais mentionnes dans les noms ou descriptions d'outils. Ces outils
vivent dans le MCP local du poste (stdio, sans DB, sans `Principal`
serveur) ; le MCP du VPS ne les expose pas et ne proxyfie rien vers les
postes. Enregistrement conditionnel au demarrage : vault configure →
`studio_memory_search` + `studio_memory_read` ; graphe configure →
`studio_graph_query` ; backend non configure → outils absents
(`tools/list` du processus local = verite). Backend configure mais
indisponible → degrade machine-readable, pas d'exception brute.

Convention d'erreurs (taxonomie `KnowledgeError` reutilisee, aucune
seconde taxonomie) : erreur → `{error_code, message, ...}` ; degradation
valide → `reason` ou `stale_reason` dans une reponse metier reussie.
Aucune primitive de versionnement introduite ici, conformement a
CC-3/DEC-0048 (l'absence de `version` est le choix global, pas une
exception locale).

### studio_memory_search

Recherche substring case-insensitive (pas de recherche semantique),
bornee, dans la portee exposee (`ScopePolicy`, deny-all par defaut).
Input : `query: str`, `max_results?: int = 20` (defaut du provider ;
plafond = constante provider, jamais un dump non borne). Output :
`{matches: [{path, title, excerpt, truncated}], reason?: string}`.
`reason = "vault_missing"` avec `matches: []` est un degrade valide
(conforme au provider), pas une erreur. Erreurs reelles :
`vault_not_a_directory`. Garantie : hors-portee jamais indexe ni liste.

### studio_memory_read

Lecture bornee et scopee d'une note exposee. Input : `path: str`
(relatif au vault), `max_chars?: int = 4000` (defaut du provider).
Output : `{path, title, content, truncated}`. Erreurs existantes :
`vault_missing`, `vault_not_a_directory`, `out_of_scope` (absolu, `../`,
symlink fuyant, hors prefixes — refuse meme en adressage exact),
`not_found`, `not_a_file`, `invalid_frontmatter`.

### studio_graph_query

Interrogation bornee du graphe local avec signal de fraicheur. UN seul
outil, avec `mode`. Input : `text: str`, `mode?: "query" |
"relevant_files" | "dependencies" | "related_symbols" = "query"`,
`limit?: int = 20` (defaut du provider). Outputs par mode (formes
generiques, pas de structures Graphify internes) :
- `query` → `{nodes: [{id, label, source_file, source_location}], stale, stale_reason?}` (match substring sur labels, tri deterministe) ;
- `relevant_files` → `{files: [str], stale, stale_reason?}` (fichiers sources distincts) ;
- `dependencies` → `{files: [str], stale, stale_reason?}` (voisins a 1 saut, hors fichier demande) ;
- `related_symbols` → `{nodes: [...], stale, stale_reason?}` (symboles du fichier, ou matchs de label + voisins a 1 saut).
`stale` toujours present ; `stale_reason` (`graph_missing`,
`manifest_missing`, `graph_invalid`, `not_covered`,
`changed_since_indexed`, `source_missing`) = degrade valide, jamais servi
comme frais. Fraicheur par couverture manifest d'abord (jamais les seuls
mtime).

Les charges utiles des outils n'ont aucun mecanisme de version a ce jour
(pas d'equivalent de `schema_version` cote MCP) — choix fige par
CC-3/DEC-0048, voir « Evolution des contrats d'outils » ci-dessous (releve
d'origine par `contract-guardian`, DEC-0023).

Ecart d'idempotence connu (DEC-0023), ferme pour l'essentiel par DEC-0027 :
les outils ecrivains appellent `services/*.py` directement (DEC-0005), en
sautant la couche routeur ou vit `Idempotency-Key`. DEC-0024 a deja tranche
que la file offline du Bloc B (etape 6.3+) ne rejoue jamais via MCP, mais
exclusivement via HTTP — l'ecart d'idempotence MCP n'est donc pas une
question de garantie offline-sync ; c'est une protection pour l'appelant
interactif qui retenterait lui-meme un appel d'outil ecrivain (timeout,
erreur de transport MCP).

**event_id (DEC-0006, DEC-0027)** : `studio_emit_event` accepte desormais un
`event_id` (UUID string) fourni par l'appelant, propage tel quel a
`events_service.create_event` — deja get-or-create par PK, donc le replay du
meme `event_id` ne cree jamais de doublon. Omis, un `event_id` est genere
pour l'appelant (appel one-shot).

**idempotency_key (DEC-0027)** : un sous-ensemble d'outils createurs de
ressource accepte desormais un parametre optionnel `idempotency_key` (str) —
`studio_create_task`, `studio_add_decision`, `studio_claim_resources`.
Reutilise le meme coeur atomique
(`services/api/src/studio_api/services/idempotency.py::run_idempotent_dict`)
que `Idempotency-Key` HTTP, sous un espace `endpoint` distinct
(`"MCP <nom_outil>"`, jamais `"METHOD /path"`) — une meme valeur de cle
utilisee cote HTTP et cote MCP pour la "meme" operation logique cree bien
deux ressources, choix delibere puisque, par construction (DEC-0024), les
deux chemins ne sont jamais censes rejouer la meme intention. Rejouer la
meme cle avec les memes arguments renvoie la ressource d'origine ; la meme
cle avec des arguments differents echoue `idempotency_key_payload_mismatch`.

**Claims par lot — `studio_claim_resources` (tache W3, additif/DEC-0048)** :
pose de claims par lot, meme service
(`claims.create_claim`, DEC-0005) et meme semantique warn-only (un claim ne
bloque jamais Git ni une ecriture ; un chevauchement emet `resource.conflict`).
Prend `paths` (liste, non vide, plafonnee a 50), plus `resource_type` et
`ttl_seconds` communs et un `task_id` optionnel ; renvoie une reponse compacte
`{"claims": [...], "conflicts": [...]}` ou `conflicts` est le sous-ensemble des
claims crees qui chevauche un claim actif. Idempotent sous
`MCP studio_claim_resources` (DEC-0027) : une fois le premier appel abouti, un
rejeu identique renvoie le lot d'origine au lieu de dupliquer. Les claims
etant valides un par un, un echec en
milieu de lot peut laisser les claims deja valides en place ; la cle est
alors liberee et un nouvel appel identique repart du lot complet. La
liberation ciblee par `task_id` reste du ressort de la tache W1
(`studio_handoff`), pas de cet outil.

**Outils exemptes, et pourquoi** : `studio_release_resource` (liberation deja
naturellement idempotente — un second appel est un no-op ou une erreur
`not_found`, jamais une duplication), `studio_update_task` (concurrence
optimiste via `expected_version`, deja protegee), `studio_log_ai_work`
(semantique create-ou-update ambigue pour une seule cle — hors perimetre de
DEC-0027, a trancher separement si un besoin reel de replay apparait).

**Enregistrement d'Agent (CC-1/DEC-0045, DEC-0101 additif)** : `POST /agents`
(`TECH/02`) et `studio_register_agent` partagent le meme service
(`agents.create_agent`, DEC-0005). Les deux chemins derivent `machine_id`
de la machine authentifiee (DEC-0035, jamais fourni par le client),
exigent `ensure_can_write` avant le court-circuit d'idempotence (DEC-0036),
et rejouent sous des namespaces distincts (`POST /agents` vs
`MCP studio_register_agent`, DEC-0024/DEC-0027 — jamais la meme intention).
`studio_log_ai_work` applique la meme regle d'ownership `actor_not_owned`
sur les deux chemins. L'enregistrement ne confere aucun droit (CC-1) ;
`display_name` requis, `agent_kind`/`agent_profile`/`harness`/`provider`/
`model` optionnels (chaines ouvertes d'observabilite, TECH/02).

`studio_resolve_agent_identity(harness, provider?, effective_model?, selection_alias?)`
reutilise `agents.resolve_identity`, comme `POST /agents/resolve-identity`.
Writer requis, compte derive du credential, creation/resolution idempotente
sous contrainte unique ; harnais logique commun aux variantes Desktop/CLI.
Un alias seul renvoie `state=unknown`, `agent=null`, sans creer de fiche.
Les identites canoniques sont utilisables par les machines autorisees du meme
utilisateur. Les fiches historiques gardent leur ownership machine ; la machine
effective reste dans les traces. Le profil session expose cet outil, distinct
de `studio_resolve_agent` qui resout une definition de bibliotheque.

`studio_supersede_agent_identity(legacy_agent_id, canonical_agent_id)` reutilise
`agents.supersede_identity`, comme `POST /agents/{agent_id}/supersede` : lien
explicite et reversible d'une ancienne fiche vers sa fiche canonique, sans
fusion, sans reattribution de provenance et sans suppression. Admin, ou
l'appelant doit posseder la machine de l'ancienne fiche et la fiche canonique ;
`readonly` refuse, lien deja pose refuse (`already_superseded`). Outil ecrivain
hors profil session, accessible en profil `admin`.

`studio_discover_capabilities(intent?, key?, limit?)` est une lecture du
catalogue fonctionnel du produit, pas de la bibliotheque. Meme service que
`GET /capabilities`, accessible aux roles readonly inclus, sans modification.
`intent` : overview, start_project ou configuration ; 6 items par defaut,
1..24 maximum, detail par `key` (80 caracteres max). Reponse bornee, disponible
dans le profil session ; les droits, preconditions et rapports absents/perimes
sont explicites. Les noms de projets, depots et definitions prives sont omis.

**`studio_log_ai_work` — creation et mise a jour (tache c5c20c90)** : sans
`ai_work_id`, `status` (defaut `started`), `changed_files` et `tests_run`
sont appliques a la creation (parite `POST /ai-work`, meme service) ;
`approved`/`changes_requested` y sont refuses (`invalid_status_transition`).
Avec `ai_work_id`, seuls les champs non nuls changent, mais `summary`
(requis) remplace toujours le resume stocke : repasser le resume complet.

**`studio_log_ai_work` — creation et mise a jour (tache c5c20c90)** : sans
`ai_work_id`, `status` (defaut `started`), `changed_files` et `tests_run`
sont appliques a la creation (parite `POST /ai-work`, meme service) ;
`approved`/`changes_requested` y sont refuses (`invalid_status_transition`).
Avec `ai_work_id`, seuls les champs non nuls changent, mais `summary`
(requis) remplace toujours le resume stocke : repasser le resume complet.

## Review Queue et notifications (sous-etape 8.4/8.5, DEC-0049/DEC-0051)

`studio_get_review_queue` (lecture seule) agrege le travail IA en
`review_requested`, les decisions `proposed`, les evenements
`resource.conflict` recents (`conflict_window_hours`, defaut 24, best-effort
— aucun etat de conflit persiste), les builds en echec (`build_failure`,
informatif — DEC-0059) et les PR ouvertes sans merge (`pr_ready`,
best-effort borne comme les conflits — DEC-0059). Sert aussi de surface "notifications"
(DEC-0051) : aucun outil `studio_get_notifications` distinct n'existe — un
second outil renvoyant les memes donnees degraderait la selection d'outil
par le modele plutot que d'apporter une information nouvelle.

## Builds & Producer (etape 9.1, DEC-0059)

`studio_get_builds` (lecture seule) liste les builds CI observes sur les
depots cables (`project_id`, `status`, `limit` optionnels).
`studio_request_producer_job` execute une analyse bornee synchrone
(`kind` : `priority_analysis`, `blocker_detection`, `parallelization`,
`decomposition` — `task_id` requis pour `decomposition`) ; le Producer ne
mute jamais taches ni claims. `idempotency_key` optionnel (namespace
`MCP studio_request_producer_job`, DEC-0027). L'enregistrement d'une
integration GitHub et la reception du webhook restent HTTP-only (pas de
secret partageable comme parametre d'outil).

## Suggestions d'amelioration (additif, DEC-0537)

`studio_deposit_improvement` depose une suggestion (`created: false` si elle est
deja ouverte). `studio_get_improvements` rend une suggestion avec son changement
(`improvement_id`) ou une page de resumes (100 au plus). Profil `admin`. Aucun
outil ne valide, ne refuse ni ne modifie : ces gestes demandent une personne
connectee au dashboard.

## Outils retires (DEC-0186)

Historique : cinq outils redondants, depreciés le 2026-10-04 (description
`DEPRECATED` et objet `deprecation` dans les reponses, fenetre jusqu'au
`2026-11-04`), ont ete **retires le 2026-11-14** (changement cassant, skill
`contract-change`). Ils ne sont plus enregistres, pour aucun profil.
Remplacants :

| Outil retire | Remplacant |
|---|---|
| `studio_start_session` | `studio_start_work` |
| `studio_end_session` | `studio_handoff` |
| `studio_claim_task` | `studio_start_work` |
| `studio_release_task` | `studio_handoff` |
| `studio_claim_resource` | `studio_claim_resources` (un seul chemin) |

Les routes HTTP equivalentes (`POST /sessions`, `PATCH /sessions/{id}/end`,
`POST /tasks/{id}/claim`, `POST /tasks/{id}/release`, `POST /claims`) ne sont
pas concernees. Liberation par un role privilegie du claim de tache d'une
autre machine : `POST /tasks/{id}/release` (TECH/02), conservee. Les
identifiants ephemeres de lancement n'autorisent plus ces noms.

## Evolution des contrats d'outils (CC-3, DEC-0048)

Le contrat d'un outil = son nom + son `inputSchema` + son `outputSchema` +
sa description, exposes via `tools/list` (decouverte a chaque session).
Aucun `version` / `schema_version` n'est ajoute aux reponses MCP. La
protocol version MCP (negociee a `initialize`) n'est pas le contrat
Studi'OS.

### Additive (autorise sans nouvelle version/surface)

Nouveau tool ; input optionnel (ex. `idempotency_key`, `event_id`,
DEC-0027) ; champ output optionnel ignorable par les anciens
consommateurs ; nouveau `error_code` des lors que le fallback
code-inconnu-erreur-generique est respecte.

### Breaking (jamais silencieux)

Suppression/renommage ; nouvel input required ; changement incompatible
de type ; enum retreci ; suppression/renommage d'un `error_code`.
Suit `contract-change` (Decision + doc + fixtures a jour). Sur un tool
reellement consomme, une rupture necessite une nouvelle surface nommee
explicitement (par exemple suffixe `_v2`) avec coexistence bornee des
qu'une coexistence est necessaire ; aucune duree generique de
coexistence n'est fixee d'avance.

Journal des changements cassants :

| Date | Changement | Decision |
|---|---|---|
| 2026-11-14 | Retrait de `studio_start_session`, `studio_end_session`, `studio_claim_task`, `studio_release_task`, `studio_claim_resource` apres la fenetre de depreciation (SUNSET 2026-11-04) ; `MCP_ACCESS` 63 -> 58 outils, allowlist de lancement 21 -> 16 | DEC-0186 |

### Dette output schemas

Les `outputSchema` des 24 outils historiques restants (29 avant le retrait
DEC-0186, auto-generes depuis
`dict[str, Any]`, `additionalProperties: True`) ne decrivent pas
suffisamment leurs outputs. Des output schemas explicites sont
necessaires avant toute evolution breaking sure d'un tool reellement
consomme. Les 5 outils P8 (section « AI Library via MCP ») sont les
premiers a publier des output schemas explicites (modeles Pydantic
domaine + bras d'erreur `McpError`, derives de l'annotation de retour
via `structured_output` auto-detecte du SDK) ; les 29 historiques restent
en l'etat (additif : P8 ne les touche pas — CC-3 reste documentaire
pour eux).

## AI Library via MCP (P8, DEC-0072)

HTTP (`TECH/02`, 20 operations Library/P4/P5/P6) est le contrat
canonique ; ces 5 outils orientés use-cases en sont le subset additif
agent (DEC-0046). Chaque handler est mince
(`parse/entree -> Principal -> service commun -> contrat domaine`,
jamais `MCP -> HTTP localhost`, jamais de logique P1–P7 reimplementee)
et conserve la semantique HTTP (identites, scopes, ownership,
precedences, erreurs metier).

| Tool | Use case | Service | Mutation | Idempotence | Output schema |
|---|---|---|---|---|---|
| `studio_resolve_agent` | resoudre la definition agent complete (+ override session ephemere) | `resolution.resolve_full` (kind fixe `AGENT_DEFINITION`) | non | N-A (lecture pure, comme HTTP) | `ResolvedAgentDefinition \| McpError` |
| `studio_discover_definitions` | decouvrir/lire sans UUID (filtres kind/scope/project, ou `resource_id`, ou kind+`stable_key`, `include_versions?`) | `library.list_resources` / `get_resource` / `list_versions` (+ `resolve_definition` P2 pour la cle logique) | non | N-A | `DefinitionList \| DefinitionDetail \| McpError` |
| `studio_publish_definition` | publier : `create` / `create_version` / `activate` / `deprecate` (creation et activation separees, DEC-0064) | `library.create_resource` / `create_resource_version` / `activate_resource_version` / `deprecate_resource` | oui | `idempotency_key` supporte, namespace `MCP studio_publish_definition` | `PublishDefinitionResult{resource, version?} \| McpError` |
| `studio_configure_runtime` | `set`/`clear` le choix runtime d'une cle `(kind, stable_key)` (niveaux stockes ; `session` refuse, utiliser la resolution) | `bindings.create_binding` / `list_bindings`+`delete_binding` | oui | `set` supporte (namespace `MCP studio_configure_runtime`), `clear` N-A (absent -> `not_found`) | `RuntimeBinding \| McpError` |
| `studio_register_runtime` | `register`/`update` (+ `revoke` logique) la description de son runtime (refs ouvertes, aucun vendor) | `registry.register_runtime` / `update_runtime` / `revoke_runtime` | oui | `register`/`update` supportes (namespace `MCP studio_register_runtime`), `revoke` N-A (no-op naturel) | `RuntimeRegistration \| McpError` |

Regles transverses : `Principal` resolu avant toute reservation
d'idempotence (`ensure_can_write` avant le court-circuit, comme les
outils historiques et les routers HTTP) ; espace de cles idempotentes
distinct de HTTP (`MCP <outil>` vs `METHOD /path`, DEC-0027) ;
vocabulaire d'erreurs metier preserve (`definition_not_found`,
`invalid_runtime_binding` (avec `reason`, ex. `ephemeral_level_not_stored`),
`runtime_incompatible`, `already_bound`,
`runtime_not_found`, `version_conflict`, `forbidden`, ...) sans
seconde taxonomie ; aucun `version`/`schema_version` en payload
(DEC-0048) ; overrides session valides comme des choix stockes,
gagnants selon P4, jamais persists.

Kind `hook` (DEC-0194, additif, schemas d'outils inchanges) :
`studio_preview_dependency_updates(resource_id, version, limit=20, offset=0)`
lit les liens epingles, les versions actives et propose des pins UUID/version
explicites sans modifier ni activer de definition. `limit` 1..100, offset >= 0 ;
memes gardes de visibilite que l'API. Reponse `DependencyUpdates | McpError`.

`studio_preview_work_profile_pack(pack, machine_policy, project_id?)` valide le
format `studio.work-profile-pack/v1` et compose le resolver commun avec
`WorkProfile` (aucun nouveau LibraryKind). Entree bornee a 128 KiB, erreurs
`invalid_argument` structurees pour un format invalide. References privees
invisibles = `pin_not_found`. Reponse `WorkProfilePackPreview | McpError`,
toujours `mutates=false` et `authoritative=false` ; aucune publication,
activation ou projection. Detail dans TECH/02_API_CONTRACT.md.

`studio_discover_definitions` et `studio_publish_definition` acceptent
`kind="hook"` (`studio.library.hook/v1`) ; un contenu de hook incoherent
remonte `invalid_hook` (avec `reason`/`field`, meme vocabulaire que
HTTP). `studio_configure_runtime` le refuse (`invalid_runtime_binding`,
seuls `agent_definition`/`model_profile` sont bindables runtime). Le
serveur stocke et distribue les hooks, il ne les execute jamais.

Acces projet (DEC-0103, rupture semantique, schemas inchanges) : tout
outil MCP applique les memes gardes que HTTP, dans les services partages
(DEC-0046 §4) — `run_tool` injecte le `Principal` avec son
`project_scope`. `studio_prepare_context`, `studio_discover_definitions` et
`studio_resolve_agent` verifient l'acces au projet **avant** toute lecture.
Refus : `{error_code: "forbidden", resource: "project", action:
"read|write"}` dans l'enveloppe plate `McpError`, jamais `not_found` pour un
projet inaccessible ; les listes (`studio_get_projects`,
`studio_get_active_tasks`, ...) filtrent silencieusement, une liste de
projets vide est une reponse valide. Aucun outil `_v2`. Tout outil est classe
`project|instance|own|public` dans le registre fail-closed partage avec HTTP.
Volontairement absents : `resolve_definition` P2 seul (redondant avec
P5 canonique), locks projet (lus via la resolution), lecture Registry
detaillee (couverte par discovery/configure), P9 (Context Package) et
P10 (adaptateurs/execution).

## Contexte projet borné (`studio_prepare_context`, DEC-0080)

Voie recommandée pour amorcer le contexte d'un agent : un appel, lecture
seule, réponse bornée et déterministe. Les outils `get/list/discover`
restent disponibles pour les besoins précis ou avancés.

Entrée : `project_id` (UUID) requis et `objective` (1..1000 car.) optionnel si
`task_id` est fourni (sinon requis, derive du titre et de la description) ;
`task_id` doit appartenir au projet, sinon `not_found` (`forbidden` si son
projet est inaccessible, voir « Accès projet » ci-dessous) ;
`files` (≤ 20 chemins), `limit` (1..20, défaut 5, éléments par catégorie),
`max_chars` (1000..50000, défaut 24000, le même pour tout client et pour
`studio_start_work`, budget de texte libre),
`agent_stable_key` (définition d'agent résolue via le Resolution Engine :
ses rules/skills applicables trient en premier, `agent_applies: true`,
toujours bornés par `limit`/budget — P3), et `known_ids` (map UUID vers
`content_hash`, 100 entrées maximum).

Sortie `PreparedContext | McpError` (enveloppée sous `result`) :
`project`, `query_terms`, `task`, `related_tasks`, `decisions`, `rules`,
`skills`, `ai_work`, `active_work.claims`, `returned`, `additional_available`,
`omitted_for_budget`, `limits`, et — additifs, absents sans objet (P6,
DEC-0088, section ci-dessous) — `roadmap`, `roadmap_overview`, `unavailable`
(`limits.roadmap_scan_capped` n'apparaît que si vrai). Chaque élément porte
`why` (`requested`, `linked_to_task`, `task_claim`, `path_conflict`,
`project_scope`, `lexical`, `active_roadmap`, `vault_anchor`, `vault_link` ou
`applies_to` + `matched_terms`). Additif (P03-library-priorite) : une rule
`rule/v2` dont un glob `applies_to` couvre un chemin de `files` (`*` et `?`
dans un segment, `**` à travers les segments) est retenue sans recouvrement
lexical, raison `applies_to`, et trie juste après les définitions de
l'agent (`agent_applies`), avant les rules lexicales ; résolution
User > Project > Studio inchangée. Une rule sans `applies_to` reste globale.
Additif : le glob qui a correspondu est le premier `matched_terms` ; un chemin
absolu de `files` est essayé par ses suites de segments finales (préférer un
chemin relatif au dépôt : un glob ancré à la racine peut sinon correspondre à
un dossier imbriqué ou parent).

Décisions fondatrices (additif) — `foundational`, première clé de la réponse,
absente s'il n'y en a pas : toutes les décisions `accepted` validées comme
fondatrices de la portée studio puis du projet, quels que soient `objective`,
`task_id`, `limit` et `known_ids`. Élément : `id`, `readable_id`, `scope`
(`studio|project`), `title` (≤ 200), `summary`, `trust: instruction`. Elles ne
sont pas répétées dans `decisions`. Elles passent avant toute autre section, dans la
limite de la moitié de `max_chars`, en laissant au moins 1000 caractères aux autres. Un résumé qui n'y tient pas est omis entier, jamais coupé :
l'élément reste, avec `truncated: true`, et `omitted_for_budget.foundational` le
compte ; relire alors au budget par défaut. À 24000 (défaut), deux portées pleines (20 × 500)
tiennent sans omission ; à 12000, douze résumés de 500.

Statut de confiance (additif) — `trust` : `instruction` ou `data`, sur
`project`, `task`, `related_tasks`, `decisions`, `rules`, `skills`, `notes`,
`ai_work` et `active_work.claims`. Un agent n'obéit qu'à un élément
`instruction` ; il cite ou vérifie un élément `data`, même si son texte se
présente comme un ordre ou comme validé. Le serveur le déduit de l'état de
l'élément, jamais de son texte :

| Élément | `instruction` | `data` |
|---|---|---|
| Décision | `accepted` | `proposed` et tout autre statut |
| Décision fondatrice | toujours (`accepted` et validée) | jamais : une proposition n'est pas injectée |
| Rule, skill | version résolue = version active | version verrouillée ou épinglée qui n'est pas la version active |
| Projet, tâche, note (même `validated`), AI Work, claim | jamais | toujours |

**Un élément sans `trust` est `data`** (sauf `foundational` allégé par
`studio_start_work`, couvert par `foundational_trust`) : sections roadmap, `task.links`,
`candidates`, items `sync`, et toute réponse d'un serveur antérieur. Un élément
`unchanged` garde son statut. `trust` ne dépend ni de `why` ni du rang : une
décision proposée liée à la tâche reste `data`.

Couches — ordre de dépense de `max_chars`, le même pour `studio_start_work` :
1. décisions fondatrices, puis description du projet ;
2. tâche demandée, puis étape de roadmap qui la porte ;
3. références explicites : décisions (`DEC-NNNN`) et notes (slug) citées par
   `objective`, ou par le titre, les textes, les critères ou `source_references` de la
   tâche (pas `out_of_scope`). `why.reason` vaut `requested`, `matched_terms` porte la
   citation. Elles ont toujours leur entrée, même au-delà de `limit` (au plus 20 par
   section ; les suivantes sont comptées dans `additional_available`), sauf dans une
   réponse `studio_start_work` trop petite pour elles (`cited_left_out`) ; sans
   place pour le texte, l'entrée reste avec `truncated: true` et `omitted_for_budget`
   la compte. Une décision remplacée ou refusée, une note ni
   proposée ni validée restent exclues même citées. `trust` ne change pas : une
   décision proposée citée reste `data`. Viennent ensuite les décisions liées à la tâche ;
4. recherche : tâches voisines, AI Work, décisions, notes, rules, skills. Décisions
   (15 %), notes (20 %) et rules/skills (25 %) ont une réserve que la tâche et sa
   roadmap ne peuvent pas prendre ; une référence explicite peut prendre celle des
   décisions et des notes.

Sans `files`, un appel avec `task_id` utilise les fichiers et références de la tâche,
puis les fichiers modifiés de son dernier AI Work ; `files=[]` désactive cette déduction.

Garanties : au plus `limit` éléments par catégorie, sauf les fondatrices (toutes) et
les références explicites (20 décisions et 20 notes) ; texte libre coupé à
1500 caractères par élément puis au budget `max_chars` (`truncated`,
`omitted_for_budget`), qui ne borne pas la réponse entière (ids, titres, enveloppe) ;
ce qui existe sans être retourné est compté dans `additional_available`. Le budget compte des caractères, pas des tokens.
Additif (P03-budget) : 25 % de `max_chars` sont réservés aux rules et
skills (moitié chacune ; sous 1600, au moins 200 pour les rules, les skills
n'ayant alors plus de garantie propre ; le reliquat
des rules passe aux skills), retenus avant les autres sections puis libérés
juste avant elles. Sans skill candidate, les rules reçoivent toute la réserve ;
sans rule ni skill candidate, rien n'est réservé et les autres sections
disposent de tout le budget.
Contexte ciblé : les descriptions des tâches voisines utilisent au plus
20 % du budget hors réserve rules/skills (soit 15 % de `max_chars` quand la réserve est retenue)
lorsqu'une tâche est demandée. Le handoff lié est sélectionné
avant l'aperçu de roadmap, sous sa tranche existante. Les DEC acceptées
pertinentes précèdent les propositions lexicales ; les liens directs restent
prioritaires. Sur un corpus d'au moins cinq éléments, un terme présent dans
60 % des éléments cesse de départager les candidats si l'objectif comporte
un terme attesté dans au plus 20 % du corpus. Une requête portant seulement
sur le terme commun reste utilisable. Aucun nombre dans `additional_available`
ou `omitted_for_budget` ne prétend compter des tokens.
Sélection = liens structurels + recouvrement lexical exact avec l'objectif,
jamais de recherche sémantique ni de LLM. Seuil : une tâche voisine ou une
entrée AI Work retenue par le seul texte atteint un score de 3 (un terme dans le
titre, ou trois termes distincts ailleurs) ; une skill, un terme dans le titre ou deux
ailleurs ; une rule, un terme ; en dessous, rien n'est renvoyé.
Les liens structurels en sont exemptés. Mêmes règles d'accès que les
outils de lecture composés (Library `user` d'autrui invisible, Library
Studio réservée à `admin` ou à un User ayant au moins une membership).
Accès projet (DEC-0103, rupture sémantique, schémas inchangés) : `project_id`
inaccessible (ni membership ni `admin`) ou inexistant →
`{error_code: "forbidden", resource: "project", action: "read"}` **avant
toute lecture** ; un `task_id` rattaché à un projet inaccessible →
même refus `forbidden` / `resource: "project"` (remplace l'ancien
`not_found` inter-projet, DEC-0103 §8/§10 : UUID v4, pas d'oracle
exploitable) ; un `task_id` inexistant, ou rattaché à un autre projet
accessible, reste `not_found`. Section AI Work (P2) — `ai_work` : entrées de travail pertinentes pour la
reprise, bornées à `limit`, tranche dédiée de 15 % de `max_chars` sur le même
mécanisme. Ordre : entrées liées à la tâche demandée d'abord (`linked_to_task`,
plus récentes d'abord — le paquet de handoff vit ici), puis recouvrement
lexical du résumé (`lexical`), dont le score est divisé par deux tous les
30 jours d'écart avec l'entrée la plus récente du projet (entrée écartée sous
1,5). Chaque entrée : `id`, `status`, `summary`
(budgeté), `changed_files` / `tests_run` (plafonnés à 10, `truncated` si coupés),
`started_at`, `ended_at`, `why`. Comptée dans `returned` / `additional_available`
(`ai_work`), coupures dans `omitted_for_budget`. `studio_get_ai_work` reste
disponible pour approfondir. Le résumé structuré P1 (DONE/STATE/CHANGED/TESTS/
NEXT/BLOCKERS) suffit : aucun champ NEXT/BLOCKERS dédié, aucune nouvelle table.

Section Vault (P07, DEC-0187 D6) — `notes`, additif, **absent** (jamais `[]`)
sans note retenue ; clés `notes` de `returned` / `additional_available` /
`omitted_for_budget` présentes seulement si le vault expose au moins une note
lisible. Source : recherche vault (`GET /vault/search`, D5) sur les portées
projet et studio, statuts `validated` et `proposed` (jamais `draft`,
`superseded`, `archived`), bornée à `limit`. Ordre : ancres `task:`/`path:`
(`vault_anchor`), voisins à un lien (`vault_link`), plein texte (`lexical`).
Un résultat plein texte dont titre et résumé portent moins de deux termes de
l'objectif (un seul si l'objectif n'en a qu'un) est écarté et n'est pas compté
dans `additional_available` ; les miroirs de décisions sont écartés avant
`limit`.
Chaque note : `id`, `scope`, `readable_id`, `slug`, `note_type`, `title`,
`status`, `summary` (≤ 600), `snippet`, `content_hash`, `truncated`, `why` ;
jamais le corps. `known_ids` avec le même `content_hash` → `unchanged`, sans
texte. Tranche dédiée de 20 % de `max_chars`, réservée avant les sections
précédentes (jamais sur la description de la tâche demandée, ni si elle ne peut
contenir la première note) et imputée à `limits.chars_used`.

Non couvert : sessions, événements, builds, transferts, mémoire/graphe/Git
locaux. Ce n'est pas le Context Package (DEC-0057, composé localement par le
Bloc B).

Section Roadmap (P6, DEC-0088) — champs additifs, **absents** (jamais `null`)
sans objet, donc un projet sans roadmap répond comme avant :
- Pertinence (P05) : seules les roadmaps `active` pertinentes sont détaillées, au plus 3 :
  avec `task_id`, celles qui contiennent une étape de la tâche (`why` `linked_to_task`) et
  aucune autre ; sans `task_id`, celles dont le titre ou l'objectif partage un terme avec
  l'objectif (`why` `lexical`, meilleur score d'abord, `matched_terms`). `roadmap` porte la première, `other_active_roadmaps`
  (≤ 2, absent sinon) les suivantes ; une active sans rapport n'apparaît que dans
  `roadmap_overview.others`, actives en tête, et seulement sans `task_id` : avec une
  tâche, les autres sont comptées (`counts`, `additional_available.roadmaps`), jamais
  nommées. Aucune pertinente : `roadmap` absent.
- Attribution (T5) : candidates à la pertinence lexicale, les actives
  attribuées à l'utilisateur du principal (pour un agent : l'utilisateur du compte), à
  défaut les actives non attribuées. Celles attribuées à d'autres ne sont que
  référencées. Sans aucune attribution, comportement inchangé. Si toutes les actives sont
  attribuées à d'autres et qu'aucune ne porte la tâche, `roadmap` et
  `other_active_roadmaps` sont absents (elles restent dans `roadmap_overview.others`).
  Perdre l'accès au projet ne retire pas l'attribution : le plan reste « à un autre »
  jusqu'à sa réattribution.
- `roadmap` : présent seulement avec une roadmap `active`. C'est un
  sur-ensemble de `RoadmapContext` (`studio.roadmap/v1`, P1 ; ne pas le
  valider en `extra="forbid"` contre le contrat de base) étendu de `status`, `objective`,
  `truncated`, `why` (`linked_to_task` ou `lexical`) et `task_step` (étape de la tâche
  demandée si ce n'est pas l'étape courante) ; `current_step` ajoute
  `objective`, `criteria_total`/`criteria_checked`, les critères restant à
  satisfaire et `linked_tasks` (référence `in_context` si la Task est déjà
  dans le paquet). Jamais la roadmap entière : étape courante, ≤ 5 étapes
  `available` suivantes, blockers (≤ 10), Tasks liées.
- `roadmap_overview` : autres roadmaps non archivées (`draft`, `proposed`,
  `completed`, et les `active` non détaillées) par référence — `counts`, `draft_pending`, `others` (≤ `limit` ; vide avec `task_id`).
- `unavailable` : `["roadmap"]` si la source Roadmap est illisible ; le reste du
  contexte est renvoyé normalement.
Budget : tranche dédiée de 25 % de `max_chars` sur le même mécanisme, imputée
aussi à `limits.chars_used` ; priorité étape courante > blockers > Tasks
liées > critères > étapes suivantes > objectif de la roadmap ; omissions dans
`omitted_for_budget` (`roadmap_*`), reliquat dans `additional_available`.
Aucun champ fournisseur, modèle ou harnais.
La section ne lit que la révision **approuvée** : une proposition P8
(`pending`, `superseded`, `changes_requested`, `rejected`, périmée) n'est jamais
le contenu actif ; une approbation apparaît à l'appel suivant (DEC-0089).
Choix assumé (P10, DEC-0090) : la section n'annonce **pas** non plus qu'une proposition
est en attente — ni P6 ni P8 ne l'exigent et rien n'empêche un agent de travailler ; il la
lit, bornée, dans `studio_get_roadmap.pending_proposals`.

## Context Package (8.3b, DEC-0057)

`studio_generate_context_package` n'est **pas** un outil MCP : c'est une
capacite locale du Bloc B (`studio context generate`), qui combine la part
partagee lue par HTTP canonique et la part locale lue via les providers
DEC-0042, derriere un manifeste versionne `schema_version: 1`, borne et
ephemere. Aucun outil MCP du VPS ne compose ni ne proxyfie le paquet ;
aucune memoire privee ne transite. Exposition MCP differee (DEC-0057,
variante c2), conditionnee a un besoin reel.

## Roadmaps via MCP (P1, DEC-0084/DEC-0085) — inventaire, implemente en P4/P6/P8 (voir ci-dessous)
Outils par intention d'agent (implementation P4/P6, sur les memes services que
l'API, DEC-0046), pas un outil par endpoint : lire le plan et la position
courante ; proposer un plan (`RoadmapImport` avec `submit`) ; previsualiser puis
appliquer l'hydratation ; mettre a jour l'avancement d'une etape
(`StepProgressUpdate`) ; appliquer une transition de cycle de vie
(`studio_transition_roadmap`, table fermee `ROADMAP_TRANSITIONS`, meme
regle d'autorite que HTTP). Seule la *review* d'une revision de proposition
reste HTTP-only. `studio_prepare_context` reçoit (P6, DEC-0088, voir « Contexte projet
borné ») un champ optionnel additif `roadmap` (`RoadmapContext`, borné, absent
sans roadmap `active`). Budgets et erreurs
structurees comme les autres outils (DEC-0048, sans version par payload).

## Roadmaps et initialisation via MCP (P4/P5, DEC-0087) — implementes
Surface MCP implementee (35 -> 47 outils), sur les memes services que l'API
(DEC-0046). Tout est derive des contrats P1 (`studio.roadmap/v1`) plus le
nouveau contrat neutre `studio.initialization/v1`.
- `studio_get_roadmap(project_id, status?, limit, max_chars)` — lecture :
  synthese des roadmaps + phase/etape courante (premiere etape `available`),
  prochaines etapes `available`, dependances bloquantes, et `pending_proposals`
  (revisions `proposal` `pending` des roadmaps `active` détaillées, statut de la
  proposition). Avec plusieurs roadmaps `active`, `active` reste la plus récemment
  créée (DEC-0453)
  et s'ajoutent `active_count` et `other_active` (≤ 2) ; absents sinon. Absence de roadmap =
  liste vide + position nulle (etat normal). Textes tronques (`truncated`),
  items bornes (`omitted_for_budget`). `max_chars` borne la reponse
  serialisee complete (2026-10-31) : notes des etapes a venir, propositions,
  detail des `other_active`, roadmaps, notes de l'etape courante, etapes a
  venir, criteres puis objectifs sont retires ou raccourcis
  dans cet ordre, comptes dans `trimmed_for_budget`. Une entree `other_active`
  n'est jamais retiree : elle se reduit a `roadmap_id`, `title`,
  `current_step_key`, quitte a depasser un `max_chars` inferieur a environ 1000.
  Additif (2026-12-30) : chaque roadmap detaillee porte sa `version` (attendue
  par `studio_transition_roadmap`) ; chaque etape porte `version`,
  `criteria_checked` (index coches, a partir de 0), `notes` et
  `notes_truncated`. `notes_truncated=true` : texte coupe ou retire, a ne pas
  reecrire ; relire avec un `max_chars` plus grand.
  Additif : `planned_briefs` (`step_key`, `hydration_key`, `fields`) nomme les champs de
  cadre remplis de chaque tache prevue ; absent si aucun, reduit apres le detail des
  autres roadmaps actives. Les etapes non terminees viennent d'abord : la reduction retire
  en premier celles qui sont `done` ou `skipped`. Une proposition qui omet ces champs les
  efface : si `trimmed_for_budget.planned_briefs` est present, la liste est incomplete, relire
  avec un `max_chars` plus grand. Encore present a `max_chars=20000` (le maximum) : ne pas
  reproposer le plan entier, les champs non nommes seraient effaces.
- `studio_propose_roadmap(project_id, document, submit?, idempotency_key?,
  agent_id?, roadmap_id?, base_revision_no?, summary?)` — ecriture : cree un
  `draft`, ou le soumet `proposed` si `submit`. Pour modifier une roadmap
  `draft` existante, passer `roadmap_id` + sa `revision_no` courante dans
  `base_revision_no` : reconciliation sur le meme ID et nouvelle revision
  monotone, `submit=false` garde le brouillon. Une base perimee renvoie
  `version_conflict` avec `server_revision_no`. Une roadmap `proposed` exige
  d'abord `request_changes` par un reviewer habilite (erreur explicite), puis
  revision du draft ; historique, commentaires et liens sont conserves.
  Pour modifier une roadmap
  `active`, passer `roadmap_id` + `base_revision_no` (le `approved_revision_no`
  lu) : la modification devient une revision `pending` a valider par un humain,
  la roadmap n'est pas touchee. Ne cree jamais de Task, n'active jamais,
  n'approuve jamais.
- `studio_transition_roadmap` : `approve`/`activate` hydratent deja les Tasks prevues (DEC-0450) ; `studio_apply_roadmap_hydration` reste valide et idempotent.
- `studio_preview_roadmap_hydration(roadmap_id, step_keys?, limit)` — lecture :
  Tasks `create|reuse|skip` a venir, aucune ecriture ; `applicable=false` hors
  roadmap `active`.
- `studio_apply_roadmap_hydration(roadmap_id, expected_version, step_keys?,
  idempotency_key?)` — ecriture : exige une roadmap `active` et la version lue
  au preview ; rejeu d'une autre clef => `reuse` par `hydration_key`, jamais de
  doublon.
- `studio_update_roadmap_step(roadmap_id, step_key, expected_version, ...)` —
  ecriture bornee (`state_override`, `clear_state_override`, notes,
  `criteria_checked`), appliquee directement meme pour un agent (ne change pas
  la structure) ; `expected_version` = version de l'etape lue au prealable
  (concurrence, comme les routes). `notes` et `criteria_checked` remplacent les
  valeurs enregistrees ; omis, ils ne changent rien. Repond l'etape compacte,
  avec les memes champs que `studio_get_roadmap`, dont la nouvelle `version`.
- `studio_transition_roadmap(roadmap_id, transition, expected_version,
  comment?, agent_id?, idempotency_key?)` — ecriture : `submit`,
  `approve`, `request_changes`, `reject`, `activate`, `complete`, `reopen`,
  `archive` sur la table fermee `ROADMAP_TRANSITIONS`, meme regle
  d'autorite que HTTP (`draft -> proposed` et `draft -> archived` en
  ecriture simple, tout le reste en `admin`/`developer`) ; `comment`
  requis pour `request_changes`, `reject` et `reopen` ; `409
  version_conflict` (avec `server_version`),
  `invalid_state` ; idempotent par `idempotency_key` ; repond le resume
  compact (statut + version).
- `studio_preview_project_initialization(plan)` / `studio_apply_project_
  initialization(plan, idempotency_key?, agent_id?)` — lecture/ecriture sur
  `ProjectInitializationPlan` : projet, roadmap **optionnelle**, tasks,
  ressources Library, bindings runtime. `apply` refuse avant toute ecriture si
  un probleme est bloquant ; resume `created/reused/skipped` identique au
  preview ; replays idempotents. Slug deja pris (meme invisible de
  l'appelant) -> `{error_code: "conflict", message, slug}` (slugs non
  secrets, oracle accepte, DEC-0105) ; un `error_code` inconnu reste le
  fallback generique `{error_code: "error"}`.
Aucun de ces outils n'approuve une *revision* de proposition.
HTTP reste la surface canonique (DEC-0046) : la route `POST .../proposals/{n}/review`
n'a volontairement **aucun** équivalent MCP — le MCP est un sous-ensemble intentionnel,
verrouillé par `tests/mcp/test_uc2b_tools_metadata.py`. En `mode=proposed`, l'apply crée
la roadmap `draft`, lie les Tasks, puis la soumet (P10, voir TECH/02).
Convergence P3/P5 : les outils appellent `studio_api.services.roadmaps` via
`RoadmapServicePort` (adaptateurs sans logique dupliquee ; voir DEC-0087).

## Vault via MCP (P04, additif, DEC-0187) — 54 -> 57 outils
studio_vault_search
studio_vault_read
studio_vault_write

Surface par intention d'agent, sur les memes services que l'API vault
(`TECH/02_API_CONTRACT.md` § Vault, DEC-0046) : la regle d'autorite reste
entierement dans ces services (memberships projet, role pour les statuts
reserves, scan de secrets) ; l'outil ne valide que ses propres bornes et ne
compose aucune logique metier.
- `studio_vault_search(q?, scope?, project_id?, note_type?, status?,
  include_superseded, path?, task_id?, limit, max_chars)` — lecture : meme
  contrat que `GET /vault/search`, bornes `VAULT_SEARCH_*` de
  `studio_contracts.vault` (`limit` 1..50 defaut 10 ; `max_chars`
  500..20000 defaut 6000 ; `path` <= 20 ; `q` <= 1000 caracteres), sinon
  `{error_code: "invalid_argument"}`. Reponse = `VaultSearchResult`
  (`items`, `total`, `truncated`) : chaque hit porte le resume + un extrait,
  jamais le `body`.
- `studio_vault_read(note_id, max_chars)` — lecture : la note complete,
  liens inclus. Le `body` est coupe a `max_chars` (defaut 12000) caracteres et
  `body_truncated` indique la coupe (relire avec un budget plus grand pour la
  suite) ; le `content_hash` reste celui de la note entiere.
- `studio_vault_write(scope, slug, title, body, project_id?, note_id?,
  expected_version?, summary?, note_type?, tags?, links?, anchors?,
  change_summary?, idempotency_key?)` — ecriture : sans `note_id` c'est une
  creation (`VaultNoteCreate`), avec `note_id` une reecriture complete du
  titre et du corps (`VaultNoteUpdate`, `expected_version` **requis**, sinon
  `invalid_argument`). `note_type` ne s'applique qu'a la creation.
  **Pas de parametre `status`** : une note ecrite par un agent est toujours
  `proposed` et `author_type` vaut `agent` — valider, superseder ou archiver
  reste une action humaine (frontiere lecture/ecriture des roles d'agent,
  `.agents/rules/mcp-tools.md`). `idempotency_key` ne vaut que pour une
  creation (DEC-0027) ; l'autorisation est evaluee avant le court-circuit de
  rejeu (DEC-0036). Reponse compacte : `id`, `readable_id`, `slug`,
  `version`, `status`, `author_type` — jamais le `body`.
- Erreurs in-band, meme vocabulaire que les services : `forbidden` (403),
  `missing_search_criteria`, `invalid_argument` (schema/bornes), `404`
  `not_found`, `409 vault_slug_conflict` et `409 version_conflict` (avec
  `server_version`), `422 secret_detected` (jamais la valeur du secret).
  `invalid_argument` couvre les arguments *inconnus* (avant execution) comme
  les valeurs hors contrat et hors bornes (schema, bornes, `expected_version`
  manquant).
Surface volontairement partielle : pas d'arbre (`tree`), pas d'historique de
versions, pas de suppression (l'archivage est un `status`, et l'outil ne le
propose pas) — ces lectures-la restent HTTP. Les trois outils sont exposes
dans le profil `session` (avec `studio_get_decisions` / `studio_add_decision`).

## Resolution workspace locale (additif, DEC-0364/DEC-0366, P2-mcp-local)

`studio_resolve_workspace` — outil **local** du serveur `studio-os-local`
(stdio, sans DB ni `Principal` serveur), lecture seule : il rend l'etat
machine-readable du rattachement du dossier du client a un projet.
Reponse `{status: resolved|unresolved, reason, path, repo_root,
repository_key, project_id: UUID|null, project_slug, created, cached,
detail, source: roots|cwd, roots: [...]}` (`repository_key` = cle
normalisee du premier remote utilisable, `null` si aucun ; `reason` =
motif machine-readable : `resolved`, `not_found`, `ambiguous`,
`no_git_remote`, `not_a_repo`, `not_initialized`, `no_roots`,
`roots_list_failed`, ...). Aucune ecriture serveur et aucun workspace
cree : un dossier non resolu ne rend qu'un motif explicite ; seul le
registre local des depots detectes (machine-locale) est alimente.

Rattachement a l'initialisation : si le client declare la capacite roots,
le serveur appelle `roots/list` et resout chaque root `file://` (les
autres schemes sont ignores, sans branche par harnais) ; sinon il resout
le repertoire de lancement. `notifications/roots/list_changed` re-resout.
Le premier appel a l'outil apres l'initialisation rafraichit aussi l'etat
si le rafraichissement d'initialisation n'a pas encore abouti ; les
instructions statiques du serveur decrivent le mecanisme (elles ne portent
pas le resultat, fige avant la connexion).

Le MCP distant (VPS) reste **sans etat workspace** : chaque appel porte un
`project_id` explicite et la membership est re-verifiee a chaque appel
(DEC-0366, DEC-0364) — aucune resolution implicite cote serveur.
