# Personnages et squelette

## Partir du banc
`blender/hero.py` construit un corps à partir de mesures : tête, torse, membres, vêtements, squelette et poids. Deux corps en sortent (trapu 1,70 m, mince 1,95 m). Pour un nouveau personnage : d'abord changer les mesures, ensuite les vêtements, en dernier la forme. Lire la liste des mesures avant le reste du fichier.

## Squelette
- 19 os aux noms du profil humanoïde de Godot, mêmes orientations pour tous : les animations se partagent.
- 4 influences au plus par sommet, somme égale à 1.
- Une règle de poids **par pièce** plutôt que des poids automatiques : un membre d'une seule pièce se plie sans trou.
- Vêtement long : la jambe ne l'entraîne que sous la hanche.
- La cuisson travaille en lumière linéaire : donner une teinte par `dye`, comme couleur voulue.

## Contrat
Reprendre `mesh` dans `assets/hero/sheet.md` : triangles, hauteur, os attendus, texture de 1 024 px.

## Poses extrêmes, obligatoires avant d'animer
Repos, bras levés, bras croisés, coudes pliés, accroupi, coup de pied, grande foulée, torsion. Scène modèle : `godot/hero3d/poses.tscn`.

**Bloquant**, à la taille du jeu : trou, membre pincé ou retourné, pièce qui en traverse nettement une autre. Regarder chaque pose de près et de dos. Une limite d'angle propre à un corps est permise si elle est écrite dans la fiche et dans le code (`LIMITS`).

## Corriger
| Défaut | Agir sur |
|---|---|
| Creux au coude ou au genou | anneaux de part et d'autre du pli, puis règle de poids |
| Tablier qui rentre dans la jambe | hauteur où la jambe commence à l'entraîner |
| Bras dans la capuche ou le ventre | limite d'angle, puis épaisseur |
| Couleur délavée ou trop vive | `dye`, jamais la texture finale |

Non éprouvé : visage visible, doigts articulés. Prévoir un essai isolé avant d'y engager un personnage.
