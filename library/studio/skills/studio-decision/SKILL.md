---
kind: skill
stable_key: studio-decision
scope: studio
description: "Enregistrer une décision qui contraint la suite du projet (architecture, contrat, méthode). À charger quand un choix doit survivre à la session."
---

# Studio Decision

## Quoi enregistrer
Seulement un choix qui contraint le travail futur. Pas de note de travail passagère ni d'état de tâche. Savoir pratique (piège, recette) : skill `studio-vault`.

## Proposer
1. Vérifier qu'elle n'existe pas déjà (`studio_get_decisions`).
2. `studio_add_decision(title, body, project_id, task_id?, idempotency_key)` : `body` = contexte, choix, raison, conséquences. Le serveur attribue le numéro ; la décision naît `proposed`.

## Résoudre (droit admin requis, sur demande)
`studio_accept_decision`, `studio_refuse_decision` ou `studio_supersede_decision(superseded_by?)`. Refus du serveur : le signaler, ne pas contourner.
