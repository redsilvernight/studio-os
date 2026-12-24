# Animations et sprites

## Mouvements écrits
`godot/hero3d/moves.gd` décrit les poses ; les jambes suivent le contact au sol par cinématique inverse. Écrire **où le pied touche**, pas l'angle du genou : le même mouvement convient à tous les corps.

- La vitesse d'avance vient de l'animation (métadonnée `speed`), le jeu la lit.
- Première et dernière pose d'une boucle identiques.
- Le coup possède un instant de contact nommé, lu par le jeu.
- `mover.gd` enchaîne : changement d'allure au croisement des pieds, attente d'un demi-cycle au plus ; arrêt, coup et mort **tout de suite**.

## Seuils
| Mesure | Limite |
|---|---|
| Glissement d'un point de semelle au sol | 2 cm |
| Semelle enfoncée | 1 cm |
| Genou, sauf vers la mort | 1 300 degrés/s |
| Accélération du corps | 30 m/s² |
| Arrêt en jeu | 0,25 s |

Contrôler à 30, 60, 144 images/s et en cadence irrégulière : un contrôle à 120 fixes a laissé passer des glissements. Vérifier que le contrôle refuse un défaut provoqué, par exemple une vitesse augmentée de 20 %.

Le contrôle suit les semelles seulement : regarder outil dans le sol, vêtement, tête et mains, de face et de dos.

## Nouveau mouvement
1. Une phrase : intention, durée, contact, poids.
2. Poses clés, puis durée entre elles, puis amortis.
3. Contrôle, vidéo ou bande d'images, correction.
4. Enchaînements depuis repos, marche et course.

Capture filmée (FreeMoCap) et texte vers mouvement (Kimodo) : exclus à ce jour, licence ou matériel.

## Sprites en huit directions
```
<godot console> --path <projet> res://hero3d/render_sprites.tscn -- <dossier complet existant>
sprites <dossier> <sortie>
```
Même échelle et même ancrage pour toutes les images, fixés par la caméra. Deux versions : dessinée (cadre de 240 px) et pixel (80 px). À 32 px de haut, visage et outil se lisent mal : retouche à prévoir, skill `asset-2d`. Changer le personnage 3D puis relancer refait toutes les directions.
