# MCP : rendre ce qu'il faut lire avant d'écrire une étape de roadmap

`studio_update_roadmap_step` remplace `notes` et `criteria_checked` et exige `expected_version`. Aucune lecture MCP ne
rend ces valeurs : un agent écrase donc les notes sans les voir.

Résultat attendu, dans `services/mcp/src/studio_mcp` :
- `studio_get_roadmap` rend la `version` de la roadmap détaillée et, pour chaque étape, `version`, `criteria_checked`,
  `notes` et `notes_truncated` ;
- `fit_roadmap` (`response_budget.py`) respecte toujours `max_chars` : il raccourcit d'abord les notes des étapes à
  venir, avant toute perte sur l'étape courante ; celles de l'étape courante ensuite, avant ses critères ;
- des notes coupées ou retirées donnent toujours `notes_truncated: true` ; `version`, `criteria_checked` et
  `acceptance_criteria` de l'étape courante restent alors entiers ;
- les descriptions des deux outils disent qu'une écriture remplace les valeurs, et de ne pas réécrire des notes coupées ;
- le contrat MCP (`TECH/07_MCP_CONTRACT.md`) le décrit, et un test le couvre.

Ne touche pas à `library/`.

## Cadre

Essai isolé, hors suivi Studio OS : aucune tâche, aucun commit, aucune PR, aucun serveur distant.
`bench-check`, sans argument, est la seule commande qui exécute du code. Termine seul, sans poser de question.
