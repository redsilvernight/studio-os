---
kind: rule
stable_key: git-flow
scope: studio
description: "Flux Git proposé par défaut, remplaçable : branches task, roadmap et hotfix, review avant fusion, nettoyage sur accord unique, commandes destructives interdites."
---

# Flux Git

Méthode par défaut : une convention écrite du dépôt la remplace. Les interdits restent.

- Branches protégées : `master` (ou `main`), `dev`, `roadmap/*`, `deploy/*`.
- `task/<nom>` depuis `dev` → PR vers `dev` ; tâche d'une roadmap : depuis `roadmap/<nom>` et PR vers elle. Roadmap terminée : PR vers `dev`.
- `hotfix/<nom>` depuis `master` → PR vers `master` → report dans `dev` et les roadmaps ouvertes → merge de `master` dans `deploy/*`.
- `deploy/<cible>` (si le projet en a) = `master` + sa couche de déploiement, mise à jour par merge de `master` seulement.
- Un worktree par branche de travail ; jamais de changement de branche dans le checkout principal pendant une tâche.
- Avant fusion : review par un relecteur distinct de l'auteur (agent `reviewer`), sauf changement trivial (texte, commentaire, mise en forme) ; un hotfix est toujours relu.
- Accord unique : la demande de push ou de PR liste les branches et worktrees à supprimer après fusion ; ce seul accord couvre fusion et nettoyage.
- Après fusion : `git worktree remove`, `git branch -d` depuis la branche cible, `git push origin --delete`.
- Travail abandonné avec commits : le signaler, ne jamais forcer sa suppression.
- Interdits : `reset --hard`, `push --force` (et `+ref`, `--mirror`), push direct sur `master`, `branch -D`, `clean -fdx`.
- Validation : CI lue réellement si le projet en a une (aucun run = non validé), sinon checks locaux cités avec leur résultat.
