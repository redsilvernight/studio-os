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

## Recommandation (prête à devenir une décision)

**Ne pas intégrer la recherche par le sens maintenant, ni sur le VPS ni sur le
poste. Garder la recherche lexicale.**

- Sur le VPS : aucun des trois modèles ne tient S1. Le seul qui tient S5 avec la
  règle de réglage du protocole (Qwen3-Embedding-0.6B) échoue aussi à S2, S3 et S4.
- La qualité justifie de rouvrir le sujet : Qwen3 en combiné sert 25 attendus sur
  30 dans `holdout`, contre 19 en lexical.
- Sur le poste : faisable en puissance, pas en l'état dans l'architecture (voir
  « Calcul sur le poste »).
- `pgvector` n'est pas nécessaire à la taille d'un studio : ne pas changer l'image
  PostgreSQL pour cela.

À rouvrir si l'une de ces conditions est remplie :

1. un modèle plus léger tient S1 à S4 et S5 : petit modèle multilingue (non testé :
   absent du poste), ou modèle proche de nomic avec un réglage qui accepte plus de
   bruit, à fixer et à mesurer sur un nouveau jeu (voir « Lecture après coup ») ;
2. les vecteurs des demandes peuvent être calculés ailleurs que sur le VPS
   (changement de contrat accepté, repli lexical pour les autres clients) ;
3. S1 est relâché ou le VPS grossit nettement. Avec 4 cœurs de ce poste et un
   seul utilisateur, le p95 de Qwen3 est déjà de 572 ms : un VPS à 4 vCPU ne
   suffirait probablement pas pour Qwen3.

## Résultats — qualité

Servis corrects / servis au total / attendus servis. Interdits servis :
4, 0, 0 en lexical ; inchangés en combiné ; 1, 0, 0 en sens seul.

| Modèle | Variante | τ / δ | s1 (réglage) | couches (réglage) | holdout |
|---|---|---|---|---|---|
| actuel | lexical | — | 36/79, 36/75 | 83/110, 83/85 | 19/25, 19/30 |
| Qwen3 0.6B | sens seul | 0,50 / 0,03 | 44/95, 44/75 | 84/113, 84/85 | 22/31, 22/30 |
| Qwen3 0.6B | **combiné** | 0,55 / 0,03 | 46/95, 46/75 | 85/115, 85/85 | **25/34, 25/30** |
| bge-m3 | sens seul | 0,50 / 0,08 | 37/83, 37/75 | 84/123, 84/85 | 19/24, 19/30 |
| bge-m3 | combiné | 0,65 / 0,03 | = lexical | = lexical | = lexical |
| nomic-embed-text | sens seul | 0,65 / 0,03 | 30/82, 30/75 | 82/119, 82/85 | 17/18, 17/30 |
| nomic-embed-text | combiné | 0,75 / 0,03 | = lexical | = lexical | = lexical |

- Avec la règle de réglage du protocole, S5 est tenu par Qwen3 seul : +6 sur `holdout`, +10 sur s1, +2 sur couches.
- Le sens seul perd des éléments que le lexical trouve : seul le combiné est à
  retenir.
- Le combiné sert aussi plus d'éléments en trop (s1 : 49 contre 43 ; holdout : 9
  contre 6). La précision reste proche (holdout 74 % contre 76 %, s1 48 % contre
  46 %).
- Test des signes sur les trois jeux (Qwen3 combiné) : 16 scénarios gagnés, 0
  perdu, p < 0,001. Deux de ces jeux ont servi au réglage : ce chiffre est
  optimiste.
- `holdout` seul : 5 scénarios gagnés, 0 perdu, p = 0,06 : **non concluant à lui seul**. Le seuil S5 est tenu et le protocole (trois jeux) dit « démontré », mais la preuve indépendante reste faible.
- Pour bge-m3 et nomic, le réglage choisit des seuils qui n'ajoutent rien. Cette
  égalité avec le lexical vient de la règle (corrects moins servis en trop), pas
  d'une incapacité des modèles.
- Le réglage écarte aussi, avant ce solde, toute valeur qui perd un correct sur un
  jeu : précision du code, absente du protocole.

### Lecture après coup (exploratoire, sans valeur de preuve)

La relecture a rejoué le combiné avec d'autres seuils, `holdout` déjà connu. Servis
corrects / servis au total, δ = 0,03 ; interdits inchangés ; « solde » = valeur que
le réglage maximise sur s1 et couches.

| Configuration | s1 | couches | holdout (sur 30) | Solde |
|---|---|---|---|---|
| lexical | 36/79 | 83/110 | 19/25 | 49 |
| Qwen3, τ 0,55 (retenu) | 46/95 | 85/115 | 25/34 | 52 |
| bge-m3, τ 0,55 | 38/84 | 84/118 | 24/31 | 42 |
| nomic, τ 0,65 | 38/104 | 84/131 | 24/31 | 9 |

bge-m3 et nomic trouvent donc aussi des éléments que le lexical manque, au prix de
plus de bruit, surtout nomic. Le refus sur le VPS ne change pas : S1 échoue pour les
trois.

## Résultats — coûts

« 1 » = un processeur logique (passe prudente, celle des seuils), « 2 » = deux
processeurs logiques d'un même cœur.

| Mesure | Seuil | Qwen3 1 / 2 | bge-m3 1 / 2 | nomic 1 / 2 |
|---|---|---|---|---|
| S1 p95 total, 3 000, 5 utilisateurs (ms) | 300 | 4097 / 3767 ✗ | 1975 / 1023 ✗ | 1056 / 556 ✗ |
| dont recherche pgvector p95 (ms) | — | 14 / 12 | 18 / 13 | 13 / 12 |
| S2 pic mémoire (Mio) | 800 | 1079 ✗ | 1461 ✗ | 471 ✓ |
| S3 indexation de 3 000 (min) | 30 | 91 / 81 ✗ | 72 / 41 ✗ | 41 ✗ / 21 ✓ |
| S4 un élément ajouté p95 (s) | 2 | 2,75 / 2,44 ✗ | 2,44 ✗ / 1,35 ✓ | 1,37 / 0,71 ✓ |
| indexation de 20 000 (h) | — | 10,1 / 9,0 | 8,0 / 4,6 | 4,6 / 2,4 |

Les durées d'indexation sont extrapolées d'une minute de mesure, un élément à la
fois (150 à 1 200 caractères).

Corpus de 20 000, passe prudente, 5 utilisateurs : p95 total 5492 ms (Qwen3) et
1084 ms (nomic), dont 69 et 64 ms de recherche.

Comparaison seule, un appelant, un processeur, p95 en ms :

| Éléments / dimension | Python sans extension | NumPy en mémoire | pgvector exact | Table pgvector |
|---|---|---|---|---|
| 3 000 / 1024 | 47 | 0,7 | 10 | 16 Mio |
| 20 000 / 1024 | 399 | 5,6 | 80 | 107 Mio |
| 3 000 / 768 | 40 | 0,7 | 13 | 12 Mio |
| 20 000 / 768 | 296 | 5,1 | 63 | 80 Mio |

Le coût est dans le calcul du vecteur, pas dans la comparaison. À 3 000 éléments,
un calcul direct sans extension suffit. NumPy n'est pas une dépendance du projet
(absent de `uv.lock`).

## Calcul sur le poste (variante auditée après l'échec sur le VPS)

Mesuré avec Qwen3 sur 4 cœurs physiques (`--cpus 0,2,4,6`), GPU désactivé :

| Mesure | Résultat |
|---|---|
| p95 total, 3 000 éléments, 1 utilisateur | 572 ms (p50 211 ms) |
| indexation de 3 000 / 20 000 | 23 min / 2,5 h |
| un élément ajouté, p95 | 0,81 s |
| pic mémoire | 1082 Mio |
| à distribuer | modèle 610 Mio + moteur CPU llama.cpp 43 Mio |

Obstacle principal : le contexte est préparé côté serveur (API et outil MCP
`studio_prepare_context`). Un calcul sur le poste suppose que le client envoie le
vecteur de la demande (changement de contrat), que les vecteurs des éléments
soient calculés sur des postes puis stockés au serveur, et qu'un repli lexical
serve les clients sans poste (agents distants, sessions cloud). L'application
devrait aussi distribuer et mettre à jour le moteur et le modèle.

## Si pgvector était adopté

`postgres:16-alpine` ne contient pas l'extension. Passer à
`pgvector/pgvector:pg16` (Debian, +227 Mo) implique :

- sauvegarde : `pg_dump` écrit `CREATE EXTENSION vector` ;
- restauration : testée, elle échoue sur `postgres:16-alpine` (« extension
  "vector" is not available ») et réussit sur l'image pgvector ;
- données existantes : ne pas réutiliser le volume tel quel. musl et glibc trient
  différemment (index texte à reconstruire) et l'utilisateur passe de l'UID 70 à
  999. Prévoir sauvegarde puis restauration (non testé ici) ;
- mise à jour : suivre l'image, puis `ALTER EXTENSION vector UPDATE` ;
- à aligner : `docker/docker-compose.yml`, `desktop/dev-server/docker-compose.yml`,
  `compose.sandbox.yml`, `scripts/ops-evidence.ps1` et l'image PostgreSQL de la CI.

## Limites

- Modèle exécuté nativement sous Windows, pas dans un conteneur borné ; la base
  et le modèle ne partagent pas le même quota de processeur.
- Processeur Ryzen 5 5500, plus rapide qu'un vCPU de VPS : aucun facteur n'a été
  mesuré sur le VPS. Les latences VPS réelles seraient probablement pires, ce qui
  ne change pas les échecs.
- D'autres processus du poste tournaient pendant les mesures. Une seule exécution
  par configuration. La relecture, poste plus chargé et passes de 25 à 30 s, a trouvé
  des p95 plus élevés (nomic 2503 ms, bge-m3 2278 ms sur 2 processeurs, Qwen3 22,7 s
  sur 16 requêtes) : mêmes verdicts, mais valeurs à lire comme des ordres de grandeur.
- Nombre de requêtes par mesure non relevé et sorties brutes non conservées : les
  chiffres se rejouent, ils ne se retracent pas.
- À 5 utilisateurs, les demandes longues vont toutes au même utilisateur.
- Mémoire des autres services du VPS : estimée, non mesurée.
- Jeux de qualité petits, écrits pour évaluer la recherche actuelle. τ et δ réglés
  sur 2 jeux ; `holdout` ne compte que 30 attendus.
- Textes tronqués à 1 500 caractères. Corpus de coûts synthétique ; voisins mesurés
  sur vecteurs aléatoires, sans index approché.
- Une seule quantification par modèle (Qwen3 Q8, bge-m3 F16). Une version plus
  compacte réduirait la mémoire et sans doute le temps de calcul, surtout pour
  bge-m3 ; l'effet sur la qualité est inconnu.

## Téléchargements qui débloqueraient la suite (non faits)

| Élément | Source officielle | Taille (approximative, non vérifiée) | Débloque |
|---|---|---|---|
| multilingual-e5-small (puis conversion GGUF) | huggingface.co/intfloat/multilingual-e5-small | environ 0,5 Go | un petit modèle multilingue face à S1–S5 |
| image serveur llama.cpp Linux | ghcr.io/ggml-org/llama.cpp:server | quelques centaines de Mo | émulation dans un conteneur borné |

`all-MiniLM-L6-v2` est en cache mais anglais seulement : écarté.

## Rejouer

Base jetable locale (jamais la production), puis, depuis la racine du dépôt :

```bash
docker run -d --name s7-pg --cpus 2 --memory 1g -e POSTGRES_USER=studio \
  -e POSTGRES_PASSWORD=studio -e POSTGRES_DB=studio_os_test \
  -p 127.0.0.1:55437:5432 pgvector/pgvector:pg16
export S7_DATABASE_URL=postgresql+asyncpg://studio:studio@127.0.0.1:55437/studio_os_test
(cd services/api && STUDIO_DATABASE_URL=$S7_DATABASE_URL uv run alembic upgrade head)
run="uv run --all-packages --with psutil python -m scripts.embeddings_bench"
opts="--model qwen3 --llama <llama-server> --gguf <modele.gguf>"
$run quality $opts      # environ 10 à 18 min
$run index $opts --cpus 0
$run load $opts --cpus 0 --corpus 3000
$run search --cpus 0 --corpus 3000 --dim 1024   # --memory numpy avec un Python qui a NumPy
docker rm -f -v s7-pg
```

## Essai de multilingual-e5-small

Dernier essai avant de garder ou d'abandonner l'étape s8 (recherche hybride),
condition 1 de DEC-0535.

### Protocole (écrit avant toute mesure de ce modèle)

- Modèle : `multilingual-e5-small` en ONNX, float32 et int8 (quantification
  dynamique d'onnxruntime). Préfixes `query: ` et `passage: `, moyenne des tokens,
  norme L2, 384 dimensions, 512 tokens au plus. Textes coupés à 1 500 caractères,
  comme en s7.
- Seuils : S1 à S5 ci-dessus, inchangés. Une même variante (float32 ou int8) doit
  les tenir tous pour « ouvre s8 » ; sinon « abandon de s8 ».
- Fusion : celle de s7 (union lexical et sens, rangs réciproques, k = 60).
- τ et δ : réglés sur s1 et couches seulement, pour chaque variante. Grille τ de
  0,74 à 0,92 (pas de 0,02 ; les cosinus d'e5 sont hauts), δ dans 0,01, 0,02,
  0,04, 0,08, 1. Ni interdit ajouté ni correct perdu, puis le plus grand
  `4 × corrects − servis` : un correct vaut jusqu'à 3 servis inutiles. La règle de
  s7 (`2 × corrects − servis`) avait retenu, pour deux modèles, des seuils qui
  n'ajoutent rien (« Lecture après coup »). À égalité : τ le plus haut, puis δ le
  plus petit. Les valeurs obtenues sont figées par un commit avant toute lecture
  des jeux de contrôle.
- Jeu qui décide : `context_control_s8_scenarios.json`, fictif, écrit et commité
  avant tout résultat d'e5, mêmes tailles que `holdout` (10 scénarios, 30
  attendus). S5 s'y applique à la place de `holdout` : au moins +3 attendus servis,
  aucun interdit en plus, et aucun correct perdu sur s1 et couches. `holdout`, déjà
  consulté, est exploratoire.
- Coûts : méthode de s7 (5 utilisateurs, 60 s, 3 000 éléments, 1 puis 2
  processeurs logiques imposés par affinité ; seuils sur 1). Serveur ONNX natif
  sous Windows, PostgreSQL pgvector dans un conteneur `--cpus 2 --memory 1g`.
  Latence répétée 3 fois, charge de fond du poste relevée avant chaque mesure ; S1
  se juge sur la médiane des 3 p95. S2 : pic mémoire du processus serveur.


### Réglage figé (avant toute lecture des jeux de contrôle)

Obtenu sur s1 et couches seulement (`quality --tune-only`) :

| Variante | τ / δ | s1 (corrects/servis) | couches |
|---|---|---|---|
| lexical | — | 36/79 | 83/110 |
| combiné, float32 | 0,88 / 0,01 | 37/81 | 83/111 |
| combiné, int8 | 0,92 / 0,01 | 36/79 | 83/110 |
