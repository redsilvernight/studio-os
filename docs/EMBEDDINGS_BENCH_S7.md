# Banc de charge et décision embeddings — S7

## Protocole et seuils (écrits avant toute mesure)

### Questions

1. Le VPS (2 vCPU, 3,7 Gio, partagés avec PostgreSQL 16, l'API, MCP, MinIO, le
   dashboard et Caddy) tient-il la recherche par le sens pour un public léger ?
2. La recherche par le sens améliore-t-elle la sélection de contexte ?

### Charge « public léger »

- 5 utilisateurs simultanés, chacun envoie une recherche, attend la réponse, fait
  une pause de 1 s, pendant 60 s.
- Une recherche = calcul du vecteur de la demande + recherche des plus proches
  voisins dans le corpus.
- Corpus synthétique : 3 000 éléments (un studio), 20 000 éléments (grand).

### Émulation

- Ce poste (Ryzen 5 5500) est plus rapide qu'un vCPU de VPS. Deux passes : 2
  processeurs logiques d'un même cœur (« 2 vCPU »), puis 1 seul (« prudente »).
  **Les seuils s'appliquent à la passe prudente.**
- Aucune image ni paquet Linux d'exécution de modèle n'est présent et rien n'est
  téléchargé : le modèle tourne sous Windows (`llama-server` CPU, affinité
  imposée), PostgreSQL dans un conteneur borné à `--cpus 2`. Écart au VPS à
  reporter dans les limites.

### Seuils

| Id | Mesure | Seuil |
|---|---|---|
| S1 | p95 ajouté par recherche (vecteur + voisins, 3 000 éléments, 5 utilisateurs) | ≤ 300 ms |
| S2 | pic mémoire du processus d'embeddings | ≤ 800 Mio |
| S3 | indexation complète de 3 000 éléments | ≤ 30 min |
| S4 | indexation d'un élément ajouté (p95) | ≤ 2 s |
| S5 | gain de qualité, combiné contre lexical (voir ci-dessous) | tenu |

- S1 : le contexte seul prend aujourd'hui 122 ms au p95 (`CONTEXT_LATENCY_P16.md`) ;
  300 ms de plus gardent la réponse sous 0,5 s.
- S2 : 3,7 Gio moins environ 0,4 (système), 0,5 (PostgreSQL), 0,5 (API et MCP),
  0,3 (MinIO), 0,1 (dashboard, Caddy) laissent environ 1,9 Gio ; il faut garder
  1 Gio pour le cache disque, les pics et les déploiements. Ces postes sont des
  estimations, non mesurées sur le VPS.
- S5 : sur `holdout`, au moins +3 éléments attendus servis (sur 30, soit +10
  points de rappel) ; sur les deux autres jeux, aucun correct perdu ; aucun
  élément interdit en plus. Le gain n'est dit « démontré » que si le test des
  signes sur les scénarios des trois jeux (corrects servis, gagnés contre
  perdus) donne p < 0,05 ; sinon « non concluant ».
- VPS retenu seulement si S1 à S4 sont tenus par un même modèle qui tient S5.
  Si S1 à S4 échouent : auditer le calcul sur le poste (application desktop).

### Comparaison de qualité

- Trois variantes dans la vraie fonction `prepare_project_context`, sur les jeux
  de `scripts/context_harness_eval.py --bench` : lexical (actuel), sens seul,
  combiné (union des deux sélections, ordre par fusion de rangs réciproques,
  k = 60).
- Seule la partie « recherche » change : références citées, liens à la tâche,
  ancres de fiches, règles par chemin, budgets et plafonds restent.
- Sens : un candidat est retenu si sa similarité cosinus est ≥ τ et à moins de δ
  du meilleur de sa section. τ et δ sont réglés **par modèle et par variante sur
  s1 et couches seulement** (maximiser les corrects servis moins les servis en
  trop, sans interdit ajouté). `holdout` n'est lu qu'une fois ces valeurs fixées.
- Références lexicales à reproduire : s1 36/79 servis corrects, rappel 36/75 ;
  couches 83/110, rappel 83/85 ; holdout 19/25, rappel 19/30.
