# Bibliothèque studio

Définitions communes à tous les utilisateurs de Studio OS, pensées pour un poste à **un seul agent IA** (Claude Code, Codex ou OpenCode, sans autre infrastructure). Source de référence du catalogue `platform`, en lecture seule pour les studios.

## Contenu
| Kind | Dossier | Clés |
|---|---|---|
| rule | `rules/` | `core`, `git-flow`, `studio-protocol` (source `.studio/studio-protocol.md`), `routing`, `memory`, `code-minimal` |
| skill | `skills/<clé>/SKILL.md` | `next`, `phase`, `delegate`, `new-project`, `release`, `review-pr`, `roadmap-builder`, `workstation-setup`, `studio-analyse`, `studio-context`, `studio-decision`, `studio-execution`, `studio-handoff`, `studio-library`, `studio-task`, `studio-transfer`, `studio-vault` |
| agent_definition | `agents/` | `reader`, `worker`, `verifier`, `reviewer` |
| workflow | `workflows/` | `task`, `hotfix`, `phase`, `new-project`, `release` |
| hook | `hooks/` | `git-guard`, `session-start`, `stop-check` |

## Format
Markdown avec frontmatter YAML : `kind`, `stable_key`, `scope`, puis les champs du schéma du kind (`description` ou `summary`, `requirements`, `participants`, `event`…). Le corps est le texte de la rule ou du skill, l'`intended_use` d'un agent. Un hook référence ses scripts (`hooks/<clé>.ps1`) par `file`.

## Principes
- Neutre : aucun fournisseur, modèle, chemin personnel ni outil hors Studio OS, Git et `gh`. Un agent métier déclare ses outils dans `## Prérequis`, avec un repli.
- Sans sous-agents : le découpage reste, l'agent principal enchaîne les livrables.
- Hooks en PowerShell 7 (`os: any`) ; blocage = code 2 et message sur stderr ; commande lue dans `tool_input.command` ou `args.command`.

## Surcouche utilisateur
Le scope `user` masque le scope `studio` à `kind` + `stable_key` égaux (DEC-0065). Une infrastructure personnelle (mémoire externe, coprocesseur local, équipe d'agents) se décrit dans une bibliothèque `user` qui redéfinit seulement les clés à changer (`routing`, `memory`, `delegate`, hooks…), hors de ce dépôt.

## Publication
`studio_publish_definition` refuse le scope `platform` (`platform_read_only`). Régénérer le paquet (`python scripts/library_packages.py build`), le commiter, puis, côté opérateur avec accès à la base : `uv run --all-packages python scripts/library_import.py platform` (une nouvelle version, activée aussitôt, par définition changée). Ensuite, sur chaque poste : `studio-client skills sync`, `studio-client hooks-library sync --consent <clé>`, `studio-client adapters check --project-id <id>`.
