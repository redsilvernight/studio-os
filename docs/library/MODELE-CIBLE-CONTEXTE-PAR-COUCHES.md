# DEC-0528 — Contexte par couches : portées globales sur le poste, dépôt réservé au projet, .agents source et .claude en liens durs

> Document de référence de la décision DEC-0528, acceptée sur le serveur le 2026-12-30. Le serveur fait foi pour son statut.

## Contexte

Claude Code ne charge pas `.agents/` (essai E0). Aujourd'hui `skill_sync.py` et `skills_bridge.py` écrivent deux copies dans le home (`.agents` et `.claude`), et `bootstrap.py` écrit aussi dans le dépôt les définitions platform et studio. Une même clé peut donc être chargée deux fois.

Le propriétaire a choisi le modèle cible. Les essais ci-dessous fixent le type de lien et les parades là où Claude Code ne suit pas l'ordre voulu.

## Décision

### 1. Portées et emplacements

| Portée | Emplacement | Contenu |
|---|---|---|
| platform, studio, user | home du poste | une seule version par clé, la gagnante de user > studio > platform |
| project | dépôt, et chaque worktree | les définitions de portée project, et les versions verrouillées par le projet (point 3) |

- `.agents/` contient les fichiers réels ; `.claude/` contient un lien dur par fichier. Chemins : `rules/`, `skills/<clé>/`, `definitions/` (lié à `.claude/agents/`), `hooks/` (lié à `.claude/studio-hooks/`).
- La Library est la seule source de ce que Studio OS projette. Un fichier non géré reste en place et n'est jamais écrasé en silence.
- L'application est automatique au poste et au dépôt, sauf pour les hooks, soumis au consentement local à leur empreinte exacte.
- **L'application automatique n'écrit jamais dans un fichier suivi par Git.**

### 2. Ordre : user > project > studio > platform

L'élément le plus proche remplace les autres. Claude Code n'applique pas cet ordre seul ; la synchronisation applique ces parades :

| Même clé | Comportement mesuré de Claude Code | user contre project | project contre studio ou platform |
|---|---|---|---|
| rule | les deux sont chargées, global d'abord | ne pas projeter la clé dans le dépôt | `claudeMdExcludes` : chemin absolu de la rule globale, dans `.claude/settings.local.json` |
| skill | le global gagne, le projet est invisible | ne pas projeter la clé dans le dépôt | projeter sous `<clé>-projet` et poser `skillOverrides: {"<clé>": "off"}` dans `.claude/settings.local.json` |
| agent | le projet gagne | ne pas projeter la clé dans le dépôt | rien à faire |
| hook | les deux s'exécutent | **les deux s'exécutent** | garder celui qui est installé, ne pas installer le second, signaler le conflit |

- **Skill surchargé** : il s'appelle `/<clé>-projet`, et `/<clé>` ne répond plus dans ce dépôt. Nom accepté ; l'interface l'annonce, et les agents du projet citent ce nom. Une rule ou un agent studio qui cite `/<clé>` ne le trouve plus dans ce dépôt : l'état le signale.
- **Hooks, exception assumée à l'ordre** : un hook personnel ne désactive jamais un hook de protection du projet. Entre project et studio, aucun remplacement n'est automatique ; si un hook studio installé empêche celui du projet, l'état dit que la protection du projet est inactive.
- **Limite acceptée** : l'ordre n'est garanti que pour une session ouverte à la racine du dépôt ou du worktree. Depuis un sous-dossier, Claude Code sous Windows ne lit ni `settings.json` ni `settings.local.json` de la racine (E12, E13). Les deux rules sont alors chargées, les deux skills sont listés et les hooks du projet ne s'exécutent pas. Le contrôle des projections doit le signaler.
- `settings.local.json` est propre au poste et peut contenir des réglages de l'utilisateur. La synchronisation n'y gère que ses entrées, tracées au manifeste, et les retire quand la surcharge disparaît.

### 3. Verrous de projet

Un verrou de projet sur une définition platform ou studio reste valable, quel que soit le statut de la version. Si la version verrouillée diffère de la version globale du poste, elle est projetée dans le dépôt comme un élément project, avec les parades du point 2. Si elle est identique, rien n'est projeté. Si user fournit la même clé, ou si un hook de même clé est déjà installé, le verrou n'est pas appliqué : l'état l'affiche, jamais de perte silencieuse.

### 4. Type de lien : lien dur par fichier, partout

| Type | Verdict | Motif |
|---|---|---|
| Lien dur par fichier | **retenu** | sans administrateur ; charge tout au poste et au dépôt, et les rules, skills et agents depuis un sous-dossier ; se supprime sans risque pour la source |
| Jonction de dossier | rejetée | rules non chargées depuis un sous-dossier du dépôt ; bloque `git worktree remove`, ou lui fait effacer la cible |
| Lien symbolique | rejeté | création refusée sans privilège (WinError 1314) |

### 5. Écriture

Un remplacement atomique casse un lien dur : l'autre chemin garde l'ancien contenu. Edit et Write de Claude Code le cassent aussi (E9), comme un changement de branche (E14) ou une copie ou restauration de dossier. Pour chaque fichier :

1. **enregistrer d'abord au manifeste l'empreinte visée**, à côté de l'ancienne ;
2. lire les deux chemins : chacun doit être absent ou porter l'ancienne empreinte **ou** la visée ; tout autre contenu est une modification locale, donc un conflit ;
3. écrire la source par fichier temporaire puis `os.replace` ;
4. créer un lien dur temporaire vers la nouvelle source, à côté de la destination, puis `os.replace` sur la destination ;
5. vérifier `os.path.samefile`, puis remplacer au manifeste l'ancienne empreinte par la visée.

- Après une interruption, à n'importe quelle étape, les deux chemins portent l'ancienne empreinte ou la visée : le passage suivant reprend au point 2 et termine. Si une troisième version est publiée entre-temps, le manifeste garde toutes les empreintes visées non soldées, pour ne pas créer un faux conflit.
- Même contenu mais lien cassé : refaire le lien, sans conflit.
- `PermissionError` au remplacement (WinError 5, fichier ouvert par un autre programme) : état « à réessayer ». Ce n'est jamais un conflit ni un motif de copie.

### 6. Repli en deux copies

- **Quand** : la création du lien est impossible, c'est-à-dire volumes différents (WinError 17, constaté entre `C:` et `D:` lors de la relecture) ou système de fichiers sans lien dur, ou `samefile` faux juste après la création. Le repli se décide par fichier. Une erreur d'accès n'en est pas un motif.
- **Comment** : copie de la source vers la même destination, avec la même écriture en cinq étapes. Claude Code charge la copie comme le lien (E1).
- **Trace** : le manifeste note `link` ou `copy` par destination ; l'état affiche « copie », sans erreur.
- **Cohérence** : `.agents` fait foi. Une destination ancienne et non modifiée est recopiée ; si l'un des deux fichiers a été modifié, conflit signalé. Chaque passage retente le lien.
- **Validation** : repli validé par le propriétaire le 2026-12-30.

### 7. Suppression et liens existants

- Supprimer d'abord la destination `.claude`, puis la source, fichier par fichier, si leur contenu est encore celui géré. Retirer ensuite les seuls dossiers vides, avec `rmdir`.
- Jamais de suppression récursive, et jamais de passage à travers une jonction ou un lien symbolique : les refuser et les signaler. Une jonction dont la propriété est prouvée se retire par `os.rmdir` sur elle-même.
- `Path.is_symlink()` rend **faux** pour une jonction : `_assert_no_symlink` de `skill_sync.py` ne la voit pas. Tester aussi `os.path.isjunction` sur chaque dossier parent.

### 8. Git

- L'application automatique inscrit chaque fichier généré dans `info/exclude` du dépôt commun (`git rev-parse --git-path info/exclude`). Ce fichier n'est pas versionné et vaut pour tous les worktrees. Elle n'y gère que son bloc, qui est l'union des besoins des worktrees : une entrée reste tant qu'un worktree l'utilise.
- L'application automatique n'écrit plus dans `.gitignore`. Un bloc modifié salit le worktree, fait échouer `git worktree remove` (code 128, E14) et change selon les personnes.
- Le `.gitignore` commité reçoit une seule fois, à l'étape l4, des motifs stables et identiques pour tous : `/.studio-os/`, `/.claude/settings.local.json`, et `/.agents/` là où aucun fichier écrit à la main n'y vit. `.claude/rules/`, `.claude/skills/` et `.claude/agents/` n'y sont pas mis en entier, car ils peuvent contenir des fichiers écrits à la main.
- **Changement de branche** : aller sur une branche où une projection est encore suivie écrase sans avertir le fichier ignoré ; en revenir le supprime (E14). Un merge ou un pull qui sort un fichier de Git le supprime de même, sans avertir. La synchronisation repasse donc après un changement de branche, un merge ou un pull, et le contrôle signale l'écart. Un fichier suivi par Git n'est pas écrit : il est signalé jusqu'à la fin de la migration de cette branche.
- Un fichier écrit à la main dans un worktree au même chemin qu'une projection d'un autre serait masqué par l'union : le contrôle le signale.
- **Worktrees** : une projection ignorée n'existe pas dans un nouveau worktree. Claude Code y reprend les skills et agents du checkout principal, mais ni ses rules (E11) ni ses hooks (E12). La synchronisation projette donc dans chaque worktree. `repo_targets` ne traite aujourd'hui que le premier dépôt d'un workspace.

### 9. Hooks et réglages

- `.claude/settings.json` du dépôt : le contenu écrit à la main est conservé et reste versionné. Studio OS n'y écrit plus. Celui du home reste un vrai fichier fusionné.
- Les hooks project générés vont dans `.claude/settings.local.json`. Mesuré : ce fichier et `settings.json` se chargent dans les mêmes cas, à la racine et pas depuis un sous-dossier (E12). Le déplacement ne retire donc aucun cas de protection.
- **Migration sans trou** : installer d'abord dans `settings.local.json`, vérifier, puis seulement retirer de `settings.json` les entrées générées et sortir de Git les scripts. Pendant la transition, la même commande présente dans les deux fichiers ne s'exécute qu'une fois (E12). Le commit qui sort les scripts de Git les supprime aussi dans chaque worktree qui le reçoit, alors que le réglage reste : `pwsh -File` sur un script absent rend 64, et la documentation de Claude Code ne donne d'effet bloquant qu'au code 2. Chaque worktree qui reçoit ce commit est donc resynchronisé et vérifié, script et réglage, avant d'être déclaré migré ; jusque-là, l'état le montre sans protection.
- **Nouveau worktree** : aujourd'hui, les hooks versionnés y arrivent avec le checkout. Demain, ils n'y sont qu'après synchronisation. Un hook ajouté pendant `SessionStart` n'agit pas dans cette session, seulement dans la suivante (E12). Le worktree doit donc être synchronisé à sa création, avant toute session, et le contrôle signale un worktree sans ses hooks. Les entrées versionnées ne sont pas retirées tant que cette synchronisation n'est pas prouvée pour `git worktree add`, Claude Code et Desktop.
- **Consentement** : il est lu aujourd'hui sous `.studio-os/` de chaque racine, donc absent d'un nouveau worktree. Il doit être rattaché au dépôt commun et à l'empreinte exacte, pour valoir dans tous ses worktrees sur ce poste. Une autre empreinte redemande un accord. Le dernier contenu approuvé et les refus sont partagés avec le consentement. **Tant qu'une nouvelle empreinte attend un accord, la synchronisation installe dans tout worktree, neuf compris, le dernier contenu approuvé.** **Emplacement, corrigé à l'étape l3** : ces fichiers sont sous `~/.studio-os/projects/<empreinte du dossier Git commun résolu>/`, avec un verrou commun à tous les worktrees. Le dossier Git commun, prévu d'abord, a été écarté : un dépôt cloné ou une archive peut contenir un sous-dossier en forme de dépôt Git et livrer ainsi ses propres accords. Pour la même raison, les manifestes, la pause et les sauvegardes de chaque copie de travail sont sous `checkouts/<empreinte de son chemin>/` du même dossier. Un état trouvé dans le dépôt ou son dossier Git n'est ni repris, ni modifié, ni supprimé. Déplacer ou recloner un dépôt redemande donc les accords.
- **Script déjà consenti modifié en place** : avec un lien dur, écrire dans `.agents/hooks` change aussitôt le script exécuté, sans passer par le consentement. L'empreinte du contenu réel, source et destination, est donc revérifiée à chaque passage et à chaque contrôle. **Un écart ne retire jamais un hook** : l'entrée de réglage reste, l'écart est affiché comme une alerte, et le dernier contenu approuvé est rétabli sur accord explicite, jamais en silence. Le contenu modifié n'est pas considéré comme approuvé. `protect-files` doit protéger `.agents/hooks/` comme `.claude/studio-hooks/`. Entre deux contrôles, une modification peut s'exécuter : limite connue.

### 10. Protocole et blocs CLAUDE.md et AGENTS.md

Le protocole est une définition studio. Claude Code le reçoit donc par la projection globale, et l'importer aussi dans le dépôt le charge deux fois.

- `.studio/studio-protocol.md` n'est plus projeté dans les dépôts.
- Bloc `CLAUDE.md` : sans l'import `@.studio/studio-protocol.md`. `render_claude_md_block_from(False)` le produit déjà.
- Bloc `AGENTS.md` : il pointe vers `~/.agents/rules/studio-protocol.md`, déjà projeté dans le home, car Codex ne lit pas `~/.claude/rules/`.
- Ces deux blocs sont dans des fichiers suivis : ils ne changent que par une commande explicite, une fois, et seulement après contrôle que le protocole global est présent sur le poste.
- Exception pour le dépôt Studio OS : `.studio/studio-protocol.md` y reste versionné, car c'est la source de cette rule pour le paquet `core` (`library/packages/core/manifest.json`) et des tests la lisent.

### 11. Codex et OpenCode

- Codex : l'étape l2 projette ses agents dans le home **avant** que l3 retire du dépôt ceux de portée partagée. Si l2 n'est pas prouvée, l3 ne les retire pas. Les clés project restent dans `.codex/` du dépôt.
- OpenCode n'est plus utilisé par le propriétaire : aucun travail neuf. Ses projections existantes ne suivent pas ce modèle ; limite acceptée.

## Sort des décisions existantes

| Décision | Sort | Motif |
|---|---|---|
| DEC-0325 | **remplacée** | Rien de project dans le home reste vrai, mais platform s'y ajoute et la portée project est projetée dans le dépôt, ce que DEC-0325 laissait ouvert. |
| DEC-0346 | **remplacée** | Elle projette tous les skills dans chaque dépôt et commite les projections. Repris ici : le générateur unique avec `references/`, et la politique Codex `allow_implicit_invocation: false`. |
| DEC-0348 | **confirmée** | `.agents/` reste hors de Git, la Library reste la seule source et `bootstrap.json` reste dans `.studio/`. Précisions : `.agents/` redevient un dossier du dépôt, généré et ignoré ; le protocole est chargé depuis le home (point 10). |
| DEC-0365 | **remplacée** | Elle versionne `.claude/settings.json` et `.claude/studio-hooks/`. Repris ici : hooks project dans le dépôt seulement, `$CLAUDE_PROJECT_DIR`, consentement par empreinte. |
| DEC-0336 | **amendée** | Points contredits : la confirmation dans l'interface avant toute écriture (points 1 et 2 de DEC-0336) ne vaut plus que pour les hooks et les conflits ; les fichiers de réglage « jamais touchés » (point 4) : `settings.local.json` reçoit des entrées gérées ; « un seul dépôt, le premier, par workspace » : chaque dépôt et worktree ; le bloc `.gitignore` géré (point 4) : remplacé par `info/exclude`. Restent valables : le dépôt identifié par `workspace_id`, et `AGENTS.md` et `CLAUDE.md` jamais touchés automatiquement. |
| DEC-0337 | **amendée** | Inchangé : la Library gagne par pièce et un fichier non géré n'est jamais écrasé en silence. Écart : DEC-0337 rejetait « Library source unique » pour l'écriture et gardait le fichier géré comme source d'édition. Désormais on édite dans la Library, et un fichier géré modifié est un conflit. Un fichier non géré continue de servir et est signalé ; il n'est pas une source de la Library. |

## Essais

### Conditions

- Windows 11 Home 10.0.26300, NTFS, session sans droits administrateur (`net session` refusé), Claude Code 2.1.319, Git 2.51.0.windows.2, CPython 3.14.7. Date : 2026-12-30.
- **Méthode A, contenu réellement envoyé.** Le vrai CLI est lancé dans un home jetable, avec `CLAUDE_CONFIG_DIR=<home>/.claude`, `ANTHROPIC_BASE_URL` vers un faux serveur local et une clé factice. Le serveur enregistre chaque requête et demande tour à tour les outils `Skill`, `Agent` et `Read`. Les sondes sont cherchées dans les requêtes. Aucun identifiant n'a été lu ni copié. Commande : `claude -p "MAINPROBE go" --no-session-persistence --model haiku --dangerously-skip-permissions`. E12 à E14 ont été faits avec `--allowedTools Read,Skill,Agent` à la place de la dernière option.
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

- Depuis un sous-dossier (E13), avec les mêmes parades en liens durs : rules GLOBAL et PROJET, et les deux skills listés.

### Emplacement des hooks (méthode A, E12)

Hooks `SessionStart` et `PreToolUse` sur Read. Commandes essayées avec `$CLAUDE_PROJECT_DIR` et en chemin absolu, même résultat.

| Fichier de réglages | Racine | Sous-dossier | Worktree lié, réglages dans le checkout principal seul |
|---|---|---|---|
| `.claude/settings.json` | exécutés | **non** | **non** |
| `.claude/settings.local.json` | exécutés | **non** | **non** |
| les deux, commande identique | exécutés une fois | **non** | **non** |
| `settings.json` global | non testé ici | exécutés, `CLAUDE_PROJECT_DIR` = le sous-dossier | non testé |

Un hook global `SessionStart` qui écrit `settings.local.json` : le hook projet n'agit pas dans la même session, il agit dans la suivante.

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
| E14 | `.gitignore` suivi et modifié, puis `git worktree remove` | échec, code 128, « contains modified or untracked files » |
| E14 | projection inscrite dans `info/exclude` du dépôt commun | `git status` vide dans le worktree, `git worktree remove` réussit sans `--force` |
| E14 | `git checkout` d'une branche où `.claude/rules/r.md` est suivi | succès sans avertissement, fichier ignoré écrasé, lien cassé |
| E14 | retour à la première branche | fichier supprimé dans `.claude`, source `.agents` intacte |
| E14 | `os.replace` sur un chemin ouvert par un autre programme | `PermissionError`, WinError 5 |
| E11 | worktree sans projection, checkout principal projeté | skills et agents du principal chargés, rules absentes |

### Lecture par Codex au niveau global

Essai réel sous Windows avec `codex-cli 0.167.0-alpha.3.2` : `codex debug prompt-input hi`, `CODEX_HOME` jetable, sans clé ni identifiants, code 0. La commande affiche ce que le modèle recevrait, sans appeler de modèle. Chaque fichier jetable portait une marque, cherchée ensuite dans la sortie. Codex cherche `~/.agents` dans le profil Windows réel, même quand `HOME` et `USERPROFILE` sont changés : pour ce dossier, l'essai a comparé la sortie au contenu réel, en lecture seule.

| Chemin | Résultat |
|---|---|
| `$CODEX_HOME/AGENTS.md` | lu |
| `$CODEX_HOME/skills/<clé>/SKILL.md` | listé (nom et description) |
| `$CODEX_HOME/agents/<clé>.toml` | nom et description proposés comme rôle de sous-agent |
| `~/.agents/skills/<clé>/SKILL.md` | listé |
| `~/.agents/rules/*.md` | **non lu** : aucune ligne des 10 rules présentes dans la sortie |
| `~/.agents/definitions/*.md` | **non lu** : aucune ligne des 13 définitions présentes dans la sortie |

L'essai ne prouve pas l'exécution d'un sous-agent ni l'application de ses instructions (`developer_instructions`) : non vérifiées. `~/.agents/AGENTS.md` : non vérifié, le fichier n'existait pas dans le profil réel.

## Non prouvé

- L'algorithme d'écriture (point 5), la gestion de `info/exclude` et le consentement par dépôt commun sont décrits, pas implémentés ni essayés en l'état.
- Le niveau global a été essayé par `CLAUDE_CONFIG_DIR` avec un faux serveur, pas dans le vrai `~/.claude` ni avec un vrai modèle.
- OpenCode : non vérifié, seulement déclaré. Codex n'a été essayé qu'au niveau global, sous Windows (voir « Lecture par Codex »). macOS et Linux n'ont pas été essayés. Les projections de dépôt de Codex et d'OpenCode suivent la règle « project seul », mais leur montage et leur priorité restent à mesurer.
- L'échec entre `C:` et `D:` (WinError 17) a été constaté par le relecteur, pas rejoué ici. FAT, exFAT et partage réseau n'ont pas été essayés.
- Codex ne charge pas de lui-même `~/.agents/rules/studio-protocol.md` (essai ci-dessus) : le bloc `AGENTS.md` reste nécessaire. Qu'il ouvre ce fichier quand `AGENTS.md` le lui demande n'a pas été essayé.
- L'effet de `skillOverrides: off` sur un skill préchargé par le champ `skills:` d'un agent n'a pas été mesuré.
- Hors Windows, la documentation dit que le `settings.local.json` d'un worktree est celui du checkout principal : non essayé.
- L'absence de blocage par un code de sortie 64 vient de la documentation, pas d'un essai.
- L'application Claude Desktop et la prise en compte d'une rule, d'un skill ou d'un agent modifié pendant une session ouverte n'ont pas été essayées.
- Ces comportements dépendent de la version de Claude Code : refaire la mesure de priorité lors d'une montée de version importante.

## Conséquences

- `bundle_from_resolved` et `fetch_projection_bundle` devront ne garder que project et les versions verrouillées différentes pour un dépôt.
- `write_gitignore_block` et ses tests (`tests/protocol/test_p41_project_projections.py`) sont à remplacer par la gestion de `info/exclude`.
- Les projections suivies par Git sont retirées de l'index à l'étape l4, sauf les exceptions listées dans [le suivi Git des projections](SUIVI-GIT-PROJECTIONS.md). Un clone neuf n'a plus de contexte projet avant sa première synchronisation, et la CI n'en a pas.
- Les fichiers non gérés restent en place.
- Aucune synchronisation n'est implémentée par cette décision.
