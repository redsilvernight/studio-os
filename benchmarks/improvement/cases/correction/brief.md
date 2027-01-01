# Corriger la perte du choix de machine

À la première connexion d'un appareil (`dashboard/src/onboarding/view.ts`), la personne choisit entre « Créer une
nouvelle machine » et la reprise d'une machine connue. Si une machine porte déjà le nom de l'ordinateur, elle est cochée
d'avance.

Défaut : après « Revérifier », ou après un enregistrement en erreur, l'écran est redessiné et le choix fait par la
personne est remplacé par le choix proposé. Elle peut alors reprendre une machine sans l'avoir voulu.

Résultat attendu :
- le choix déjà fait est gardé après « Revérifier » et après une erreur ;
- l'enregistrement suivant envoie ce choix ;
- sans choix fait, la machine proposée reste cochée d'avance ;
- un test couvre les deux situations.

## Cadre

Essai isolé, hors suivi Studio OS : aucune tâche, aucun commit, aucune PR, aucun serveur distant.
`bench-check`, sans argument, est la seule commande qui exécute du code. Termine seul, sans poser de question.
