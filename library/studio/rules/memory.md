---
kind: rule
stable_key: memory
scope: studio
description: "Où ranger un fait : état dans les tâches, décision dans les décisions, savoir durable dans le vault Studio OS ; jamais de doublon."
---

# Mémoire

| Fait | Où |
|---|---|
| État : tâches, avancement, coordination | Studio OS (skill `studio-task`) |
| Décision d'architecture, de contrat ou de méthode | décision (skill `studio-decision`) |
| Piège, recette, convention du projet en cours | vault, `scope="project"` (skill `studio-vault`) |
| Convention commune à tous les projets du studio | vault, `scope="studio"` |
| Préférence personnelle hors projet | mémoire personnelle si le poste en a une, sinon rien |

- Un fait à un seul endroit ; `project_id` = celui de la session.
- Lire le vault avant de toucher une zone inconnue.
- Fin de tâche : un fait durable appris → une note ; sinon rien.
- Jamais de secret. Projet non suivi : documentation du dépôt, sur accord.
