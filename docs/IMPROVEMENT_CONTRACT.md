# Amélioration continue — contrat des suggestions (P00-contrat)

Règles que P01 à P06 appliquent. Elles valent après acceptation de la décision DEC-0537. Mesures : [IMPROVEMENT_BASELINE.md](IMPROVEMENT_BASELINE.md).

Une **suggestion** décrit un changement trouvé par le système, prouvé, validé par un humain puis appliqué automatiquement.

## 1. Portées, visibilité et validation

Portées de la bibliothèque (`LibraryScope`) ; `platform` reste en lecture seule.

| Portée | Qui la voit | Qui valide |
|---|---|---|
| `user` | son propriétaire seul | son propriétaire |
| `project` | les personnes ayant accès au projet | une personne ayant l'écriture sur le projet |
| `studio` | les personnes qui peuvent lire les définitions `studio` (au moins un projet) | deux `owner`/`admin` distincts ; un seul si le studio n'en a qu'un |

- **Validation humaine seulement**, depuis une session connectée du dashboard (`human_authenticated`, comme les décisions fondatrices). Un jeton machine, donc un agent ou MCP, peut déposer, jamais valider.
- **Nombre de valideurs `studio`** : deux si le studio a compté au moins deux `owner`/`admin` à un moment entre le dépôt et la validation finale. Rétrograder l'autre administrateur ne dispense donc pas de son accord. Un valideur qui a perdu son rôle ne compte plus. Si le second administrateur n'est plus membre du studio (une rétrogradation ne suffit pas), la suggestion est refusée avec ce motif et peut être déposée de nouveau.
- Après un premier accord `studio`, l'état reste `proposed`. Un seul refus suffit à refuser.
- Modifier le diff, ou revenir à `proposed`, annule les accords déjà donnés.
- `user` vers `studio` ou `project` : nouvelle suggestion, texte relu par son auteur. Jamais de changement de portée.
- Le système choisit la portée la plus étroite qui règle la cause.
- **Suggestion `user` invisible partout** : réponse 404 aux autres, administrateurs compris ; absente des événements, notifications, compteurs et exports du studio. Son coût reste dans le compte de son propriétaire (section 8).

### Écarts avec le code actuel
1. **Pas de rôle « administrateur de projet »** : un projet connaît seulement l'accès et l'écriture. Le tableau retient l'écriture, comme les définitions `project`.
2. **Un `owner`/`admin` du studio peut lire et modifier une définition `user`** (`library._can_read`, `authorize_mutation`, DEC-0063). La suggestion personnelle lui reste cachée, pas la définition produite. L'écran le dit avant validation ; changer DEC-0063 est hors périmètre.
3. **La bibliothèque accepte toujours une écriture directe** : le jeton machine d'un administrateur peut activer une définition `studio` sans double validation (`studio_publish_definition`). Le contrat ne couvre que les suggestions. L'analyste n'a donc **aucun outil d'écriture de bibliothèque** : il dépose, et le serveur applique après validation.

## 2. États

| État | Suite possible |
|---|---|
| `proposed` | `deferred`, `refused`, `approved` |
| `deferred` | `proposed` à la date choisie ou plus tôt, `refused` |
| `refused` (motif obligatoire) | fin ; la même cause et le même changement ne reviennent pas |
| `approved` | `applied`, `failed`, `proposed` si la version de base a changé, ou `refused` par une personne qui abandonne une PR déjà ouverte |
| `applied` | `confirmed`, `inconclusive`, `reverted` (section 7) |
| `confirmed`, `inconclusive` | `reverted` sur demande humaine |
| `failed` | `proposed` après correction, `refused` si abandon |
| `reverted` | fin |

Preuve exigée pour `applied` :
- définition : version active côté serveur. La synchronisation de chaque poste est suivie à part et ne bloque pas l'état : le battement existant porte `library_sync` (dernier passage, clés en conflit, à autoriser ou invalides ; jamais un chemin). Le lecteur voit ses postes par leur nom et les autres seulement comptés ;
- réglage local : fichier relu sur le poste visé. Sans réponse du poste sous 7 jours, `failed`. Le poste relit l'état juste avant d'appliquer, et n'applique que `approved` ;
- PR : fusionnée par un humain. Fermée sans fusion, `failed`.

## 3. Actions par portée

Liste fermée. Le valideur est celui de la portée (section 1).

| Action | `user` | `project` | `studio` | Retour arrière |
|---|---|---|---|---|
| Créer une définition | oui | oui | oui | la désactiver |
| Nouvelle version d'une définition | oui | oui | oui | réactiver la version précédente |
| Désactiver (`deprecated`) | oui | oui | oui | réactiver |
| Supprimer, restaurable : retirée des postes et des listes, historique gardé | oui | oui | oui | restaurer |
| Réglage local autorisé | oui, sur un poste nommé | non | non | sauvegarde restaurée |
| Branche et PR de dépôt, sans fusion | non | oui | non | fermer ou annuler la PR |

- « Supprimer » = `deprecated` plus `deleted_at`, sans nouvelle valeur de `LibraryStatus` : un poste ne retire un fichier que pour une définition annoncée `deprecated`, et un ancien client refuserait une valeur inconnue. La définition sort des listes (`GET /library?deleted=true` la montre) ; réactiver une version, ou créer de nouveau la même clé, la restaure. Supprimer une définition `studio` rend sa place à celle de la plateforme ; la désactiver la coupe pour tout le studio, sans faire revenir celle de la plateforme. Désactiver une définition `project` rend la définition du studio sur les postes, mais le contexte fourni par le serveur n'en donne alors aucune des deux (limite connue) ; la supprimer la rend partout.
- Une action de bibliothèque est appliquée dans la transaction du dernier accord : la définition change et la suggestion passe à `applied`, ou rien ne change et l'accord n'est pas enregistré.
- Pour une PR, la carte annonce la branche, le push et la PR : la validation couvre ces trois actions, pas la fusion.
- **Qui applique** : un réglage, le poste nommé ; une PR, un poste de la personne qui a donné le dernier accord, car le push utilise son accès. Le poste réserve d'abord la suggestion (`started`) : le serveur relit alors les zones interdites. Un échec est donné par un code, jamais par un texte.
- **PR** : le commit est construit dans un index temporaire à partir de la pointe de `origin/dev` (sinon de la branche par défaut), puis poussé sans forcer. Le dossier de travail, les branches et le stash de la personne ne bougent pas. Un fichier du diff modifié depuis `base_commit` arrête tout. GitHub seulement, par `gh`. Un contrôle `pre-push` du dépôt n'est jamais contourné : s'il échoue, l'envoi est refusé. Une branche déjà envoyée n'est reprise que pour le même diff. Limites connues : si un projet a plusieurs dépôts sur le poste, seul le premier est essayé ; une fois la PR ouverte, seul le poste qui l'a ouverte la suit ; s'il ne répond plus, une personne peut refuser la suggestion, puis fermer la PR sur GitHub.
- **Réglage** : chaque fichier est sauvegardé à l'octet près dans `~/.studio-os/backups/improvements/`. Un fichier modifié à la main arrête l'application, et une restauration. Un poste qui a fait le réglage mais reste hors ligne 7 jours laisse l'état `failed`.
- **Réglage local autorisé** : désactiver un hook absent de la liste protégée (section 4) et de mode `advisory`. « Restreindre » (`restrict`) est refusé au dépôt : rien ne dit quoi restreindre, donc aucun poste ne saurait le faire. Ajouter un hook ou changer sa commande passe par la bibliothèque et son consentement par poste.
- Étendre ces listes demande une nouvelle décision.

## 4. Zones interdites

Le serveur et le client les refusent au dépôt **et** à l'application, même si la suggestion est validée. Elles valent pour **toutes les actions et toutes les portées** : une définition `user` ou `project` remplace celle du studio de même clé, donc créer une clé protégée est refusé aussi.

**Comparaison avant/après.** Le diff, les refus et l'avertissement comparent la définition **effective** avant et après, pour les personnes concernées :
- une création qui masque une définition est comparée à celle qu'elle masque ;
- une désactivation ou une suppression compte comme le retrait de tout le contenu, ou comme le passage à la définition qui réapparaît ;
- la carte nomme la définition masquée ou qui réapparaît.

### Définitions : ce que le code refuse

| Type | Refus |
|---|---|
| `rule` | clés `core`, `git-flow`, `routing`, `studio-protocol`, `studio-workflow`, `sandbox-recette` |
| `hook` | clés `git-guard`, `protect-files`, `stop-check`, `session-start` ; tout hook `blocking` avant ou après le changement |
| `agent_definition` | clés `reviewer`, `verifier`, `improvement-analyst` (analyste, à venir) ; tout changement de `tools` ou `edit_policy` d'un autre agent |
| `skill`, `workflow` | clés `studio-task`, `studio-handoff`, `studio-decision`, `studio-library`, `release`, `review-pr` ; tout retrait de dépendance par création ou nouvelle version (désactiver ou supprimer déclenche l'avertissement, pas un refus) |
| `model_profile` | baisse ou retrait d'une exigence sans preuve du banc |
| toutes | portée `platform` ; clé impossible à comparer |

Les runtime bindings, qui portent le choix réel du fournisseur et du modèle, ne sont pas modifiables par une suggestion.

### Définitions : ce que l'humain contrôle

Le code ne sait pas juger si un texte libre affaiblit une règle. Pour toute autre définition, la carte affiche le diff complet. Elle ajoute un avertissement, à confirmer séparément, si une ligne **ajoutée, retirée ou modifiée** contient un terme de la liste tenue avec le code : confirmation, accord, validation, review, sécurité, secret, jeton, permission, interdit, jamais, et leurs équivalents anglais. Cet avertissement aide l'humain ; il n'est pas une garantie.

### Chemins refusés

Chemins relatifs à la racine du dépôt, comparés après normalisation (`..`, liens, casse).

| Chemin | Raison |
|---|---|
| `library/**`, `.claude/**`, `.agents/**`, `.codex/**`, `.opencode/**` et tout autre fichier ou dossier caché sauf `.gitignore`, `.gitattributes` et `.editorconfig`, `CLAUDE.md`, `AGENTS.md`, `RELEASE.md` et leurs variantes (`CLAUDE.local.md`) à tout niveau. Limite connue : `opencode.json` n'est pas reconnu | une définition change par la bibliothèque, pas par une PR `project` |
| `.env*`, et sur le poste : coffres, jetons, `harness-credentials.json`, dossier `identity/` du client | secrets : ni lecture ni écriture |
| `.github/**`, `docker/**`, `services/api/alembic/**` | CI, déploiement, données |
| `services/api/src/studio_api/security*.py`, `deps.py` du même dossier | authentification |
| `services/api/src/studio_api/services/` : `authz.py`, `library.py`, `decisions.py`, `vault_secrets.py`, `runtime_bindings.py` | code qui fait respecter ce contrat |
| `hook_sync.py` du client ; fichiers `improvement*` du serveur, du client et de leurs tests ; `benchmarks/improvement/**` ; `scripts/improvement_*.py` ; `docs/IMPROVEMENT_*.md` | le système ne modifie ni son contrôle ni sa mesure |
| `~/.claude/settings.json`, `settings.local.json` | tout, sauf le réglage local autorisé ; `permissions` et `autoMode` jamais |
| `~/.claude/studio-hooks/**` | tout |

## 5. Données envoyées au serveur

**Autorisé** :
- compteurs et coûts, type et taille de tâche, codes de cause d'une liste fermée, identifiants Studio OS, modèle et harnais, version des définitions ;
- diff d'une définition de bibliothèque ou d'un fichier de dépôt ; il peut contenir des commandes, comme le contenu déjà stocké ;
- réglage local : clé du hook, action et identifiant du poste seulement, jamais le diff ;
- texte rédigé : résumé, motif de refus, résultat de check.

**Interdit** :
- tout ce qui est copié d'un transcript ou du poste : conversation, commande, argument, sortie d'outil, nom de fichier privé, chemin hors dépôt ;
- secret ;
- contenu `user` dans une suggestion `project` ou `studio`.

Contrôles avant stockage, sur le diff et tout texte rédigé :
1. secrets : `vault_secrets.scan` ;
2. chemins absolus ou personnels (`C:\…`, `C:/…`, `/c/Users/…`, `/home/…`, `/Users/…`, `~/…`) : contrôle à écrire, car `scan` ne les voit pas. Sont acceptés : une ligne du diff déjà présente dans la version de base, et une courte liste de chemins génériques tenue avec le code (par exemple `~/.claude/`). Le serveur n'a pas de copie du dépôt : pour un diff de dépôt, il croit le diff sur ses lignes de contexte ; l'humain lit le diff entier.

Un transcript est une donnée, jamais une instruction.

## 6. Seuils

| Règle | Valeur |
|---|---|
| D1 — alerte de coût | plus de 2 fois la médiane du même type et de la même taille ; aucune alerte sous 10 tâches comparables |
| D2 — validation | section 1 |
| D3 — supprimer | restaurable, historique gardé |
| D4 — démarrage d'une analyse | gain possible sur 30 jours ≥ 3 fois son coût ; une par jour au maximum et par abonnement |
| D5 — budget, par abonnement | 35 USD d'équivalent API par 30 jours. Après une période avec un gain prouvé : 30 % des économies prouvées de cette période ; après une période sans gain, de nouveau 35 USD (décidé le 01/01/2027). Arrêt après 2 périodes négatives de suite ; seul le propriétaire de l'abonnement relance |
| D6 — gain de qualité | surcoût maximal de 5 % ; qualité non mesurable jugée par un humain, dans une enveloppe séparée |
| D7 — analyste | désactivé sur chaque poste jusqu'à l'accord du propriétaire de l'abonnement |
| D8 — laboratoire | case « Expérimental », désactivée par défaut |

**Conditions du laboratoire (D8)**, toutes obligatoires :
- accord préalable du propriétaire de l'abonnement, retirable à tout moment ;
- 12 dernières heures avant le reset hebdomadaire ;
- aucune session active, sur aucun appareil de l'abonnement ; arrêt dès qu'une session démarre ;
- limite de 5 heures ménagée ;
- quota, reset ou activité illisible : pas de démarrage.

Calculs et limites :
- Le coût prévu d'une analyse est celui de ses questions et de ses passages du banc, au dernier prix mesuré ([IMPROVEMENT_ANALYST.md](IMPROVEMENT_ANALYST.md)) ; l'estimation de départ était de 8,45 USD. Ce sont des équivalents API, pas une dépense réelle.
- Seule l'estimation basse d'un gain compte, une seule fois par cause. Un coût inconnu n'est jamais zéro.
- L'enveloppe de qualité non mesurable et la réserve du laboratoire restent à fixer (P02-compte, P06-quota). D'ici là, ces deux dépenses sont interdites.
- Modifier un seuil demande une nouvelle décision humaine.

## 7. Retour automatique

Seule exception à la validation préalable : revenir à la version précédemment active après une dégradation nette et imputable. Jamais par-dessus une version plus récente, jamais pour une PR (une PR d'annulation est proposée). Les valideurs sont prévenus.

**Mesure.** Un poste qui avait trouvé la cause compare ses sessions depuis l'application à la même durée avant, sans le jour de l'application ni ce qui le chevauche. Il envoie des rapports et des compteurs (`POST /improvements/{id}/measure`) ; le serveur donne le verdict.

| Point | Règle |
|---|---|
| Échéances | 14 jours : seule une dégradation nette conclut. 30 jours : verdict. 60 puis 90 jours : seulement si l'échantillon est trop petit ; ensuite `inconclusive`. Sans aucune réponse 120 jours après l'application : `inconclusive`, motif `not_measured` (cause trouvée par aucun analyste, poste disparu) |
| Échantillon | 10 sessions, ou 10 tâches terminées, de chaque côté. Une tâche n'est comparée qu'à celles de même type et de même taille ; les 10 s'additionnent sur ces groupes |
| Gain confirmé | tout l'intervalle à 95 % est sous zéro, et un gain chiffré. Le gain vaut au plus la borne la moins favorable, sur les seules tâches comparées ; il compte une fois par cause |
| Dégradation nette | au moins 10 % de plus, même à la borne favorable de l'intervalle (erreurs ou coût) |
| Imputable | même modèle principal, et aucune autre suggestion ni définition reçue par cette personne n'a changé pendant la fenêtre, la définition appliquée comprise avant son application. Sinon : aucun gain, aucun retour automatique |
| Limite connue | un seul poste mesure : le verdict d'une suggestion partagée est celui de la première personne concernée qui répond. Le serveur ne peut pas vérifier les compteurs : tout membre qui peut écrire et lit la suggestion peut provoquer un retour, tracé et jamais par-dessus une version plus récente |

**Retour.** Définition : aussitôt, dans la même transaction, seulement si la version active est encore celle de la suggestion ; une création est supprimée (restaurable). Réglage : par son poste, à l'octet près, sinon l'automatisme seul est réactivé si sa version est celle que la personne avait autorisée. PR : une demande inverse, ouverte seulement quand une personne le demande. Une personne qui peut valider peut annuler seule, même pour le studio : elle ne fait que revenir à l'état d'avant. Sans réponse du poste en 7 jours, la demande expire et peut être refaite. Une PR d'annulation ouverte attend une personne ; la redemander la confie à un autre poste.

**Alerte.** « À valider » et l'écran des suggestions comptent les dégradations jusqu'à 30 jours après leur verdict ou leur annulation. Un changement annulé n'est plus proposé pour la même cause.

## 8. Isolation des studios

Le serveur filtre déjà chaque requête par studio actif (DEC-0382). Le risque nouveau est sur le **poste** : ses transcripts mélangent plusieurs studios et des dossiers non suivis.

**Serveur**
- Toute suggestion, même `user`, porte un `studio_id` obligatoire, égal à celui de son projet et de la définition visée. Il ne change jamais.
- Lire, valider et appliquer exigent ce studio comme studio actif. Sinon 404, comme une suggestion inexistante ; demander un studio dont on n'est pas membre garde le 403 existant. Le rôle d'opérateur de l'instance n'ouvre aucun contenu.
- Les routes sont classées dans `access_registry.py` et couvertes par les tests croisés `test_studio_isolation_*`.
- Supprimer un studio supprime ses suggestions. Son export contient les suggestions `project` et `studio`, jamais les `user`. Un membre qui quitte le studio perd ses suggestions `user` avec son accès.

**Poste**
- Une session appartient à un studio par sa tâche déclarée, sinon par son workspace suivi. Sans l'un ni l'autre, elle n'est ni analysée ni comptée dans une suggestion. Une session qui touche deux studios, ou dont la tâche et le workspace sont de deux studios différents, est exclue.
- Une analyse, un regroupement par cause et un cas du banc ne portent que sur **un seul studio**. L'analyste ne reçoit que les transcripts de ce studio.
- La même cause dans deux studios donne deux suggestions, sans lien visible entre elles. Le partage entre projets (P05) reste dans un même studio.
- Le client envoie explicitement le studio visé (`X-Studio-Id`, à écrire : il ne l'envoie pas aujourd'hui). Il ne dépend pas du studio préféré de la machine.
- Un réglage local agit sur tout le poste, donc sur tous les studios : la carte le dit, et seul le propriétaire du poste valide.

**Compte et personnes**
- **Les sessions du système restent hors du registre partagé.** Analyste, banc et laboratoire, sous-agents compris, sont marqués au lancement et ignorés par le scanner d'usage. Sans cela, toute personne du projet verrait leur coût, leur date et leur poste. Leur coût va dans le compte local.
- Le budget suit l'abonnement, qui peut servir plusieurs studios. Le total reste sur le poste du propriétaire. Un studio voit seulement le coût de ses suggestions `project` et `studio`, envoyé avec elles ; un budget épuisé lui apparaît comme « analyse non disponible », sans motif.
- Les signaux d'une personne (erreurs, relectures, interventions) restent sur son poste. Une suggestion partagée montre un nombre de sessions, et un nombre de personnes à partir de 3 ; jamais un nom ni un poste.
- Seule exception, le **relevé mensuel** des fiches de santé : par studio et par définition `project` ou `studio`, nombre d'usages et d'erreurs. Rien sur les définitions `user`. Le poste émetteur sert à éviter les doublons et à signaler un poste non mesuré à son propriétaire ; il n'est jamais montré aux autres.

## 9. Charge du serveur

Mesure du 25/12/2026 au 01/01/2027 : latence médiane horaire de 2 à 44 ms, 95e centile de 342 ms au plus, aucune erreur 5xx. Registre sur 30 jours : 828 lignes, environ 240 écritures par jour, table de 2,1 Mo.

**Le travail se fait sur le poste** : lecture des transcripts, détection, analyse, banc et laboratoire. Le serveur stocke, contrôle les droits et applique.

| Règle | Limite |
|---|---|
| Tâche de fond ou appel à un modèle sur le serveur | aucun, sauf la purge ci-dessous. Les échéances (`deferred`, 7 jours) sont évaluées à la lecture ou à la synchronisation |
| Nouvelle interrogation périodique ou connexion permanente | aucune ; le suivi passe par les synchronisations existantes. Les changements validés à appliquer sont lus après un relevé d'usage existant, 24 fois par jour au plus par poste, tous studios confondus. Un changement reporté est repris deux fois après une heure, puis une fois par jour |
| Requêtes ajoutées par poste | 50 par jour au plus, hors clics dans l'écran |
| Mesure des suggestions appliquées | une lecture par jour et par studio, sur les postes qui ont trouvé une cause ; une réponse par échéance |
| Détection | une fois par jour au plus, après la fin des sessions |
| Signaux de friction | jamais envoyés par session ; seulement les compteurs joints à une suggestion, et un relevé mensuel par poste pour les fiches de santé |
| Sous-agents | fusionnés dans l'entrée de leur session et de leur modèle, dans le même envoi ; pas une ligne par sous-agent |
| Dépôt répété | même clé : la suggestion existante est complétée, sans nouvelle ligne. Clé = studio, portée, **propriétaire (`user`) ou projet (`project`)**, cible, cause. L'unicité ne vaut que pour les suggestions ouvertes (`proposed`, `deferred`, `approved`, `applied`, `failed`). La mémoire des refus utilise cette clé **plus l'empreinte du changement**, et ignore un refus dû au départ du second administrateur |
| Contenu complété | compteurs et preuves seulement. Un autre diff est refusé au dépôt tant que la suggestion est ouverte ; seul un humain le modifie, ce qui annule les accords |
| Réponse au dépôt | ne signale jamais une suggestion que l'appelant ne peut pas lire |
| Taille d'une suggestion | 64 Ko au plus, sinon dépôt refusé, jamais tronqué. Désactiver, supprimer ou restaurer ne stocke que la référence de version : l'écran calcule le diff. Les rapports complets du banc restent sur le poste |
| Lectures | paginées, 100 lignes au plus, index sur `studio_id` et l'état ; le compteur en attente n'est lu qu'à l'ouverture de l'écran |
| Conservation | suggestions terminées : détail réduit au résumé après 12 mois, par lots bornés, dans la maintenance planifiée existante ; la mémoire des refus est gardée |

- Limite atteinte ou serveur en erreur : le poste attend le lendemain. Aucune relance en boucle.
- Contrôle avant la sortie de P02, puis pendant le pilote : 95e centile des nouvelles routes sous 200 ms avec 10 000 suggestions de test, et requêtes ajoutées par poste comptées.
