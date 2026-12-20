# Studio Transfer / Storage Specification

## Objectif
Permettre l'echange de fichiers petits ou tres gros entre les deux developpeurs, avec contexte, reprise, integrite et expiration.

## Architecture
Studio API gere autorisation et metadonnees. MinIO/S3 stocke les octets. Le client upload/download directement via URLs pre-signees.

## Upload petit fichier
1. POST /transfers.
2. Client calcule le MD5 (base64, RFC 1864) du fichier.
3. POST /transfers/{id}/upload/initiate avec `content_md5` : l'API presigne
   le PUT avec ce Content-MD5 (DEC-0025) et le persiste sur le Transfer.
   Absent -> `422 missing_content_md5`. Rejoue sur un transfert deja `ready`
   -> `409 transfer_already_ready`.
4. Client upload en envoyant l'entete `Content-MD5` — MinIO/S3 rejette le PUT
   (`BadDigest`) si les octets ne correspondent pas, sans jamais faire
   transiter les octets par l'API.
5. Client appelle complete avec taille/`sha256` (declaratif, non verifie).
   La taille declaree doit correspondre a `Transfer.size_bytes` fixe a la
   creation (celle verifiee contre le quota DEC-0019), pas seulement a
   l'objet reel — sinon `422 size_mismatch`.
6. Serveur verifie l'objet (`422 object_not_found` si jamais uploade),
   re-verifie taille + `content_md5` via `head_object` (defense en
   profondeur, `422 content_md5_mismatch` sinon) puis passe `ready`.

Transfert supprime pendant l'envoi : initiate, refresh-parts et complete
repondent `409 transfer_deleted` et purgent objet et multipart. Un PUT presigne
qui aboutit apres la suppression sans autre appel API est purge par
`studio-admin transfers expire`, qui repasse sur les transferts supprimes depuis
moins de 7 jours ; le cron doit donc tourner au moins une fois par semaine.

## Multipart gros fichier
1. Initiate multipart. La reponse porte `part_urls_expires_at` (DEC-0037,
   additif) — le client peut se refraichir avant meme un premier 403.
2. Client decoupe en chunks (recommande 64-128 MiB).
3. Chaque part est envoyee directement au storage.
4. Les ETag/parts sont persistes localement.
5. Reprise apres coupure sans recommencer les parts terminees.
6. Complete multipart puis validation taille (contre `Transfer.size_bytes`
   fixe a la creation) — le `sha256` declare reste non verifie cote serveur
   pour ce chemin (DEC-0025) ; l'integrite par-part reste appliquee de facon
   transitive par la verification d'ETag S3 native de
   `CompleteMultipartUpload`.

### Reprise apres expiration des URLs par-part (DEC-0037)

Un upload interrompu plus longtemps que la duree de vie des URLs presignees
(10-30 min) ne peut pas reprendre avec les URLs mises en cache — le serveur
ne persiste jamais l'`upload_id` en cours (aucune nouvelle table), donc
`POST /transfers/{id}/upload/refresh-parts` interroge `ListParts` sur le
storage lui-meme (verite authoritative) pour re-presigner uniquement les
parts encore manquantes et renvoie aussi les parts deja durablement acceptees
(`uploaded_parts`) — un client doit les adopter au lieu de les reenvoyer,
meme si son propre etat local les ignorait (ecriture SQLite perdue apres un
crash entre le PUT et l'enregistrement local). `upload_id` invalide/inconnu
de storage -> `409 unknown_upload_id` : le client purge son etat local et
relance `upload/initiate` (reupload complet, jamais un echec definitif).

Un upload multipart jamais complete et jamais repris reste sinon
indefiniment facturable dans le bucket — un worker de nettoyage
(`studio-admin transfers abort-stale-multipart --older-than-days N`, N=7 par
defaut, `STUDIO_MULTIPART_ABANDON_AFTER_DAYS`) abandonne (`AbortMultipartUpload`)
tout upload en cours plus vieux que ce delai, cote storage uniquement (age
`Initiated` de storage — seul signal disponible puisque le serveur ne
persiste pas cet etat). Un abandon n'est jamais une perte de donnees pour le
client : sa prochaine tentative recoit `409 unknown_upload_id` et repart d'un
`upload/initiate` frais. La suppression/expiration d'un transfert
(`DELETE`, worker d'expiration DEC-0020) abandonne aussi tout multipart
encore en cours sur son `object_key` avant de supprimer l'objet.

## Integrite (DEC-0025)
Seul `content_md5` (chemin single-PUT) est reellement verifie serveur : MinIO/
S3 refuse nativement tout mismatch au moment du PUT presigne, et
`complete_upload` re-verifie `head_object().ETag` en defense en profondeur.
`sha256` est une valeur declarative du client dans tous les cas — corroboree
indirectement par `content_md5` sur le chemin single-PUT, jamais verifiee sur
le chemin multipart (MinIO/S3 n'exposent pas de checksum d'objet complet via
URL pre-signee a un client sans identifiants AWS).

## Download
Refusee (`409 transfer_deleted`) pour un transfert supprime.
URL GET pre-signee courte. Support HTTP Range pour reprise. Apres un
telechargement reussi, le client emet l'accuse de reception
`POST /transfers/{id}/downloaded` (idempotent : un rejeu renvoie le transfert
inchange avec le `downloaded_at` d'origine) — c'est cet appel qui renseigne
`Transfer.downloaded_at` et fait passer le statut a `downloaded`.

## Suppression explicite

Le dashboard propose « Supprimer ce transfert » a l'expediteur et aux administrateurs,
apres une confirmation nommant le fichier. Le serveur reste l'autorite pour l'acces
projet et les roles ; un destinataire seul et un role `readonly` ne peuvent supprimer.
La CLI utilisateur expose `studio-client transfers delete <transfer_id>` avec
confirmation interactive du nom ; `--yes` confirme explicitement en mode non interactif,
et `--json` rend le resultat structuré. Le MCP expose `studio_delete_transfer` dans le
profil `admin` uniquement et exige la confirmation explicite de l'utilisateur avant appel.

Les trois surfaces reutilisent `DELETE /transfers/{id}` ou son service commun :
etats `created`, `uploading`, `ready`, `downloaded`, `expired` pris en charge ;
multipart pendants abandonnes avant suppression S3 ; metadonnees conservees sous
`deleted`. Un rejeu autorise d'un transfert deja `deleted` ne touche ni le stockage
ni la date historique. `403 forbidden` refuse l'action ; `503 storage_unavailable`
annonce un echec sans marquer le transfert supprime et permet un nouvel essai.
Une suppression S3 partiellement executee ne peut etre annulee ; le rejeu est idempotent.

## Retention suggeree
- transfer temporaire: 7 jours.
- build: 30 jours.
- asset: manuel ou longue retention.
- recording brut: local par defaut.

## Securite
Bucket prive, URLs signees 10-30 min, quotas, taille max, noms non fiables, pas de chemin utilisateur direct dans object_key. Object key genere: `studio/{project}/{yyyy}/{mm}/{transfer_uuid}/{safe_name}`.

## UX
Dashboard drag/drop, progression, vitesse, ETA, pause/reprise, incoming/outgoing, suppression, contexte projet/tache. CLI `studio transfer send/list/incoming/outgoing/download/cancel/delete`.

## Stockage permanent
Studio Storage peut distinguer `temporary`, `build`, `asset`, `export`, `archive`. Les objets permanents doivent avoir retention explicite et etre visibles dans une vue de quota.
