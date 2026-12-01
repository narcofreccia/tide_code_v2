//! Supervises the `tide-server` process and hands its endpoint to the web app.
//!
//! Lifecycle: resolve a binary -> pick a loopback port (once per app run) -> spawn in its own
//! process group -> poll `/health` -> read `TIDE_HOME/server.json` -> navigate the window to
//! the web app. A crash restarts on the same port with exponential backoff; the webview is
//! only re-navigated when the URL changes, otherwise the web client's own WS reconnect
//! picks the server back up. Too many starts in a short window stops and shows a Retry.

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::process::Child;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::launcher::{free_port, resolve_launcher, tide_home};
use crate::process::{self, LogSink};
use crate::shell_config::{self, Mode};
use crate::splash_theme;
use crate::stop_report;

/// The splash page, embedded so it works identically in dev and in the bundle.
pub const LOADING_HTML: &str = include_str!("../../loading.html");
/// Custom-scheme origins: macOS/Linux use `<scheme>://localhost`; Windows (WebView2) maps
/// custom schemes onto `http://<scheme>.localhost` (wry only rewrites the initial window URL,
/// not later `navigate()` or JS `location.replace()` calls).
#[cfg(windows)]
pub const SPLASH_URL: &str = "http://tide-shell.localhost/";
#[cfg(not(windows))]
pub const SPLASH_URL: &str = "tide-shell://localhost/";

#[cfg(windows)]
const APP_URL_BASE: &str = "http://tauri.localhost";
#[cfg(not(windows))]
const APP_URL_BASE: &str = "tauri://localhost";

const STATUS_EVENT: &str = "tide://server-status";
/// The first boot of a new version replays the whole event log (no usable snapshot), which takes
/// tens of seconds on a large store. A server that is still alive is waiting on that, not hung,
/// so it gets this long; past HEALTH_SLOW the splash says what it is doing.
const HEALTH_TIMEOUT: Duration = Duration::from_secs(300);
const HEALTH_SLOW: Duration = Duration::from_secs(10);
const HEALTH_INTERVAL: Duration = Duration::from_millis(100);
const BACKOFF_MIN: Duration = Duration::from_secs(1);
const BACKOFF_MAX: Duration = Duration::from_secs(30);
/// Up for this long counts as stable: the next crash starts from the minimum backoff again.
const STABLE_AFTER: Duration = Duration::from_secs(60);
const RESTART_WINDOW: Duration = Duration::from_secs(120);
const MAX_STARTS_IN_WINDOW: usize = 5;
/// `tide-server` exits with this when another server already holds `TIDE_HOME/server.lock`
/// (apps/server/src/homeLock.ts). Restarting cannot help, so the shell asks for a Retry.
const HOME_IN_USE_EXIT_CODE: i32 = 75;
/// Attach mode: how often the borrowed server's `/health` is checked.
const ATTACH_POLL: Duration = Duration::from_secs(5);

#[derive(Clone, Serialize)]
pub struct Endpoint {
    pub url: String,
    pub token: String,
    #[serde(rename = "environmentId")]
    pub environment_id: String,
    /// extra web-app query (`&remote=1…`) for a server on another machine
    #[serde(skip)]
    pub query: String,
}

/// Why an idle wait (attach, remote, a failed state) ended.
enum Idle {
    Stop,
    /// Retry, or a mode change from the splash / menu
    Wake,
    /// the attached server stopped answering
    Lost,
}

#[derive(Clone, Serialize, Default)]
pub struct Status {
    pub state: String,
    pub message: Option<String>,
}

#[derive(Default)]
struct Inner {
    child: Option<Child>,
    endpoint: Option<Endpoint>,
    stopping: bool,
    retry: bool,
    status: Status,
    /// The web-app URL the webview was last pointed at; `None` while the splash is showing.
    navigated: Option<String>,
    /// Bumped on every spawn: `[tide-stop]` lines from an older process are ignored.
    generation: u64,
    /// `[tide-stop]` entries of the current server process, merged by id (`stop_report`).
    stop_entries: Vec<serde_json::Value>,
    /// When the first of those arrived.
    stop_first_at: Option<Instant>,
}

impl Inner {
    fn left_app(&mut self) {
        self.navigated = None;
    }
}

type Shared = Arc<Mutex<Inner>>;

pub struct Supervisor {
    app: AppHandle,
    inner: Shared,
}

impl Supervisor {
    /// Spawns the supervision loop on a plain OS thread and returns immediately.
    pub fn start(app: AppHandle) -> Self {
        let inner: Shared = Arc::default();
        let (worker, handle) = (Arc::clone(&inner), app.clone());
        std::thread::Builder::new()
            .name("tide-server-supervisor".into())
            .spawn(move || supervise(handle, worker))
            .expect("spawn supervisor thread");
        Self { app, inner }
    }

    pub fn endpoint(&self) -> Option<Endpoint> {
        self.inner.lock().ok()?.endpoint.clone()
    }

    pub fn status(&self) -> Status {
        self.inner.lock().map(|i| i.status.clone()).unwrap_or_default()
    }

    /// macOS menu "Connect to another machine…": the splash with its pairing form open.
    /// (On Windows/Linux the web app navigates to the splash with `?connect=1` itself.)
    #[cfg(target_os = "macos")]
    pub fn show_connect(&self) {
        let was_app = self.inner.lock().map(|mut i| i.navigated.take().is_some()).unwrap_or(false);
        navigate_to_splash(&self.app, was_app, "&connect=1");
    }

    /// The splash page was served: the window is off the web app, however it got there.
    /// Called from the scheme handler on the main thread, so it only takes the lock briefly.
    pub fn left_app(&self) {
        if let Ok(mut i) = self.inner.lock() {
            i.left_app();
        }
    }

    /// This shell's own sidecar is up and the window has an endpoint for it.
    pub fn local_server_running(&self) -> bool {
        self.inner.lock().map(|i| i.child.is_some() && i.endpoint.is_some()).unwrap_or(false)
    }

    /// Splash "Retry" button, and any `shell.json` mode change: the supervisor starts over,
    /// stopping a running sidecar first.
    pub fn retry(&self) {
        if let Ok(mut i) = self.inner.lock() {
            i.retry = true;
        }
    }

    /// Updater hook: put the splash back on screen with a message.
    pub fn show_splash(&self, state: &str, message: String) {
        show_splash(&self.app, &self.inner);
        set_status(&self.app, &self.inner, state, Some(message));
    }

    /// Updater hook: return to the web app after a failed update.
    pub fn reopen(&self) {
        if let Some(ep) = self.endpoint() {
            open_web_app(&self.app, &self.inner, &ep);
        }
    }

    /// What the current server process reported stopping, for the splash page to catch up.
    pub fn stop_entries(&self) -> Vec<serde_json::Value> {
        self.inner.lock().map(|i| i.stop_entries.clone()).unwrap_or_default()
    }

    /// When the current server process sent its first `[tide-stop]` line, if it sent any.
    pub fn first_stop_at(&self) -> Option<Instant> {
        self.inner.lock().ok()?.stop_first_at
    }

    /// Idempotent: stops the restart loop, then SIGTERM -> 8 s -> SIGKILL on the group.
    pub fn shutdown(&self) {
        let child = {
            let Ok(mut i) = self.inner.lock() else { return };
            i.stopping = true;
            i.endpoint = None;
            i.child.take()
        };
        if let Some(mut child) = child {
            process::stop(&mut child);
        }
    }
}

impl Drop for Supervisor {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn stopping(inner: &Shared) -> bool {
    inner.lock().map(|i| i.stopping).unwrap_or(true)
}

/// One-shot `GET /health`; `true` once the server answers `{"ok":true,...}`.
fn health_ok(port: u16) -> bool {
    let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)) else { return false };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    if stream.write_all(b"GET /health HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").is_err() {
        return false;
    }
    let mut body = String::new();
    let _ = stream.read_to_string(&mut body);
    body.contains("\"ok\":true")
}

/// `server.json` is written by the server on first boot, so it is only read after `/health`.
fn read_identity(home: &Path) -> Result<(String, String), String> {
    let raw = std::fs::read_to_string(home.join("server.json")).map_err(|e| format!("server.json: {e}"))?;
    let parsed: serde_json::Value = serde_json::from_str(&raw).map_err(|e| format!("server.json: {e}"))?;
    let token = parsed.get("token").and_then(|v| v.as_str()).ok_or("server.json has no token")?;
    let env_id = parsed.get("environmentId").and_then(|v| v.as_str()).unwrap_or_default();
    Ok((token.to_string(), env_id.to_string()))
}

fn supervise(app: AppHandle, inner: Shared) {
    let mut port: Option<u16> = None;
    let mut starts: VecDeque<Instant> = VecDeque::new();
    let mut backoff = BACKOFF_MIN;
    let mut first = true;

    loop {
        if stopping(&inner) {
            return;
        }
        // `shell.json` is re-read on every pass: the splash and the menu change it, then wake us.
        if let Ok(home) = tide_home() {
            let cfg = shell_config::load(&home);
            let borrowed = match cfg.mode {
                Mode::Remote => Some(remote_endpoint(&cfg).map(|ep| (ep, None))),
                Mode::Attach => attach_endpoint(&home).map(|(ep, port)| Ok((ep, Some(port)))),
                Mode::Local => None,
            };
            match borrowed {
                Some(Ok((ep, port))) => {
                    let what = if port.is_some() { "attached to" } else { "connected to" };
                    go_live(&app, &inner, ep, what);
                    match idle(&inner, port) {
                        Idle::Stop => return,
                        Idle::Wake => continue,
                        Idle::Lost => set_status(&app, &inner, "restarting", Some("the attached server stopped; starting our own".into())),
                    }
                }
                Some(Err(err)) => {
                    show_splash(&app, &inner);
                    set_status(&app, &inner, "failed", Some(format!("{err}\nConnect again, or run the local server.")));
                    if !wait_retry(&inner) {
                        return;
                    }
                    continue;
                }
                None => {}
            }
        }
        let now = Instant::now();
        starts.retain(|t| now.duration_since(*t) < RESTART_WINDOW);
        if starts.len() >= MAX_STARTS_IN_WINDOW {
            let msg = format!(
                "the server stopped {MAX_STARTS_IN_WINDOW} times within {}s.\nSee TIDE_HOME/logs/server.log.",
                RESTART_WINDOW.as_secs()
            );
            show_splash(&app, &inner);
            set_status(&app, &inner, "failed", Some(msg));
            if !wait_retry(&inner) {
                return;
            }
            starts.clear();
            backoff = BACKOFF_MIN;
        }
        starts.push_back(now);
        set_status(&app, &inner, if first { "starting" } else { "restarting" }, None);
        first = false;

        let reason = match boot(&app, &inner, &mut port) {
            Err(err) if exit_code(&inner) == Some(HOME_IN_USE_EXIT_CODE) => {
                eprintln!("[tide-shell] {err}");
                show_splash(&app, &inner);
                // the splash offers "Use that server" (attach) beside Retry for this state
                set_status(&app, &inner, "in-use", Some(home_in_use_message()));
                if !wait_retry(&inner) {
                    return;
                }
                starts.clear();
                backoff = BACKOFF_MIN;
                continue;
            }
            Ok(started_at) => {
                let code = wait_for_exit(&inner);
                if stopping(&inner) {
                    return;
                }
                if code == SWITCHED {
                    starts.clear();
                    backoff = BACKOFF_MIN;
                    continue;
                }
                if started_at.elapsed() >= STABLE_AFTER {
                    backoff = BACKOFF_MIN;
                }
                format!("server exited ({code})")
            }
            Err(err) => {
                port = None; // most likely a bind race: try another port next time
                err
            }
        };
        set_status(&app, &inner, "restarting", Some(format!("{reason}; restarting in {}s", backoff.as_secs())));
        if !sleep_unless_stopping(&inner, backoff) {
            return;
        }
        backoff = (backoff * 2).min(BACKOFF_MAX);
    }
}

fn sleep_unless_stopping(inner: &Shared, total: Duration) -> bool {
    let end = Instant::now() + total;
    while Instant::now() < end {
        if stopping(inner) {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    !stopping(inner)
}

/// Blocks until the splash's Retry is pressed; `false` when the app is quitting instead.
fn wait_retry(inner: &Shared) -> bool {
    matches!(idle(inner, None), Idle::Wake)
}

/// Waits for quit or a wake-up; with `port`, also checks that server's `/health` every 5 s.
fn idle(inner: &Shared, port: Option<u16>) -> Idle {
    let mut next_probe = Instant::now() + ATTACH_POLL;
    loop {
        {
            let Ok(mut i) = inner.lock() else { return Idle::Stop };
            if i.stopping {
                return Idle::Stop;
            }
            if std::mem::take(&mut i.retry) {
                return Idle::Wake;
            }
        }
        if let Some(p) = port.filter(|_| Instant::now() >= next_probe) {
            if !health_ok(p) {
                return Idle::Lost;
            }
            next_probe = Instant::now() + ATTACH_POLL;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// The server already holding `TIDE_HOME`: its port from `server.lock`, the master token
/// from `server.json`. `None` unless it answers `/health`.
fn attach_endpoint(home: &Path) -> Option<(Endpoint, u16)> {
    let lock: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(home.join("server.lock")).ok()?).ok()?;
    let port = u16::try_from(lock.get("port")?.as_u64()?).ok()?;
    if !health_ok(port) {
        return None;
    }
    let (token, environment_id) = read_identity(home).ok()?;
    Some((Endpoint { url: format!("ws://127.0.0.1:{port}/ws"), token, environment_id, query: String::new() }, port))
}

/// Another machine paired from the splash; the web app tells it apart with `remote=1`.
fn remote_endpoint(cfg: &shell_config::ShellConfig) -> Result<Endpoint, String> {
    let remote = cfg.remote.as_ref().ok_or("no remote machine is paired")?;
    let url = shell_config::ws_url_for(&remote.url)?;
    let client = remote.client_id.as_deref().map(|c| format!("&clientId={}", urlencode(c))).unwrap_or_default();
    Ok(Endpoint { url, token: remote.token.clone(), environment_id: String::new(), query: format!("&remote=1{client}") })
}

/// Records the endpoint, shows the web app on it and starts the update check.
fn go_live(app: &AppHandle, inner: &Shared, endpoint: Endpoint, what: &str) {
    if let Ok(mut i) = inner.lock() {
        i.endpoint = Some(endpoint.clone());
    }
    set_status(app, inner, "ready", Some(format!("{what} {}", endpoint.url)));
    open_web_app(app, inner, &endpoint);
    // The app is usable now — look for a newer release without blocking it.
    crate::updater::check_on_launch(app.clone());
}

/// Spawns one server generation and blocks until it is healthy and the webview points at it.
fn boot(app: &AppHandle, inner: &Shared, port: &mut Option<u16>) -> Result<Instant, String> {
    let launcher = resolve_launcher()?;
    let home = tide_home()?;
    let port_no = match *port {
        Some(p) => p,
        None => *port.insert(free_port()?),
    };
    let sink = LogSink::open(&home).map_err(|e| format!("cannot open the server log: {e}"))?;

    // LAN worker (Settings → This machine): never in dev, where `--dev` takes raw tokens on the socket
    let lan = !tauri::is_dev() && !cfg!(debug_assertions) && shell_config::lan_bind(&home);
    let mut cmd = launcher.command();
    cmd.arg("--port").arg(port_no.to_string()).arg("--host").arg(if lan { "0.0.0.0" } else { "127.0.0.1" }).env("TIDE_HOME", &home);
    // The server shuts itself down once this pid is gone: a SIGKILLed or crashed shell runs
    // none of the stop code below, and an orphaned sidecar would keep writing to TIDE_HOME.
    cmd.env("TIDE_PARENT_PID", std::process::id().to_string());
    if tauri::is_dev() {
        // Dev also accepts `?token=` on the websocket, which is what we hand the web app.
        cmd.arg("--dev");
    }
    // The bundled web client (tauri.conf.json bundle.resources) lets a phone or another
    // computer open this machine's server in a browser; the sidecar finds nothing on its own
    // because the resource dir is not next to the executable on macOS.
    if let Ok(resources) = app.path().resource_dir() {
        let web = resources.join("web");
        if web.join("index.html").is_file() {
            cmd.arg("--web").arg(&web);
        }
    }
    if let crate::launcher::Launcher::Node { entry, .. } = &launcher {
        if let Some(repo) = entry.ancestors().nth(4) {
            cmd.current_dir(repo);
        }
    }

    let booting = Arc::new(AtomicBool::new(true));
    let saw_progress = Arc::new(AtomicBool::new(false));
    // A new process starts with an empty stop list; lines still draining from the old one
    // carry the old generation and are ignored.
    let generation = {
        let mut i = inner.lock().map_err(|_| "supervisor poisoned")?;
        i.generation += 1;
        i.stop_entries.clear();
        i.stop_first_at = None;
        i.generation
    };
    let boot_hook: process::LineHook = {
        let app = app.clone();
        let inner = Arc::clone(inner);
        let booting = Arc::clone(&booting);
        let saw_progress = Arc::clone(&saw_progress);
        Arc::new(move |line: &str| {
            // any time in the server's life, not only while booting
            if let Some(entry) = stop_report::parse_line(line) {
                record_stop(&app, &inner, generation, entry);
                return;
            }
            if !booting.load(Ordering::Relaxed) {
                return;
            }
            if let Some(msg) = line.strip_prefix("[tide-boot] ") {
                saw_progress.store(true, Ordering::Relaxed);
                set_status(&app, &inner, "starting", Some(msg.to_string()));
            }
        })
    };

    let child = process::spawn(&mut cmd, &sink, tauri::is_dev(), Some(boot_hook))
        .map_err(|e| format!("cannot start {}: {e}", launcher.describe()))?;
    let started_at = Instant::now();
    inner.lock().map_err(|_| "supervisor poisoned")?.child = Some(child);

    let deadline = Instant::now() + HEALTH_TIMEOUT;
    let mut told_slow = false;
    while Instant::now() < deadline {
        if !told_slow && !saw_progress.load(Ordering::Relaxed) && started_at.elapsed() >= HEALTH_SLOW {
            told_slow = true;
            set_status(
                app,
                inner,
                "starting",
                Some("Loading your history — the first start after an update can take a moment…".into()),
            );
        }
        if exited(inner) {
            booting.store(false, Ordering::Relaxed);
            return Err(format!("{} exited before becoming healthy (port {port_no})", launcher.describe()));
        }
        if health_ok(port_no) {
            booting.store(false, Ordering::Relaxed);
            let (token, environment_id) = read_identity(&home)?;
            let endpoint = Endpoint { url: format!("ws://127.0.0.1:{port_no}/ws"), token, environment_id, query: String::new() };
            go_live(app, inner, endpoint, "connected to");
            return Ok(started_at);
        }
        std::thread::sleep(HEALTH_INTERVAL);
    }
    booting.store(false, Ordering::Relaxed);
    take_and_stop(inner);
    Err(format!("{} did not answer /health within {}s", launcher.describe(), HEALTH_TIMEOUT.as_secs()))
}

/// Merges one `[tide-stop]` entry into the list and pushes the whole list to the splash.
fn record_stop(app: &AppHandle, inner: &Shared, generation: u64, entry: serde_json::Value) {
    let script = {
        let Ok(mut i) = inner.lock() else { return };
        if i.generation != generation {
            return;
        }
        i.stop_first_at.get_or_insert_with(Instant::now);
        stop_report::merge(&mut i.stop_entries, entry);
        stop_report::push_script(&i.stop_entries)
    };
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.eval(script);
    }
}

fn take_and_stop(inner: &Shared) {
    let child = inner.lock().ok().and_then(|mut i| i.child.take());
    if let Some(mut child) = child {
        process::stop(&mut child);
    }
}

/// The exit code of a child that has already been reaped by `exited`/`try_wait`.
fn exit_code(inner: &Shared) -> Option<i32> {
    let mut guard = inner.lock().ok()?;
    guard.child.as_mut()?.try_wait().ok()??.code()
}

/// What holds `TIDE_HOME`, from the lock the other server wrote.
fn home_in_use_message() -> String {
    let home = tide_home().unwrap_or_default();
    let holder = std::fs::read_to_string(home.join("server.lock"))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .map(|v| {
            let field = |k: &str| v.get(k).map(|x| x.to_string().trim_matches('"').to_string()).unwrap_or_else(|| "?".into());
            format!(" (pid {}, port {}, version {})", field("pid"), field("port"), field("version"))
        })
        .unwrap_or_default();
    format!(
        "Another Tide server{holder} is already using {}.\nQuit it (an older Tide, `pnpm dev`, or a leftover tide-server), or set TIDE_HOME to another directory, then press Retry.",
        home.display()
    )
}

fn exited(inner: &Shared) -> bool {
    let Ok(mut guard) = inner.lock() else { return true };
    match guard.child.as_mut() {
        Some(child) => !matches!(child.try_wait(), Ok(None)),
        None => true,
    }
}

const SWITCHED: &str = "switched";

/// Polls the child rather than holding the mutex across `wait()`, so `shutdown()` can win.
/// A wake-up (mode change) stops the child and returns [`SWITCHED`].
fn wait_for_exit(inner: &Shared) -> String {
    loop {
        {
            let Ok(mut guard) = inner.lock() else { return "supervisor poisoned".into() };
            if guard.stopping {
                return "stopping".into();
            }
            if std::mem::take(&mut guard.retry) {
                guard.endpoint = None;
                let child = guard.child.take();
                drop(guard);
                if let Some(mut child) = child {
                    process::stop(&mut child);
                }
                return SWITCHED.into();
            }
            match guard.child.as_mut().map(|c| c.try_wait()) {
                None => return "no child".into(),
                Some(Ok(Some(st))) => {
                    guard.child = None;
                    guard.endpoint = None;
                    return st.code().map_or_else(|| "signal".to_string(), |c| format!("code {c}"));
                }
                Some(Err(e)) => return e.to_string(),
                Some(Ok(None)) => {}
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

fn set_status(app: &AppHandle, inner: &Shared, state: &str, message: Option<String>) {
    let payload = Status { state: state.into(), message: message.clone() };
    if let Ok(mut i) = inner.lock() {
        i.status = payload.clone();
    }
    eprintln!("[tide-shell] {state}: {}", payload.message.as_deref().unwrap_or(""));
    let _ = app.emit(STATUS_EVENT, &payload);
    // The splash page has no ACL of its own, so push the text into it directly (a no-op
    // once the window shows the web app, which has no `__tideStatus`).
    if let Some(win) = app.get_webview_window("main") {
        let text = serde_json::to_string(&message.unwrap_or_else(|| state.to_string())).unwrap_or_else(|_| "\"\"".into());
        let _ = win.eval(format!("window.__tideStatus && window.__tideStatus(\"{state}\", {text})"));
    }
}

fn show_splash(app: &AppHandle, inner: &Shared) {
    let was_app = inner.lock().map(|mut i| i.navigated.take().is_some()).unwrap_or(false);
    if was_app {
        navigate_to_splash(app, true, "");
    }
}

/// From the web app the page itself navigates, so the splash learns the theme it painted
/// (`splash_theme`); if that page does not answer, the shell navigates plainly after a moment.
/// `extra` goes on the splash query (`&connect=1`).
fn navigate_to_splash(app: &AppHandle, from_app: bool, extra: &str) {
    let Some(win) = app.get_webview_window("main") else { return };
    let plain = format!("{SPLASH_URL}?{}", extra.trim_start_matches('&'));
    if !from_app || win.eval(splash_theme::handover_script(SPLASH_URL, extra)).is_err() {
        if let Ok(url) = plain.parse() {
            let _ = win.navigate(url);
        }
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(400));
        let on_splash = win.url().map(|u| is_splash_url(&u)).unwrap_or(true);
        if !on_splash {
            if let Ok(url) = plain.parse() {
                let _ = win.navigate(url);
            }
        }
    });
}

fn is_splash_url(url: &tauri::Url) -> bool {
    url.scheme() == "tide-shell" || url.host_str() == Some("tide-shell.localhost")
}

/// The web app never imports Tauri: it learns the endpoint from its own query string.
/// Skipped when the webview already shows this exact URL — its WS client reconnects itself.
fn open_web_app(app: &AppHandle, inner: &Shared, endpoint: &Endpoint) {
    let base = if tauri::is_dev() { "http://localhost:5173" } else { APP_URL_BASE };
    let target = format!("{base}/?token={}&server={}{}", urlencode(&endpoint.token), urlencode(&endpoint.url), endpoint.query);
    if inner.lock().map(|i| i.navigated.as_deref() == Some(target.as_str())).unwrap_or(false) {
        eprintln!("[tide-shell] webview already on the app URL; not navigating");
        return;
    }
    let Some(win) = app.get_webview_window("main") else { return };
    match target.parse() {
        Ok(url) => {
            // the splash pinned the window to the saved theme; the app's own `system` must see the OS
            let _ = win.set_theme(None);
            if let Err(e) = win.navigate(url) {
                set_status(app, inner, "failed", Some(format!("cannot open web app ({target}): {e}")));
                return;
            }
            if let Ok(mut i) = inner.lock() {
                i.navigated = Some(target);
            }
        }
        Err(e) => set_status(app, inner, "failed", Some(format!("bad web app url {target}: {e}"))),
    }
}

fn urlencode(raw: &str) -> String {
    raw.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_splash_url_on_all_platforms() {
        assert!(is_splash_url(&"tide-shell://localhost/".parse().unwrap()));
        assert!(is_splash_url(&"http://tide-shell.localhost/?theme=dark".parse().unwrap()));
        assert!(!is_splash_url(&"tauri://localhost/".parse().unwrap()));
        assert!(!is_splash_url(&"http://tauri.localhost/".parse().unwrap()));
    }

    #[test]
    fn serving_the_splash_forgets_the_app_url() {
        let mut inner = Inner { navigated: Some("tauri://localhost/?token=t".into()), ..Inner::default() };
        inner.left_app();
        assert_eq!(inner.navigated, None);
        inner.left_app();
        assert_eq!(inner.navigated, None);
    }
}
