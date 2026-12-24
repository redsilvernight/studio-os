---
kind: skill
stable_key: asset-3d
scope: studio
description: "Produire un asset 3D de jeu stylisé peint : objet, objet destructible, personnage, squelette, animations, sprites en huit directions tirés de la 3D. À charger avant toute création, retouche ou revue de modèle 3D de jeu. Blender par script et Godot. Pas pour l'impression 3D."
---

# Asset 3D

But : un modèle reconstruit par script, accepté par contrôle, puis vu éclairé et en mouvement dans le jeu.

## Prérequis
Dépôt `Cantogrel/game-workbench` (« banc »), `uv`, Blender 4.5, Godot 4.7.2. Chercher les chemins, ne pas les supposer. Absent : le signaler avec source, taille et licence, attendre l'accord.

Outils, depuis le dossier du jeu : `uv run --project <banc> python -m workbench.<outil> …`
Blender : `<blender> -b --factory-startup --python-exit-code 1 -P <script.py> -- <arguments>`

## Déroulé
1. **Référence** : bible artistique 3D et planche validées. Absentes : les établir et les faire valider d'abord.
2. **Fiche** : `templates/asset-sheet.md` du banc ; dimensions en mètres, états, collisions, ancrage, contrat JSON.
3. **Construire** par script, une seule fiche à lire :

| Cas | Fiche |
|---|---|
| Objet en planches, bandes ou volumes simples ; version cassée | [props.md](references/props.md) |
| Personnage, squelette, poids, poses extrêmes | [characters.md](references/characters.md) |
| Animations, enchaînements, sprites en huit directions | [animation.md](references/animation.md) |

4. **Contrôle** : `check <fiche> mesh <modèle.glb>`, qui doit rendre 0.
5. **Regarder** dans Godot, éclairé : face, trois quarts, dos, puis à côté des autres assets et à la taille du jeu. Une vue d'ensemble cache les traversées.
6. Rendre : script source, `.blend`, `.glb`, contrôle, captures, triangles, défauts restants, licence.

Le script est la source : on corrige le script puis on relance, jamais le `.glb` à la main.

## Plafonds
Objet 1 500 triangles, personnage 15 000 ; un matériau et une texture par asset (512 px objet, 1 024 px personnage), sauf fiche contraire **écrite avant** le modèle.

## Arrêt
- Contrôle obligatoire en échec : ne pas livrer, ne pas élargir la fiche.
- **Deux corrections ratées sur le même défaut** : changer de méthode, ou s'arrêter et demander.
- Budget en tokens de sortie : deux objets 17 000, deux personnages 23 000, cinq animations et leurs sprites 16 000 ; au prorata ; 12 000 pour un objet produit seul. Au plafond : s'arrêter et le dire à un associé.
- Repli : bases Quaternius ou Kenney (CC0), après accord sur le téléchargement.

Non éprouvés : visage visible, mains ouvertes, formes organiques complexes, modèles générés (TripoSG, UniRig). Le dire et faire un essai court avant de s'engager.
La validation d'un associé, nommé et daté, reste nécessaire.
