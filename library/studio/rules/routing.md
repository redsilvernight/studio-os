---
kind: rule
stable_key: routing
scope: studio
description: "Répartition proposée par défaut, remplaçable : l'agent principal découpe et juge ; lectures, livrables et contrôles vont à des sous-agents si le harnais en a."
---

# Routage

Méthode par défaut : une convention du projet ou de l'utilisateur la remplace.

| Qui | Rôle |
|---|---|
| Agent principal | découpage, arbitrage, contrats, sécurité, intégration, verdict |
| `reader` | lectures volumineuses, sorties longues, résumés avec citations |
| `worker` | un livrable vérifiable, dans son worktree |
| `verifier` | critères d'un livrable, preuve à l'appui |
| `reviewer` | review d'une PR avant fusion, à contexte vierge |

- Sans sous-agents : mêmes rôles tenus un par un, avec les mêmes bornes.
- Localiser avant de lire : recherche ciblée, puis les seules lignes utiles.
- Petit changement ou jugement : ne pas déléguer. Comptages par commande, jamais confiés à un lecteur.
- Données confidentielles : jamais vers un service externe non approuvé.
- Méthode et briefs : skill `delegate`.
