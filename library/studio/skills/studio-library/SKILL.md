---
kind: skill
stable_key: studio-library
scope: studio
description: "Découvrir, personnaliser et publier les rules, skills, agents, hooks, profils et workflows de la bibliothèque. À charger quand une définition manque, doit être adaptée ou créée."
---

# Studio Library

## Découvrir
- `studio_discover_definitions(kind?, scope?, stable_key?)` : charger la seule définition utile ; `include_versions` pour l'historique.
- `studio_resolve_agent(stable_key)` : agent effectif (rules, skills, profil, compatibilité).

## Personnaliser
Portées : plateforme (fournie, non modifiable), studio, projet, utilisateur. Pour adapter une définition fournie, en créer une de même `kind` et `stable_key` dans une portée plus proche : ne changer que le nécessaire.

## Packs métier (lecture seule)
`studio_preview_work_profile_pack(pack, machine_policy, project_id?)` : vérifie les références d'un profil, de sa base et de ses adaptations, sans rien publier ni activer. Limite : 128 Kio. Demande le profil MCP `admin` (`X-Studio-Tool-Profile: admin` ou `STUDIO_MCP_TOOL_PROFILE=admin`).

## Publier (accord explicite)
Demande le même profil `admin`. Portée studio : elle change le travail de toute l'équipe, prévenir avant d'activer.
1. Montrer le contenu et la différence avec la version active.
2. `studio_publish_definition(action="create")` pour une nouvelle, sinon `"create_version"`.
3. Vérifier les dépendances de la version créée : `studio_preview_dependency_updates(resource_id, version)`.
4. Puis `"activate"` avec `version` et `expected_resource_version`. Retirer : `"deprecate"`.

Une définition ne contient ni secret, ni chemin ou nom propre à une personne ou un poste ; elle déclare ses prérequis (système, harnais, outil). Un hook est du code exécuté sur le poste : script lisible, sans réseau hors Studio OS, activé seulement après consentement local.
