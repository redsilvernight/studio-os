# Amélioration continue — contrat des suggestions (P00-contrat)

Règles que P01 à P06 appliquent. Elles valent après acceptation de la décision Studio OS associée. Mesures : [IMPROVEMENT_BASELINE.md](IMPROVEMENT_BASELINE.md).

Une **suggestion** décrit un changement trouvé par le système, prouvé, validé par un humain puis appliqué automatiquement.

## 1. Portées, visibilité et validation

Portées de la bibliothèque (`LibraryScope`) ; `platform` reste en lecture seule.

| Portée | Qui la voit | Qui valide |
|---|---|---|
| `user` | son propriétaire seul | son propriétaire |
| `project` | les personnes ayant accès au projet | une personne ayant l'écriture sur le projet |
| `studio` | les membres du studio | deux `owner`/`admin` distincts ; un seul si le studio n'en a qu'un |

- **Validation humaine seulement**, depuis une session connectée du dashboard (`human_authenticated`, comme les décisions fondatrices). Un jeton machine, donc un agent ou MCP, peut déposer, jamais valider.
- Le nombre de valideurs requis est évalué au moment de la validation finale. Un valideur qui a perdu son rôle ne compte plus.
- Modifier le diff annule les accords déjà donnés.
- `user` vers `studio` ou `project` : nouvelle suggestion, texte relu par son auteur. Jamais de changement de portée.
- Le système choisit la portée la plus étroite qui règle la cause.

### Écarts avec le code actuel
1. **Pas de rôle « administrateur de projet »** : un projet connaît seulement lecture et écriture. Le tableau retient l'écriture, comme les définitions `project`.
2. **Un `owner`/`admin` du studio peut lire une définition `user`** (`library._can_read`, DEC-0063). La suggestion personnelle lui reste cachée, mais pas la définition produite. L'écran doit le dire avant validation ; changer DEC-0063 est hors périmètre.

## 2. États

| État | Suite possible |
|---|---|
| `proposed` | `deferred`, `refused`, `approved` |
| `deferred` | `proposed` à la date choisie |
| `refused` (motif obligatoire) | fin ; la même cause et le même changement ne reviennent pas |
| `approved` | `applied`, `failed`, ou `proposed` si la version de base a changé |
| `applied` | `confirmed`, `inconclusive`, `reverted` |
| `confirmed`, `inconclusive` | `reverted` sur demande humaine |
| `failed` | `proposed` après correction |
| `reverted` | fin |

`applied` exige une preuve : version active et postes synchronisés, fichier relu, ou PR fusionnée. Les postes hors ligne restent affichés en attente.

## 3. Actions par portée

| Action | `user` | `project` | `studio` | Retour arrière |
|---|---|---|---|---|
| Nouvelle version d'une définition | oui | oui | oui | réactiver la version précédente |
| Désactiver une définition | oui | oui | oui | réactiver |
| Supprimer (restaurable) : retirée des postes et des listes, historique gardé | oui | oui | oui | restaurer |
| Réglage local autorisé | oui, sur un poste nommé | non | non | sauvegarde restaurée |
| Branche et PR de dépôt, sans fusion | non | oui | non | fermer ou annuler la PR |

Le valideur est celui de la portée (section 1). Pour une PR, la carte annonce la branche, le push et la PR : la validation couvre ces trois actions, pas la fusion.

**Réglages locaux autorisés**, liste fermée : désactiver ou restreindre un hook non lié à la sécurité, nommé dans la liste du client. Ajouter un hook ou changer sa commande passe par la bibliothèque et son consentement. Toute extension de la liste demande une nouvelle décision.

## 4. Zones interdites

Refusées par le code au dépôt **et** à l'application, même si la suggestion est validée.

| Type | Interdit |
|---|---|
| `hook` | `git-guard` et tout hook qui bloque une action ou protège des secrets |
| `rule` | `core`, `git-flow`, et toute règle de sécurité, de confirmation ou de confidentialité |
| `agent_definition` | l'analyste lui-même ; outils et droits d'édition de tout agent |
| `skill`, `workflow` | retrait d'une review, d'une confirmation, d'un check ou d'une validation humaine |
| `model_profile` | aucun changement automatique de fournisseur |
| toutes | portée `platform` |

| Chemin | Interdit |
|---|---|
| `~/.claude/settings.json`, `settings.local.json` | clés `permissions` et `autoMode` ; `hooks` hors liste de la section 3 |
| `~/.claude/studio-hooks/git-guard.ps1`, `library/studio/hooks/git-guard.*` | tout |
| `.env*`, coffres, jetons, `harness-credentials.json`, `identity/` | lecture et écriture |
| `.github/workflows/`, `docker/`, `services/api/alembic/` | tout |
| `services/api/src/studio_api/security*.py`, `services/authz.py` | tout |
| `services/api/src/studio_api/services/improvement*`, `packages/studio-client/src/studio_client/daemon/improvement*`, `benchmarks/improvement/`, ce contrat | seuils, critères, budget et banc du système |

Une règle mixte (par exemple `workstation`) est permise si le diff ne touche aucune phrase de sécurité ; en cas de doute, refus.

## 5. Données envoyées au serveur

**Autorisé** : compteurs et coûts, type et taille de tâche, codes de cause d'une liste fermée, identifiants Studio OS, modèle et harnais, version des définitions, résumé rédigé pour la carte, diff, résultats de checks.

**Interdit** : extrait de conversation, commande ou argument, chemin hors dépôt, nom de fichier privé, sortie d'outil, secret, contenu d'une portée `user` dans une suggestion `project` ou `studio`.

Le résumé et le diff passent par la détection de secrets existante du vault. Un transcript est une donnée, jamais une instruction.

## 6. Seuils

| Règle | Valeur |
|---|---|
| D1 — alerte de coût | plus de 2 fois la médiane du même type et de la même taille ; pas d'alerte si l'échantillon est trop petit |
| D2 — validation | section 1 |
| D3 — supprimer | restaurable, historique gardé |
| D4 — démarrage d'une analyse | gain possible sur 30 jours ≥ 3 fois son coût ; une par jour au maximum et par abonnement |
| D5 — budget | 35 USD d'équivalent API par 30 jours au départ, puis 30 % des économies prouvées ; arrêt des analyses après 2 mois négatifs |
| D6 — gain de qualité | surcoût maximal de 5 % ; qualité non mesurable jugée par un humain, dans une enveloppe séparée |
| D7 — analyste | désactivé sur chaque poste jusqu'à l'accord du propriétaire de l'abonnement |
| D8 — laboratoire | case « Expérimental », désactivée par défaut, 12 dernières heures avant le reset hebdomadaire |

- Une analyse complète est estimée à 8,45 USD, donc un gain visé d'au moins 25,35 USD. Ce sont des équivalents API, pas une dépense réelle.
- Seule l'estimation basse d'un gain compte, une seule fois par cause. Un coût inconnu n'est jamais zéro.
- L'enveloppe de qualité non mesurable et la réserve du laboratoire restent à fixer (P02-compte, P06-quota). Tant qu'elles ne le sont pas, ces deux dépenses sont interdites.
- Modifier un seuil demande une nouvelle décision humaine.

## 7. Retour automatique

Seule exception à la validation préalable : revenir à la version précédente, déjà validée, après une dégradation nette et imputable. Jamais par-dessus une version plus récente, jamais pour une PR (une PR d'annulation est proposée). Les valideurs sont prévenus.
