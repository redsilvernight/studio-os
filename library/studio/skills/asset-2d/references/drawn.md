# 2D dessinée et recherche de formes

## Avant de générer
Vérifier la carte graphique, sans jamais arrêter le programme d'une autre session :
```
preflight --tool flux2-klein-4b --model <ComfyUI>/models/diffusion_models/flux-2-klein-4b.safetensors --vram-gb 10
```
`preflight` lit `docs/tools-register.csv` du dossier courant : depuis un jeu, ajouter `--register <banc>/docs/tools-register.csv`.
Mémoire insuffisante : le dire, attendre. ComfyUI éteint : demander de le lancer (premier démarrage de plusieurs minutes).

## Générer
```
comfy <banc>/graphs/flux2-klein-text.json out/lamp --seeds 11 12 13 14 --set "prompt=…"
comfy <banc>/graphs/flux2-klein-reference.json out/lamp --seeds 11 12 13 14 --set "prompt=…" --set image1=hero.png --set image2=barrel.png
```
- Images de référence dans le dossier `input` de ComfyUI, sur fond gris uni. Une référence = un asset **validé**, jamais une retouche de retouche : les couleurs se délavent à chaque passage.
- Demande en anglais : sujet, vue, matières, puis fin commune au jeu (« in exactly the same style as image 1 and image 2 »), « single object, centered, plain grey background ».
- « Sans ombre » est ignoré : demander l'objet « floating in the air » détache l'ombre, que le détourage écarte.
- Fond d'une teinte absente du sujet, sinon le détourage le troue.
- 8 graines, une planche avec `sheet` (elle attend 8 à 12 images), 2 ou 3 variantes proposées, un associé choisit.
- Garder demandes et graines retenues dans un fichier du jeu.

## Détourer et contrôler
```
cutout source.png art/props/lamp.png --height 250
check assets/lamp/sheet.md idle_hd art/props/lamp.png
```
Contrat : copier celui d'un objet dans `assets/hd/sheet.md` du banc. Dessin deux fois plus grand que son affichage, jamais agrandi en jeu.
Regarder doigts, outil fondu dans la main, texte parasite, reste de fond.

## Animer
1. Un dessin entier de profil, validé.
2. Zones cachées : demander à FLUX.2 d'effacer tête, bras et jambes pour obtenir un torse complet au même endroit et à la même échelle. Ne pas générer bras et jambes séparément : ils changent d'échelle.
3. Contours des pièces dans `rig.json`, placés sur l'image quadrillée ; `rig <rig.json> <dossier>`.
4. Marionnette Godot : reprendre `godot/hd/hero_hd.gd` et `limb.gd` du banc. Un membre reste d'une pièce et se plie.
5. Capturer chaque animation dans Godot, puis `check` sur la bande : un second morceau signale une articulation ouverte.

Limite éprouvée : une seule vue, de profil ; tissus rigides.
