/* Réglages du shell Desktop : bascules persistées côté shell (presence-settings.json).
   Mêmes commandes que le menu de la zone de notification. Aucune popup native. */
(function () {
  "use strict";

  // Miroir de NOTIFICATION_KINDS (desktop/src-tauri/src/presence.rs) : le shell
  // refuse les kinds inconnus (unknown_kind), donc cette liste ne peut que
  // masquer des bascules, jamais en inventer.
  var KINDS = [
    { kind: "ai_work_review", label: "Travail IA à relire", desc: "Un agent demande une relecture." },
    { kind: "decision_proposal", label: "Décision à approuver", desc: "Une décision est proposée." },
    { kind: "resource_conflict", label: "Conflit de ressource", desc: "Deux écritures se disputent un fichier." },
    { kind: "build_failure", label: "Build en échec", desc: "Une construction a échoué." },
    { kind: "pr_ready", label: "PR prête", desc: "Une pull request attend une revue." },
    { kind: "roadmap_proposal", label: "Plan à valider", desc: "Un plan ou une révision attend." }
  ];

  function invoke(cmd, args) {
    return window.__TAURI__.core.invoke(cmd, args || {});
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function toggle(label, desc, pressed, onChange, inactive) {
    var row = el("div", "row");
    var g = el("div", "g");
    g.appendChild(el("b", null, label));
    if (desc) g.appendChild(el("span", null, desc));
    var btn = el("button", "btn", pressed ? "Activé" : "Désactivé");
    btn.type = "button";
    btn.setAttribute("aria-pressed", pressed ? "true" : "false");
    btn.setAttribute("aria-label", label);
    btn.dataset.key = label;
    if (inactive) {
      btn.disabled = true;
      row.classList.add("off");
    }
    btn.addEventListener("click", function () {
      btn.disabled = true;
      onChange(!pressed).then(function (settings) {
        render(settings);
      }).catch(function () {
        showError("La modification n’a pas été enregistrée.");
        btn.disabled = false;
      });
    });
    row.appendChild(g);
    row.appendChild(btn);
    return row;
  }

  function showError(detail) {
    var box = document.getElementById("erreur");
    document.getElementById("erreur-detail").textContent = detail ? " " + detail : "";
    box.hidden = false;
  }

  function hideError() {
    document.getElementById("erreur").hidden = true;
  }

  function muted(settings, kind) {
    return (settings.muted_kinds || []).indexOf(kind) !== -1;
  }

  function render(settings) {
    hideError();
    var active = document.activeElement;
    var focusKey = active && active.dataset ? active.dataset.key : null;
    var kinds = document.getElementById("lignes-kinds");
    kinds.textContent = "";
    var master = toggle(
      "Notifications",
      "Prévenir des demandes de validation, fenêtre fermée.",
      !!settings.notifications_enabled,
      function (on) { return invoke("set_notifications_enabled", { enabled: on }); }
    );
    kinds.appendChild(master);
    KINDS.forEach(function (k) {
      kinds.appendChild(toggle(k.label, k.desc, !muted(settings, k.kind), function (on) {
        return invoke("set_notification_kind", { kind: k.kind, enabled: on });
      }, !settings.notifications_enabled));
    });
    document.getElementById("carte-notif").setAttribute("aria-busy", "false");

    var app = document.getElementById("lignes-app");
    app.textContent = "";
    app.appendChild(toggle(
      "Garder Studi’OS actif quand je ferme la fenêtre",
      "Fermer la fenêtre la réduit au lieu de quitter.",
      !!settings.close_to_tray,
      function (on) { return invoke("set_close_to_tray", { enabled: on }); }
    ));
    app.appendChild(toggle(
      "Lancer Studi’OS au démarrage de l’ordinateur",
      "Ouvrir Studi’OS à l’ouverture de session.",
      !!settings.autostart,
      function (on) { return invoke("set_autostart", { enabled: on }); }
    ));
    document.getElementById("carte-app").setAttribute("aria-busy", "false");

    if (focusKey) {
      var again = document.querySelector('button[data-key="' + focusKey.replace(/"/g, '\\"') + '"]');
      if (again) again.focus();
    }
  }

  function load() {
    hideError();
    invoke("get_presence_settings").then(render).catch(function () {
      showError("Vérifiez que l’application est démarrée, puis réessayez.");
    });
  }

  document.getElementById("reessayer").addEventListener("click", load);
  load();
})();
