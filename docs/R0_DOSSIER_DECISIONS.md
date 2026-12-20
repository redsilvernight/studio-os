# R0-decisions — dossier de validation

Étape : `R0-decisions` (tâche `f18692d9`). Bloque presque toute la roadmap Atelier.
Source : `docs/StudiOS_Refonte_Grand_Public_Atelier.pdf`, `docs/AUDIT_GRAND_PUBLIC_FREEMIUM.md`.

## Déjà fait (preuve : `studio_get_decisions`)
DEC-0382 à DEC-0387 sont **accepted** (rôles/opérateur, Stripe, confidentialité, freemium, multi-studios, seuils provisoires).
Reste à cocher le critère 6 sur la base de ce statut. Rappel : DEC-0383 garde 3 points « à confirmer » (Stripe Tax, compte partagé ou dédié, prix mensuel/annuel) ; DEC-0387 est à recalibrer en M-seuils.

## À trancher (aucune décision enregistrée à ce jour)
Chaque point : répondre **accepté**, **amendé** (dire quoi) ou **remplacé**. Je consigne ensuite une décision `studio_add_decision` par point.

| # | Point | Contenu du PDF à valider | Réponse |
|---|---|---|---|
| 1 | Direction artistique « Atelier » | Couleurs, police Figtree (+ JetBrains Mono), IA en Lagon | |
| 2 | Lexique Avant → Après | Tableau du PDF, aucun terme technique en mode Simple | |
| 3 | Thème sombre | Jeu sombre, système par défaut, sélecteur | |
| 4 | Nouvelles adresses | Routes, studio dans l'adresse (oui/non), redirection des anciennes | |
| 5 | Capacités nouvelles | Périmètre (ex. présence native du bureau, R7) | |
| 6 | Articulation avec l'assistant de la roadmap Git | Fusionner, remplacer ou garder séparé | |
| 7 | PDF dans le vault | Note de projet référençant le PDF (je l'écris dès accord) | |

## Non couvert ici
M-couts (montants de facturation OVH à fournir) reste bloqué indépendamment.
