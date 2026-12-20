# R6 — comparaison fiches / code (écarts restants)

Méthode : extraction automatique des libellés (boutons, liens, titres) de `existants.html` et `nouveaux.html`, recherchés dans `dashboard/src` (hors tests). Comparaison de texte seulement : le rendu visuel et le PDF restent à confirmer par un humain (GATE non cochée).

## Traité dans cette tâche
- Appareils : « Ajouter un appareil » et « Télécharger l'application » (cible `#/reglages/application`, la maquette ne fixe pas de lien).
- Moteurs IA : onglets non dupliqués ; `#/reglages/moteurs/nouveau` ouvre le formulaire.
- Vocabulaire « poste » → « appareil » dans les écrans listés.
- Fichiers : bouton « Reprendre l'envoi ». Limite : `upload_id` de `/upload/refresh-parts` n'est pas persisté côté serveur, la reprise ne survit pas au rechargement (DEC-0457).

## Libellés des fiches absents du code (à arbitrer)
| Libellé fiche | Écran | Remarque |
|---|---|---|
| Aide et lexique, Premiers pas, Pour bien démarrer | Coque / Aujourd'hui | aucune occurrence |
| Créer mon compte, J'ai reçu un lien d'invitation | Inscription | « Créer mon compte » absent ; lien d'invitation présent |
| Retirer un appareil, Retirer un membre | Appareils, Équipe | boutons de retrait non libellés ainsi |
| Choisir un autre fichier | Fichiers (envoi) | absent |
| Aucun fichier pour l'instant | Fichiers (vide) | absent |
| Accorder 2 heures, Journal vide | Journal / break-glass | absents |
| Mettre à jour le moyen de paiement, Tout va bien | Abonnement, Usage | absents |

Les autres libellés de fiche sont des annotations de maquette (états, légendes) sans équivalent attendu dans l'interface.
