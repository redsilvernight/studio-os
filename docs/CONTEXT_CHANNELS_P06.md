# Canaux d'injection de contexte : audit P06

Mesures du 2026-12-21 sur un poste, harnais Claude Code, dépôt Studio OS. Les tailles
sont en **caractères** (pas en tokens), fins de ligne normalisées.

## Méthode

| Repère | Source de la mesure |
|---|---|
| T | Transcripts JSONL locaux du harnais : contenu réellement injecté (`instructions`, `hook_additional_context`, `nested_memory`, résultats d'outils MCP). Fenêtre de 3 jours pour les hooks, 14 jours pour les rules lazy et `start_work`. |
| A | Appels en lecture seule à `studio_prepare_context` (objectif : cet audit) ; longueur du JSON renvoyé. |
| F | Longueur du fichier du worktree (P03/P04 inclus). |

Limites :

- A et T viennent du serveur déployé, dont la version n'a pas été vérifiée. Le code
  P03/P04 du worktree n'a pas été mesuré à l'exécution.
- `studio_start_work` n'a pas été appelé (écriture) : seuls les appels passés sont mesurés.
- Codex et OpenCode (`AGENTS.md`, leurs hooks) n'ont pas été mesurés.

## Canaux

| Canal | Quand | Taille | Mesure | Rôle |
|---|---|---|---|---|
| `~/.claude/CLAUDE.md` + 11 rules globales | chaque session et sous-agent | 28 498 | T | Conventions du poste et de la personne |
| `CLAUDE.md` + `.studio/studio-protocol.md` + `.claude/CLAUDE.md` | chaque session et sous-agent | 2 759 (1 287 + 1 247 + 225) | T | Invariants du dépôt, protocole Studio, skill graphify |
| `.claude/rules/*.md` (7, portée `paths`) | à la lecture d'un fichier concerné | 1 366 à 4 234 chacune ; 15 282 pour les 7 fichiers | T, F | Conventions de code par zone |
| Hook SessionStart (ligne Studio) | ouverture de session | médiane 183, max 546 | T | `project_id`, `agent_id`, branche, hub, jobs |
| Hook UserPromptSubmit (rappel mémoire) | chaque message « projet » | médiane 308 | T | Rappel : lire AI-Memory et le contexte Studio |
| Graphify (PreToolUse) | 1 fois par session/worktree/commit | médiane 2 227, max 3 532 (plafond 3 600) ; rappel seul 190 à 400 | T | Relations de code avant exploration |
| `studio_prepare_context`, `max_chars=3000` | à la demande | 7 207 sérialisés (rules 635, skills 807, tâches liées 3 487) | A | Contexte de tâche en lecture seule |
| `studio_prepare_context`, défaut 12 000 | à la demande | 20 593 sérialisés (rules 1 770, skills 1 949, tâches liées 5 913) | A | Idem |
| `studio_start_work` | 1 fois par tâche suivie | médiane 4 852, max 23 279 (317 appels) | T | Claim, session, contexte, sync |
| Définitions d'agents `.claude/agents/` | prompt système du sous-agent lancé | 4 293 à 61 365 | F | Rôle du sous-agent |
| Skills `.claude/skills/*/SKILL.md` | à l'invocation | 1 433 à 6 034 ; graphify 41 933 | F | Procédures |

Canaux du harnais, hors périmètre Studio, présents aussi (JSON d'attachement, T) : liste des
skills 23 861, outils différés 28 221, instructions MCP 21 890, liste des agents 7 461 (médianes).

`max_chars` borne le texte libre (`chars_used`), pas le JSON : un budget de 3 000 produit
7 207 caractères, un budget de 12 000 en produit 20 593.

Code du worktree (non mesuré à l'exécution) : réserves de budget roadmap 25 %, library
(rules + skills) 25 %, notes 20 %, ai_work 15 %, liens de tâches 10 % ; 1 500 caractères
maximum par texte ; `fit_start_work` retire en dernier la dernière rule et le dernier skill.

## Doublons : décisions

« Proposition » : rien n'a été modifié, ni dans le dépôt ni hors dépôt.

| # | Doublon | Coût mesuré | Décision |
|---|---|---|---|
| 1 | Skill graphify complet recopié dans `studio-architect`, `studio-tester`, `sync-debugger`, `contract-guardian` | environ 42 000 à 46 000 en fin de chacun de ces 4 prompts (sur 53 000 à 61 000) | **Supprimer** (proposition prioritaire) : retirer ce skill des définitions d'agents dans la Library, le citer par son nom, puis régénérer les projections. |
| 2 | Rule `studio-protocol` : projection globale `~/.claude/rules/` et `.studio/studio-protocol.md` | 1 247 par session, texte identique hors front matter | **Supprimer** (proposition) la projection globale via la Library si les autres dépôts suivis ont leur `.studio/`. Sinon conserver : elle couvre les dépôts sans protocole local. |
| 3 | Section « Hygiène des fichiers produits par les agents » dans `~/.claude/CLAUDE.md` et `rules/workstation.md` | 1 285 par session | **Supprimer** (proposition) l'une des deux copies ; garder celle de `workstation`. |
| 4 | Rules renvoyées par `prepare_context` / `start_work` (`memory`, `contracts`, `database`, `mcp-tools`, `routing`, `git-flow`, etc.) déjà projetées dans les fichiers | 635 (budget 3 000) à 1 770 (budget 12 000), sur la part réservée à la library | **Justifié côté serveur** : sert les harnais sans chargement par portée et les projections périmées. **Proposition** : paramètre permettant au harnais de déclarer les clés déjà projetées pour ne pas les renvoyer (`known_ids` ne s'applique pas aux rules dans `_pick_library`). |
| 5 | Skill `studio-task` renvoyé en extrait par `prepare_context`, alors qu'il est listé et lisible localement | jusqu'à 1 500 | Même décision et même paramètre que le n° 4. |
| 6 | `start_work` : `task` (enveloppe) et `prepared_context.task` portent la même description | médiane 347, max 1 500 caractères communs (117 appels) | **Supprimer** (proposition) : l'enveloppe porte la version et l'état, la description n'est utile qu'une fois. Changement de contrat à valider. |
| 7 | Règle « Graphify d'abord » : rules `graphify-routing`, `routing`, `memory`, `workstation`, puis hook PreToolUse | non isolé | **Proposition** : garder `graphify-routing` comme texte de référence, réduire les autres à une ligne de renvoi. Le hook est justifié : il apporte des relations, pas la règle. |
| 8 | Rappel mémoire du hook UserPromptSubmit, déjà dans la rule `memory` | environ 308 par message concerné | **Proposition** : l'émettre une fois par session. |
| 9 | « code_search avant Grep/Read » : ligne SessionStart, rule `routing`, instructions MCP du hub | fragment d'une ligne de 183 | **Justifié** : la ligne donne l'état du hub ; coût négligeable. |
| 10 | Sections Contract, Database, Python, etc. recopiées dans les définitions d'agents, alors que les rules à portée se chargent aussi à la lecture | une rule = 1 400 à 4 300 | **Justifié** : le sous-agent les a avant toute lecture et dans les harnais sans portée. |
| 11 | `@.studio/studio-protocol.md` importé deux fois par `CLAUDE.md` | 0 (le harnais ne l'injecte qu'une fois) | **Justifié** : sans effet ; à nettoyer à la prochaine régénération. |
| 12 | Déclencheur `/graphify` dans `.claude/CLAUDE.md`, aussi dans la liste des skills | 225 | **Justifié** : bloc géré par l'outil graphify. |
| 13 | Consigne « ne pas affirmer une validation non exécutée » : `CLAUDE.md`, rule `core`, rule `testing` | une ligne chacune | **Justifié** : le dépôt doit la porter pour les autres postes. |

## Constats hors doublons

- Sur 317 appels passés à `start_work`, 8 seulement contenaient une rule. C'est le défaut
  visé par P04 ; à remesurer après déploiement.
- La part fixe par session et sous-agent est de 31 257 caractères d'instructions, dont
  91 % viennent du poste (`~/.claude`), pas du dépôt.
- Gain fixe des n° 2 et 3 : 2 532 caractères par session. Gain du n° 1 : au moins 42 000
  par lancement d'un des 4 agents.
