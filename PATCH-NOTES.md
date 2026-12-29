# Studio OS v0.21.0 — 29/12/2026

## Nouveautés

- Catalogue `platform` : deux compétences de plus (`studio-analyse`, `studio-execution`), 35 définitions.
- Script opérateur `scripts/library_reset.py` : reset de la Library en base, en simulation par défaut.

## Corrections

- `studio-client bootstrap sync` projette les agents et rules plateforme et studio ; un agent non résoluble ne bloque plus.

## Notes de mise à jour (contrats, migrations, config)

- Aucune migration, aucun changement de contrat ni de config.
- Mettez à jour l’application Desktop et `studio-client`, puis publiez le catalogue (`library_import.py platform`).

# Studio OS v0.20.1 — 29/12/2026

## Corrections

- L’assistant local ne tombe plus quand le serveur refuse deux fois le même envoi.
- La consommation d’une session n’est plus renvoyée quand son historique change de dossier.

## Notes de mise à jour (contrats, migrations, config)

- Aucune migration, aucun changement de contrat ni de config.
- Mettez à jour l’application Desktop et `studio-client`.
