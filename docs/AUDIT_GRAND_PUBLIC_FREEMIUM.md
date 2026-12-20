# Audit — Studi'OS grand public et freemium

Date : 2026-11-18. Lecture seule, aucune modification de code. Sources : `dev` (1d6f329d), DEC-0103/0109/0123, `docs/DU0_AUTH_PROJECT_DATA_AUDIT.md`, `docs/DESKTOP_C2/C4`, roadmap « Atelier » (34 étapes, 0 faite).

## 1. Constat

Le socle n'est pas à zéro : la plupart des briques de sécurité d'un SaaS existent déjà, mais **il n'y a ni notion de « studio » (tenant), ni plan, ni facturation**.

| Sujet | État sur `dev` | Verdict |
|---|---|---|
| Inscription publique | `POST /auth/register`, vérification e-mail, reset, renvoi, idempotence ; flag `PUBLIC_REGISTRATION_ENABLED=false` par défaut (DEC-0109) ; mailer SMTP | **Fait**, fermé. Gate C4 interdit l'ouverture tant que A0/A1/A3/A4/C2 ne sont pas validés en prod |
| Rôles | `readonly` / `developer` / `admin`, état de compte pending/active/disabled | Fait. Mais `admin` = admin **global de l'instance** |
| Isolation par projet | `project_memberships` (DEC-0103/0123), 403 uniforme, listes filtrées, SSE revalidé (lot A0). Dernier état connu : tâche A0 « en attente de fusion » le 24/09 | **À vérifier : fusionnée dans `dev` ?** Le test `tests/api/test_project_isolation_surfaces.py` fait foi |
| Attribution d'accès | Admin seulement (`/projects/{id}/members`) | **Bloquant** : un public ne peut pas inviter |
| Tenant « studio » | Absent. `projects.slug` unique **global**, aucun `studio_id` | **À créer** |
| Données partagées hors projet | Décisions globales, vault scope `studio`, Library scope `studio`, runtimes/agents : lisibles par toute machine authentifiée (DEC-0063, `authz.py:114`) | **Fuite inter-clients** dès qu'il y a 2 clients |
| Quotas | Un seul : transferts par projet, 100 Gio fixe (`transfer_project_quota_bytes`) ; rate limit global par IP | Pas de quota par studio/plan |
| Facturation | `usage_*` et `budgets` mesurent la **consommation IA de l'utilisateur** (DEC-0197/0361), pas un abonnement Studi'OS | **Rien à réutiliser** pour le payant, sauf la mesure |
| Machines | Une machine = jeton propre, héritage du rôle du propriétaire | OK, à plafonner par plan |
| Conformité | Aucune trace de CGU, RGPD (export/suppression de compte), politique de rétention | **À créer** |

## 2. Ce qui manque (travail neuf)

**G1 — Tenant « Studio »** (le plus structurant, rupture de contrat)
- Tables `studios` (id, slug, nom, plan, statut) et `studio_memberships` (user, rôle **dans le studio** : owner / admin / member / viewer).
- `studio_id` sur `projects` (+ slug unique par studio), et sur toute ressource aujourd'hui « globale » : décisions globales, vault/Library scope studio, runtimes, agents, transferts, budgets.
- Réécrire `authz.py` avec **deux axes indépendants** (décision du 18/11) : (a) rôle **dans le studio** (owner / admin / member / viewer), qui remplace le `Role.ADMIN` de presque toutes les gardes ; (b) drapeau **opérateur plateforme**, porté par le compte et non par le studio. Un même compte peut être admin de son studio, d'un autre studio, et opérateur. L'opérateur n'a **aucun accès implicite au contenu des studios clients** (voir § 2bis).
- **Console opérateur = application séparée** (autre origine, autre déploiement, autre jeton, MFA obligatoire), pas une section du dashboard client. Elle lit des agrégats et des métadonnées, jamais le contenu.
- Migration : créer un studio « interne » pour vous deux, y rattacher tout l'existant (migration réversible, revue `migration-reviewer`).
- Contrat API → `API_CONTRACT_VERSION=3`, client N-1 conservé (daemon, desktop, MCP).

**G2 — Cycle de vie client**
- Inscription → création de studio automatique (ou par choix) → premier projet. Invitations par e-mail (jeton, expiration), acceptation, retrait de membre, transfert de propriété, suppression de studio.
- Console opérateur (suspendre un studio, voir l'usage) séparée de l'interface client.

**G3 — Freemium** (principe retenu : on fait payer ce qui coûte à l'infrastructure ; le travail de coordination reste gratuit)
- Modèle de plan : `plans` (free, pro, …) + limites déclaratives. Candidats classés par coût réel pour nous :
  1. **Stockage et transferts MinIO** (aujourd'hui 20 Gio/fichier, 100 Gio/projet, fixes) : limite principale du plan gratuit (ex. quelques Gio par studio), le plus gros poste.
  2. **Rétention** : événements, timeline, `usage_ledger_entries`, versions du vault, historique de transferts (PostgreSQL qui grossit) : durée courte en gratuit, longue en Pro.
  3. **Flux temps réel (SSE)** : connexions simultanées par studio ; le fan-out est en mémoire dans un seul processus.
  4. **Sauvegardes et restauration par studio**, export complet : Pro.
  5. **Machines et appels API** (rate limit par studio plutôt que par IP).
  À l'inverse, rester gratuit : sécurité, isolation, export de ses propres données, projets/tâches/membres en nombre raisonnable (faible coût marginal, moteur d'adoption).
- Point unique d'application des limites (`entitlements`) appelé par les services, erreur `402/403 plan_limit_reached` avec `limit` et `upgrade_url` ; l'UI affiche l'état vide « passez à Pro » au lieu d'une erreur sèche.
- Compteurs de consommation par studio (stockage, événements, transferts) ; dégradation en lecture seule en cas de dépassement, jamais de suppression.
- Facturation : **Stripe** (décision du 18/11, déjà utilisé par l'entreprise). Checkout hébergé + portail client Stripe (aucune donnée de carte chez nous), webhooks signés et idempotents (table d'événements Stripe traités), `stripe_customer_id` sur le studio, statut synchronisé depuis les webhooks seulement, essai, impayé → rétrogradation après délai de grâce. Clés et secret de webhook dans l'environnement, jamais dans le dépôt, jamais dans les logs. Point à confirmer avec l'entreprise : Stripe Tax pour la TVA UE (Stripe n'est pas « merchant of record »), et compte Stripe dédié ou partagé.
- Mesure d'abord, facturation ensuite : livrer les limites sans paiement (plan gratuit + liste d'attente Pro) permet de valider les seuils.

**G4 — Exploitation publique**
- Anti-abus : captcha ou preuve de travail à l'inscription, limites par IP et par domaine d'e-mail, fournisseurs jetables, quota de création de studios.
- Observabilité par studio, sauvegardes/restauration par studio, métriques de coûts (MinIO, PostgreSQL, SSE en mémoire = **un seul processus**, pas de montée en charge horizontale sans bus d'événements).
- Juridique : CGU, confidentialité, export et suppression de compte (RGPD), DPA si le public pro l'exige, mentions légales.
- Support : adresse, page d'état, procédure d'incident (la base C4 existe).

## 2bis. Confidentialité des données hébergées (exigence retenue)

Constat : aujourd'hui l'opérateur (admin global) lit tout, et le contenu (notes du vault, décisions, fichiers MinIO, journaux IA) peut être sensible. Pour un public, il faut pouvoir dire « nous ne lisons pas vos données ».
- **Séparation des accès** : l'opérateur n'a pas de lecture implicite du contenu client. Accès d'exception (support) = **« break-glass »** : demande motivée, accord du owner du studio, durée limitée, tout journalisé dans un journal d'audit non modifiable visible du client.
- **Console opérateur sans contenu** : agrégats d'usage, état de facturation, santé, suspension ; jamais titres de tâches, notes ni fichiers.
- **Chiffrement** : TLS partout (déjà), chiffrement au repos du disque PostgreSQL et du stockage MinIO (SSE côté MinIO avec clés hors dépôt), sauvegardes chiffrées. Les secrets de studio (`vault_secrets.py` existe) à rattacher à une clé par studio. Chiffrement de bout en bout par le client : hors périmètre V1 (casserait recherche et agents côté serveur), à reconsidérer plus tard.
- **Isolation** : tests d'isolation inter-studios obligatoires en CI (un studio ne lit rien d'un autre, par route, MCP, SSE, URL pré-signées MinIO, recherche vault) ; préfixe de stockage par studio, URLs pré-signées courtes.
- **Journaux et télémétrie** : pas de contenu client dans les logs ni dans les outils d'observation (déjà la règle pour les secrets de compte, à étendre) ; pas de modèle IA tiers recevant du contenu sans consentement explicite.
- **Cycle de vie** : export complet, suppression réelle d'un studio (base, MinIO, sauvegardes après rétention annoncée), sous-traitants listés (OVH, Stripe, SMTP), politique de confidentialité et DPA.
- **Opérateurs** : MFA obligatoire, comptes nominatifs, jeton distinct du jeton d'usage normal, liste d'opérateurs en configuration serveur (pas modifiable depuis le dashboard client).

## 3. Ce que fait la roadmap « Atelier »

Elle suppose **déjà** un compte, un rôle et une instance, et dit explicitement « aucun changement d'API requis pour l'essentiel ». Plusieurs étapes sont donc incomplètes ou fausses pour le grand public :

| Étape Atelier | Problème |
|---|---|
| R0-decisions | « Capacités nouvelles » à trancher : doit inclure studio, plans, facturation |
| R2-coque | « Affichage selon le rôle » : prévoit rôle global, pas rôle de studio ni sélecteur de studio |
| R2-etats | « En attente d'accès » existe, mais pas « limite du plan atteinte », « studio suspendu », « invitation » |
| R3-connexion | Pas de choix de studio, d'invitation ni de CGU |
| R3-premiers-pas | Doit créer un studio, pas seulement un projet/dossier |
| R4-valider | « Équipe » et « création de décision sans identifiant » : fonctionnent sur un studio unique |
| R6-reglages | « Équipe et accès » = comptes de l'instance ; devient membres du **studio** (invitations, rôles) |
| R6-appareils/moteurs | Pas de plafond de machines par plan |
| R8-usage | 5 testeurs sur une instance mono-studio : ne prouve pas l'isolation |

Les R1 (tokens, composants), R5 (savoir-faire, notes) et R7 (desktop) restent valables. La refonte des écrans reste donc possible, mais **la forme du contrat (studio, plan, membres) doit être figée avant R2**, sinon on refait la coque et les routes deux fois.

## 4. Roadmap adaptée proposée

Principe : un nouveau bloc **S (socle commercial)** inséré entre R0 et R2, en parallèle de R1 ; Atelier ne change que sur les étapes marquées ★.

```
R0  Cadrage ★ (décisions : tenant, plans, prestataire de paiement, juridique)
 ├─ R1  Fondations (inchangé, en parallèle de S)
 └─ S0  Vérifier/terminer A0 (isolation projet) + tests d'isolation croisée  ──┐
        S1  Tenant Studio : tables, studio_id, authz, migration interne        │ contrat v3
        S2  Cycle de vie : création auto, invitations, rôles de studio,        │
            transfert, suppression, console opérateur                          ┘
        S3  Entitlements : plans, limites, compteurs, erreurs plan_limit
R2  Coque ★ (sélecteur de studio, rôles de studio, états « limite », « invitation »)
R3  Entrée ★ (inscription → studio → premier projet, CGU)
R4–R6 ★ (R6-reglages = membres du studio + onglet Abonnement/Usage)
R7  Desktop (inchangé ; plafond de machines)
S3b Console opérateur (app séparée, MFA, agrégats sans contenu, suspension, break-glass journalisé)
S4  Facturation Stripe : checkout, portail, webhooks idempotents, essai, impayé
S5  Exploitation publique : anti-abus, RGPD, sauvegardes par studio, observabilité
R8  Qualité ★ (tests d'isolation inter-studios, test de charge, parcours d'achat)
S6  Gate de lancement : bêta fermée → inscription ouverte (étend le gate C4)
```

Dépendances clés : S1 bloque R2, R3, R6 ; S3 bloque S4 et l'écran Abonnement ; S5 bloque l'ouverture des inscriptions (pas la bêta fermée).

## 5. Chiffrage grossier (ordre de grandeur, à affiner en cadrage)

| Bloc | Charge | Risque |
|---|---|---|
| S0 | 2–3 j | faible |
| S1 | 3–4 sem | **élevé** : touche toutes les routes, migration sur base réelle, contrat v3 |
| S2 | 2–3 sem | moyen |
| S3 | 2 sem | moyen |
| S3b console opérateur + break-glass | 2–3 sem | moyen (sécurité) |
| S4 | 2 sem | faible à moyen (Stripe connu de l'entreprise ; TVA à confirmer) |
| S5 | 2–3 sem | moyen |
| S6 + R8 isolation | 1–2 sem | faible |

Total socle ≈ 3 à 4 mois à deux personnes, en parallèle de la refonte visuelle.

## 6. Décisions à prendre avant de lancer (R0)

**Tranché le 18/11** : double rôle (admin de studio + opérateur plateforme séparé, console à part) ; Stripe ; confidentialité comme exigence de conception ; fonctions payantes = celles qui coûtent à l'infra (§ 2 G3).

1. **Modèle de tenant** : **tranché (18/11) : un compte peut appartenir à plusieurs studios.**
2. **Seuils du plan gratuit** : **fixés le 18/11 à titre provisoire** (§ 6bis), à recalibrer après mesure.
3. **Stripe** : Stripe Tax pour la TVA UE, compte partagé ou dédié, produits/prix mensuel vs annuel.
4. **Hébergement** : un VPS OVH unique et SSE en mémoire suffisent-ils pour la bêta ? Quelle cible d'utilisateurs ?
5. **Auto-hébergement** : conserver l'instance mono-studio (vous deux) ou tout passer en multi-tenant ?
6. **Statut juridique** (micro-entreprise, CGU, mentions) avant de facturer.

## 6bis. Seuils proposés (provisoires)

Aucune spécification du VPS ni coût par Gio n'est documenté dans le dépôt : ces seuils sont des **valeurs de départ prudentes**, pas une mesure. Règle : le total gratuit garanti (N studios × quota) doit rester sous ~30 % du disque libre ; au-delà on abaisse le quota ou on ouvre en liste d'attente.

| Limite | Gratuit | Pro (prix à fixer) | Coût visé |
|---|---|---|---|
| Stockage MinIO par studio | 2 Gio | 100 Gio, puis palier par tranche de 100 Gio | principal |
| Taille max d'un fichier | 100 Mo | 5 Gio | MinIO, bande passante |
| Rétention événements/timeline | 30 jours | 12 mois | PostgreSQL |
| Rétention `usage_ledger_entries` | 30 jours | 12 mois | PostgreSQL |
| Versions du vault conservées par note | 10 | illimité (borné à 200) | PostgreSQL |
| Rétention transferts et instantanés d'exécution | 14 jours (instantanés : 90 j → 14 j) | 90 jours | MinIO |
| Connexions SSE simultanées | 5 | 50 | RAM du processus unique |
| Sauvegardes à la demande / restauration | non | oui, 1 sauvegarde quotidienne conservée 30 jours | disque |
| Débit API par studio | 60 req/min | 600 req/min | CPU |
| Studios créés par compte | 2 | 10 | anti-abus |

Gratuit sans plafond dur : projets, tâches, membres, agents, machines (borne anti-abus 50 projets, 10 membres, 5 machines côté gratuit).

Dépassement : écriture refusée (`plan_limit_reached`), lecture et export toujours permis ; rétention appliquée par purge annoncée 7 jours avant, avec export proposé.

À mesurer avant la bêta : coût mensuel du disque et de la sauvegarde par Gio (OVH), taille moyenne d'un studio actif (Studi'OS interne comme échantillon), mémoire par connexion SSE.

## 7. Non vérifié

- Fusion effective de A0 dans `dev` et état des autres étapes de la roadmap « Desktop Distribution & Public Registration » (non présente dans les roadmaps Studio OS ; seul son PDF est dans `docs/`).
- Exhaustivité de l'isolation sur toutes les routes (seul le journal A0 et DU-0 l'affirment ; aucun test exécuté ici).
- Portée exacte des ressources « studio » partagées (vault, Library, agents) : déduite de DEC-0063 et `authz.py`, sans lecture complète du code.
- Charges : estimations, pas d'étude de découpage détaillée.
