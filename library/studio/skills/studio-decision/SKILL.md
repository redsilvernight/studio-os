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

## Fondatrice
Une décision que toute session du projet (ou du studio) doit connaître avant d'agir : contrainte non négociable, choix d'architecture ou de méthode qui vaut partout. Elle est alors livrée d'office, d'où une limite de 10 validées par portée : la plupart des décisions n'en sont pas.
1. Chercher celles qui existent : `foundational_status` et `foundational_summary` dans `studio_get_decisions`, avec `project_id` pour le projet, sans pour le studio (absents : pas fondatrice). Contradiction : la signaler, ne pas en ajouter une.
2. Suggérer dans le chat : le numéro, la raison, un résumé autonome de 500 caractères au plus, formulé comme une consigne. Le mettre aussi en fin de `body` à la création.
3. Un humain la propose sur l'écran Décisions du dashboard, puis un responsable du studio la valide, une fois la décision acceptée. Aucun outil MCP ne le fait : ne jamais la dire fondatrice avant sa validation.

Écran sans cette action (serveur plus ancien) : elle reste une décision ordinaire, toujours valable.

## Résoudre (droit admin requis, sur demande)
`studio_accept_decision`, `studio_refuse_decision` ou `studio_supersede_decision(superseded_by?)`. Refus du serveur : le signaler, ne pas contourner.
