//! Studi'OS Desktop shell.
//!
//! A thin Tauri 2 host for the shared Dashboard build. The only privileged
//! surface is the closed list of typed app commands in `command_names`: the
//! P2 identity/bridge pair and the P3 shell commands (runtime server origin,
//! restart, semantic native pickers) and the persistent-session secret store
//! (DEC-0142). There is no shell, filesystem, process
//! or HTTP-proxy primitive, and no plugin that provides one.

mod allowlist;
mod bridge;
#[cfg_attr(not(test), allow(dead_code))] // consumed by build.rs and the tests
mod command_names;
mod diagnostics;
mod info;
mod local_server;
mod navigation;
mod picker;
mod presence;
mod server_origin;
mod session_vault;
mod shell_commands;
mod sidecar;
mod updater;
mod webview_args;

use navigation::Decision;
use serde_json::{Map, Value};
use sidecar::{ExchangeError, Sidecar};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, RunEvent, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use url::Url;

/// The Vite dev server origin; `None` in a release build.
struct DevOrigin(Option<Url>);

fn caller_is_trusted(window: &WebviewWindow, dev: &DevOrigin) -> bool {
    // Both app-controlled windows are trusted: the Dashboard ("main") and
    // the shell-owned Réglages page ("settings"). Same origin, same policy.
    (window.label() == "main" || window.label() == "settings")
        && window
            .url()
            .map(|u| navigation::decide(&u, dev.0.as_ref()) == Decision::Allow)
            .unwrap_or(false)
}

fn open_externally(url: &Url) {
    if let Some(target) = navigation::external_target(url) {
        let _ = webbrowser::open(target);
    }
}

#[tauri::command]
fn desktop_info(
    window: WebviewWindow,
    sidecar: State<'_, Sidecar>,
    dev: State<'_, DevOrigin>,
) -> Result<info::DesktopInfo, String> {
    if !caller_is_trusted(&window, &dev) {
        return Err("untrusted caller".into());
    }
    Ok(info::desktop_info(sidecar.state()))
}

#[tauri::command]
async fn bridge_request(
    window: WebviewWindow,
    request: Value,
    sidecar: State<'_, Sidecar>,
    dev: State<'_, DevOrigin>,
) -> Result<Value, String> {
    if !caller_is_trusted(&window, &dev) {
        return Err("untrusted caller".into());
    }
    let sidecar = sidecar.inner().clone();
    tauri::async_runtime::spawn_blocking(move || handle_request(&sidecar, request))
        .await
        .map_err(|_| "bridge task failed".to_string())
}

fn handle_request(sidecar: &Sidecar, request: Value) -> Value {
    let valid = match bridge::validate_request(&request) {
        Ok(v) => v,
        Err(rejection) => return bridge::reject(&request, &rejection),
    };
    let err = |code: &str, message: &str, retryable: bool, details: Map<String, Value>| {
        bridge::error_message(
            Some(&valid.message_id),
            Some(&valid.correlation_id),
            code,
            message,
            retryable,
            details,
        )
    };
    if !allowlist::is_served_by_daemon(&valid.command) {
        let mut details = Map::new();
        details.insert("command".into(), Value::String(valid.command.clone()));
        return err(
            "not_supported",
            "This command is part of the protocol but not served by the daemon.",
            false,
            details,
        );
    }
    let line = match serde_json::to_string(&request) {
        Ok(l) if !l.contains('\n') => l,
        _ => {
            return err(
                "invalid_request",
                "The request could not be serialised.",
                false,
                Map::new(),
            )
        }
    };
    match sidecar.exchange(&line) {
        Ok(answer) => match serde_json::from_str::<Value>(&answer) {
            Ok(parsed) => match bridge::check_peer_answer(&valid, &parsed) {
                Ok(()) => parsed,
                Err(why) => err("internal_error", why, false, Map::new()),
            },
            Err(_) => err(
                "internal_error",
                "The local peer answered with invalid JSON.",
                false,
                Map::new(),
            ),
        },
        Err(ExchangeError::Unavailable) => err(
            "daemon_unavailable",
            "The local daemon is not available.",
            true,
            Map::new(),
        ),
        Err(ExchangeError::Crashed { code }) => {
            let mut details = Map::new();
            if let Some(code) = code {
                details.insert("exit_code".into(), Value::from(code));
            }
            err(
                "daemon_crashed",
                "The local daemon stopped unexpectedly.",
                true,
                details,
            )
        }
        Err(ExchangeError::Timeout) => err(
            "timeout",
            "The local daemon did not answer in time.",
            true,
            Map::new(),
        ),
        Err(ExchangeError::Io) => err(
            "internal_error",
            "The local daemon channel failed.",
            true,
            Map::new(),
        ),
    }
}

fn apply_server_origin_to_csp(config: &mut tauri::Config, origin: &str) {
    let security = &mut config.app.security;
    if let Some(tauri::utils::config::Csp::Policy(policy)) = &security.csp {
        security.csp = Some(tauri::utils::config::Csp::Policy(
            server_origin::csp_with_connect_origin(policy, origin),
        ));
    }
}

/// Mark the current review-queue items as seen without notifying: a restart
/// never re-toasts the backlog, only later arrivals do.
fn seed_presence(app: &AppHandle) {
    let Some(data) = diagnostics::daemon_data_dir() else {
        return;
    };
    let Some(current) = presence::read_snapshot(&data) else {
        return;
    };
    let state: State<presence::PresenceState> = app.state();
    state.fresh_items(&current);
}

/// One snapshot cycle: toast every new item whose kind is enabled.
fn poll_presence_once(app: &AppHandle) {
    use tauri_plugin_notification::NotificationExt;
    let Some(data) = diagnostics::daemon_data_dir() else {
        return;
    };
    let Some(current) = presence::read_snapshot(&data) else {
        return;
    };
    let state: State<presence::PresenceState> = app.state();
    let fresh = state.fresh_items(&current);
    if fresh.is_empty() {
        return;
    }
    for toast in presence::toasts_for(&state.snapshot(), &fresh) {
        let _ = app
            .notification()
            .builder()
            .title(toast.title)
            .body(toast.body)
            .show();
    }
}

/// Snapshot watcher on its own thread: the OS notifications must fire while
/// the window (and its renderer) is hidden, so this never runs in the webview.
fn spawn_presence_poller(app: AppHandle) {
    std::thread::Builder::new()
        .name("presence-poller".into())
        .spawn(move || {
            seed_presence(&app);
            loop {
                std::thread::sleep(std::time::Duration::from_secs(presence::POLL_SECONDS));
                poll_presence_once(&app);
            }
        })
        .expect("presence poller thread");
}

pub fn run() {
    let mut context = tauri::generate_context!();
    // Official release channels have a fixed origin compiled into the build.
    // Persisted overrides from older versions are ignored so Dev cannot escape
    // loopback and Prod cannot silently point away from its deployment.
    let store = server_origin::SettingsStore::for_identifier(&context.config().identifier);
    let effective_origin = server_origin::effective_origin(
        None,
        option_env!("STUDIO_DESKTOP_API_URL"),
        option_env!("STUDIO_DESKTOP_ALLOW_INSECURE_ORIGIN"),
    );
    let channel_origin = effective_origin.clone().map(|origin| origin.into_parts().0);
    if let Some(origin) = &channel_origin {
        apply_server_origin_to_csp(context.config_mut(), origin);
    }
    let sidecar = Sidecar::with_origin(effective_origin);
    let exit_sidecar = sidecar.clone();
    let shell_state = shell_commands::ShellState::fixed(store.clone(), channel_origin);
    // R7 presence: same per-user config directory as `shell-settings.json`.
    let presence_state = presence::PresenceState::new(store.as_ref().map(|s| s.dir().to_path_buf()));

    // The updater is compiled in but only active when this build carries an
    // updater configuration (public key + endpoint); otherwise it is absent.
    let updates_configured = context.config().plugins.0.contains_key("updater");
    let mut builder = tauri::Builder::default()
        // First: a second launch shows the running window and exits here, before
        // the setup hook (local server, windows, tray, sidecar) ever runs.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            presence::show_main(app)
        }))
        // R7: OS notifications (Rust side only: the renderer gets no plugin).
        .plugin(tauri_plugin_notification::init())
        // R7: opt-in launch at login (Rust side only).
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        // R7: close-to-tray instead of quitting, when enabled.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // La fenêtre Réglages se masque au lieu d'être détruite : « Réglages… » doit rester rouvrable.
                if window.label() == "settings" {
                    api.prevent_close();
                    let _ = window.hide();
                }
                if window.label() == "main" {
                    let state: State<presence::PresenceState> = window.state();
                    let settings = state.snapshot();
                    if settings.close_to_tray {
                        api.prevent_close();
                        let _ = window.hide();
                        if !settings.close_hint_shown {
                            state.update(|s| s.close_hint_shown = true);
                            use tauri_plugin_notification::NotificationExt;
                            let _ = window
                                .app_handle()
                                .notification()
                                .builder()
                                .title("Studi’OS reste actif")
                                .body("La fenêtre est réduite dans la zone de notification. Quittez depuis l’icône, ou désactivez ce comportement dans Réglages.")
                                .show();
                        }
                    } else {
                        // La fenêtre Réglages reste masquée mais vivante : sans cette sortie
                        // explicite, fermer la fenêtre principale ne quitterait plus l'application.
                        window.app_handle().exit(0);
                    }
                }
            }
        });
    if updates_configured {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    let app = builder
        .manage(sidecar)
        .manage(shell_state)
        .manage(presence_state)
        .manage(updater::UpdateState::new(updates_configured))
        .invoke_handler(tauri::generate_handler![
            desktop_info,
            bridge_request,
            shell_commands::get_server_origin,
            shell_commands::set_server_origin,
            shell_commands::restart_desktop,
            shell_commands::choose_folder,
            shell_commands::choose_file,
            shell_commands::get_diagnostics,
            shell_commands::export_diagnostics,
            shell_commands::open_data_folder,
            shell_commands::check_for_update,
            shell_commands::install_update,
            shell_commands::load_session,
            shell_commands::store_session,
            shell_commands::clear_session,
            presence::get_presence_settings,
            presence::set_notifications_enabled,
            presence::set_notification_kind,
            presence::set_close_to_tray,
            presence::set_autostart
        ])
        .setup(|app| {
            if info::dev_channel() {
                match app.path().resource_dir() {
                    Ok(resource_dir) => local_server::start(resource_dir),
                    Err(error) => eprintln!("local Dev server resources unavailable: {error}"),
                }
            }
            let dev_origin = if tauri::is_dev() {
                app.config().build.dev_url.clone()
            } else {
                None
            };
            app.manage(DevOrigin(dev_origin.clone()));

            let nav_dev = dev_origin.clone();
            let popup_dev = dev_origin.clone();
            let mut window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title(info::product())
                    .inner_size(1280.0, 800.0)
                    .min_inner_size(900.0, 600.0)
                    .on_navigation(move |url| match navigation::decide(url, nav_dev.as_ref()) {
                        Decision::Allow => true,
                        Decision::OpenExternally => {
                            open_externally(url);
                            false
                        }
                        Decision::Deny => false,
                    })
                    .on_new_window(move |url, _features| {
                        // Popups never get a WebView of their own: same policy,
                        // and an internal target is still refused as a new window.
                        if navigation::decide(&url, popup_dev.as_ref()) == Decision::OpenExternally
                        {
                            open_externally(&url);
                        }
                        NewWindowResponse::Deny
                    });
            let requested = std::env::var(webview_args::ENV).ok();
            let persisted = webview_args::persisted_value();
            let browser_args =
                webview_args::browser_args(requested.as_deref(), persisted.as_deref());
            if let Some(args) = browser_args.as_deref() {
                window = window.additional_browser_args(args);
            }
            window.build()?;

            // R7: shell-owned Réglages page (same origin, same navigation
            // policy as the main window; hidden until opened from the tray).
            let settings_nav_dev = dev_origin.clone();
            let settings_popup_dev = dev_origin;
            // Mêmes arguments WebView2 que la fenêtre principale : deux environnements
            // différents dans un même processus font échouer la création du webview.
            let mut settings_window =
                WebviewWindowBuilder::new(app, "settings", WebviewUrl::App("settings.html".into()));
            if let Some(args) = browser_args.as_deref() {
                settings_window = settings_window.additional_browser_args(args);
            }
            settings_window
                .title("Réglages — Studi’OS")
                .inner_size(560.0, 640.0)
                .min_inner_size(480.0, 560.0)
                .visible(false)
                .on_navigation(move |url| {
                    match navigation::decide(url, settings_nav_dev.as_ref()) {
                        Decision::Allow => true,
                        Decision::OpenExternally => {
                            open_externally(url);
                            false
                        }
                        Decision::Deny => false,
                    }
                })
                .on_new_window(move |url, _features| {
                    if navigation::decide(&url, settings_popup_dev.as_ref())
                        == Decision::OpenExternally
                    {
                        open_externally(&url);
                    }
                    NewWindowResponse::Deny
                })
                .build()?;

            // R7: tray with menu, rebuilt from the settings after each toggle.
            let presence_settings = app
                .state::<presence::PresenceState>()
                .snapshot();
            let tray_menu = presence::build_tray_menu(app.handle(), &presence_settings)?;
            let tray_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))
                .expect("bundled tray icon");
            tauri::tray::TrayIconBuilder::with_id(presence::TRAY_ID)
                .icon(tray_icon)
                .tooltip("Studi’OS")
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| presence::handle_menu_event(app, event.id().as_ref()))
                .on_tray_icon_event(|tray, event| {
                    if let tauri::tray::TrayIconEvent::Click {
                        button: tauri::tray::MouseButton::Left,
                        button_state: tauri::tray::MouseButtonState::Up,
                        ..
                    } = event
                    {
                        presence::show_main(tray.app_handle());
                    }
                })
                .build(app)?;

            // R7: honour a persisted autostart opt-in at startup (best effort:
            // an external change never blocks the shell).
            if presence_settings.autostart {
                use tauri_plugin_autostart::ManagerExt;
                if let Err(error) = app.handle().autolaunch().enable() {
                    eprintln!("autostart could not be ensured: {error}");
                }
            }

            spawn_presence_poller(app.handle().clone());
            Ok(())
        })
        .build(context)
        .expect("error while building Studi'OS Desktop");

    app.run(move |_handle, event| {
        if let RunEvent::Exit = event {
            exit_sidecar.shutdown();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn read(rel: &str) -> String {
        fs::read_to_string(format!("{}/{rel}", env!("CARGO_MANIFEST_DIR"))).unwrap()
    }

    #[test]
    fn registered_commands_are_exactly_the_typed_ones() {
        assert_eq!(
            command_names::APP_COMMANDS,
            &[
                "desktop_info",
                "bridge_request",
                "get_server_origin",
                "set_server_origin",
                "restart_desktop",
                "choose_folder",
                "choose_file",
                "get_diagnostics",
                "export_diagnostics",
                "open_data_folder",
                "check_for_update",
                "install_update",
                "load_session",
                "store_session",
                "clear_session",
                "get_presence_settings",
                "set_notifications_enabled",
                "set_notification_kind",
                "set_close_to_tray",
                "set_autostart",
            ]
        );
    }

    #[test]
    fn no_command_name_is_a_generic_dangerous_primitive() {
        let banned = [
            "execute_shell",
            "spawn_process",
            "read_file",
            "write_file",
            "proxy_http",
            "execute",
            "run_command",
            "shell",
            "spawn",
            "exec",
            "fs",
            "http",
            "proxy",
            "eval",
        ];
        for name in command_names::APP_COMMANDS {
            let lower = name.to_lowercase();
            assert!(
                !banned
                    .iter()
                    .any(|b| lower.split('_').any(|part| part == *b) || lower == *b),
                "{name} looks like a generic primitive"
            );
        }
    }

    #[test]
    fn capability_grants_exactly_the_app_commands_and_no_plugin() {
        let cap: Value = serde_json::from_str(&read("capabilities/main-window.json")).unwrap();
        let mut granted: Vec<String> = cap["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| {
                p.as_str()
                    .expect("plain permission strings only")
                    .to_owned()
            })
            .collect();
        granted.sort();
        let mut expected: Vec<String> = command_names::APP_COMMANDS
            .iter()
            .map(|c| format!("allow-{}", c.replace('_', "-")))
            .collect();
        expected.sort();
        assert_eq!(granted, expected);
        assert!(
            granted
                .iter()
                .all(|p| p.starts_with("allow-") && !p.contains(':')),
            "no plugin permission (updater:*, dialog:*, fs:*) may be granted to the renderer"
        );
        assert_eq!(cap["windows"], serde_json::json!(["main", "settings"]));
        assert!(
            cap.get("remote").is_none(),
            "no remote URL may hold a capability"
        );
    }

    #[test]
    fn only_one_capability_file_exists() {
        let files: Vec<_> = fs::read_dir(format!("{}/capabilities", env!("CARGO_MANIFEST_DIR")))
            .unwrap()
            .flatten()
            .collect();
        assert_eq!(files.len(), 1);
    }

    #[test]
    fn config_has_no_dangerous_surface() {
        let conf: Value = serde_json::from_str(&read("tauri.conf.json")).unwrap();
        // No preconfigured window: both windows are built in code with the
        // navigation policy attached.
        assert_eq!(conf["app"]["windows"], serde_json::json!([]));
        assert!(conf["plugins"].is_null() || conf["plugins"].as_object().unwrap().is_empty());
        assert!(conf["app"]["security"]["dangerousDisableAssetCspModification"].is_null());
        assert!(conf["app"]["security"]["dangerousRemoteDomainIpcAccess"].is_null());
        let csp = conf["app"]["security"]["csp"].as_str().unwrap();
        assert!(csp.contains("default-src 'self'"));
        assert!(!csp.contains("unsafe-eval"));
        assert!(!csp.contains(" *"));
        let cargo = read("Cargo.toml");
        for banned in [
            "tauri-plugin-shell",
            "tauri-plugin-fs",
            "tauri-plugin-http",
            "tauri-plugin-opener",
        ] {
            assert!(!cargo.contains(banned), "{banned} must not be a dependency");
        }
    }

    #[test]
    fn valid_but_unserved_commands_answer_not_supported() {
        let sc = Sidecar::default();
        let mut req: Value = serde_json::from_str(
            &fs::read_to_string(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../contracts/local/fixtures/valid/bridge.request.handshake.json"
            ))
            .unwrap(),
        )
        .unwrap();
        let mut req = req["data"].take();
        // Publication stays owned by its later lane: allowlisted, never served.
        req["command"] = Value::String("publication.preview".into());
        let out = handle_request(&sc, req);
        assert_eq!(out["kind"], "error");
        assert_eq!(out["error"]["code"], "not_supported");
        // It never reached the sidecar.
        assert_eq!(sc.state(), sidecar::SidecarState::NotStarted);
    }

    #[test]
    fn workspace_commands_are_routed_to_the_daemon() {
        let sc = Sidecar::default();
        let mut req: Value = serde_json::from_str(
            &fs::read_to_string(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../contracts/local/fixtures/valid/bridge.request.handshake.json"
            ))
            .unwrap(),
        )
        .unwrap();
        let mut req = req["data"].take();
        // Served since P11: the shell forwards to the sidecar instead of
        // answering not_supported. With no sidecar binary next to the test
        // runner the supervisor reports daemon_unavailable, never a refusal.
        for command in [
            "workspace.validate",
            "workspace.get_config",
            "workspace.confirm_roots",
            "workspace.git_status",
            "workspace.save_config",
            "workspace.detach",
        ] {
            req["command"] = Value::String(command.into());
            let out = handle_request(&sc, req.clone());
            assert_eq!(out["kind"], "error", "{command}");
            assert_eq!(out["error"]["code"], "daemon_unavailable", "{command}");
        }
    }

    #[test]
    fn non_allowlisted_command_is_refused_before_any_side_effect() {
        let sc = Sidecar::default();
        let out = handle_request(
            &sc,
            serde_json::json!({"kind":"request","protocol":"studio.local/v1","message_id":"m1",
                "correlation_id":"c1","sent_at":"2026-01-15T12:00:00Z","command":"execute_shell",
                "payload":{"cmd":"calc"}}),
        );
        assert_eq!(out["error"]["code"], "unknown_command");
        assert_eq!(sc.state(), sidecar::SidecarState::NotStarted);
    }
}
