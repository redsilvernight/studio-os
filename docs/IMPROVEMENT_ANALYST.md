# Analyste d'amélioration (P03-analyste)

Part d'une anomalie du [détecteur](IMPROVEMENT_DETECTION.md) et dépose au plus une suggestion testée.
Contrat : [IMPROVEMENT_CONTRACT.md](IMPROVEMENT_CONTRACT.md). Code : `daemon/improvement_runner.py`,
`usage/local/improvement_passages.py`. Consignes du modèle : `library/studio/agents/improvement-analyst.md`.

## Mise en route

Désactivé sur chaque poste. Le propriétaire de l'abonnement l'autorise, ou revient en arrière, dans
Suggestions → Mon abonnement → « Analyses automatiques sur ce poste » (application Desktop). L'accord est
gardé sur le poste, avec le compte.

Il faut aussi, sur le poste, un checkout de Studio OS avec son `.venv`, nommé `studio-os` dans
`<données du client>/improvement-bench/repos.json` : le banc y est lu. Sans lui, aucune analyse ne démarre.

## Déroulement, une fois par jour au plus

1. Rien ne démarre sans accord, si une session a écrit depuis 30 minutes ou si un lancement est en cours.
2. Une suggestion déjà payée que le serveur n'a pas pu recevoir est d'abord renvoyée ; ce jour-là, rien d'autre ne démarre. Elle est abandonnée après un refus définitif ou 30 jours.
3. L'anomalie la plus coûteuse est retenue si son coût évitable vaut au moins **3 fois le coût prévu** :
   2 USD pour les questions, plus les passages du banc au dernier prix mesuré. Une cause qui a déjà une suggestion ouverte est passée. Le compte peut encore refuser.
4. Le code lit des extraits bornés (24 000 caractères, 8 sessions) des seules sessions de l'anomalie qui
   appartiennent toujours au seul studio visé.
5. Première question : diagnostic. `no_action` si la tâche est seulement plus grosse, si la cause est déjà
   traitée, si un texte ne peut pas la corriger ou si rien n'est prouvé.
6. Seconde question : le changement minimal d'une règle ou d'un skill.
7. Contrôles du code, puis **arrêt** : le texte, son coût d'essai et son risque s'affichent dans Suggestions →
   Mon abonnement. Sans accord du propriétaire, rien n'est joué. Un refus, ou 30 jours sans réponse, clôt la
   proposition ; aucune autre analyse ne démarre tant qu'elle attend.
8. Après l'accord, dès que personne ne travaille sur le poste : un passage du banc avec le changement contre deux
   sans lui, sur les seuls cas mesurés sans jugement humain. Ces deux-là resservent tant que les définitions et la
   version de Claude Code ne changent pas. Le texte essayé est exactement celui qui a été lu : une définition
   modifiée entre-temps annule l'essai. L'accord est gardé tant que rien n'est payé (serveur injoignable, budget
   épuisé, banc absent), redemandé si l'essai coûte plus que le montant affiché, et retiré avec l'autorisation des
   analyses. Un essai interrompu n'est pas repayé. L'écran donne l'issue du dernier essai.
9. Dépôt, avec le studio nommé dans la requête. Le programme écrit la preuve et le rapport du banc, pas le modèle.

Une cause analysée n'est pas reprise avant 30 jours ; 7 jours après une panne qui ne conclut rien.

## Ce que le code garantit

| Risque | Protection |
|---|---|
| Consigne cachée dans un transcript | le modèle qui la lit n'a **aucun outil**, aucun serveur MCP, aucun réglage du poste ; une réponse donnée autrement est refusée. Le texte proposé n'est joué au banc qu'après lecture et accord du propriétaire |
| Texte invisible à la lecture | refusé si le changement ajoute un caractère de contrôle, de format ou dessiné vide ; l'écran marque ceux qui existaient |
| Définition protégée ou `platform` | refusée avant le banc, puis par le serveur |
| Extrait ou règle personnelle recopiés, chemin privé | refusé si 60 caractères ajoutés viennent d'un extrait, ou d'une définition `user` quand la suggestion vise plus large |
| Autre studio | transcript jamais ouvert ; `X-Studio-Id` dans chaque requête |
| Règle qui coûte plus qu'elle ne rapporte | le texte ajouté est compté à chaque appel des 30 derniers jours ; le gain net doit encore valoir 3 fois le coût |
| Écriture dans la bibliothèque | le client ne fait que lire la bibliothèque et déposer |
| Dépense sans fin | 1 USD par question, plafond de chaque cas du banc, budget du compte |

Le serveur refuse en plus tout secret au dépôt.

## Ce qui est déposé

Seulement ce que le banc mesure comme meilleur (`better`) : une économie supérieure à la variation naturelle, ou
un contrôle gagné avec un surcoût et une variation de 5 % au plus. Une solution non concluante ne devient pas une suggestion.

Portée : un texte existant change là où il vit. Un nouveau va dans le projet s'il est seul concerné, sinon
dans la portée personnelle.

## Limites

- **Exécution de code.** Le banc charge le texte dans un agent qui modifie un clone et lance ses contrôles, donc du
  code, avec les droits de la session, sans bac à sable (voir `benchmarks/improvement/README.md`). La protection est
  la lecture du propriétaire : un texte qu'il ne comprend pas est à refuser.
- Les suggestions seront rares : le banc rejoue des tâches générales, et le gain doit y dépasser la variation.
- Les cas à rendus (asset, écran) ne sont pas joués : une image abîmée par le changement ne se verrait pas.
- Un gain au banc ne prouve pas que le changement supprime la cause.
  Le gain attendu reste donc « inconnu » ; seul le coût évitable observé est cité.
- Règles et skills seulement, et un nouveau texte est toujours une règle. Hook, agent, réglage local et PR de dépôt ne sont pas proposés.
- Une définition absente du poste (portée projet) ou différente de sa version de bibliothèque ne peut pas être testée.
- Le coût d'un texte ajouté ne compte que les sessions du studio visé.
- Transcripts Claude Code seulement.
- Un studio sans cas de banc mesuré sans jugement humain n'a pas d'analyse.
