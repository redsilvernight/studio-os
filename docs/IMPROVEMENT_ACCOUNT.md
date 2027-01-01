# Compte d'amélioration (P02-compte)

Dit si le système d'amélioration rembourse ce qu'il coûte. Contrat :
[IMPROVEMENT_CONTRACT.md](IMPROVEMENT_CONTRACT.md) (D4 à D6, section 8).

| Où | Quoi | Code |
|---|---|---|
| Poste | dépenses, gains prouvés, temps humain, budget, arrêt | `studio_client/usage/local/improvement_account.py` |
| Serveur | coût et gain attendu des suggestions partagées, filtrés par studio et par droits | `studio_api/services/improvement_account.py` |

Le total de l'abonnement ne quitte jamais le poste. Un studio apprend seulement « analyse non disponible ».

## Règles

- **Dépense** : `start_expense` contrôle le budget et enregistre l'estimation en une seule écriture, avant le
  travail ; `record_expense` la remplace par le coût mesuré. Un essai abandonné ou interrompu reste donc compté,
  dans la période où il a commencé.
- **Coût inconnu** : jamais zéro. Il bloque toute nouvelle dépense de la période. Le solde est « inconnu »,
  sauf si les coûts connus suffisent à prouver une perte.
- **Gain** : une fois par cause et par studio, 30 jours après l'application, dans la période où il est prouvé.
  Estimation basse : la baisse constatée, ramenée à l'activité quand elle diminue.
- **Qualité mesurable** : reviews, corrections et bugs évités, à leur coût moyen mesuré sur 10 cas au moins.
- **Périodes** : 30 jours à partir de la première dépense. Enveloppe de 35 USD ; après une première période avec
  un gain prouvé, 30 % des gains de la période précédente.
- **Arrêt** : deux périodes complètes perdues de suite. Un coût inconnu sans aucun gain compte comme une perte.
  L'arrêt tient jusqu'à la relance par le propriétaire, même si un coût ou un gain arrive après.
- **Analyse** : gain possible d'au moins 3 fois son coût, une par 24 h.
- **À part, dans aucun solde** : temps humain (minutes), qualité non mesurable, laboratoire.

## Pas encore fixé ni branché

- Enveloppe de qualité non mesurable : aucun montant décidé, donc dépense refusée (`envelope_not_set`).
  Même refus pour le laboratoire (P06-quota).
- Aucun travail n'écrit encore dans ce compte : l'analyste et le banc (P03) enregistreront leurs dépenses,
  la surveillance (P04) les gains constatés.
- Surcoût maximal de 5 % pour un gain de qualité (D6) : contrôlé par le banc, qui mesure les deux versions (P03).
- Un compte par poste (`improvement-account.db`, commun aux profils) : un abonnement utilisé sur deux postes aurait
  deux budgets.
- **À décider par un humain** : après un premier gain prouvé, une période sans gain donne une enveloppe de 0, donc
  plus aucune analyse, même après une relance. C'est D5 appliquée à la lettre.
