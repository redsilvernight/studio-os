# Banc d'essai de l'amélioration continue (P03-banc)

Rejoue de vraies tâches passées avec deux versions des définitions (rules, skills, agents) pour comparer coût et
qualité. Contrat : [IMPROVEMENT_CONTRACT.md](../../docs/IMPROVEMENT_CONTRACT.md). Code : `scripts/improvement_bench.py`.

## Cas

| Cas | Tâche d'origine | Jugé par |
|---|---|---|
| `correction` | choix de machine perdu après « Revérifier » (`b2db9014`) | tests |
| `ecran` | écran « Moteurs IA », liste vide (`e36f5b4a`) | tests et humain |
| `api` **(réservé)** | lecture MCP d'une étape de roadmap (`23bbee9f`) | tests |
| `asset` | silhouettes du brouillon de Generations (`1e76564`) | contrôle d'images et humain |
| `review` | relecture du rejeu des 429 (`daccbdfe`), deux défauts corrigés ensuite | défauts retrouvés |

Un cas fige commit, brief (`brief.md`), critères et checks (`case.json`). Il porte son studio et ne sert qu'à lui.
Le cas réservé ne joue qu'au contrôle final (`--final`), jamais pendant la mise au point d'un changement.

## Commandes

Depuis la racine du dépôt ; `<banc>` est `%APPDATA%\StudioOS\improvement-bench` (rien n'en sort) et `<studio>`
l'identifiant du studio. Une fois par poste : `<banc>\repos.json`, par exemple
`{"studio-os": "E:/depots/studio-os", "generations": "E:/depots/generations"}`, et `claude auth login`.

```
uv run python -m scripts.improvement_bench check-cases --studio <studio>
uv run python -m scripts.improvement_bench snapshot actuelle
uv run python -m scripts.improvement_bench run --studio <studio> --version actuelle --passes 2
uv run python -m scripts.improvement_bench compare <run actuel> <run candidat> <dossier>
uv run python -m scripts.improvement_bench judge <dossier> ecran A
```

- `check-cases` n'appelle aucun modèle : chaque cas doit échouer sur sa base et passer avec sa vraie solution.
- Version candidate : copier `<banc>\versions\actuelle`, y appliquer le changement, puis `run --version <nom>`.
- `evaluate` : pour l'[analyste](../../docs/IMPROVEMENT_ANALYST.md). Lit un changement sur l'entrée standard et le joue
  une fois, sur les seuls cas sans rendu à juger, contre deux passages des définitions installées. Ceux d'un run
  existant, même plus large, resservent. `--plan` annonce seulement le coût.
- `judge` : ouvrir `<dossier>\blind\<cas>\A` et `B`, sans lire `key.json`, choisir `A`, `B` ou `equal`, puis relancer
  `compare`.

## Isolation d'un passage

- Clone jetable du seul commit figé : aucun remote, donc aucun push possible, et aucune version future à recopier.
- Claude Code démarre sans serveur MCP, sans réglage, hook ni mémoire du poste ; outils web absents. Ce qui n'est pas
  autorisé est refusé. La seule commande qui exécute du code est `bench-check` (checks publics du cas).
- Code du dépôt et checks : dossier personnel vide, aucun jeton dans l'environnement, proxys vers nulle part.
- Session non enregistrée sur le disque : le relevé d'usage ne la voit pas.
- Les outils et serveurs réellement donnés à l'agent sont relus au démarrage ; un écart arrête le banc.
- L'installation des dépendances se fait avant le passage, avec le réseau.

## Budget

Chaque passage d'un cas est plafonné (`max_usd`) et inscrit au compte d'amélioration avant de démarrer, puis à son
coût mesuré. Sans résultat (délai dépassé, plantage), le plafond reste compté et le coût est inconnu dans le rapport.
Compte épuisé, arrêté ou coût inconnu : le banc s'arrête.

## Verdict

Le rapport sépare coût, checks et jugement humain.

| Verdict | Condition |
|---|---|
| `worse` | un check toujours réussi échoue au moins une fois, l'humain préfère l'actuelle, ou surcoût au-delà de la variation (et de 5 % si la qualité monte) |
| `better` | économie supérieure à la variation ; ou check jamais réussi qui l'est toujours, surcoût et variation de 5 % au plus |
| `inconclusive` | écart inférieur à la variation, check réussi moins souvent qu'avant, variation non mesurée, coût inconnu ou jugement en attente |

Variation naturelle : somme, cas par cas, de l'écart entre passages identiques, rapportée au coût moyen ; la plus
grande des deux versions compte. Deux passages l'estiment mal : un gain faible demande plus de passages.

## Limites

- Hooks et `CLAUDE.md` personnel non comparés : seules rules, skills et agents changent entre deux versions.
- Aucun outil Studio OS pendant un passage : une définition du suivi de tâches ne se juge pas ici.
- Le code lancé par `bench-check` tourne avec les droits de la session : il peut lire le disque par chemin absolu
  (dossier personnel, dépôt source) et ouvrir une connexion directe s'il ignore les proxys. Le banc protège d'une
  erreur de l'agent, pas d'un code malveillant.
- L'humain juge les rendus du premier passage seulement. Préférer la candidate ne suffit pas à la déclarer meilleure :
  cette qualité relève d'une enveloppe à part (D6), pas encore fixée.
- Le cas `review` cherche des mots : en cas de doute, relire `review.json` dans `change.patch`.
- `asset` suppose la police Arial de Windows.
