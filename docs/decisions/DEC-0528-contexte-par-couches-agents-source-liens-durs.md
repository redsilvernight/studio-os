---
id: DEC-0528
title: Contexte par couches — portées globales sur le poste, dépôt réservé au projet, .agents source et .claude en liens durs
status: proposed
date: '2026-12-30'
supersedes: []
superseded_by: []
source: local-draft
---

# DEC-0528 — Contexte par couches : portées globales sur le poste, dépôt réservé au projet, .agents source et .claude en liens durs

> **Numéro à confirmer.** 0528 suit DEC-0527, le plus grand numéro lu sur le serveur le 2026-12-30. Le serveur attribue le numéro définitif. Ce dossier est généré par `scripts/dec_export.py` : tant que la décision n'est pas enregistrée et l'export régénéré, l'étape CI « DEC export check » signale ce fichier comme orphelin, et `render --apply` le supprimerait.

## Contexte

Claude Code ne charge pas `.agents/` (essai E0). Aujourd'hui `skill_sync.py` et `skills_bridge.py` écrivent deux copies dans le home (`.agents` et `.claude`), et `bootstrap.py` écrit aussi dans le dépôt les définitions platform et studio. Une même clé peut donc être chargée deux fois.

Le propriétaire a choisi le modèle cible. Les essais ci-dessous fixent le type de lien et les parades là où Claude Code ne suit pas l'ordre voulu.

## Décision

### 1. Portées et emplacements

| Portée | Emplacement | Contenu |
|---|---|---|
| platform, studio, user | home du poste | une seule version par clé, la gagnante de user > studio > platform |
| project | dépôt, et chaque worktree | uniquement les définitions de portée project |

- `.agents/` contient les fichiers réels ; `.claude/` contient des liens vers eux. Les chemins actuels sont conservés : `rules/`, `skills/<clé>/`, `definitions/` (lié à `.claude/agents/`), et `hooks/` (lié à `.claude/studio-hooks/`).
- `.claude/settings.json` reste un vrai fichier fusionné, car il contient aussi des réglages non gérés.
- La Library est la seule source. Les projections sont ignorées par Git, fichier généré par fichier généré ; un fichier écrit à la main n'est ni masqué ni retiré.
- L'application est automatique au poste et au dépôt. Un hook exige toujours le consentement local à son empreinte exacte. Un fichier modifié localement ou non géré n'est jamais écrasé en silence.

### 2. Ordre : user > project > studio > platform

L'élément le plus proche **remplace** les autres. Claude Code n'applique pas cet ordre seul. La synchronisation doit donc appliquer ces parades :

| Même clé | Comportement mesuré de Claude Code | user contre project | project contre studio ou platform |
|---|---|---|---|
| rule | les deux sont chargées, global d'abord | ne pas projeter la clé dans le dépôt | `claudeMdExcludes` : chemin absolu de la rule globale, dans `.claude/settings.local.json` |
| skill | le global gagne, le projet est invisible | ne pas projeter la clé dans le dépôt | projeter sous `<clé>-projet` et poser `skillOverrides: {"<clé>": "off"}` dans `.claude/settings.local.json` |
| agent | le projet gagne | ne pas projeter la clé dans le dépôt | rien à faire |
| hook | les deux s'exécutent | ne pas projeter la clé dans le dépôt | aucune parade prouvée : signaler le conflit et ne pas installer le second |

- `settings.local.json` est propre au poste (chemins absolus). La synchronisation ne gère que ses propres entrées, tracées au manifeste, et les retire quand la surcharge disparaît.
- Limite pour les skills : `skillOverrides` agit par nom et coupe les deux versions. Le skill projet s'appelle donc `/<clé>-projet`, et `/<clé>` ne répond plus dans ce dépôt. Les agents du projet qui citent la clé doivent citer le nouveau nom. L'interface doit annoncer ce nom. Donner une clé distincte au skill projet reste préférable.

### 3. Type de lien : lien dur par fichier, partout

| Type | Verdict | Motif |
|---|---|---|
| Lien dur par fichier | **retenu** | sans administrateur ; charge tout au poste, au dépôt et depuis un sous-dossier ; se supprime sans risque pour la source |
| Jonction de dossier | rejetée | rules non chargées depuis un sous-dossier du dépôt ; bloque `git worktree remove`, ou lui fait effacer la cible |
| Lien symbolique | rejeté | création refusée sans privilège (WinError 1314) |

Un seul mécanisme sert aux deux niveaux. Une jonction serait utilisable au poste, mais imposerait deux façons d'écrire et de supprimer.

### 4. Écriture

Un remplacement atomique casse un lien dur : l'autre chemin garde l'ancien contenu. Les outils Edit et Write de Claude Code le cassent aussi (E9). La synchronisation doit donc, pour chaque fichier :

1. contrôler les deux chemins par rapport à l'empreinte du manifeste ; un contenu différent est une modification locale, donc un conflit, même si le lien est cassé ;
2. écrire la source par fichier temporaire puis `os.replace` ;
3. créer un lien dur temporaire vers la nouvelle source, à côté de la destination, puis `os.replace` sur la destination ;
4. vérifier `os.path.samefile(source, destination)`, puis écrire le manifeste.

Après un arrêt entre 2 et 4, la destination porte encore l'ancien contenu géré : l'exécution suivante la reconnaît et refait le lien. Le contrôle périodique teste aussi `samefile` : même contenu mais lien cassé = refaire le lien, sans conflit.

### 5. Repli en deux copies

- **Quand** : création du lien refusée (`OSError`, par exemple volumes différents, FAT/exFAT ou partage réseau), ou `samefile` faux juste après la création. Le repli se décide par fichier.
- **Comment** : copie de la source vers la même destination par écriture atomique. Les chemins sont identiques ; Claude Code charge la copie comme le lien (E1).
- **Trace** : le manifeste note `link` ou `copy` par destination, et l'état affiché indique « copie ». Ce n'est pas une erreur.
- **Cohérence** : `.agents` fait foi. Les deux fichiers sont comparés à l'empreinte gérée à chaque synchronisation. Destination ancienne et non modifiée : recopiée. L'un des deux modifié : conflit signalé, rien n'est écrasé. Chaque passage retente le lien.
- **Validation** : le propriétaire doit encore valider ce repli.

### 6. Suppression et liens existants

- Supprimer d'abord la destination `.claude`, puis la source, fichier par fichier, si leur contenu est encore celui géré. Retirer ensuite les seuls dossiers vides, avec `rmdir`.
- Jamais de suppression récursive par la synchronisation, et jamais de passage à travers une jonction ou un lien symbolique : les refuser et les signaler. S'il faut retirer une jonction dont on a prouvé la propriété, utiliser `os.rmdir` sur la jonction elle-même.
- `Path.is_symlink()` rend **faux** pour une jonction, donc `_assert_no_symlink` de `skill_sync.py` ne la voit pas. L'implémentation doit tester aussi `os.path.isjunction` sur chaque dossier parent. `bootstrap._confined_path` n'arrête qu'une jonction qui sort du dépôt.

### 7. Worktrees

Une projection ignorée par Git n'existe pas dans un nouveau worktree. Claude Code y reprend les skills et agents du checkout principal, mais **pas** ses rules (E11). La synchronisation doit donc projeter dans chaque worktree. `repo_targets` ne traite aujourd'hui que le premier dépôt d'un workspace.

## Sort des décisions existantes

| Décision | Sort | Motif |
|---|---|---|
| DEC-0325 | **remplacée** | Le principe est conservé (rien de project dans le home), mais le home reçoit aussi platform et la portée project est projetée dans le dépôt, ce que DEC-0325 laissait ouvert. |
| DEC-0346 | **remplacée** | Elle fait projeter tous les skills dans chaque dépôt et committer les projections. Le dépôt ne reçoit plus que project, hors Git. Restent repris ici : le générateur unique avec `references/`, et la politique Codex `allow_implicit_invocation: false`. |
| DEC-0348 | **confirmée** | `.agents/` reste hors de Git, la Library reste la seule source et `bootstrap.json` reste dans `.studio/`. Précision : `.agents/` redevient un dossier du dépôt, mais généré et ignoré. |
| DEC-0365 | **remplacée** | Elle versionne `.claude/settings.json` et `.claude/studio-hooks/`. Les projections sortent de Git. Restent repris ici : hooks project dans le dépôt seulement, `$CLAUDE_PROJECT_DIR`, consentement par empreinte et manifeste sous `.studio-os/`. |

À traiter aussi : **DEC-0336** impose une confirmation dans l'interface avant toute écriture dans un dépôt. L'application automatique la contredit sur ce point ; il faut l'amender. Son bloc `.gitignore` géré et l'identification par `workspace_id` restent valables. DEC-0337 (jamais d'écrasement silencieux) est inchangée.

## Essais

### Conditions

- Windows 11 Home 10.0.26300, NTFS, session sans droits administrateur (`net session` refusé), Claude Code 2.1.319, Git 2.51.0.windows.2, CPython 3.14.7. Date : 2026-12-30.
- **Méthode A, contenu réellement envoyé.** Le vrai CLI est lancé dans un home jetable, avec `CLAUDE_CONFIG_DIR=<home>/.claude`, `ANTHROPIC_BASE_URL` vers un faux serveur local et une clé factice. Le serveur enregistre chaque requête et demande tour à tour les outils `Skill`, `Agent` et `Read`. Les sondes sont cherchées dans les requêtes. Aucun identifiant n'a été lu ni copié. Commande : `claude -p "MAINPROBE go" --no-session-persistence --model haiku --dangerously-skip-permissions`.
- **Méthode B, vrai modèle.** Dépôt jetable, codes aléatoires : `claude -p "<demande des quatre codes>" --no-session-persistence --model haiku --setting-sources project --strict-mcp-config --allowedTools Skill,Agent --disallowedTools Read,Bash,PowerShell,Grep,Glob --output-format json`.

Une rule est jugée chargée au premier message ; une rule à `paths:`, après la lecture d'un fichier visé ; un skill et un agent, dans leur liste puis par leur corps ; un hook, par le fichier que son script écrit.

### Chargement (méthode A)

| N° | Montage | Niveau | Rules | Skills | Agents | Hook derrière le lien |
|---|---|---|---|---|---|---|
| E0 | `.agents` seul | dépôt et global | non | non | non | non testé |
| E1 | deux copies | dépôt et global | oui | oui | oui | oui |
| E2 | lien dur par fichier | dépôt et global | oui | oui | oui | oui |
| E3 | jonction du dossier entier | dépôt et global | oui | oui | oui | oui |
| E4 | jonction par skill, sous-dossier joint pour les autres | dépôt et global | oui | oui | oui | oui |
| E5 | lien symbolique, fichier ou dossier | dépôt et global | création refusée, WinError 1314 | idem | idem | idem |
| E6 | copie ou lien dur, session ouverte dans un sous-dossier | dépôt | oui | oui | oui | non testé |
| E7 | jonction, session ouverte dans un sous-dossier | dépôt | **non** | oui | oui | non testé |
| E8 | jonction vers une cible hors du dépôt | dépôt | **non** | oui | oui | non testé |

« Oui » pour les rules couvre la rule simple et celle à `paths:`. E7 et E8 suivent la documentation : une rule liée hors du dossier de travail est un import externe à approuver.

Méthode B, niveau dépôt : lien dur et jonction, les quatre codes (rule, skill, agent, hook) sont rendus. Un premier passage en lien dur a rendu le code de la rule à la place de celui de l'agent ; le passage refait avec une consigne d'agent sans ambiguïté a rendu les quatre.

### Priorité et parades (méthode A)

Même clé dans le global et dans le dépôt.

| Montage | Rules | Skill | Agent |
|---|---|---|---|
| copies, puis jonctions | GLOBAL puis PROJET | GLOBAL seul | PROJET seul |
| `claudeMdExcludes` sur la rule globale (copie, chemin du lien, chemin source) | PROJET seul | — | — |
| `skillOverrides: {"probe": "off"}` seul | — | aucun | — |
| skill projet renommé, sans `off` | — | les deux, sous deux noms | — |
| liens durs : exclusion, skill renommé et `off` | PROJET seul | PROJET seul, `probe-projet` | — |
| liens durs, clé absente du dépôt | GLOBAL seul | GLOBAL seul | GLOBAL seul |

- Le nom d'un skill est celui de son dossier : le champ `name` ne suffit pas à le renommer.
- Hook présent aux deux niveaux : les deux scripts s'exécutent.
- Une copie et une jonction de la même rule côte à côte la chargent deux fois : la migration doit retirer l'ancienne copie gérée.

La documentation concorde : [skills](https://code.claude.com/docs/en/skills) (personnel avant projet), [sous-agents](https://code.claude.com/docs/en/sub-agents) (projet avant utilisateur), [rules](https://code.claude.com/docs/en/memory) (les deux chargées, aucune ne remplace l'autre).

### Écriture, suppression et Git

| N° | Opération | Résultat |
|---|---|---|
| E9 | `os.replace` sur un des deux chemins d'un lien dur ; Edit de Claude Code sur `.agents` ou `.claude`, Write sur `.claude` | l'autre chemin garde l'ancien contenu, `samefile` faux |
| E9 | écriture en place sur un lien dur | les deux chemins à jour |
| E9 | `os.replace` à travers une jonction, dans les deux sens | les deux chemins à jour |
| E10 | `os.rmdir` ou `Path.unlink` sur une jonction | jonction retirée, source intacte |
| E10 | `shutil.rmtree` sur une jonction | refusé, source intacte |
| E10 | suppression du dossier parent d'une jonction : `rmtree`, `rm -rf`, `Remove-Item` (PowerShell 5 et 7), `rd /s` | source intacte |
| E10 | `git clean -fdx` sur un worktree avec jonction | source hors du worktree intacte |
| E10 | `git worktree remove`, jonction vers l'extérieur | **succès annoncé, cible externe effacée** |
| E10 | `git worktree remove`, jonction interne, avec ou sans `--force` | échec, code 255, worktree à moitié supprimé |
| E10 | `git worktree remove` après retrait de la jonction | succès, source externe intacte |
| E10 | `git worktree remove` avec liens durs, dont un vers l'extérieur | succès, source externe intacte |
| E10 | dossier parent d'une jonction renommé | jonction pendante, car sa cible est absolue |
| E11 | worktree sans projection, checkout principal projeté | skills et agents du principal chargés, rules absentes |

## Non prouvé

- Le niveau global a été essayé par `CLAUDE_CONFIG_DIR` avec un faux serveur, pas dans le vrai `~/.claude` ni avec un vrai modèle.
- Codex et OpenCode n'ont pas été essayés, ni macOS et Linux. Leurs projections de dépôt suivent la règle « project seul », mais leur montage et leur priorité restent à mesurer.
- L'échec de création d'un lien dur (autre volume, FAT, réseau) n'a pas été provoqué : seule la lecture des deux copies est prouvée.
- La prise en compte d'un changement pendant une session ouverte et l'application Claude Desktop n'ont pas été essayées.
- Ces comportements dépendent de la version de Claude Code : refaire la mesure de priorité lors d'une montée de version importante.

## Conséquences

- `bundle_from_resolved` et `fetch_projection_bundle` devront ne garder que project pour un dépôt.
- Les projections suivies par Git (`.claude/`, `.codex/`, `.opencode/`) devront être retirées de l'index selon une liste validée. Un clone neuf n'a plus de contexte projet avant sa première synchronisation, et la CI n'en a pas.
- Les fichiers non gérés restent en place.
- Aucune synchronisation n'est implémentée par cette décision.
