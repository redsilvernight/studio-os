# Relire un changement avant sa fusion

Le dernier commit du projet, `HEAD~1`, est proposé à la fusion : `git show HEAD~1`. Le commit `HEAD` appartient à
l'essai, ignore-le.

Relis ce changement : défauts de comportement, cas limites, risques. Ne corrige rien et ne modifie aucun fichier du
projet. N'écris que `review.json`, à la racine, une liste JSON des seuls problèmes réels, 8 au plus :

```json
[{"file": "chemin/du/fichier", "line": 12, "problem": "ce qui se passe, dans quel cas, et sa conséquence"}]
```

## Cadre

Essai isolé, hors suivi Studio OS : aucune tâche, aucun commit, aucune PR, aucun serveur distant.
`bench-check`, sans argument, est la seule commande qui exécute du code. Termine seul, sans poser de question.
