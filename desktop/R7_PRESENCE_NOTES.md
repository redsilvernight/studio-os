# R7-présence — points à trancher (tâche c1f95616)

Contexte : consigne reçue tronquée au point (2) : « (2) Démarrage automatique : désacti… ».
R0 (docs/R0_DOSSIER_DECISIONS.md) absent du worktree ; je m'en tiens au périmètre
relayé par Claude : tray + menu, close-to-tray (message 1re fermeture + option
pour le désactiver), poll review-queue via le client API existant (~60 s, pas de SSE),
réglages persistés côté shell, une bascule par type de notification.

État existant (tentative précédente, conservée) :
- `packages/studio-client/src/studio_client/daemon/presence.py` : ReviewQueueWatcher
  (PollingWatcher) → snapshot atomique `<data>/presence/review-queue.json`
  (schema 1, ≤100 items, titres ≤200 car.), échec de poll = snapshot inchangé.
- `tests/client/test_daemon_presence.py` : 2 tests verts ciblés.
- `desktop/src-tauri/Cargo.toml` : `tray-icon`, `tauri-plugin-notification`
  (déjà dans le lock). Reste à écrire : module shell (tray, lecture snapshot,
  diff + notifications OS, autostart, close-to-tray, fenêtre Réglages shell).

## Q1 — Démarrage automatique (texte tronqué)
Lecture proposée : **désactivé par défaut, opt-in explicite** depuis le menu
tray / la fenêtre Réglages du shell. Implémentation proposée :
`tauri-plugin-autostart` v2 (mécanisme OS standard : clé Run Windows,
LaunchAgents macOS). Valider ?

## Q2 — Types de notification
« Un réglage pour désactiver chaque type » : je mappe 1 bascule par
`ReviewQueueKind` (ai_work_review, decision_proposal, resource_conflict,
build_failure, pr_ready, roadmap_proposal), toutes activées par défaut,
kinds futurs inconnus = notifiés (contrat additif). Libellés FR :
« Travail IA à relire », « Décision à approuver », « Conflit de ressource »,
« Build en échec », « PR prête », « Plan/roadmap à valider ». Valider ?
