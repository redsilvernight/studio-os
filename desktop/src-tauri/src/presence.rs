//! R7 native presence: tray, OS notifications, autostart, shell settings.
//!
//! The daemon polls `GET /review-queue` (~60 s, no SSE) and writes a derived
//! snapshot (`<data>/presence/review-queue.json`). DEC-0051 defines
//! notifications as that queue, never a persisted server entity, so this
//! module only watches the file while the window is hidden and raises one OS
//! notification per new review item whose kind is enabled.
//!
//! Everything here is shell-local: settings live in `presence-settings.json`
//! next to `shell-settings.json` (same per-user config directory, same
//! corrupt-file-never-blocks-start policy), never in the renderer storage
//! and never in `dashboard/`. No popup is ever opened by the shell: the only
//! renderer surface is the small shell-owned Réglages window (`settings.html`
//! served from the packaged dist root, styled with the atelier tokens).

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, Runtime, State, WebviewWindow};

/// Subdirectory of the daemon data root holding the review-queue snapshot.
/// Mirrors `studio_client.daemon.presence` (`PRESENCE_DIR`/`SNAPSHOT_FILE`):
/// changing either side breaks the other (see the `snapshot_contract`
/// tests on both sides).
pub const PRESENCE_SUBDIR: &str = "presence";
pub const SNAPSHOT_FILE: &str = "review-queue.json";
/// Snapshot schemas this shell understands. A newer daemon schema is
/// skipped, never misread.
pub const SUPPORTED_SNAPSHOT_SCHEMA: u32 = 1;
pub const SETTINGS_FILE: &str = "presence-settings.json";
/// Shell-side poll of the snapshot file. Same cadence as the daemon poll.
pub const POLL_SECONDS: u64 = 60;
/// Toasts are one-per-item up to this many new items, then a single summary.
pub const MAX_INDIVIDUAL_TOASTS: usize = 3;
pub const MAX_TOAST_BODY_CHARS: usize = 120;
pub const TRAY_ID: &str = "main-tray";

/// One toggle per review-queue kind (additive contract: an unknown kind is
/// notified as long as the master switch is on). Labels are the short French
/// names shown in the tray menu and the Réglages window.
pub const NOTIFICATION_KINDS: &[(&str, &str)] = &[
    ("ai_work_review", "Travail IA à relire"),
    ("decision_proposal", "Décision à approuver"),
    ("resource_conflict", "Conflit de ressource"),
    ("build_failure", "Build en échec"),
    ("pr_ready", "PR prête"),
    ("roadmap_proposal", "Plan à valider"),
];

pub fn known_kind(kind: &str) -> bool {
    NOTIFICATION_KINDS.iter().any(|(k, _)| *k == kind)
}

pub fn kind_label(kind: &str) -> &str {
    NOTIFICATION_KINDS
        .iter()
        .find(|(k, _)| *k == kind)
        .map(|(_, label)| *label)
        .unwrap_or("Validation demandée")
}

/// Shell-persisted presence settings. Defaults: everything on except
/// autostart (explicit opt-in), close-to-tray on with its first-close hint
/// still to show.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct PresenceSettings {
    pub notifications_enabled: bool,
    /// Kinds the user muted. Absent (including future kinds) = enabled.
    pub muted_kinds: Vec<String>,
    pub close_to_tray: bool,
    pub close_hint_shown: bool,
    pub autostart: bool,
}

impl Default for PresenceSettings {
    fn default() -> Self {
        Self {
            notifications_enabled: true,
            muted_kinds: Vec::new(),
            close_to_tray: true,
            close_hint_shown: false,
            autostart: false,
        }
    }
}

impl PresenceSettings {
    /// This kind's own toggle, regardless of the master switch.
    pub fn kind_on(&self, kind: &str) -> bool {
        !self.muted_kinds.iter().any(|k| k == kind)
    }

    /// Whether a new item of this kind raises an OS notification.
    pub fn kind_enabled(&self, kind: &str) -> bool {
        self.notifications_enabled && self.kind_on(kind)
    }

    pub fn set_kind_enabled(&mut self, kind: &str, enabled: bool) {
        if enabled {
            self.muted_kinds.retain(|k| k != kind);
        } else if self.kind_on(kind) {
            self.muted_kinds.push(kind.to_owned());
        }
        self.muted_kinds.sort();
    }
}

fn settings_file(dir: &Path) -> PathBuf {
    dir.join(SETTINGS_FILE)
}

/// A missing, unreadable or corrupt file yields defaults: presence settings
/// never block the start, like `server_origin`.
pub fn load_settings(dir: Option<&Path>) -> PresenceSettings {
    let Some(dir) = dir else {
        return PresenceSettings::default();
    };
    let text = match fs::read_to_string(settings_file(dir)) {
        Ok(text) => text,
        Err(_) => return PresenceSettings::default(),
    };
    serde_json::from_str::<PresenceSettings>(&text).unwrap_or_default()
}

pub fn save_settings(dir: Option<&Path>, settings: &PresenceSettings) -> std::io::Result<()> {
    let Some(dir) = dir else {
        return Err(std::io::Error::other("no config directory"));
    };
    fs::create_dir_all(dir)?;
    let body = serde_json::to_string_pretty(settings).map_err(std::io::Error::other)?;
    let path = settings_file(dir);
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, body.as_bytes())?;
    fs::rename(&tmp, &path)
}

/// Shared mutable presence state: settings (persisted) plus the ids already
/// notified this run (memory only, so a restart re-baselines silently).
pub struct PresenceState {
    config_dir: Option<PathBuf>,
    settings: Mutex<PresenceSettings>,
    seen: Mutex<HashSet<String>>,
}

impl PresenceState {
    pub fn new(config_dir: Option<PathBuf>) -> Self {
        let settings = load_settings(config_dir.as_deref());
        Self {
            config_dir,
            settings: Mutex::new(settings),
            seen: Mutex::new(HashSet::new()),
        }
    }

    pub fn snapshot(&self) -> PresenceSettings {
        self.settings.lock().unwrap().clone()
    }

    /// Mutate the settings, persist them, and hand back the new value.
    pub fn update(&self, mutate: impl FnOnce(&mut PresenceSettings)) -> PresenceSettings {
        let mut guard = self.settings.lock().unwrap();
        mutate(&mut guard);
        let next = guard.clone();
        drop(guard);
        if save_settings(self.config_dir.as_deref(), &next).is_err() {
            eprintln!("presence settings could not be persisted");
        }
        next
    }

    /// Items of `current` never notified this run. Updates the baseline as a
    /// side effect, so the first call seeds silently and later calls notify.
    pub fn fresh_items(&self, current: &[SnapshotItem]) -> Vec<SnapshotItem> {
        new_items(current, &mut self.seen.lock().unwrap())
    }
}

/// One validated item of the review-queue snapshot (only what a toast needs).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotItem {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: String,
}

#[derive(Debug, Deserialize)]
struct SnapshotFile {
    #[serde(default)]
    schema: u32,
    #[serde(default)]
    items: Vec<SnapshotItem>,
}

/// Parse the snapshot text. `None` on invalid JSON or an unsupported schema:
/// the cycle is skipped, the previous baseline kept.
pub fn parse_snapshot(text: &str) -> Option<Vec<SnapshotItem>> {
    let file: SnapshotFile = serde_json::from_str(text).ok()?;
    if file.schema != SUPPORTED_SNAPSHOT_SCHEMA {
        return None;
    }
    Some(file.items)
}

pub fn snapshot_path(data_root: &Path) -> PathBuf {
    data_root.join(PRESENCE_SUBDIR).join(SNAPSHOT_FILE)
}

pub fn read_snapshot(data_root: &Path) -> Option<Vec<SnapshotItem>> {
    fs::read_to_string(snapshot_path(data_root))
        .ok()
        .and_then(|text| parse_snapshot(&text))
}

/// Items of `current` not in `seen` (empty ids are never notified: they
/// cannot be deduplicated). Prunes `seen` to the live ids so an item that
/// leaves and comes back notifies again.
pub fn new_items(current: &[SnapshotItem], seen: &mut HashSet<String>) -> Vec<SnapshotItem> {
    let fresh: Vec<SnapshotItem> = current
        .iter()
        .filter(|item| !item.id.is_empty() && !seen.contains(&item.id))
        .cloned()
        .collect();
    let live: HashSet<String> = current
        .iter()
        .filter(|item| !item.id.is_empty())
        .map(|item| item.id.clone())
        .collect();
    seen.retain(|id| live.contains(id));
    seen.extend(live);
    fresh
}

/// What an OS toast shows. Pure and tested; the Tauri notification call is
/// the only impure step and lives in `lib.rs`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Toast {
    pub title: String,
    pub body: String,
}

fn truncate_chars(text: &str, max: usize) -> String {
    let mut out: String = text.chars().take(max).collect();
    if text.chars().count() > max {
        out.push('…');
    }
    out
}

pub fn toasts_for(settings: &PresenceSettings, fresh: &[SnapshotItem]) -> Vec<Toast> {
    let enabled: Vec<&SnapshotItem> = fresh
        .iter()
        .filter(|item| settings.kind_enabled(&item.kind))
        .collect();
    if enabled.is_empty() {
        return Vec::new();
    }
    if enabled.len() <= MAX_INDIVIDUAL_TOASTS {
        return enabled
            .iter()
            .map(|item| Toast {
                title: kind_label(&item.kind).to_owned(),
                body: {
                    let title = item.title.trim();
                    if title.is_empty() {
                        "Sans titre".to_owned()
                    } else {
                        truncate_chars(title, MAX_TOAST_BODY_CHARS)
                    }
                },
            })
            .collect();
    }
    Vec::from([Toast {
        title: "Nouvelles validations demandées".to_owned(),
        body: format!("{} demandes vous attendent dans À valider.", enabled.len()),
    }])
}

/// Tray menu ids. `kind:{kind}` is one id per review-queue kind.
pub mod menu_id {
    pub const OPEN: &str = "open";
    pub const NOTIFICATIONS: &str = "notifications";
    pub const KINDS_SUBMENU: &str = "kinds";
    pub const AUTOSTART: &str = "autostart";
    pub const CLOSE_TO_TRAY: &str = "close-to-tray";
    pub const SETTINGS: &str = "settings";
    pub const QUIT: &str = "quit";

    pub fn kind(kind: &str) -> String {
        format!("kind:{kind}")
    }

    pub fn kind_of(id: &str) -> Option<&str> {
        id.strip_prefix("kind:")
    }
}

/// Build the whole tray menu from the current settings. Called once at
/// startup and rebuilt after every toggle so checkmarks never drift.
pub fn build_tray_menu<R: Runtime>(
    app: &AppHandle<R>,
    settings: &PresenceSettings,
) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{
        CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder,
    };
    let mut kinds = SubmenuBuilder::with_id(app, menu_id::KINDS_SUBMENU, "Par type");
    for (kind, label) in NOTIFICATION_KINDS {
        kinds = kinds.item(
            &CheckMenuItemBuilder::with_id(menu_id::kind(kind), *label)
                .checked(settings.kind_on(kind))
                .build(app)?,
        );
    }
    MenuBuilder::new(app)
        .item(&MenuItemBuilder::with_id(menu_id::OPEN, "Ouvrir Studi’OS").build(app)?)
        .item(&PredefinedMenuItem::separator(app)?)
        .item(
            &CheckMenuItemBuilder::with_id(menu_id::NOTIFICATIONS, "Notifications")
                .checked(settings.notifications_enabled)
                .build(app)?,
        )
        .item(&kinds.build()?)
        .item(&PredefinedMenuItem::separator(app)?)
        .item(
            &CheckMenuItemBuilder::with_id(menu_id::AUTOSTART, "Lancer au démarrage")
                .checked(settings.autostart)
                .build(app)?,
        )
        .item(
            &CheckMenuItemBuilder::with_id(
                menu_id::CLOSE_TO_TRAY,
                "Réduire dans la zone de notification",
            )
            .checked(settings.close_to_tray)
            .build(app)?,
        )
        .item(&MenuItemBuilder::with_id(menu_id::SETTINGS, "Réglages…").build(app)?)
        .item(&PredefinedMenuItem::separator(app)?)
        .item(&MenuItemBuilder::with_id(menu_id::QUIT, "Quitter").build(app)?)
        .build()
}

#[derive(Debug, Serialize)]
pub struct PresenceError {
    pub code: String,
    pub message: String,
}

fn presence_error(code: &str, message: &str) -> PresenceError {
    PresenceError {
        code: code.into(),
        message: message.into(),
    }
}

fn untrusted() -> PresenceError {
    presence_error("untrusted_caller", "untrusted caller")
}

fn trusted(window: &WebviewWindow, dev: &crate::DevOrigin) -> Result<(), PresenceError> {
    if crate::caller_is_trusted(window, dev) {
        Ok(())
    } else {
        Err(untrusted())
    }
}

/// Refresh the tray checkmarks after a settings change. Best effort: a stale
/// checkmark is cosmetic, settings are already persisted.
pub fn refresh_tray<R: Runtime>(app: &AppHandle<R>, settings: &PresenceSettings) {
    let Ok(menu) = build_tray_menu(app, settings) else {
        return;
    };
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_menu(Some(menu));
    }
}

fn apply_autostart<R: Runtime>(app: &AppHandle<R>, enabled: bool) -> Result<(), PresenceError> {
    use tauri_plugin_autostart::ManagerExt;
    let launcher = app.autolaunch();
    let done = if enabled {
        launcher.enable()
    } else {
        launcher.disable()
    };
    done.map_err(|_| {
        presence_error(
            "autostart_failed",
            "Le démarrage automatique n’a pas pu être modifié.",
        )
    })
}

#[tauri::command]
pub fn get_presence_settings(
    window: WebviewWindow,
    presence: State<'_, PresenceState>,
    dev: State<'_, crate::DevOrigin>,
) -> Result<PresenceSettings, PresenceError> {
    trusted(&window, &dev)?;
    Ok(presence.snapshot())
}

#[tauri::command]
pub fn set_notifications_enabled(
    window: WebviewWindow,
    app: AppHandle,
    enabled: bool,
    presence: State<'_, PresenceState>,
    dev: State<'_, crate::DevOrigin>,
) -> Result<PresenceSettings, PresenceError> {
    trusted(&window, &dev)?;
    let next = presence.update(|s| {
        s.notifications_enabled = enabled;
    });
    refresh_tray(app.app_handle(), &next);
    Ok(next)
}

#[tauri::command]
pub fn set_notification_kind(
    window: WebviewWindow,
    app: AppHandle,
    kind: String,
    enabled: bool,
    presence: State<'_, PresenceState>,
    dev: State<'_, crate::DevOrigin>,
) -> Result<PresenceSettings, PresenceError> {
    trusted(&window, &dev)?;
    if !known_kind(&kind) {
        return Err(presence_error(
            "unknown_kind",
            "Ce type de notification est inconnu.",
        ));
    }
    let next = presence.update(|s| s.set_kind_enabled(&kind, enabled));
    refresh_tray(app.app_handle(), &next);
    Ok(next)
}

#[tauri::command]
pub fn set_close_to_tray(
    window: WebviewWindow,
    app: AppHandle,
    enabled: bool,
    presence: State<'_, PresenceState>,
    dev: State<'_, crate::DevOrigin>,
) -> Result<PresenceSettings, PresenceError> {
    trusted(&window, &dev)?;
    let next = presence.update(|s| {
        s.close_to_tray = enabled;
    });
    refresh_tray(app.app_handle(), &next);
    Ok(next)
}

#[tauri::command]
pub fn set_autostart(
    window: WebviewWindow,
    app: AppHandle,
    enabled: bool,
    presence: State<'_, PresenceState>,
    dev: State<'_, crate::DevOrigin>,
) -> Result<PresenceSettings, PresenceError> {
    trusted(&window, &dev)?;
    apply_autostart(app.app_handle(), enabled)?;
    let next = presence.update(|s| {
        s.autostart = enabled;
    });
    refresh_tray(app.app_handle(), &next);
    Ok(next)
}

fn app_state(app: &AppHandle) -> State<'_, PresenceState> {
    app.state()
}

fn show_window(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Show the main window (tray left-click, notification-safe refocus entry).
pub fn show_main(app: &AppHandle) {
    show_window(app, "main")
}

/// Show the shell-owned Réglages window.
pub fn show_settings(app: &AppHandle) {
    show_window(app, "settings")
}

/// Tray menu dispatch. Runs on the main thread; every toggle persists then
/// rebuilds the checkmarks, so the menu never drifts from the settings.
pub fn handle_menu_event(app: &AppHandle, id: &str) {
    match id {
        menu_id::OPEN => show_main(app),
        menu_id::SETTINGS => show_settings(app),
        menu_id::QUIT => app.exit(0),
        menu_id::NOTIFICATIONS => {
            let next = app_state(app).update(|s| {
                s.notifications_enabled = !s.notifications_enabled;
            });
            refresh_tray(app, &next);
        }
        menu_id::AUTOSTART => {
            let enabled = !app_state(app).snapshot().autostart;
            if apply_autostart(app, enabled).is_ok() {
                let next = app_state(app).update(|s| {
                    s.autostart = enabled;
                });
                refresh_tray(app, &next);
            } else {
                eprintln!("the autostart change was not applied");
            }
        }
        menu_id::CLOSE_TO_TRAY => {
            let next = app_state(app).update(|s| {
                s.close_to_tray = !s.close_to_tray;
            });
            refresh_tray(app, &next);
        }
        other => {
            if let Some(kind) = menu_id::kind_of(other) {
                if known_kind(kind) {
                    let enabled = !app_state(app).snapshot().kind_on(kind);
                    let next = app_state(app).update(|s| s.set_kind_enabled(kind, enabled));
                    refresh_tray(app, &next);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_notify_everything_but_never_autostart() {
        let s = PresenceSettings::default();
        assert!(s.notifications_enabled);
        assert!(s.close_to_tray);
        assert!(!s.close_hint_shown);
        assert!(!s.autostart);
        for (kind, _) in NOTIFICATION_KINDS {
            assert!(s.kind_enabled(kind), "{kind}");
        }
        // Additive contract: a future kind is notified, never dropped.
        assert!(s.kind_enabled("some_future_kind"));
    }

    #[test]
    fn muting_a_kind_is_reversible_and_leaves_the_others_on() {
        let mut s = PresenceSettings::default();
        s.set_kind_enabled("build_failure", false);
        assert!(!s.kind_enabled("build_failure"));
        assert!(s.kind_enabled("ai_work_review"));
        assert!(!s.kind_on("build_failure"));
        s.set_kind_enabled("build_failure", true);
        assert!(s.kind_enabled("build_failure"));
        assert!(s.muted_kinds.is_empty());
        // Unknown kinds are kept verbatim: the shell never invents kinds.
        s.set_kind_enabled("weird", false);
        assert!(!s.kind_enabled("weird"));
    }

    #[test]
    fn the_master_switch_silences_everything_without_losing_mutes() {
        let mut s = PresenceSettings::default();
        s.set_kind_enabled("pr_ready", false);
        s.notifications_enabled = false;
        assert!(!s.kind_enabled("ai_work_review"));
        s.notifications_enabled = true;
        assert!(s.kind_enabled("ai_work_review"));
        assert!(!s.kind_enabled("pr_ready"));
    }

    #[test]
    fn settings_survive_a_round_trip_and_a_corrupt_file_falls_back_to_defaults() {
        let dir = std::env::temp_dir().join(format!(
            "studio-presence-{}-{}",
            std::process::id(),
            "roundtrip"
        ));
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(load_settings(Some(&dir)), PresenceSettings::default());
        let mut s = PresenceSettings::default();
        s.set_kind_enabled("build_failure", false);
        s.autostart = true;
        save_settings(Some(&dir), &s).unwrap();
        assert_eq!(load_settings(Some(&dir)), s);
        fs::write(settings_file(&dir), "not json").unwrap();
        assert_eq!(load_settings(Some(&dir)), PresenceSettings::default());
        save_settings(Some(&dir), &s).unwrap();
        let text = fs::read_to_string(settings_file(&dir)).unwrap();
        let v: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert!(v.get("server_origin").is_none());
        assert!(v.get("refresh_token").is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn each_notification_kind_has_a_distinct_french_label() {
        let mut labels: Vec<&str> = NOTIFICATION_KINDS.iter().map(|(_, l)| *l).collect();
        labels.sort_unstable();
        labels.dedup();
        assert_eq!(labels.len(), NOTIFICATION_KINDS.len());
        assert!(NOTIFICATION_KINDS
            .iter()
            .all(|(_, l)| l.chars().next().is_some_and(|c| c.is_uppercase())));
        assert_eq!(kind_label("nope"), "Validation demandée");
    }

    #[test]
    fn the_snapshot_contract_matches_the_daemon_projection() {
        // Location and schema version shared with
        // `studio_client.daemon.presence` (cross-language contract).
        assert_eq!(
            snapshot_path(Path::new("/data")),
            Path::new("/data").join(PRESENCE_SUBDIR).join(SNAPSHOT_FILE)
        );
        assert_eq!(SUPPORTED_SNAPSHOT_SCHEMA, 1);
        let ok = parse_snapshot(
            r#"{"schema":1,"generated_at":"2026-12-06T10:00:00+00:00","items":[{"kind":"decision_proposal","id":"a","title":"Choisir"}]}"#,
        )
        .unwrap();
        assert_eq!(ok.len(), 1);
        assert_eq!(ok[0].kind, "decision_proposal");
        // A newer daemon schema is skipped, never misread.
        assert!(parse_snapshot(r#"{"schema":99,"items":[]}"#).is_none());
        assert!(parse_snapshot("garbage").is_none());
        assert!(parse_snapshot(r#"{"schema":1}"#).unwrap().is_empty());
    }

    #[test]
    fn only_unseen_live_items_notify_and_gone_items_may_notify_again() {
        let mut seen = HashSet::new();
        let a = SnapshotItem {
            kind: "ai_work_review".into(),
            id: "a".into(),
            title: "Relire".into(),
        };
        let b = SnapshotItem {
            kind: "build_failure".into(),
            id: "b".into(),
            title: "".into(),
        };
        let ghost = SnapshotItem {
            kind: "pr_ready".into(),
            id: "".into(),
            title: "x".into(),
        };
        let fresh = new_items(&[a.clone(), b.clone(), ghost], &mut seen);
        assert_eq!(fresh, vec![a.clone(), b.clone()]);
        assert!(new_items(&[a.clone(), b.clone()], &mut seen).is_empty());
        // "b" resolved then reopened: it notifies again.
        assert!(new_items(std::slice::from_ref(&a), &mut seen).is_empty());
        assert_eq!(
            new_items(&[a.clone(), b.clone()], &mut seen),
            vec![b.clone()]
        );
    }

    #[test]
    fn toasts_are_individual_then_a_summary_and_honour_mutes() {
        let s = PresenceSettings::default();
        let item = |id: &str, kind: &str, title: &str| SnapshotItem {
            kind: kind.into(),
            id: id.into(),
            title: title.into(),
        };
        let one = toasts_for(&s, &[item("a", "decision_proposal", "Choisir le nom")]);
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].title, "Décision à approuver");
        assert_eq!(one[0].body, "Choisir le nom");
        let untitled = toasts_for(&s, &[item("b", "build_failure", "   ")]);
        assert_eq!(untitled[0].body, "Sans titre");

        let long = "é".repeat(MAX_TOAST_BODY_CHARS + 10);
        let clipped = toasts_for(&s, &[item("c", "pr_ready", &long)]);
        assert!(clipped[0].body.ends_with('…'));
        assert_eq!(clipped[0].body.chars().count(), MAX_TOAST_BODY_CHARS + 1);

        let many: Vec<SnapshotItem> = (0..5)
            .map(|i| item(&format!("i{i}"), "ai_work_review", "Relire"))
            .collect();
        let summary = toasts_for(&s, &many);
        assert_eq!(summary.len(), 1);
        assert!(summary[0].body.contains('5'));

        let mut muted = PresenceSettings::default();
        muted.set_kind_enabled("ai_work_review", false);
        muted.notifications_enabled = false;
        assert!(toasts_for(&muted, &many).is_empty());
        muted.notifications_enabled = true;
        assert!(toasts_for(&muted, &many).is_empty());
    }

    #[test]
    fn menu_ids_round_trip_the_kinds() {
        for (kind, _) in NOTIFICATION_KINDS {
            assert_eq!(menu_id::kind_of(&menu_id::kind(kind)), Some(*kind));
        }
        assert_eq!(menu_id::kind_of(menu_id::QUIT), None);
        assert_eq!(NOTIFICATION_KINDS.len(), 6);
    }
}
