# Amélioration continue — référence du 2 au 31 décembre 2026 (P00-baseline)

Référence avant changement de la roadmap « Amélioration continue ». Un seul poste volontaire, Claude Code seulement, 30 jours UTC complets. Aucun texte de conversation, chemin ni identifiant de session ici.

**Verdict : le registre suffit pour comparer le coût des tâches entre elles, pas encore pour connaître le coût total ni sa cause.** Il manque les sous-agents, les sessions hors projet suivi, la qualité et le type des tâches.

Statuts : **M** mesuré, **E** estimé, **I** inconnu.

## Reproduire

```
uv run python -m scripts.improvement_baseline --since 2026-12-02 --until 2027-01-01
```

Lecture seule ; `--offline` évite le registre. Jeton machine lu dans le coffre du système par `studio_client.tokens`. Deux passages consécutifs ont donné une sortie identique (même SHA-256). Les chiffres changeraient si Claude Code purgeait ses anciens transcripts.

Le script filtre sur la date de chaque message. La date des fichiers ne convient pas : une migration l'a changée en masse le 23/12/2026. C'est l'erreur des premiers chiffres cités dans le contexte de la roadmap (286 sessions, 270 000 tokens par appel) : ils couvraient septembre à décembre. Les valeurs ci-dessous les remplacent.

## Couverture du registre de production

| Mesure | Valeur | Statut |
|---|---|---|
| Sessions principales locales | 64 | M |
| Présentes dans le registre | 39 (87,5 % des tokens principaux) | M |
| Absentes | 25, soit 80,85 USD | M / E |
| Présentes sans aucune tâche liée | 13 | M |
| Absentes alors qu'une tâche était déclarée | 0 | M |
| Tokens enregistrés / locaux, sessions présentes | 97,7 % | M |
| Sessions présentes à moins de 5 % d'écart | 31 sur 39 | M |
| Coût enregistré | 641,16 USD, dont 82,13 sans tâche | E |
| Coût local, sous-agents compris | 989,19 USD | E |

Causes des écarts :

1. **Sous-agents jamais lus.** `ClaudeCodeLocalReader` parcourt `*/*.jsonl` ; leurs transcripts sont dans `<session>/subagents/`. 132 sous-agents, 249,42 USD, 25,2 % du coût.
2. **Sessions hors projet suivi.** Aucune des 25 absentes n'avait déclaré de tâche ; leur dossier n'est pas un workspace suivi. Comportement voulu par DEC-0251.
3. **Session dupliquée comptée deux fois.** 15 réponses recopiées sur la période ; un cas enregistre 10 réponses au lieu de 1. Effet faible en décembre.
4. **Rattachement tardif.** Une session n'a que la moitié de ses tokens. Hypothèse non prouvée : ce qui est lu avant que le dossier soit suivi est perdu, car la position de lecture avance quand même.

## Coût

Équivalent API en USD, grille `public-usd-2026-11b`. Ce n'est pas une dépense réelle : le poste utilise un abonnement.

| Mesure | Valeur | Statut |
|---|---|---|
| Sessions principales | 739,77 USD | E |
| — relecture du cache | 435,80 (59 %) | E |
| — écriture du cache | 172,88 (23 %) | E |
| — sortie | 131,04 (18 %) | E |
| Coût médian d'une session principale | 4,26 USD | E |
| Coût médian d'un sous-agent | 1,31 USD | E |
| Part des 10 % de sessions les plus chères | 41,8 % | E |
| Coût par tâche, hors sous-agents (99 tâches) | médiane 4,37 ; p90 12,56 ; max 24,90 | E |
| Tâches au-delà de 2 fois la médiane, tous types confondus | 24 | E |
| Coût de ces tâches au-delà du seuil | 101,42 USD | E |

Limites du prix :

- Toutes les écritures de cache principales sont d'une durée d'une heure (M). La grille n'a qu'un tarif d'écriture : le coût est sous-estimé si le tarif d'une heure est plus élevé. À vérifier en P01-signaux.
- `claude-opus-5-6` et `claude-sonnet-5-6` n'ont pas de ligne propre : la grille leur applique le prix de la famille `claude-opus-5` ou `claude-sonnet-5`.

## Contexte et erreurs

| Mesure | Valeur | Statut |
|---|---|---|
| Contexte par appel principal | moyenne 226 548 ; médiane 216 839 tokens | M |
| Contexte au premier appel de la période | médiane 92 473 tokens | M |
| Appels d'outils / erreurs | 12 295 / 778 (6,3 %) | M |

Cause des erreurs, classée par motif de texte (E) : autre appel du lot sans verdict 185 ; commande en échec 177 ; autre 130 ; **appel modifié par un hook 128** ; introuvable 110 ; permission refusée 22 ; délai dépassé 15 ; paramètres invalides 6 ; fichier non lu 4 ; syntaxe shell 1.

## Métriques inconnues

- Cycles de review, corrections demandées et bugs après livraison par tâche.
- Type et taille des tâches : les 24 dépassements mélangent vraies anomalies et gros travaux.
- Interventions humaines et temps humain.
- Postes de l'associé et laptop ; Codex et OpenCode.

## Enveloppe de départ proposée

**40 USD d'équivalent API par période de 30 jours**, à accepter en P00-contrat.

- Une analyse complète ≈ 1,31 (un sous-agent médian) + 2 × 4,26 (une session médiane rejouée avant et après) = **9,83 USD** (E).
- 4 analyses ≈ 39 USD, soit 4 % du coût mesuré. Le pilote demande trois suggestions examinées ; la quatrième couvre un abandon.
- Règle D4 : une analyse à 9,83 USD doit viser au moins 29,50 USD de gain sur 30 jours. Le surcoût total au-delà du seuil étant de 101,42 USD, **peu de causes isolées seront rentables** : regrouper les sessions par cause et rejouer des cas plus courts que la session médiane sera nécessaire.

## Conséquences pour la suite

- P01-signaux : lire les sous-agents, éviter le double comptage des sessions dupliquées, distinguer la durée du cache.
- P01-types : indispensable avant toute alerte à 2 fois la médiane.
- P02-compte : afficher la part du coût non couverte, jamais la compter comme zéro.
