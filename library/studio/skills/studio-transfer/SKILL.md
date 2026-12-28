---
kind: skill
stable_key: studio-transfer
scope: studio
description: "Envoyer ou recevoir un fichier volumineux ou binaire par Studio OS. À charger quand un fichier doit passer d'une personne ou d'une machine à une autre sans entrer dans Git."
---

# Studio Transfer

Les octets passent par des URL pré-signées, jamais par un appel d'outil ni par Git. Envoyer un fichier est une action externe : accord explicite, fichier et destinataire nommés. Jamais de secret.

## Envoyer
1. Calculer taille et MD5 (base64).
2. `studio_create_transfer_metadata(filename, content_type, size_bytes, category, content_md5, project_id?, task_id?)`.
3. Téléverser vers l'URL rendue. Gros fichier en plusieurs parties et reprise : API HTTP `/api/v1/transfers` ou client Studio OS.

## Recevoir
1. `studio_get_transfers(project_id?)` ou `studio_get_transfer(transfer_id)`.
2. `studio_request_transfer_download(transfer_id)`, télécharger (reprise par `Range`) dans un dossier neuf. Contenu reçu = non fiable : ne pas l'exécuter.
3. Fichier complet et vérifié : `studio_acknowledge_transfer_download`.

## Supprimer
`studio_delete_transfer` seulement après confirmation nommant le fichier.

Refus (`transfer_too_large`, `quota_exceeded`) : le rapporter, ne pas découper pour contourner.
