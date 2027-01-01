# Détection des dépenses anormales (P01-detecteur)

Trouve ce qui coûte trop cher, pas la solution. Contrat : [IMPROVEMENT_CONTRACT.md](IMPROVEMENT_CONTRACT.md)
(D1, sections 8 et 9). Code : `studio_client/usage/local/improvement_detector.py`.

## Fonctionnement

- Sur le poste, dans le client : une fois par 24 h au plus, si aucune session n'a écrit depuis 30 minutes.
- Un sous-agent seul au travail depuis plus de 30 minutes passe inaperçu : sa dépense entre au passage suivant.
- Aucune tâche sur le serveur. Seules requêtes : type et taille des tâches (100 par projet), 30 par jour
  au plus. Première erreur : arrêt jusqu'au lendemain, les profils connus servent. Un projet qui
  échoue toujours passe en dernier, sans bloquer les autres.
- **Un studio à la fois.** Une session qui touche deux studios est ignorée. La même cause dans deux
  studios donne deux anomalies, et aucune médiane ne mélange deux studios.
- Les sessions du système (`exclude_session`) ne sont pas lues : leur coût sera suivi par P02-compte.
- Résultat gardé sur le poste (`improvement.anomalies.<studio>`) : cause, coût évitable, tâches, projets,
  sessions. Rien n'est envoyé ni affiché à cette étape.

## Règles

| Anomalie | Condition |
|---|---|
| `cost:<cause>` | tâche terminée, active dans les 30 jours, coûtant plus de **2 fois la médiane** des autres tâches du même type et de la même taille (une correction : même domaine corrigé), et au moins **2 USD** au-delà de ce seuil |
| `error:<outil>\|<cause>` | même erreur dans **3 sessions** au moins sur 30 jours, pour **2 USD** perdus au moins |

- **Moins de 10 autres tâches comparables : aucune alerte.** Type, taille ou prix inconnu : pas de comparaison.
- Documentation et audits exclus : leur nombre de fichiers ne dit rien du travail fourni.
- Cause d'un coût = ce qui écarte le plus la tâche des autres : `many_calls`, `subagents`, `long_context`,
  sinon `unexplained`.
- `command_failed` (un test qui échoue est normal) et `other` ne sont pas des causes exploitables.
- Une cause = une anomalie, quel que soit le nombre de sessions, de tâches ou de projets.
- Coût évitable, estimation basse : le dépassement du seuil pour une tâche ; un appel moyen de la session
  par erreur. Somme réelle des 30 jours, jamais extrapolée ; les erreurs sans prix connu sont comptées à part
  (`unpriced_occurrences`).

## Rejeu du 2027-01-01

**Poste, 30 derniers jours**, avec le code livré sur les transcripts réels (75 sessions
rattachées à une tâche, historique de comparaison de 60 jours au plus) :

| Anomalie | Coût évitable | Étendue | Lecture de l'agent |
|---|---|---|---|
| `cost:subagents` | 20,08 USD | 1 tâche, 215 appels de sous-agents | juste |
| `error:Bash\|auto_mode_hook_changed_call` | 4,99 USD | 37 erreurs, 16 sessions, 4 projets | juste, cause déjà connue (P00) |
| `error:Bash\|auto_mode_other_call` | 3,08 USD | 24 erreurs, 14 sessions, 4 projets | juste, suite de la précédente |

**Registre, du 2026-09-29 au 2027-01-01**, pour régler le seuil de coût sur plus de tâches (coûts recalculés
au tarif public, sous-agents absents) : 412 tâches terminées avec un coût, 141 comparables.

| Plancher par tâche | Alertes |
|---|---|
| 1 USD | 24 |
| **2 USD (retenu)** | **20** |
| 3 USD | 17 |
| 4 USD | 15 |

Sur les 20 alertes, **4 sont fausses (20 %, la limite fixée), relecture humaine faite le 2027-01-01** : mal typées, ces
tâches n'auraient pas eu assez de comparables. Une mise en service classée API, des animations 3D classées
code et deux écrans domotiques écrits en YAML, classés code.
Avec les types affinés ensuite (jeu, infrastructure, corrections par domaine) : 125 comparables et 19 alertes,
dont 3 des 4 fausses ; ces 19 alertes n'ont pas été relues.
L'exclusion de la documentation et le plancher ont été choisis sur ces mêmes données : le taux réel peut
être plus haut. Corriger un type à la main sur la fiche de la tâche retire l'alerte au passage suivant.

## Limites

- Une cause dont toutes les erreurs sont sans prix connu ne donne aucune anomalie.
- Une table de prix locale dans une autre devise que l'USD coupe la détection.
- Mise en route : les comparaisons partent des sessions lues après l'installation de cette version. Un type et
  une taille donnés restent muets jusqu'à 11 tâches terminées sur ce poste.
- Le coût d'une tâche est celui de ce poste seul.
- OpenCode et Codex n'ont pas de relevé d'erreurs ; les sessions OpenCode comptent pour une seule, écartée
  dès qu'elle touche deux studios.
