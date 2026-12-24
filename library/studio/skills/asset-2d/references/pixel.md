# Petit pixel art

## Sprite en grille de texte
Un caractère par pixel : `.` transparent, `0` à `f` = ligne de la palette (`.hex`, 16 couleurs, première ligne = `0`). Le dessin est centré dans un cadre de 48 px, posé sur la ligne 44.

```
.....0000.....
...00....00...
00000000000000
07655054405430
.088888881110.
..0000000000..
```

Avant de dessiner : lire la palette et **un** sprite existant du jeu en grille (`grid read sprite.png sprite.txt`) pour reprendre contour, lumière et matières.

1. Taille et silhouette : reconnaissable en noir uni.
2. Contour fermé de 1 px, compris dans la taille ; un trou voulu est déclaré.
3. Grandes matières, 2 ou 3 tons, lumière du même côté que les autres.
4. Un détail fait au moins 2 px ; aucun pixel isolé, aucun dégradé ni tramage.
5. Toutes les lignes ont la même longueur.

```
grid build assets/bucket/idle.txt art/bucket.png --palette assets/palette.hex
check assets/bucket/sheet.md idle_2d art/bucket.png
```
Regarder ensuite le sprite agrandi 8 fois sans lissage, à côté de deux sprites du jeu ; pas seulement le fichier de 48 px. `sheet` assemble une telle planche, mais seulement pour 8 à 12 variantes ; pour moins, coller les images avec Pillow (`uv run --project <banc> python`, `Image.Resampling.NEAREST`).

Contrat type :
```json
{"idle_2d": {"type": "2d", "frame": [48, 48], "frames": 1, "ground_y": 44, "palette": "../palette.hex", "max_colors": 16, "center_tolerance_px": 2}}
```
Le chemin de la palette part du dossier de la fiche.

## Animation en marionnette
Deux fichiers : pièces (`[tête]` puis sa grille) et animations (`[walk]` puis une ligne par image, pièces du fond vers l'avant, `pièce:x,y`). `!` assombrit un membre du côté opposé ; `@fall` couche ce qui précède. Exemple complet : `assets/hero/parts.txt` et `animations.txt` du banc ; ne lire que l'action voisine de celle demandée.

```
puppet assets/hero/parts.txt assets/hero/animations.txt art/hero
```
- Déplacer au pixel ; aucune rotation libre. Un volume qui tourne ou un tissu qui flotte demande une pièce de plus.
- Repères : repos 4 à 6 images, marche 8, course 8, attaque 5 à 7 avec contact marqué, mort 6 à 8.
- Contrôler chaque bande avec son contrat (`frames` = nombre d'images), puis la voir bouger dans Godot : pieds au même niveau, outil de taille constante.

## Godot
Filtre « Nearest », `hframes` = nombre d'images, échelle entière.
