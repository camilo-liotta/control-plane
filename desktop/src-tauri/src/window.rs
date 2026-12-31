//! La ventana principal: muestra el dashboard que sirve el server en `http://127.0.0.1:<puerto>/`.
//!
//! La página es remota para Tauri y no tiene IPC (capabilities vacías). La app le habla solo con
//! `initialization_script` y `eval`; la ventana no puede salir de `127.0.0.1:<puerto>`: cualquier
//! otro link se abre en el navegador del sistema.

use std::fmt;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Arc;

use tauri::webview::NewWindowResponse;

use crate::appearance;
use crate::screen::{self, Screen};
use tauri::{AppHandle, Manager, Runtime, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub const MAIN: &str = "main";
pub const DEFAULT_PORT: u16 = 4700;
pub const DEV_DEFAULT_PORT: u16 = 4710;

/// Windows: los argumentos de WebView2 de la ventana principal. Lo primero es lo que wry pasa por
/// defecto (0.55.1, `webview2/mod.rs`): al pasar los nuestros hay que repetirlo, no se suma. Lo
/// segundo deja sonar el aviso con la ventana escondida (arranque con `--hidden`) sin que nadie
/// haya tocado la página.
pub const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PortError {
    /// `CONTROL_PLANE_PORT` no es un puerto válido.
    Invalid(String),
    /// En desarrollo, el 4700 es el del dashboard de todos los días.
    Reserved(u16),
}

impl fmt::Display for PortError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(v) => write!(f, "CONTROL_PLANE_PORT=\"{v}\" no es un puerto válido."),
            Self::Reserved(p) => write!(
                f,
                "La app de desarrollo no usa el puerto {p}, el del dashboard de todos los días. \
                 Usá otro (CONTROL_PLANE_PORT=4710) o definí CONTROL_PLANE_ALLOW_4700=1."
            ),
        }
    }
}

/// De dónde sale el puerto: `CONTROL_PLANE_PORT` del entorno de la app, si no el de la shell de
/// login (el de tu `.zshrc`), si no los ajustes, si no el de siempre.
/// En desarrollo el de siempre es 4710 y el 4700 se rechaza salvo que se permita a propósito.
pub fn resolve_port(
    env_port: Option<&str>,
    login_port: Option<&str>,
    settings_port: Option<u16>,
    debug: bool,
    allow_4700: bool,
) -> Result<u16, PortError> {
    let port = match given(env_port).or(given(login_port)) {
        Some(v) => match v.parse::<u16>() {
            Ok(p) if p != 0 => p,
            _ => return Err(PortError::Invalid(v.to_string())),
        },
        None => settings_port.unwrap_or(if debug {
            DEV_DEFAULT_PORT
        } else {
            DEFAULT_PORT
        }),
    };
    if debug && port == DEFAULT_PORT && !allow_4700 {
        return Err(PortError::Reserved(port));
    }
    Ok(port)
}

fn given(v: Option<&str>) -> Option<&str> {
    v.map(str::trim).filter(|v| !v.is_empty())
}

/// Lee el puerto del entorno, de la shell de login y de los ajustes, según el tipo de build.
pub fn port_from_env(
    login_port: Option<&str>,
    settings_port: Option<u16>,
) -> Result<u16, PortError> {
    let env_port = std::env::var("CONTROL_PLANE_PORT").ok();
    let allow = std::env::var("CONTROL_PLANE_ALLOW_4700").is_ok_and(|v| v == "1");
    resolve_port(
        env_port.as_deref(),
        login_port,
        settings_port,
        cfg!(debug_assertions),
        allow,
    )
}

pub fn server_url(port: u16) -> Url {
    Url::parse(&format!("http://127.0.0.1:{port}/")).expect("URL válida")
}

/// La pantalla local de la app (carga y errores), servida por Tauri.
fn is_local_app(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        // Windows y Android sirven la app en http://tauri.localhost.
        "http" | "https" => url.host_str() == Some("tauri.localhost") && url.port().is_none(),
        _ => false,
    }
}

/// Qué hacer con una navegación de la ventana.
#[derive(Debug, PartialEq, Eq)]
pub enum Nav {
    Allow,
    /// No se navega; se abre en el navegador del sistema.
    External,
    Block,
}

/// Exactamente el dashboard de esta corrida: `http://127.0.0.1:<puerto>`, sin usuario.
pub fn is_dashboard(url: &Url, port: u16) -> bool {
    port != 0
        && url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(port)
        && url.username().is_empty()
        && url.password().is_none()
}

pub fn classify(url: &Url, port: u16) -> Nav {
    if is_dashboard(url, port) || is_local_app(url) || url.as_str() == "about:blank" {
        return Nav::Allow;
    }
    match url.scheme() {
        "http" | "https" | "mailto" => Nav::External,
        _ => Nav::Block,
    }
}

fn open_external(url: &Url) {
    if let Err(err) = tauri_plugin_opener::open_url(url.as_str(), None::<&str>) {
        eprintln!("No pude abrir {url} en el navegador: {err}");
    }
}

/// Lo que ve la web antes de cargar: que está dentro de la app, en qué versión, y el estado de la
/// transparencia con su `setAppearance` (ver `appearance`).
fn init_script<R: Runtime>(
    app: &AppHandle<R>,
    ap: &appearance::Appearance,
    enabled: bool,
) -> String {
    ap.init_script(&app.package_info().version.to_string(), enabled)
}

/// Crea la ventana principal con la pantalla local de carga. `port` es el puerto del dashboard
/// al que se deja navegar: 0 mientras no se sabe (y entonces ningún `127.0.0.1` pasa). Los
/// pedidos de la pantalla local (`/__action/…` con el token de esta corrida) van a `on_action`.
pub fn create_main<R: Runtime>(
    app: &AppHandle<R>,
    port: Arc<AtomicU16>,
    token: String,
    on_action: impl Fn(screen::Request) + Send + Sync + 'static,
) -> tauri::Result<WebviewWindow<R>> {
    let first = Screen::loading().url(&token);
    let handle = app.clone();
    let start = WebviewUrl::App(format!("index.html?{}", first.query().unwrap_or_default()).into());

    // Transparencia: el ajuste guardado decide si la ventana nace transparente (Linux) o con el
    // material del sistema (macOS); ver `appearance`.
    let enabled = app.state::<crate::AppState>().settings().translucency;
    let ap = appearance::Appearance::new(appearance::Platform::current(), enabled);
    let init = init_script(app, &ap, enabled);
    app.manage(ap.clone());

    let builder = WebviewWindowBuilder::new(app, MAIN, start);
    #[cfg(windows)]
    let builder = builder.additional_browser_args(BROWSER_ARGS);
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let builder = builder.transparent(ap.created_transparent);
    #[cfg(target_os = "macos")]
    let builder = if enabled {
        builder.effects(appearance::mac_effects())
    } else {
        builder
    };
    let page_load_ap = ap.clone();
    let page_load_handle = app.clone();
    #[cfg(target_os = "linux")]
    let media_port = port.clone();
    let window = builder
        .title("control-plane")
        .inner_size(1280.0, 820.0)
        .min_inner_size(720.0, 480.0)
        // Al iniciar sesión arranca escondida: solo la bandeja.
        .visible(!crate::startup::started_hidden())
        .initialization_script(init)
        // Si hay una versión nueva, el cartel de la web se vuelve a mandar con cada carga.
        .on_page_load(move |w, payload| {
            // El script de arranque trae el estado de cuando se creó la ventana: en cada carga se
            // vuelve a mandar el de ahora (el ajuste puede haber cambiado desde entonces).
            let enabled = page_load_handle
                .state::<crate::AppState>()
                .settings()
                .translucency;
            let _ = w.eval(page_load_ap.refresh_script(enabled));
            if payload.event() == tauri::webview::PageLoadEvent::Finished {
                crate::update::on_page_load(w.app_handle());
            }
        })
        .on_navigation(move |url| {
            // Los botones de la pantalla local: nunca se navega, y solo valen con el token.
            if screen::is_action_url(url) {
                if let Some(req) = appearance::parse_request(url, &ap.token) {
                    // `setAppearance` de la web (transparencia y tema), con su propio token.
                    let app = handle.clone();
                    let _ = handle.run_on_main_thread(move || appearance::apply(&app, req));
                } else if let Some(req) = screen::parse_action(url, &token) {
                    on_action(req);
                } else if let Some(t) = crate::update::retry_token(url) {
                    // "Reintentar" en "No se pudo actualizar" de la web (con su propio token).
                    if let Some(u) = handle.try_state::<crate::update::Updater>() {
                        u.retry(&t);
                    }
                }
                return false;
            }
            match classify(url, port.load(Ordering::SeqCst)) {
                Nav::Allow => true,
                Nav::External => {
                    open_external(url);
                    false
                }
                Nav::Block => false,
            }
        })
        .on_new_window(|url, _features| {
            // target=_blank y window.open: nunca otra ventana de la app; los links web van al
            // navegador (también los del propio dashboard, que así se abren en una pestaña).
            if matches!(url.scheme(), "http" | "https" | "mailto") {
                open_external(&url);
            }
            NewWindowResponse::Deny
        })
        .build()?;
    #[cfg(target_os = "linux")]
    crate::media::install(&window, media_port)?;
    Ok(window)
}

/// Lleva la ventana a una pantalla local.
pub fn show_screen<R: Runtime>(app: &AppHandle<R>, s: &Screen, token: &str) {
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.navigate(s.url(token));
    }
}

/// Lleva la ventana al dashboard (la guarda ya tiene que tener este puerto).
pub fn show_dashboard<R: Runtime>(app: &AppHandle<R>, port: u16) {
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.navigate(server_url(port));
    }
}

/// Abre una URL en el navegador del sistema.
pub fn open_in_browser(url: &str) {
    if let Ok(u) = Url::parse(url) {
        open_external(&u);
    }
}

/// Muestra la ventana principal y le da foco (desde la bandeja, otra instancia o una notificación).
pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    show_main_with(app, None);
}

/// Como [`show_main`], con el token de activación de quien la pidió (una segunda apertura o el clic
/// en una notificación): GNOME en Wayland solo le da foco a una ventana con token. Linux, y en el
/// hilo principal (GTK).
pub fn show_main_with<R: Runtime>(app: &AppHandle<R>, _token: Option<&str>) {
    if let Some(w) = app.get_webview_window(MAIN) {
        #[cfg(target_os = "linux")]
        if let (Some(token), Ok(gtk)) = (_token, w.gtk_window()) {
            use gtk::prelude::GtkWindowExt;
            gtk.set_startup_id(token);
        }
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Cerrar la ventana: con el ícono a la vista, se esconde (la primera vez, con un aviso de dónde
/// quedó la app); sin ícono (GNOME sin extensión de bandeja) no habría cómo volver ni cómo salir,
/// así que es salir, con la decisión de "Al salir".
pub fn close_main<R: Runtime>(app: &AppHandle<R>) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let mac = cfg!(target_os = "macos");
    match crate::policy::close_action(mac || tray_visible()) {
        crate::policy::Close::Quit => {
            eprintln!("Cerraron la ventana y no hay ícono en la barra: salgo.");
            if let Some(s) = app.try_state::<crate::sidecar::Sidecar>() {
                s.quit_from_close();
            }
            app.exit(0);
        }
        crate::policy::Close::Hide => {
            if let Some(w) = app.get_webview_window(MAIN) {
                let _ = w.hide();
            }
            let state = app.state::<crate::AppState>();
            if !state.settings().close_hint_shown {
                state.update_settings(|s| s.close_hint_shown = true);
                app.dialog()
                    .message(crate::policy::close_hint(mac))
                    .title("control-plane sigue abierta")
                    .kind(MessageDialogKind::Info)
                    .buttons(MessageDialogButtons::OkCustom("Entendido".into()))
                    .show(|_| {});
            }
        }
    }
}

/// ¿Se ve el ícono de la app en la barra? En Linux, si hay quien muestre los íconos de
/// StatusNotifier (en GNOME, la extensión AppIndicator). Sin bus o sin respuesta a tiempo, se
/// supone que sí (lo de siempre: esconder la ventana).
pub fn tray_visible() -> bool {
    #[cfg(target_os = "linux")]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(status_notifier_host());
        });
        match rx.recv_timeout(std::time::Duration::from_millis(800)) {
            Ok(Some(visible)) => visible,
            _ => true,
        }
    }
    #[cfg(not(target_os = "linux"))]
    true
}

/// `Some(false)`: no hay `StatusNotifierWatcher`, o no tiene un host que muestre los íconos.
/// `None`: no se pudo saber.
#[cfg(target_os = "linux")]
fn status_notifier_host() -> Option<bool> {
    const WATCHER: &str = "org.kde.StatusNotifierWatcher";
    let conn = zbus::blocking::Connection::session().ok()?;
    let dbus = zbus::blocking::fdo::DBusProxy::new(&conn).ok()?;
    let name = zbus::names::BusName::try_from(WATCHER).ok()?;
    if !dbus.name_has_owner(name).ok()? {
        return Some(false);
    }
    let watcher =
        zbus::blocking::Proxy::new(&conn, WATCHER, "/StatusNotifierWatcher", WATCHER).ok()?;
    watcher
        .get_property::<bool>("IsStatusNotifierHostRegistered")
        .ok()
}

/// Una ruta interna del dashboard (`/p/<id>`, `/p/<id>/s/<id>`); nada de URLs ni `//host`.
pub fn is_route(href: &str) -> bool {
    href.starts_with('/')
        && !href.starts_with("//")
        && !href.contains('\\')
        && !href.chars().any(char::is_control)
}

/// Muestra la ventana y lleva el dashboard a `href` sin recargar (lo resuelve la web con
/// `window.__cpDesktop.open`). Lo usan el clic en una notificación y el menú de proyectos.
pub fn open_route<R: Runtime>(app: &AppHandle<R>, href: &str) -> bool {
    if !is_route(href) {
        return false;
    }
    show_main(app);
    let Some(w) = app.get_webview_window(MAIN) else {
        return false;
    };
    let arg = serde_json::to_string(href).expect("un string siempre se serializa");
    w.eval(format!("window.__cpDesktop?.open({arg})")).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn browser_args_keep_the_webview2_defaults_and_allow_autoplay() {
        // Lo que wry 0.55 pasa por defecto, tal cual: al pisar los argumentos hay que repetirlo.
        let wry_default = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";
        assert!(BROWSER_ARGS.starts_with(wry_default), "{BROWSER_ARGS}");
        let flags: Vec<&str> = BROWSER_ARGS.split_whitespace().collect();
        assert_eq!(flags.len(), 2, "{BROWSER_ARGS}");
        assert_eq!(flags[0], wry_default);
        assert_eq!(flags[1], "--autoplay-policy=no-user-gesture-required");
    }

    #[test]
    fn port_sources_in_order() {
        assert_eq!(
            resolve_port(Some("4800"), None, Some(4900), false, false),
            Ok(4800)
        );
        assert_eq!(resolve_port(None, None, Some(4900), false, false), Ok(4900));
        assert_eq!(resolve_port(None, None, None, false, false), Ok(4700));
        assert_eq!(resolve_port(None, None, None, true, false), Ok(4710));
        assert_eq!(resolve_port(Some("  "), None, None, true, false), Ok(4710));
    }

    #[test]
    fn login_port_comes_after_the_app_env() {
        assert_eq!(
            resolve_port(None, Some("4712"), Some(4900), false, false),
            Ok(4712)
        );
        assert_eq!(
            resolve_port(Some("4711"), Some("4712"), None, false, false),
            Ok(4711)
        );
        assert_eq!(
            resolve_port(Some(" "), Some("4712"), None, true, false),
            Ok(4712)
        );
        assert!(matches!(
            resolve_port(None, Some("x"), None, false, false),
            Err(PortError::Invalid(_))
        ));
        assert_eq!(
            resolve_port(None, Some("4700"), None, true, false),
            Err(PortError::Reserved(4700))
        );
    }

    #[test]
    fn invalid_env_port_is_an_error() {
        for v in ["abc", "0", "70000", "-1", "4710x"] {
            assert!(
                matches!(
                    resolve_port(Some(v), None, None, false, false),
                    Err(PortError::Invalid(_))
                ),
                "{v}"
            );
        }
    }

    #[test]
    fn debug_refuses_4700_unless_allowed() {
        assert_eq!(
            resolve_port(Some("4700"), None, None, true, false),
            Err(PortError::Reserved(4700))
        );
        assert_eq!(
            resolve_port(None, None, Some(4700), true, false),
            Err(PortError::Reserved(4700))
        );
        assert_eq!(resolve_port(Some("4700"), None, None, true, true), Ok(4700));
        assert_eq!(
            resolve_port(Some("4700"), None, None, false, false),
            Ok(4700)
        );
    }

    #[test]
    fn only_the_exact_dashboard_origin_is_allowed() {
        assert_eq!(classify(&url("http://127.0.0.1:4710/"), 4710), Nav::Allow);
        assert_eq!(
            classify(&url("http://127.0.0.1:4710/p/a/s/b?x=1#y"), 4710),
            Nav::Allow
        );
        assert_eq!(
            classify(&url("tauri://localhost/index.html"), 4710),
            Nav::Allow
        );
        assert_eq!(classify(&url("about:blank"), 4710), Nav::Allow);
        // Otros puertos, hosts y variantes van al navegador (no a la ventana).
        for s in [
            "http://127.0.0.1:4700/",
            "http://127.0.0.1/",
            "http://localhost:4710/",
            "http://[::1]:4710/",
            "https://127.0.0.1:4710/",
            "http://127.0.0.1.evil.com:4710/",
            "http://user:pw@127.0.0.1:4710/",
            "http://tauri.localhost:4710/",
            "https://docs.claude.com/",
        ] {
            assert_eq!(classify(&url(s), 4710), Nav::External, "{s}");
        }
        for s in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<b>x</b>",
            "tauri://evil/index.html",
            "ftp://127.0.0.1:4710/",
        ] {
            assert_eq!(classify(&url(s), 4710), Nav::Block, "{s}");
        }
    }

    #[test]
    fn host_with_port_lookalikes_do_not_even_parse() {
        assert!(Url::parse("http://127.0.0.1:4710.evil.com/").is_err());
    }

    #[test]
    fn no_port_means_no_dashboard() {
        assert_eq!(classify(&url("http://127.0.0.1:4710/"), 0), Nav::External);
        assert_eq!(classify(&url("http://127.0.0.1:0/"), 0), Nav::External);
    }

    #[test]
    fn routes_are_internal_paths_only() {
        assert!(is_route("/p/abc/s/def"));
        assert!(is_route("/"));
        for s in [
            "",
            "p/abc",
            "//evil.com",
            "/\\evil.com",
            "http://x",
            "/a\nb",
            "javascript:x",
        ] {
            assert!(!is_route(s), "{s:?}");
        }
    }
}
