# Projections de la Library : suivre ou ignorer dans Git

Choix retenu : **ignorer tout ce que la Library génère**. Un fichier dont la
définition n'existe pas dans la Library reste versionné, car Git en est la seule
source (étape l4, suite de DEC-0528).

## Comparaison

| Effet sur | Suivre | Ignorer (retenu) | Au choix de chaque dépôt |
|---|---|---|---|
| Clone neuf | Contexte présent, à la version du commit, même périmée | Aucune règle ni skill projet avant `bootstrap sync` | Dépend du dépôt : il faut le vérifier à chaque fois |
| Nouveau worktree | Fichiers présents dès la création | Rien avant une synchronisation dans ce worktree | Deux procédures à connaître |
| CI | Fichiers lisibles | Fichiers absents : aucun test ne doit les lire | Les tests doivent prévoir les deux cas |
| PR | Copies à relire (68 fichiers ici), dérive et conflits | Diffs limités au code et aux sources | Une option de plus, et ses tests |
| Liens sous Windows | Git remplace les liens physiques par des copies ; l'application n'y écrit plus | Les liens restent ceux que l'application a créés | Les deux comportements à maintenir |
| Contributeur sans l'application | Lit les règles, sans savoir si elles sont à jour | N'a ni les règles ni les skills générés | Dépend du dépôt |

Ignorer évite les copies périmées. Le prix est réel : sans l'application, le
contexte projet manque, et sa seule autre trace est l'historique Git.

## Ce qui est ignoré, et par quoi

- `.gitignore` (stable, identique pour tous) : `/.agents/`, `.studio-os/`,
  `.claude/settings.local.json`.
- `info/exclude` du dépôt local, tenu par `bootstrap sync` : chaque fichier généré
  de `.claude/`, `.codex/` et `.opencode/`. Ces dossiers ne sont pas ignorés en
  entier, car ils contiennent aussi des fichiers écrits à la main. Un nouveau
  fichier écrit à la main y reste donc visible dans `git status`.

## Ce qui reste versionné

| Fichiers | Raison |
|---|---|
| `AGENTS.md`, `CLAUDE.md`, `opencode.json`, `.studio/studio-protocol.md`, `.claude/CLAUDE.md`, `.claude/launch.json`, `.codex/config.toml`, `.codex/hooks.json` | Point d'entrée du dépôt ou fichiers écrits à la main |
| `.claude/settings.json`, `.claude/studio-hooks/*.ps1` | Hooks de protection. Leur version locale exige un accord sur chaque poste : les retirer avant laisserait un dépôt sans protection |
| Règles `offline-sync` et `storage-transfers` (`.claude/rules/`), agents `dashboard-a11y`, `studio-tester` et `sync-debugger` (`.claude/`, `.codex/` et `.opencode/`) | Absents de la Library : retirés, ils seraient perdus. La synchronisation ne les écrit pas, ne les signale pas et ne les supprime pas |
| `contract-guardian` et `studio-architect` dans `.codex/agents/` et `.opencode/agents/` | L'application refuse de les générer pour ces outils (définition réservée à Claude Code) : retirés, ils ne reviendraient pas |

`tests/protocol/test_agent_protocol.py` tient cette liste et échoue si un autre
fichier de `.agents/`, `.claude/`, `.codex/` ou `.opencode/` est suivi.

Pour retirer les hooks plus tard : synchroniser et accepter les hooks du projet
dans chaque copie de travail, vérifier leur présence dans
`.claude/settings.local.json`, puis retirer dans un même commit les entrées de
`.claude/settings.json` et les scripts qu'elles appellent.

## Récupérer ce changement sur un poste existant

**Git supprime du disque, sans avertir, les fichiers retirés de l'index** lors du
premier `pull`, `merge` ou changement de branche qui franchit ce commit.

1. Un fichier généré que vous avez modifié bloque le `pull` : mettre la
   modification de côté, ou la publier dans la Library.
2. Après le `pull`, lancer dans chaque copie de travail :

   ```powershell
   studio-client bootstrap sync --project-id <id>
   studio-client adapters check --project-id <id>
   ```

Les fichiers reviennent, ignorés par Git. Sans l'application, ils ne reviennent
pas. Passer sur une ancienne branche qui les suit encore, puis revenir, les
supprime de nouveau : relancer la synchronisation.

Les skills `studio-context`, `studio-decision`, `studio-handoff` et `studio-task`
ne reviennent pas dans le dépôt : la Library les fournit dans le dossier
personnel. Leur version actuelle remplace l'ancienne copie du dépôt, y compris
les deux références `completion.md` et `roles.md` de `studio-task`.

## Migrer un poste depuis l'ancienne disposition

L'ancienne disposition copiait dans chaque dépôt des éléments que le dossier
personnel fournit déjà : ils sont chargés deux fois. La migration retire ces
copies et relie `.claude/` à `.agents/`, pour le poste et tous ses dépôts
enregistrés, worktrees compris.

**Avant** : mettre à jour l'application **et** le client en ligne de commande,
puis fermer l'application. Une ancienne version propose de recréer les copies
retirées, et les recrée si on accepte ou si on lance son `bootstrap sync`.
Écarter un dépôt dont Git suit encore les copies générées :
`--skip-repo <chemin exact>` (chaque worktree est un chemin distinct).

1. Afficher la liste ; rien n'est écrit :

   ```powershell
   studio-client library migrate > plan.txt
   ```

2. La relire : action, chemin, empreinte avant et après, raison. `conserver`,
   `doublon` et `signaler` n'écrivent rien ; un `doublon` reste à régler à la main.
3. Appliquer cette liste, avec l'empreinte de sa dernière ligne et les mêmes
   options `--skip-repo` :

   ```powershell
   studio-client library migrate --confirm <empreinte>
   ```

Si un fichier a changé entre-temps, la commande refuse et n'écrit rien. Les
fichiers modifiés, inconnus ou suivis par Git et les liens vers l'extérieur sont
gardés. Un `.gitignore` n'est jamais modifié. Dans `CLAUDE.md`, seul l'import du
protocole placé par Studi'OS est retiré quand le poste fournit déjà cette règle ;
si Git suit le fichier, ou si l'import est écrit ailleurs, il est signalé. Un hook n'est jamais accepté à
votre place. Après une interruption, relancer l'étape 1 ; une seconde migration
complète n'a plus rien à écrire.

Un élément que le serveur ne cite pas (retiré du projet, ou réponse incomplète)
n'est pas supprimé par la migration : la liste le garde et le dit. La
synchronisation suivante le retire si le serveur ne le cite toujours pas.

Pour revenir en arrière, hors ligne : `studio-client library migrate-rollback`.
**La commande agit tout de suite, sans confirmation. Lancée une seconde fois, elle
annule aussi la migration précédente.** Si un fichier verrouillé l'arrête, la
relancer termine le même retour. Les fichiers modifiés depuis, même après une
interruption, sont gardés et nommés (code de sortie 1), et la synchronisation
automatique des dépôts reste suspendue jusqu'au prochain `bootstrap sync` ou à la prochaine
migration. La sauvegarde, relue par SHA-256 avant toute écriture, est dans
`~/.studio-os/backups/migration/<id>/`. Un fichier de réglages supprimé après une
interruption est recréé depuis cette sauvegarde.

## Contribuer sans l'application

Un clone neuf contient le code, les tests, `AGENTS.md`, `CLAUDE.md`, le protocole,
les hooks et les fichiers gardés ci-dessus. Il ne contient ni les autres règles par
zone, ni les skills projet : un agent y travaille sans ces consignes et rien ne le
signale.

- Lire les spécifications de référence dans `docs/Studio_OS_Documentation_Pack/`.
- Consulter la dernière copie versionnée, figée et peut-être périmée :
  `git show 6ac84c99:.claude/rules/database.md`. Ne pas la recommiter.
- Demander à un membre ayant l'application de publier une correction de règle.
