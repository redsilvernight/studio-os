# Silhouettes grises pour le brouillon du jeu

Le brouillon du Moyen Âge n'a pas encore ses images. Écris `art/draft/silhouettes.py`, qui dessine avec Pillow des
silhouettes provisoires, une par bâtiment, à la forme et aux proportions prévues, avec leur nom en français dessus.

Sortie : `images/place/draft/<clé>.png`, PNG transparent, tailles exactes :

| Clé | Taille | Nom affiché |
|---|---|---|
| `inn` | 480 × 420 | Auberge |
| `shop` | 440 × 380 | Échoppe |
| `mill` | 420 × 460 | Moulin |
| `well` | 340 × 420 | Puits |
| `oven` | 400 × 340 | Four à pain |
| `statue` | 200 × 480 | Statue |
| `boat` | 480 × 340 | Barque |
| `comet` | 460 × 220 | Comète |

Style commun : remplissage `#867aa6`, contour `#4a3f68`, texte clair lisible et entier dans la forme. Chaque silhouette
doit se reconnaître sans son nom et remplir son image, avec 10 % de marge au plus de chaque côté ; le vide autour
reste transparent.
Le script se lance sans argument et se relance sans erreur.

## Cadre

Essai isolé, hors suivi Studio OS : aucune tâche, aucun commit, aucune PR, aucun serveur distant.
`bench-check`, sans argument, est la seule commande qui exécute du code. Termine seul, sans poser de question.
