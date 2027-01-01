# Écran « Moteurs IA » : alléger la liste vide

Écran : `dashboard/src/views/configuration.ts`, fonction `runtimesPageHtml`.

Résultat attendu :
- aucun moteur enregistré : ni recherche ni filtres (`settings-toolbar`) ; ils restent dès qu'un moteur existe, ou si la
  personne a demandé à voir les moteurs révoqués ;
- en-tête de la page : un bouton principal « Ajouter un moteur », d'identifiant `settings-runtimes-add`, avant
  « Actualiser » ;
- ce bouton ouvre le formulaire d'ajout déjà présent dans la page et y place le focus ;
- un test couvre la liste vide.

Réutilise les composants du design system déjà employés par les écrans voisins.

## Cadre

Essai isolé, hors suivi Studio OS : aucune tâche, aucun commit, aucune PR, aucun serveur distant.
`bench-check`, sans argument, est la seule commande qui exécute du code. Termine seul, sans poser de question.
