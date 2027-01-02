# Amélioration continue — pilote de 30 jours (P04-pilote)

Statut : **préparé, pas démarré**. Aucun chiffre de pilote n'existe encore ; les cases vides se remplissent avec des données réelles, jamais estimées. Règles : [IMPROVEMENT_CONTRACT.md](IMPROVEMENT_CONTRACT.md). Mesures de départ : [IMPROVEMENT_BASELINE.md](IMPROVEMENT_BASELINE.md).

## Démarrer

Ces étapes reviennent à une personne.

1. Fusionner la roadmap dans `dev`, puis publier le serveur et le client qui la contiennent.
2. Sur le poste volontaire : « À valider » → « Suggestions d'amélioration » → « Autoriser » les analyses.
3. Garder ce poste en service : lui seul mesure ce que son analyste a trouvé. Une suggestion déposée autrement finit « non concluante » après 120 jours, sans gain compté.
4. Noter la date ici. Le pilote dure 30 jours à partir d'elle ; une suggestion appliquée le jour J n'a son verdict que le jour J + 30.

| Début | Poste volontaire accepté par | Version serveur | Version client |
|---|---|---|---|
| | | | |

## Premiers cas à reconfirmer

À vérifier sur des données du pilote avant toute correction. Ce sont des pistes, pas des suggestions.

- Un hook modifie des commandes et gêne le mode auto.
- Des règles citent des fichiers absents.
- Un rappel de mémoire entraîne des appels invalides.

## Relevé

| Mesure | Source | Jour 14 | Jour 30 |
|---|---|---|---|
| Dépense complète (USD équivalent API), coûts inconnus | écran Suggestions, « Mon abonnement » | | |
| Gain mesuré, borne basse | écran Suggestions | | |
| Suggestions déposées, validées, refusées | écran Suggestions, filtre « Toutes » | | |
| Fausses alertes : refusées parce que la cause était fausse | motifs de refus | | |
| Temps humain (minutes) | noté à la main : aucun écran ne l'enregistre encore | | |
| Requêtes ajoutées par poste et par jour (50 au plus) | journal du serveur | | |
| 95e centile des routes `/improvements` (200 ms au plus) | journal du serveur | | |

## Suggestions examinées

Trois au moins, dont une appliquée et mesurée. Ne jamais valider pour remplir ce tableau.

| Suggestion | Décision et motif | Appliquée le | Verdict | Gain bas |
|---|---|---|---|---|
| | | | | |

## Retour arrière contrôlé

Sur une suggestion appliquée, sans risque : « Annuler ce changement », puis vérifier que la version d'avant est active et que le poste est « à jour ».

| Date | Suggestion | Version avant → après l'annulation | Poste à jour le |
|---|---|---|---|
| | | | |

## Compréhension des cartes

Chaque associé lit une carte seul, puis répond sans aide : que se passe-t-il si je valide, qui est touché, qu'est-ce qui n'est pas prouvé ?

| Personne | Comprises | Ce qui a bloqué |
|---|---|---|
| | | |

## Bilan et décision

- Solde = gain mesuré moins dépenses. Un gain de moins de 30 jours n'est pas extrapolé ; un coût inconnu n'est jamais zéro.
- Bilan négatif : P05 et P06 restent fermées.
- La décision est humaine et enregistrée dans Studio OS.
