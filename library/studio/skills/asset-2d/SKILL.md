---
kind: skill
stable_key: asset-2d
scope: studio
description: "Produire un asset 2D de jeu cohérent : sprite pixel art, 2D dessinée, animation, objet, icône, sprites en huit directions. À charger avant toute création, retouche ou revue d'image de jeu. Outils locaux gratuits du banc d'essai. Pas pour une vidéo ni une image de marque."
---

# Asset 2D

But : un asset du même style que les autres, accepté par contrôle, puis vu en jeu à sa taille réelle.

## Prérequis
Dépôt `Cantogrel/game-workbench` (« banc ») sur le poste, et `uv`. Chercher son chemin, ne pas le supposer. Depuis le dossier du jeu, chaque outil se lance ainsi :

`uv run --project <banc> python -m workbench.<outil> …`

Banc, modèle ou ComfyUI absent : le signaler avec source, taille et licence (`docs/tools-register.csv` du banc), attendre l'accord. Ne pas substituer un autre générateur.

## Déroulé
1. **Référence** : bible artistique et planche validées du jeu. Absentes : les établir d'abord et les faire valider par un associé. Aucune série sans référence.
2. **Fiche** : remplir `templates/asset-sheet.md` du banc, contrat JSON compris. Ouvrir la mesure (`measure start <asset>`) si le jeu tient ses coûts.
3. **Méthode**, selon le tableau ; lire seulement la fiche de la ligne choisie.
4. **Contrôle** : `check <fiche> <contrat> <image>`, qui doit rendre 0. Puis regarder l'image agrandie **et** à côté des assets existants.
5. **En jeu** : import Godot, capture à la taille réelle. Un fichier seul n'est jamais accepté.
6. Rendre : fichiers, commande et résultat du contrôle, capture, défauts restants, licence et part d'IA pour `asset-register.csv`.

## Choisir la méthode
| Cas | Méthode | Fiche |
|---|---|---|
| Sprite ou objet de 32 px au plus | grille de texte `grid` | [pixel.md](references/pixel.md) |
| Animation en pixel art, vue de profil | marionnette `puppet` | [pixel.md](references/pixel.md) |
| 2D dessinée haute définition, animée ou non | FLUX.2 klein, `cutout`, `rig` | [drawn.md](references/drawn.md) |
| Chercher une forme, une pose, un style | FLUX.2 klein, jamais livré tel quel à 32 px | [drawn.md](references/drawn.md) |
| Huit directions ou beaucoup d'actions | personnage 3D converti (`sprites`) | skill `asset-3d` |

Déjà éliminés, ne pas les proposer : SDXL et `pixel-art-xl` ; FLUX.2 pour une suite d'images d'animation ou un sprite final de 32 px ; rotation libre en pixel art.
Tuiles, sprites au-delà de 32 px et vue de dessus ne sont pas éprouvés : le dire, faire un essai court avant une série.

## Arrêt
- Contrôle obligatoire en échec : ne pas livrer. Ne jamais élargir un seuil ou la fiche pour faire passer un fichier.
- **Deux corrections ratées sur le même défaut** : changer de méthode, ou s'arrêter et demander.
- Budget en tokens de sortie, par lot : pixel art 8 000 (6 sprites et 5 animations), 2D dessinée 28 000 (6 dessins et 5 animations) ; au prorata pour un lot plus petit ; 12 000 pour un objet produit seul. Au plafond : s'arrêter et le dire à un associé.
- Repli : dessin dans Pixelorama, ou base Kenney (CC0) recolorée.

Les contrôles ne jugent pas le style. La validation d'un associé, nommé et daté, reste nécessaire.
