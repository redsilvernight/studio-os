# Objets

## Partir du banc
Modèle : `blender/props.py` (lire seulement la fonction la plus proche, `build_crate` pour des planches, `build_barrel` pour un volume tourné). Outils partagés : `blender/paint.py`.

Nouveau script du jeu, qui les réutilise :
```python
import sys
from pathlib import Path
import bpy
from mathutils import Vector
sys.path.insert(0, "<banc>/blender")
from paint import IRON, WOOD, Builder, bake, export

def build_stool():
    build = Builder(seed=7)
    build.beam(bas, haut, largeur, epaisseur, avant, coupe, WOOD)   # Vector, mètres, Z vers le haut
    return build.finish("stool")

sources, blend, glb = map(Path, sys.argv[sys.argv.index("--") + 1:])
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.preferences.filepaths.save_version = 0
item = build_stool()
bake(item, sources, 512)
export([item], glb)
bpy.ops.wm.save_as_mainfile(filepath=str(blend.resolve()), compress=True)
```
`sources` = `assets/3d/sources` du banc (bois, fer, toile, cuir peints). Vérifier les signatures dans `paint.py` avant de s'en servir.

## Règles de forme
- Pièces épaisses, arêtes coupées, légère irrégularité tirée d'une graine fixe.
- Un détail de moins de 1 cm est peint, pas modélisé.
- Base à Z = 0 dans Blender, donc Y = 0 dans Godot ; origine au centre de la base.
- Pièces qui se touchent : léger recouvrement, pas de faces confondues.
- Supprimer les faces jamais vues si le plafond approche.

## Matière
FLUX.2 ne fournit qu'une surface nue (« one single board, no gaps, no nails, flat even lighting »), partagée par tous les objets ; la lumière peinte est cuite par `bake`. Nouvelle matière : `flux2-klein-text.json`, 4 graines, puis moyenne ramenée à la couleur de la bible. Bois orange ou fer clair passent le contrôle : les regarder.

## Contrat type
```json
{"mesh": {"type": "3d", "max_triangles": 1500, "size_m": [0.85, 0.85, 0.85], "size_tolerance": 0.05, "max_materials": 1, "max_textures": 1, "max_texture_px": 512, "palette": "../hd/colors.hex"}}
```
`size_m` : largeur, hauteur, profondeur dans Godot. Le chemin de la palette part du dossier de la fiche.

## Version cassée
Une pièce numérotée = un débris : `shatter` dans `props.py`. Exporter sans image, le jeu donne aux débris le matériau de l'objet intact. Dans Godot, reprendre `props3d/breakable_barrel.gd` : débris sans collision entre eux, collision de l'objet retirée à la casse, figés en pause.

## Voir dans Godot
Copier le `.glb` dans le projet, mais garder le `.blend` et les sources hors du projet Godot, ou dans un dossier contenant un fichier vide `.gdignore` : sinon Godot tente de les importer et signale une erreur. Puis `--headless --import`, puis une scène avec lumière directionnelle chaude, ambiance froide et caméra à hauteur du jeu. La capture d'image demande une fenêtre : `--headless` ne rend rien.
