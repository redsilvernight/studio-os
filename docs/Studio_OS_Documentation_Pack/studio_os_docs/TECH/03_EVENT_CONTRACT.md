# Event Contract v2

## Envelope
```json
{
  "event_id": "uuid",
  "event_type": "task.started",
  "project_id": "uuid-or-null",
  "task_id": "uuid-or-null",
  "machine_id": "uuid-or-null",
  "actor_type": "user|agent|system",
  "actor_id": "uuid",
  "client_timestamp": "ISO8601",
  "server_timestamp": "ISO8601",
  "payload": {},
  "schema_version": 1
}
```

Acces en lecture (DEC-0103, NEUTRE pour ce contrat : enveloppe et
`schema_version` inchanges) : la livraison d'un event — `GET /events`
(polling) comme `GET /events/stream` (SSE) — suit l'acces au projet de
l'event (`project_id`) : membership du User appelant ou role `admin`.
**Contrat v2 (`EVENT_SCHEMA_VERSION = 2`, migration Alembic `0043`,
reversible) : `project_id` peut etre null, mais alors uniquement pour un
event `library.*` de scope Studio (garanti par le CHECK
`ck_events_project_scope` : sans projet ⇒ type `library.*`) — un evenement
Studio unique, sans projet, visible par tout principal authentifie, meme
sans membership, sans jamais exposer les lignes d'un autre projet. Avec un
filtre `project`, seuls les events du projet sont retournes par defaut —
les deployes parsent `project_id` comme un UUID non nul — et les events
sans projet ne s'y ajoutent qu'en opt-in (`include_global=true`, sur
`GET /events` comme sur le stream) ; sans filtre, les projets accessibles
plus les events sans projet ; le flux SSE sans `project` ne porte que les
events sans projet. Emettre un event (`POST /events`) exige toujours
l'acces au projet, controle avant la deduplication `event_id` — le chemin
public refuse un `project_id` null (`422 project_required`), seuls les
emetteurs serveur internes posent des events sans projet. Le retrait d'une
membership produit un signal strictement interne au serveur (fermeture des
flux SSE concernes) ; ce n'est **pas** un type d'event et il n'est jamais
persiste dans le journal. Regles : `TECH/02_API_CONTRACT.md` section
Realtime et `TECH/04_AUTH_SYNC_CONTRACT.md` section Autorisation.

## Types
project.created

task.created, task.started, task.updated, task.blocked, task.completed, task.linked, task.unlinked

session.started, session.ended

resource.claimed, resource.renewed, resource.released, resource.conflict

decision.proposed, decision.created, decision.accepted, decision.superseded (DEC-0098), decision.refused (additif, `proposed -> refused`)
(payload `decision.superseded` et `decision.refused` : cle optionnelle `reason`, presente
seulement si le motif est non vide ; un consommateur peut l'ignorer)

agent.started, agent.stopped

ai_work.started, ai_work.completed, ai_work.failed, ai_work.review_requested, ai_work.approved, ai_work.changes_requested

git.commit, git.branch.changed, git.pr.opened, git.pr.merged

graph.updated, memory.proposed, memory.updated

godot.started, godot.stopped

recording.started, recording.finished, recording.marker.created

build.started, build.succeeded, build.failed

producer.job.requested, producer.job.completed, producer.job.failed

transfer.created, transfer.uploading, transfer.ready, transfer.downloaded, transfer.expired, transfer.deleted

library.version.created, library.version.activated, library.resource.deprecated, library.lock.set, library.lock.released

roadmap.created, roadmap.updated, roadmap.proposed, roadmap.approved, roadmap.changes_requested, roadmap.rejected, roadmap.activated, roadmap.completed, roadmap.archived, roadmap.hydrated, roadmap.assigned

`roadmap.assigned` (additif, T5) : `payload` = `roadmap_id`, `revision_no`, `status`,
`assignee_user_id` (`null` = attribution retiree).

marketing.candidate.created, marketing.post.published

coordination.heads_up, coordination.question, coordination.blocked_by, coordination.handoff (C3, additif, DEC-0157) — signaux inter-sessions ; emis uniquement par `POST /api/v1/coordination` / `studio_coordinate` (le chemin generique `POST /events` les refuse : `422 coordination_reserved`). Cible `task_id` (colonne de l'event), payload : `intent`, `task_id`, `from_session_id`, `text` (<= 280), `refs{task_ids,decision_ids,paths}`, `session_id?`, `in_reply_to?`. Lecture uniquement via `studio_sync`. Reponse humaine : `POST /api/v1/coordination/reply` emet un `coordination.heads_up` d'acteur `user`, sans `from_session_id`, avec `in_reply_to`.

## Emission serveur GitHub/Producer (etape 9.1, DEC-0059)

`git.branch.changed`, `git.commit`, `git.pr.opened`, `git.pr.merged` et
`build.*` existaient deja comme types mais n'etaient emis par personne
cote serveur : ils le sont desormais par l'ingress GitHub (webhook +
worker de reconciliation), avec `actor_type="system"`,
`actor_id = GitHubIntegration.id`, `machine_id = null` (chemin serveur de
confiance, jamais `resolve_event_identity`). `producer.job.*` sont emis
par le Producer a chaque job. `payload.source` (`github_webhook` /
`github_reconcile`) distingue l'origine serveur du watcher local
(DEC-0032) ; `commit_sha` permet la deduplication a la lecture. Cles
`payload` documentees (additif, ignorables) : `push` ->
`git.branch.changed` (`branch`, `deleted`) puis `git.commit` (`branch`,
`commit_sha`, `message`, `author`) ; `pull_request` -> `pr_number`,
`title`, `head_branch`, `base_branch`, `head_sha`, `merge_commit_sha`,
`author`, `html_url` ; `workflow_run` -> `build_id`, `workflow_run_id`,
`workflow_name`, `branch`, `commit_sha`, `pr_number`, `conclusion`,
`html_url` ; `producer.job.*` -> `job_id`, `kind`, `status`.

## Compatibilite
Ajouter des champs est permis si les anciens clients peuvent les ignorer. Un changement incompatible exige une nouvelle version de schema.

## Note P1 (DEC-0064) — contrat v2 : un evenement Studio unique, sans projet
Les types `library.*` sont emis cote serveur. Depuis le contrat v2
(`EVENT_SCHEMA_VERSION = 2`, migration Alembic `0043` reversible :
`events.project_id` nullable + CHECK `ck_events_project_scope`), une
ressource de scope projet emet vers son projet (`project_id` renseigne) ;
une ressource Studio, partagee par tous les projets, emet **un evenement
unique sans projet** (`project_id` null, `schema_version: 2`, `event_id`
derive de `(resource, type, ref, occurrence)` sans suffixe projet) — plus
de fan-out d'un evenement par projet non archive ; un watcher par projet
le voit via l'opt-in `include_global=true` (`GET /events` et SSE). Les
verrous portent le
projet verrouille dans le `payload` (`project_id`, pas dans l'enveloppe).
Le scope User reste prive et n'emet rien, audite par les lignes de version
(`created_by_user_id`, `created_at`) et l'AIWorkLog explicite de l'agent.
`library.version.activated` et `library.resource.deprecated` derivent leur
`event_id` du compteur `version` de la ressource : activer v2, v1 puis v2
emet trois evenements distincts.

## Note Roadmaps P1 (DEC-0084/DEC-0085) — emis par P2/P3 (DEC-0086)
Les types `roadmap.*` sont additifs et emis cote serveur depuis P2/P3
(`stage_event` + `finish` : l'evenement est insere dans la meme transaction que
l'etat, puis diffuse apres commit), `actor_type`/`actor_id` = identite du `Principal`
(`agent` si un `agent_id` rattache a la machine est declare). Cles `payload`
documentees (ignorables) : `roadmap_id`, `revision_no`, `status`,
`transition`, `scope` (`roadmap|revision`, sur `proposed` depuis P8 — proposition
de revision — et sur `approved`/`changes_requested`/`rejected`), `base_revision_no`,
`comment` (sur les decisions de relecture) ; `roadmap.hydrated` -> `counts`
(`create`/`reuse`/`skip`). Apres `approve`/`activate`, `roadmap.hydrated`
suit `roadmap.approved|activated` dans la meme transaction (emis seulement si `create` > 0). Aucun couplage au Git Watcher : la progression se lit dans les
Tasks, jamais dans `task.*`/`project.created` (`project.created` declare mais non emis).

## Liens entre taches (additif)
`task.linked` (creation) et `task.unlinked` (suppression) : payload
`from_task_id`, `to_task_id`, `kind` (`follows|related`), plus `status` et
`version` de la tache visee ; `task_id` = tache sur laquelle l'operation a ete
appelee (pour `related`, elle peut etre `to_task_id`). Un rejeu sans changement
n'emet rien. Compatibilite : `EventType` est un enum ferme, un `studio-client`
anterieur rejette une page d'evenements contenant ces types ; mettre a jour
client et daemon avec le serveur, avant la premiere creation de lien.

## Emission serveur Tasks
Les ecritures de Task (HTTP et MCP, meme service) emettent leur evenement dans
la meme transaction que l'etat (`stage_event`), diffuse apres commit sur le flux
SSE du projet : `task.created` (creation unitaire ; l'hydratation de Roadmap
n'emet que `roadmap.hydrated`), `task.started` (claim), `task.updated`
(release, ou update sans changement de statut), `task.started`/`task.blocked`/
`task.completed` (update qui change le statut vers `in_progress`/`blocked`/
`completed`). Un re-claim par la meme machine sur une tache encore
`in_progress` avec le meme `agent_id` est un no-op : aucun evenement n'est
reemis et la `version` ne bouge pas (idempotence de rejeu, DEC-0160 ; le
re-claim d'une tache liberee, bloquee ou terminee reemet `task.started`).
Un refus (409, 403) n'emet rien. `actor_type="agent"` si
l'`agent_id` du claim (ou de la Task) est rattache a la machine appelante,
sinon `user`. Cles `payload` documentees (ignorables) : `status`, `version`,
`transition` (`created|claimed|released|updated`), `previous_status`.

## Emission serveur Claims (additif)
Les ecritures de ResourceClaim (HTTP et MCP, meme service) emettent leur
evenement dans la meme transaction que l'etat (`stage_event`), diffuse apres
commit : `resource.claimed` (creation ; un rejeu `Idempotency-Key` n'emet
rien), `resource.renewed` (renouvellement ; renouveler une reservation deja
liberee la laisse liberee, sans ecriture ni evenement), `resource.released` (liberation ;
une seconde liberation d'une reservation deja liberee n'ecrit ni n'emet rien).
`resource.conflict` reste emis en plus de `resource.claimed` lors d'un
chevauchement. Un refus (403, 404) n'emet rien. `task_id` = celui de la
reservation. `actor_type="agent"` si l'agent de la reservation est rattache a
la machine appelante, sinon `user`. Exception serveur (expiration de lancement,
tache 63a909ea) : la liberation d'office emet `resource.released` avec
`actor_type="system"` et `machine_id`/`actor_id` = machine cible qui tenait la
reservation, jamais la machine de l'appelant qui a declenche l'expiration ;
l'`event_id` est deterministe par reservation, donc deux declencheurs d'expiration
concurrents convergent sur un seul evenement. Cles `payload` documentees (ignorables) :
`claim_id`, `resource_path`, `resource_type`, `status`,
`claimed_by_machine_id`, `expires_at`, `previous_status` (sur `released`).

## Emission serveur TaskLaunch (AIB R2, additif, contrat fige)
Les transitions d'un `TaskLaunch` (02_API_CONTRACT « Task launches ») emettent leur
evenement dans la meme transaction que l'etat (`stage_event`) : `task_launch.requested`
(creation ; un rejeu `Idempotency-Key` n'emet rien), `task_launch.accepted`,
`task_launch.rejected`, `task_launch.cancelled`, `task_launch.expired`, et
`task_launch.finished` (`succeeded` ou `failed`). `preparing` et `running` sont lisibles
par l'etat, sans evenement dedie. `schema_version` inchange (types nouveaux, ignorables par un
ancien client). Un refus (403, 409) n'emet rien ; un tirage n'emet rien. `task_id` = celui du
lancement ; `actor_type="user"` pour `requested`/`cancelled`, `agent` pour les rapports de la
machine, `system` pour `expired`. `payload` (ignorables) : `launch_id`, `machine_id`,
`harness_id`, `status`, `previous_status`, `reason_code` ; jamais de texte libre ni de sortie.
L'expiration serveur peut aussi fermer la session liee et liberer les claims
tenus par la machine cible (tache 63a909ea) : `session.ended`
(`payload.reason = "launch_expired"`, `actor_type="system"`, `machine_id` = machine
cible, meme `event_id` derive que la fin de session correspondante) et
`resource.released` (voir « Emission serveur Claims »), commis dans la meme
transaction que `task_launch.expired`.
