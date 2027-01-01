//! P4 supervisor for the fixed Studio OS daemon sidecar.
//!
//! Hard limits: the executable is a fixed basename resolved next to the app
//! binary (never a path or argument coming from the renderer), it is started
//! without arguments, and the only thing written to it is a bridge request that
//! already passed the allowlist. The one thing the Desktop tells it is the
//! validated server origin, through a fixed environment variable.

use serde::Serialize;
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const SIDECAR_BASENAME: &str = "studio-daemon";
const SIDECAR_DIR: &str = "sidecar";
const MANIFEST_FILE: &str = "sidecar-manifest.json";
pub const SERVER_ORIGIN_ENV: &str = "STUDIO_DESKTOP_SERVER_ORIGIN";
pub const ALLOW_INSECURE_ORIGIN_ENV: &str = "STUDIO_DESKTOP_ALLOW_INSECURE_ORIGIN";
pub const AUTOSTART_ENV: &str = "STUDIO_DAEMON_AUTOSTART";
pub const CHANNEL_ENV: &str = "STUDIO_CLIENT_CHANNEL";
const EXCHANGE_TIMEOUT: Duration = Duration::from_secs(20);
/// Read-heavy screen calls: a slow Library must not make the supervisor kill a
/// daemon that is still answering, and restarting it only restarts the wait.
const READ_TIMEOUT: Duration = Duration::from_secs(45);
/// These rewrite files or publish: killing the daemon halfway would leave the work half done.
const REWRITE_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_LINE_BYTES: usize = 2 * 1024 * 1024;
const RESTART_WINDOW: Duration = Duration::from_secs(60);
const MAX_RESTARTS: usize = 3;
/// Delay before a daemon that failed to launch (antivirus, Smart App Control,
/// locked file) is tried again. A missing binary or a protocol mismatch is not
/// retried: waiting would not change it.
const LAUNCH_RETRY_DELAY: Duration = Duration::from_secs(15);

fn patience(command: &str) -> Duration {
    match command {
        "sync.migration_preview"
        | "sync.migration_apply"
        | "sync.migration_undo"
        | "sync.restore"
        | "sync.resolve"
        | "sync.revert"
        | "sync.pending_action"
        | "sync.legacy_action"
        | "sync.hook_decision"
        | "sync.auto_link"
        | "skills.apply"
        | "project_projections.apply" => REWRITE_TIMEOUT,
        "sync.overview"
        | "library_hooks.list"
        | "setup.plan"
        | "skills.check"
        | "workspace.list" => READ_TIMEOUT,
        _ => EXCHANGE_TIMEOUT,
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum SidecarState {
    /// Never started (started lazily by the first served bridge request).
    NotStarted,
    Running {
        pid: u32,
    },
    Exited {
        code: Option<i32>,
    },
    Recovering {
        attempts: usize,
    },
    Abandoned {
        attempts: usize,
    },
    /// Binary absent or not launchable. Never a silent success.
    Unavailable,
}

#[derive(Debug)]
pub enum ExchangeError {
    Unavailable,
    Crashed { code: Option<i32> },
    Timeout,
    Io,
}

struct Io {
    stdin: ChildStdin,
    /// Shared so the answer is awaited without holding the state lock.
    lines: Arc<Mutex<Receiver<String>>>,
}

#[derive(Default)]
struct Inner {
    child: Option<Child>,
    io: Option<Io>,
    started: bool,
    exit: Option<Option<i32>>,
    unavailable: bool,
    /// Set when the binary exists but could not be launched: the only
    /// unavailability that is worth retrying.
    launch_failed_at: Option<Instant>,
    restarts: VecDeque<Instant>,
    abandoned: bool,
    /// Set by `shutdown`: a queued exchange must not bring the daemon back.
    stopping: bool,
    origin: Option<String>,
    remote_http_build_opt_in: bool,
}

/// Second field: one exchange on the wire at a time. The state lock (first) is
/// never held while waiting for the daemon, so `state` and `shutdown`, called
/// on the UI thread, never wait behind a slow answer.
#[derive(Clone, Default)]
pub struct Sidecar(Arc<Mutex<Inner>>, Arc<Mutex<()>>);

/// Directory holding the frozen daemon (a PyInstaller one-folder build shipped
/// as an app resource): `<install dir>/sidecar`. Nothing is ever extracted to a
/// temp directory at run time.
pub fn sidecar_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    Some(exe.parent()?.join(SIDECAR_DIR))
}

fn sidecar_path() -> Option<PathBuf> {
    let name = if cfg!(windows) {
        format!("{SIDECAR_BASENAME}.exe")
    } else {
        SIDECAR_BASENAME.to_owned()
    };
    Some(sidecar_dir()?.join(name))
}

/// Build-time description of the frozen daemon (`sidecar-manifest.json`).
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct SidecarManifest {
    pub daemon_version: String,
    pub desktop_version: String,
    pub protocol: String,
}

pub fn read_manifest(dir: &Path) -> Option<SidecarManifest> {
    let text = std::fs::read_to_string(dir.join(MANIFEST_FILE)).ok()?;
    serde_json::from_str(&text).ok()
}

/// How the bundled daemon relates to this shell. A different bridge protocol is
/// refused at spawn (fail closed); a different build version only warns, since
/// capability negotiation already handles additive drift.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SidecarCompat {
    Compatible,
    VersionDrift,
    ProtocolMismatch,
    /// No manifest (development build): nothing to compare.
    Unknown,
}

pub fn compat(manifest: Option<&SidecarManifest>) -> SidecarCompat {
    match manifest {
        None => SidecarCompat::Unknown,
        Some(m) if m.protocol != crate::allowlist::PROTOCOL => SidecarCompat::ProtocolMismatch,
        Some(m) if m.desktop_version != crate::info::DESKTOP_VERSION => SidecarCompat::VersionDrift,
        Some(_) => SidecarCompat::Compatible,
    }
}

fn persist_after_desktop_close() -> bool {
    std::env::var("STUDIO_DESKTOP_KEEP_DAEMON")
        .map(|value| value == "1" || value.eq_ignore_ascii_case("true"))
        .unwrap_or(false)
}

impl Inner {
    fn spawn(&mut self) -> Result<(), ExchangeError> {
        self.spawn_at(sidecar_path())
    }

    fn spawn_at(&mut self, path: Option<PathBuf>) -> Result<(), ExchangeError> {
        self.started = true;
        self.launch_failed_at = None;
        let Some(path) = path.filter(|p| p.is_file()) else {
            self.unavailable = true;
            return Err(ExchangeError::Unavailable);
        };
        let manifest = path.parent().and_then(read_manifest);
        if compat(manifest.as_ref()) == SidecarCompat::ProtocolMismatch {
            self.unavailable = true;
            return Err(ExchangeError::Unavailable);
        }
        let mut cmd = Command::new(path);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if persist_after_desktop_close() {
            cmd.env("STUDIO_DAEMON_PERSIST", "1");
        }
        match &self.origin {
            Some(origin) => cmd.env(SERVER_ORIGIN_ENV, origin).env(AUTOSTART_ENV, "1"),
            None => cmd.env_remove(SERVER_ORIGIN_ENV).env_remove(AUTOSTART_ENV),
        };
        if self.remote_http_build_opt_in {
            cmd.env(ALLOW_INSECURE_ORIGIN_ENV, "1");
        } else {
            cmd.env_remove(ALLOW_INSECURE_ORIGIN_ENV);
        }
        if crate::info::dev_channel() {
            cmd.env(CHANNEL_ENV, "dev");
        } else {
            cmd.env_remove(CHANNEL_ENV);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(_) => {
                self.unavailable = true;
                self.launch_failed_at = Some(Instant::now());
                return Err(ExchangeError::Unavailable);
            }
        };
        self.unavailable = false;
        self.abandoned = false;
        let stdin = child.stdin.take().ok_or(ExchangeError::Io)?;
        let stdout = child.stdout.take().ok_or(ExchangeError::Io)?;
        let (tx, rx) = mpsc::channel::<String>();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut bytes = Vec::with_capacity(4096);
                let read = reader
                    .by_ref()
                    .take((MAX_LINE_BYTES + 1) as u64)
                    .read_until(b'\n', &mut bytes);
                match read {
                    Ok(0) => break,
                    Ok(_) if bytes.len() <= MAX_LINE_BYTES && bytes.ends_with(b"\n") => {
                        bytes.pop();
                        if bytes.ends_with(b"\r") {
                            bytes.pop();
                        }
                        let Ok(line) = String::from_utf8(bytes) else {
                            break;
                        };
                        if tx.send(line).is_err() {
                            break;
                        }
                    }
                    _ => break,
                }
            }
        });
        self.child = Some(child);
        self.io = Some(Io {
            stdin,
            lines: Arc::new(Mutex::new(rx)),
        });
        Ok(())
    }

    /// Reap the child if it ended. Returns the recorded exit, if any.
    fn observe(&mut self) {
        if let Some(child) = self.child.as_mut() {
            if let Ok(Some(status)) = child.try_wait() {
                self.exit = Some(status.code());
                self.child = None;
                self.io = None;
            }
        }
    }

    fn state(&mut self) -> SidecarState {
        self.observe();
        if let Some(child) = self.child.as_ref() {
            return SidecarState::Running { pid: child.id() };
        }
        if self.unavailable {
            return SidecarState::Unavailable;
        }
        if self.abandoned {
            return SidecarState::Abandoned {
                attempts: self.restarts.len(),
            };
        }
        if let Some(code) = self.exit {
            if !self.restarts.is_empty() {
                return SidecarState::Recovering {
                    attempts: self.restarts.len(),
                };
            }
            return SidecarState::Exited { code };
        }
        SidecarState::NotStarted
    }

    fn launch_retry_due(&self, now: Instant) -> bool {
        self.launch_failed_at
            .is_some_and(|failed| now.duration_since(failed) >= LAUNCH_RETRY_DELAY)
    }

    fn restart(&mut self) -> Result<(), ExchangeError> {
        let now = Instant::now();
        while self
            .restarts
            .front()
            .is_some_and(|attempt| now.duration_since(*attempt) > RESTART_WINDOW)
        {
            self.restarts.pop_front();
        }
        if self.restarts.len() >= MAX_RESTARTS {
            self.abandoned = true;
            return Err(ExchangeError::Crashed {
                code: self.exit.flatten(),
            });
        }
        self.restarts.push_back(now);
        self.exit = None;
        self.spawn()
    }

    fn kill(&mut self) {
        self.io = None;
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            self.exit = Some(child.wait().ok().and_then(|s| s.code()));
        }
    }
}

impl Sidecar {
    pub(crate) fn with_origin(origin: Option<crate::server_origin::ApprovedOrigin>) -> Self {
        let (origin, remote_http_build_opt_in) = match origin {
            Some(origin) => {
                let (value, opt_in) = origin.into_parts();
                (Some(value), opt_in)
            }
            None => (None, false),
        };
        let inner = Inner {
            origin,
            remote_http_build_opt_in,
            ..Inner::default()
        };
        Self(Arc::new(Mutex::new(inner)), Arc::default())
    }

    /// The validated server origin this process talks to (`None` = build default).
    pub fn origin(&self) -> Option<String> {
        self.0.lock().ok().and_then(|g| g.origin.clone())
    }

    #[cfg(test)]
    fn remote_http_build_opt_in(&self) -> bool {
        self.0
            .lock()
            .map(|g| g.remote_http_build_opt_in)
            .unwrap_or(false)
    }

    pub fn state(&self) -> SidecarState {
        self.0
            .lock()
            .map(|mut g| g.state())
            .unwrap_or(SidecarState::Unavailable)
    }

    /// One request line in, one response line out. Blocking: call from a
    /// blocking task, never from the async runtime or the UI thread.
    pub fn exchange(&self, command: &str, line: &str) -> Result<String, ExchangeError> {
        let _turn = self.1.lock().map_err(|_| ExchangeError::Io)?;
        let mut g = self.0.lock().map_err(|_| ExchangeError::Io)?;
        g.observe();
        if g.stopping {
            return Err(ExchangeError::Unavailable);
        }
        if !g.started {
            g.spawn()?;
        } else if g.unavailable {
            if !g.launch_retry_due(Instant::now()) {
                return Err(ExchangeError::Unavailable);
            }
            g.spawn()?;
        } else if g.child.is_none() {
            g.restart()?;
        }
        let io = g.io.as_mut().ok_or(ExchangeError::Io)?;
        // shortcut: written under the state lock; a request larger than the pipe
        // buffer to a daemon that does not read would block, move stdin out then.
        let written = io
            .stdin
            .write_all(line.as_bytes())
            .and_then(|_| io.stdin.write_all(b"\n"))
            .and_then(|_| io.stdin.flush());
        let lines = io.lines.clone();
        drop(g);
        let received = match written {
            Ok(()) => lines
                .lock()
                .map_err(|_| ExchangeError::Io)?
                .recv_timeout(patience(command)),
            Err(_) => Err(RecvTimeoutError::Disconnected),
        };
        let mut g = self.0.lock().map_err(|_| ExchangeError::Io)?;
        match received {
            Ok(answer) => Ok(answer),
            Err(RecvTimeoutError::Timeout) => {
                // A late answer would desynchronise the next exchange.
                g.kill();
                Err(ExchangeError::Timeout)
            }
            Err(RecvTimeoutError::Disconnected) => {
                // Give the OS a moment to publish the exit status.
                for _ in 0..20 {
                    g.observe();
                    if g.child.is_none() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                if g.child.is_some() {
                    g.kill();
                }
                Err(ExchangeError::Crashed {
                    code: g.exit.flatten(),
                })
            }
        }
    }

    /// Allow launches again after a `shutdown` the application survived.
    pub fn resume(&self) {
        if let Ok(mut g) = self.0.lock() {
            g.stopping = false;
        }
    }

    /// Ask the sidecar to end (EOF on stdin), then force it if it lingers. A
    /// command still in flight gets the same short grace: the UI does not wait.
    pub fn shutdown(&self) {
        if let Ok(mut g) = self.0.lock() {
            g.stopping = true;
            g.io = None; // closes stdin: a well-behaved sidecar exits on EOF
            if persist_after_desktop_close() {
                g.child = None;
                return;
            }
            for _ in 0..20 {
                g.observe();
                if g.child.is_none() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            g.kill();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pending_exchange_blocks_neither_state_nor_shutdown() {
        // A daemon that reads its request and never answers. Both calls below
        // run on the UI thread (`desktop_info`, then the exit event).
        let mut cmd = if cfg!(windows) {
            let mut c = Command::new("ping");
            c.args(["-n", "30", "127.0.0.1"]);
            c
        } else {
            let mut c = Command::new("sleep");
            c.arg("30");
            c
        };
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .expect("silent child launches");
        let stdin = child.stdin.take().expect("piped stdin");
        let (answers, lines) = mpsc::channel::<String>();
        let sc = Sidecar::default();
        {
            let mut inner = sc.0.lock().unwrap();
            inner.started = true;
            inner.child = Some(child);
            inner.io = Some(Io {
                stdin,
                lines: Arc::new(Mutex::new(lines)),
            });
        }
        let pending = {
            let sc = sc.clone();
            std::thread::spawn(move || sc.exchange("daemon.status", "{}"))
        };
        while sc.1.try_lock().is_ok() {
            std::thread::yield_now();
        }
        let queued = {
            let sc = sc.clone();
            std::thread::spawn(move || sc.exchange("daemon.status", "{}"))
        };
        std::thread::sleep(Duration::from_millis(300));
        let start = Instant::now();
        assert!(matches!(sc.state(), SidecarState::Running { .. }));
        sc.shutdown();
        let waited = start.elapsed();
        drop(answers);
        assert!(waited < Duration::from_secs(5), "blocked for {waited:?}");
        assert!(matches!(
            pending.join().unwrap(),
            Err(ExchangeError::Crashed { .. })
        ));
        assert!(matches!(
            queued.join().unwrap(),
            Err(ExchangeError::Unavailable)
        ));
        assert!(sc.0.lock().unwrap().restarts.is_empty());
    }

    #[test]
    fn what_writes_or_publishes_gets_the_long_timeout() {
        let quick = ["sync.overview", "sync.compare", "sync.pending"];
        for command in crate::allowlist::SERVED_BY_DAEMON {
            if command.starts_with("sync.") {
                let expected = if quick.contains(command) {
                    EXCHANGE_TIMEOUT
                } else {
                    REWRITE_TIMEOUT
                };
                assert_eq!(patience(command), expected, "{command}");
            }
        }
        assert_eq!(patience("skills.apply"), REWRITE_TIMEOUT);
        assert_eq!(patience("project_projections.apply"), REWRITE_TIMEOUT);
    }

    #[test]
    fn a_missing_binary_is_reported_unavailable_not_success() {
        // Test binaries live in target/<profile>/deps: no sidecar next to them.
        let sc = Sidecar::default();
        assert_eq!(sc.state(), SidecarState::NotStarted);
        assert!(matches!(
            sc.exchange("daemon.status", "{}"),
            Err(ExchangeError::Unavailable)
        ));
        assert_eq!(sc.state(), SidecarState::Unavailable);
        // Stays unavailable: no silent retry loop.
        assert!(matches!(
            sc.exchange("daemon.status", "{}"),
            Err(ExchangeError::Unavailable)
        ));
    }

    #[test]
    fn restarts_are_bounded_then_the_sidecar_is_abandoned() {
        let mut inner = Inner {
            started: true,
            exit: Some(Some(1)),
            ..Inner::default()
        };
        for _ in 0..MAX_RESTARTS {
            inner.restarts.push_back(Instant::now());
        }
        assert_eq!(
            inner.state(),
            SidecarState::Recovering {
                attempts: MAX_RESTARTS
            }
        );
        assert!(matches!(
            inner.restart(),
            Err(ExchangeError::Crashed { code: Some(1) })
        ));
        assert_eq!(
            inner.state(),
            SidecarState::Abandoned {
                attempts: MAX_RESTARTS
            }
        );
        assert!(matches!(
            inner.restart(),
            Err(ExchangeError::Crashed { .. })
        ));
        assert_eq!(inner.restarts.len(), MAX_RESTARTS);
    }

    #[test]
    fn restarts_older_than_the_window_do_not_count() {
        let mut inner = Inner {
            started: true,
            ..Inner::default()
        };
        let stale = Instant::now()
            .checked_sub(RESTART_WINDOW + Duration::from_secs(1))
            .expect("monotonic clock far enough from its origin");
        for _ in 0..MAX_RESTARTS {
            inner.restarts.push_back(stale);
        }
        let _ = inner.restart();
        assert!(!inner.abandoned);
        assert_eq!(inner.restarts.len(), 1);
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("studio-sidecar-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_daemon_that_failed_to_launch_is_retried_after_a_delay() {
        // A file that exists but is not an executable: the spawn itself fails,
        // as when an antivirus or Smart App Control blocks the daemon.
        let dir = temp_dir("launch-failure");
        let bogus = dir.join("studio-daemon.exe");
        std::fs::write(&bogus, "not an executable").unwrap();
        let mut inner = Inner::default();
        assert!(matches!(
            inner.spawn_at(Some(bogus.clone())),
            Err(ExchangeError::Unavailable)
        ));
        assert_eq!(inner.state(), SidecarState::Unavailable);
        let failed = inner.launch_failed_at.expect("launch failure recorded");
        assert!(!inner.launch_retry_due(failed));
        assert!(inner.launch_retry_due(failed + LAUNCH_RETRY_DELAY));
        // A missing binary is not a launch failure: it is never retried.
        assert!(matches!(
            inner.spawn_at(Some(dir.join("absent.exe"))),
            Err(ExchangeError::Unavailable)
        ));
        assert!(inner.launch_failed_at.is_none());
        assert!(!inner.launch_retry_due(Instant::now() + LAUNCH_RETRY_DELAY));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn a_successful_launch_clears_the_unavailable_and_abandoned_states() {
        // cmd.exe waits on its piped stdin like the daemon does.
        let cmd = PathBuf::from(std::env::var("ComSpec").expect("ComSpec is set on Windows"));
        let mut inner = Inner {
            unavailable: true,
            abandoned: true,
            launch_failed_at: Some(Instant::now()),
            ..Inner::default()
        };
        inner.spawn_at(Some(cmd)).expect("cmd.exe launches");
        assert!(!inner.unavailable);
        assert!(!inner.abandoned);
        assert!(inner.launch_failed_at.is_none());
        assert!(matches!(inner.state(), SidecarState::Running { .. }));
        inner.kill();
        assert!(matches!(inner.state(), SidecarState::Exited { .. }));
    }

    #[test]
    fn only_a_validated_origin_is_kept_for_the_child_environment() {
        assert_eq!(Sidecar::with_origin(None).origin(), None);
        assert_eq!(
            Sidecar::with_origin(crate::server_origin::effective_origin(
                Some("https://Studio.Example.com:443"),
                None,
                None,
            ))
            .origin()
            .as_deref(),
            Some("https://studio.example.com")
        );
        for bad in [
            "http://tauri.localhost",
            "https://user:pw@studio.example.com",
            "https://studio.example.com/api",
            "http://studio.example.com",
            "javascript:alert(1)",
            "https://a.example --flag",
            "",
        ] {
            assert_eq!(
                Sidecar::with_origin(crate::server_origin::effective_origin(
                    Some(bad),
                    None,
                    None,
                ))
                .origin(),
                None,
                "{bad}"
            );
        }
    }

    #[test]
    fn an_explicit_remote_http_build_origin_reaches_the_sidecar_without_weakening_runtime_validation(
    ) {
        let origin = crate::server_origin::effective_origin(
            None,
            Some("http://deploy.example:8080"),
            Some("1"),
        );
        let sidecar = Sidecar::with_origin(origin);
        assert_eq!(
            sidecar.origin().as_deref(),
            Some("http://deploy.example:8080")
        );
        assert!(sidecar.remote_http_build_opt_in());
        assert!(crate::server_origin::validate("http://deploy.example:8080").is_err());
        assert!(crate::server_origin::validate("http://other.example:8080").is_err());
    }

    fn manifest(protocol: &str, version: &str) -> SidecarManifest {
        SidecarManifest {
            daemon_version: "0.1.0".into(),
            desktop_version: version.into(),
            protocol: protocol.into(),
        }
    }

    #[test]
    fn a_sidecar_speaking_another_protocol_is_refused_and_a_version_drift_only_warns() {
        let ok = manifest(crate::allowlist::PROTOCOL, crate::info::DESKTOP_VERSION);
        assert_eq!(compat(Some(&ok)), SidecarCompat::Compatible);
        assert_eq!(compat(None), SidecarCompat::Unknown);
        assert_eq!(
            compat(Some(&manifest(crate::allowlist::PROTOCOL, "0.0.1"))),
            SidecarCompat::VersionDrift
        );
        assert_eq!(
            compat(Some(&manifest(
                "studio.local/v2",
                crate::info::DESKTOP_VERSION
            ))),
            SidecarCompat::ProtocolMismatch
        );
    }

    #[test]
    fn the_manifest_is_read_from_disk_and_a_corrupt_one_is_unknown() {
        let dir =
            std::env::temp_dir().join(format!("studio-sidecar-manifest-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert!(read_manifest(&dir).is_none());
        std::fs::write(dir.join(MANIFEST_FILE), "{ not json").unwrap();
        assert!(read_manifest(&dir).is_none());
        let good = manifest("studio.local/v1", "0.1.0");
        std::fs::write(
            dir.join(MANIFEST_FILE),
            serde_json::to_string(&good).unwrap(),
        )
        .unwrap();
        assert_eq!(read_manifest(&dir), Some(good));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_sidecar_name_is_fixed_and_path_free() {
        assert!(!SIDECAR_BASENAME.contains(['/', '\\', ' ', '.']));
    }
}
