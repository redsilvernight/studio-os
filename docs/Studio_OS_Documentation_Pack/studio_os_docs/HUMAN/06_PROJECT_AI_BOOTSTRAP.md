# Brancher un projet et ses agents IA

Ce guide couvre les quatre opérations courantes du Project AI Bootstrap. Les
commandes sont à lancer depuis la racine du dépôt Git concerné.

## Préparer le poste

Le poste doit disposer de `studio-client`, d'un profil connecté et d'au moins un
harness installé (`claude-code`, `opencode` ou `codex`).

```powershell
studio-client login --api-base-url https://studio.example.com
studio-client projects list
```

Conserver l'identifiant UUID du projet renvoyé par `projects list`.

## Connecter un projet existant

L'enregistrement local associe le dépôt de ce poste au projet partagé. Il ne
modifie pas le dépôt.

```powershell
studio-client workspaces register `
  --path C:\chemin\absolu\du\depot `
  --project-id 00000000-0000-0000-0000-000000000000 `
  --slug mon-projet
```

Prévisualiser ensuite l'installation du hook d'identité, puis l'appliquer pour
chaque harness utilisé sur ce poste :

```powershell
studio-client setup-hooks --harness codex --dry-run
studio-client setup-hooks --harness codex
```

Si le dépôt ne contient pas encore de manifeste, initialiser ses sources
canoniques, matérialiser les projections et vérifier le résultat :

```powershell
studio-client bootstrap init `
  --project-slug mon-projet `
  --project-name "Mon projet" `
  --harness codex
studio-client bootstrap sync
studio-client bootstrap check
studio-client adapters check
```

Le registre de workspace et les identifiants locaux restent hors du dépôt. Le
manifeste `.agents/bootstrap.json`, les sources `.agents/` et les blocs gérés
sont partageables par Git.

Pour que le poste publie son heartbeat et reçoive les opérations distantes,
lancer l'application Desktop ou `studio-client-daemon`.

## Ajouter un harness

Ne pas recréer les règles ou skills : `.agents/` reste la source unique. Rejouer
`bootstrap init` avec `--overwrite` et la liste complète des harnesses voulus,
puis régénérer les projections.

```powershell
studio-client setup-hooks --harness opencode --dry-run
studio-client setup-hooks --harness opencode
studio-client bootstrap init `
  --project-slug mon-projet `
  --project-name "Mon projet" `
  --harness codex `
  --harness opencode `
  --overwrite
studio-client bootstrap sync
studio-client adapters check
```

Un second `bootstrap sync` doit répondre que tout est à jour. Si le projet
utilise aussi Claude Code, conserver également `--harness claude-code` dans la
liste : `init --overwrite` décrit l'ensemble attendu, pas seulement l'ajout.

## Diagnostiquer et réparer un drift

Commencer par une vérification sans écriture et lire le diff :

```powershell
studio-client bootstrap check
studio-client bootstrap diff
```

Si les changements sont bien des projections obsolètes, les régénérer :

```powershell
studio-client bootstrap sync
studio-client bootstrap check
studio-client adapters check
```

Une cible `incompatible` (le harnais ne peut pas représenter la définition) est
signalée sans rien bloquer : `sync` ne l'écrit pas et écrit le reste, `check`
et
`adapters check` n'échouent pas pour ce seul état. Un ancien fichier à ce chemin reste en place.

La politique `refuse` bloque un fichier modifié hors gestion. La politique
`ask` demande une confirmation ; ne passer `--yes` qu'après lecture du diff.
Pour annuler la dernière synchronisation :

```powershell
studio-client bootstrap rollback --list
studio-client bootstrap rollback
```

Le rollback refuse par défaut d'écraser un fichier modifié depuis la sauvegarde.
`--force` est une récupération explicite, à réserver à un état déjà inspecté.

Si le drift concerne les bibliothèques ou règles partagées plutôt que le bundle
du projet, utiliser les contrôles dédiés :

```powershell
studio-client skills check
studio-client skills diff
studio-client skills sync
studio-client rules sync
```

La synchronisation globale des skills inclut les scopes `studio` et `user`
visibles par le compte connecté. Une définition `user` de même clé remplace
la définition `studio` selon la résolution existante ; leurs textes ne sont
pas fusionnés. Les skills `project` restent hors de cette synchronisation.
Le plan « Configurer ce poste » applique la même règle avant écriture.
Utiliser `skills diff` pour examiner les changements avant `skills sync` ;
les fichiers modifiés localement restent protégés contre un écrasement implicite.
Les projections personnelles appartiennent au répertoire utilisateur du poste.

Un manifeste dont `format` annonce une version inconnue ou future est refusé
avant toute écriture. Mettre le client à niveau ou réinitialiser le manifeste
après revue ; ne pas modifier seulement la chaîne de version pour contourner le
contrôle.

## Lancer une tâche à distance

Sur le poste qui exécutera la tâche :

1. enregistrer le vrai dépôt Git avec `workspaces register` ;
2. ouvrir **Desktop > Intégrations** ;
3. activer **Accepter les lancements demandés à distance sur ce poste** ;
4. choisir la concurrence maximale et les harnesses autorisés ;
5. laisser le daemon actif.

Dans le Dashboard, ouvrir la tâche, choisir une machine éligible, un harness et,
si nécessaire, un agent. Vérifier l'aperçu de résolution, puis utiliser **Lancer
sur cette machine**. La fiche affiche ensuite le statut rapporté par la machine,
la session associée et l'action d'annulation.

Un lancement ne transmet ni commande arbitraire, ni chemin de travail, ni
variables d'environnement. Le serveur contrôle l'accès au projet et le grant de
lancement ; la machine applique encore son opt-in, son workspace enregistré, sa
liste de harnesses et sa limite de concurrence.

## En cas d'échec

- « workspace introuvable » : enregistrer le chemin du vrai dépôt Git, pas un
  dossier parent ou une copie sans `.git` ;
- harness non éligible : l'installer, ajouter son hook et l'autoriser dans les
  réglages locaux ;
- version de manifeste non supportée : mettre à niveau le client ou revenir à
  un manifeste `studio.bootstrap/v1` validé ;
- drift persistant : relire `bootstrap diff`, puis restaurer ou accepter
  explicitement le fichier concerné avant de synchroniser.

## Découvrir les fonctions du produit

Dans l'accueil connecté, « Découvrir Studi'OS » propose un résumé, un parcours
de démarrage et les vérifications de configuration. Le détail d'une capacité
donne un exemple, ses prérequis et les restrictions de rôle. Les données sont
chargées à la demande. Le catalogue décrit les fonctions du produit, sans
charger le contenu des définitions de bibliothèque.

Dans un harnais connecté, demander « Que peux-tu faire avec Studi'OS ? »,
« Comment démarrer mon projet ? » ou « Qu'est-ce qui manque dans ma configuration ? ».
Le même catalogue est disponible par la CLI :

```powershell
studio-client capabilities
studio-client capabilities --intent start_project
studio-client capabilities --intent configuration
studio-client capabilities --key vault
```

Un état disponible décrit l'accès à la fonction selon les droits et les rapports
reçus ; ce n'est pas un test de connectivité. Un rapport absent ou périmé reste
signalé. Les vérifications Git et des fichiers du poste se font dans le setup.

## Accompagner le versionnement local

Le moteur de configuration propose aussi un parcours CLI. Aucun compte GitHub
ni dépôt distant n'est requis pour commencer :

```powershell
studio-client versioning status --path ./mon-projet --json
studio-client versioning init --path ./mon-projet --branch main --confirm
studio-client versioning configure --scope local --repo ./mon-projet --name "Votre nom" --email "vous@example.org" --confirm
```

Sans `--confirm`, les commandes d'écriture refusent l'action. `--scope global`
configure l'identité du poste ; `--scope local` la limite au dépôt indiqué.
Chaque écriture est relue avant d'annoncer un succès. Un dépôt existant, y
compris dans un dossier parent, est conservé ; une branche différente n'est
pas imposée. Si Git manque, le diagnostic fournit son parcours d'installation
manuel. Après installation, relancer le diagnostic. Le setup Desktop conserve
le diagnostic et le guide manuel ; ces actions CLI demandent leur propre accord.
