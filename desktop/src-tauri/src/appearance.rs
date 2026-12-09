//! Transparencia de la ventana: vibrancy en macOS y ventana translúcida en Linux.
//!
//! Lo que se ve translúcido es el "lienzo" de la web (la barra lateral y el marco del panel
//! principal); el panel principal queda opaco. Esta parte (la app) deja la ventana lista y le dice
//! a la web qué hay activo; la web decide qué pinta con `rgba`.
//!
//! - **macOS**: la ventana siempre se crea transparente (después no se puede cambiar) y, con el ajuste
//!   prendido, lleva el material de barra lateral (`NSVisualEffectView`, que sigue el estado activo
//!   de la ventana). Prender y apagar el ajuste pone o saca el material al toque. La barra de título
//!   queda la normal: con una superpuesta la ventana solo se arrastra con `data-tauri-drag-region`,
//!   que necesita IPC en la página, y la app no se lo da a nadie.
//! - **Linux**: la ventana es transparente (visual RGBA) solo si el ajuste estaba prendido al crearla;
//!   GTK no deja cambiarlo después. Sin desenfoque: GNOME no tiene un protocolo de blur para apps.
//! - **Windows**: sin transparencia.
//!
//! La web le habla a la app **sin IPC**, como el "Reintentar" de la actualización: `setAppearance`
//! navega a `tauri://localhost/__action/appearance?t=<token>&…`, la guarda de navegación de la
//! ventana la intercepta y cancela. El token es de esta corrida y solo sirve para esto (no es el de
//! la pantalla local, que lanza y detiene el server).

use serde_json::json;
use tauri::{AppHandle, Manager, Runtime, Url};

pub const ACTION_PATH: &str = "/__action/appearance";

/// Evento de `window` que la web escucha para repintarse cuando cambia algo.
pub const EVENT: &str = "cp-desktop-appearance";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Macos,
    Linux,
    Windows,
}

impl Platform {
    pub fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::Macos
        } else if cfg!(windows) {
            Self::Windows
        } else {
            Self::Linux
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Macos => "macos",
            Self::Linux => "linux",
            Self::Windows => "windows",
        }
    }

    /// ¿Hay transparencia en esta plataforma?
    pub fn supports_translucency(self) -> bool {
        !matches!(self, Self::Windows)
    }
}

/// Lo que está activo ahora en la ventana.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// macOS: material de barra lateral del sistema.
    Vibrancy,
    /// Linux: ventana transparente (la web pone el lienzo semitransparente).
    Transparent,
}

impl Mode {
    pub fn id(self) -> &'static str {
        match self {
            Self::Vibrancy => "vibrancy",
            Self::Transparent => "transparent",
        }
    }
}

/// El ajuste "Transparencia" de fábrica: prendido donde hay, apagado donde no.
pub fn default_enabled(platform: Platform) -> bool {
    platform.supports_translucency()
}

/// ¿Se crea la ventana transparente? macOS siempre (el material se pone y se saca después);
/// Linux solo con el ajuste prendido, porque no se puede cambiar después de crearla.
pub fn window_transparent(platform: Platform, enabled: bool) -> bool {
    match platform {
        Platform::Macos => true,
        Platform::Linux => enabled,
        Platform::Windows => false,
    }
}

/// Lo que está activo con este ajuste, en una ventana creada con `window_transparent`.
pub fn active_mode(platform: Platform, enabled: bool, created_transparent: bool) -> Option<Mode> {
    match platform {
        Platform::Macos if enabled => Some(Mode::Vibrancy),
        Platform::Linux if enabled && created_transparent => Some(Mode::Transparent),
        _ => None,
    }
}

/// El tema que la web le pide a la ventana.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Theme {
    Light,
    Dark,
}

/// Lo que pide `setAppearance`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Request {
    pub theme: Option<Theme>,
    pub translucency: Option<bool>,
}

/// Es una URL de este pedido (válido o no): nunca se navega a ella.
pub fn is_appearance_url(url: &Url) -> bool {
    crate::screen::is_action_url(url) && url.path() == ACTION_PATH
}

/// El pedido de `setAppearance`: viene de la app (`tauri://localhost`), con el token de esta corrida.
/// Lo que no se entiende se ignora; sin nada válido, `None`.
pub fn parse_request(url: &Url, token: &str) -> Option<Request> {
    if !is_appearance_url(url) || token.is_empty() {
        return None;
    }
    let mut ok = false;
    let mut req = Request::default();
    for (k, v) in url.query_pairs() {
        match (k.as_ref(), v.as_ref()) {
            ("t", t) => ok = t == token,
            ("theme", "light") => req.theme = Some(Theme::Light),
            ("theme", "dark") => req.theme = Some(Theme::Dark),
            ("tr", "1") => req.translucency = Some(true),
            ("tr", "0") => req.translucency = Some(false),
            _ => {}
        }
    }
    (ok && (req.theme.is_some() || req.translucency.is_some())).then_some(req)
}

/// Estado de la corrida (`app.state::<Appearance>()`).
#[derive(Debug, Clone)]
pub struct Appearance {
    pub platform: Platform,
    /// El token de `setAppearance`.
    pub token: String,
    /// Si la ventana se creó transparente (Linux: no se puede cambiar después).
    pub created_transparent: bool,
}

impl Appearance {
    pub fn new(platform: Platform, enabled: bool) -> Self {
        Self {
            platform,
            token: crate::screen::random_hex(),
            created_transparent: window_transparent(platform, enabled),
        }
    }

    pub fn mode(&self, enabled: bool) -> Option<Mode> {
        active_mode(self.platform, enabled, self.created_transparent)
    }

    /// La URL a la que navega `setAppearance` (sin los parámetros del pedido).
    fn action_url(&self) -> String {
        let mut url = crate::screen::local_base();
        url.set_path(ACTION_PATH);
        url.query_pairs_mut().append_pair("t", &self.token);
        url.to_string()
    }

    /// Lo que la web lee en `window.__CONTROL_PLANE_DESKTOP__` (menos `version` y `setAppearance`).
    fn state(&self, enabled: bool) -> serde_json::Value {
        json!({
            "translucency": self.mode(enabled).map(Mode::id),
            "translucencyEnabled": enabled,
            // Barra de título normal en macOS: no hay semáforos superpuestos que esquivar.
            "titleBarInset": serde_json::Value::Null,
        })
    }

    /// El script de arranque: crea `window.__CONTROL_PLANE_DESKTOP__` antes de que cargue la página.
    pub fn init_script(&self, version: &str, enabled: bool) -> String {
        let mut state = self.state(enabled);
        state["version"] = json!(version);
        state["platform"] = json!(self.platform.id());
        let url = json!(self.action_url());
        // La propiedad es de solo lectura; sus campos de estado los reescribe `refresh_script`.
        format!(
            "(() => {{ const d = {state}; const base = {url};\n\
             d.setAppearance = (a) => {{\n\
               if (!a || typeof a !== 'object') return;\n\
               const q = [];\n\
               if (a.theme === 'light' || a.theme === 'dark') q.push('theme=' + a.theme);\n\
               if (typeof a.translucency === 'boolean') q.push('tr=' + (a.translucency ? 1 : 0));\n\
               if (q.length) window.location.href = base + '&' + q.join('&');\n\
             }};\n\
             Object.defineProperty(window, '__CONTROL_PLANE_DESKTOP__', {{ value: d, enumerable: true }}); }})();"
        )
    }

    /// Actualiza el estado que ve la web y le avisa (después de un cambio y en cada carga de página,
    /// porque el script de arranque trae el estado de cuando se creó la ventana).
    pub fn refresh_script(&self, enabled: bool) -> String {
        let state = self.state(enabled);
        format!(
            "{{ const d = window.__CONTROL_PLANE_DESKTOP__; if (d) {{ Object.assign(d, {state}); \
             window.dispatchEvent(new CustomEvent('{EVENT}')); }} }}"
        )
    }
}

/// Aplica un pedido de la web: guarda el ajuste, pone o saca el material (macOS), cambia el tema de
/// la ventana (macOS: el material sigue su apariencia) y le avisa a la web. En el hilo principal.
pub fn apply<R: Runtime>(app: &AppHandle<R>, req: Request) {
    let state = app.state::<crate::AppState>();
    if let Some(on) = req.translucency {
        state.update_settings(|s| s.translucency = on);
    }
    let enabled = state.settings().translucency;
    let ap = app.state::<Appearance>();
    let Some(w) = app.get_webview_window(crate::window::MAIN) else {
        return;
    };
    // Todo esto compila en cualquier plataforma (para que clippy lo revise en Linux), pero solo
    // corre en macOS: ahí el material sigue la apariencia de la ventana.
    if ap.platform == Platform::Macos {
        if let Some(theme) = req.theme {
            let _ = w.set_theme(Some(match theme {
                Theme::Light => tauri::Theme::Light,
                Theme::Dark => tauri::Theme::Dark,
            }));
        }
        if req.translucency.is_some() {
            let _ = w.set_effects(ap.mode(enabled).map(|_| mac_effects()));
        }
    }
    let _ = w.eval(ap.refresh_script(enabled));
}

/// macOS: el material de barra lateral, que sigue el estado activo de la ventana.
pub fn mac_effects() -> tauri::utils::config::WindowEffectsConfig {
    use tauri::window::{Effect, EffectState, EffectsBuilder};
    EffectsBuilder::new()
        .effect(Effect::Sidebar)
        .state(EffectState::FollowsWindowActiveState)
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    fn ap(platform: Platform, enabled: bool) -> Appearance {
        Appearance {
            platform,
            token: "t0k".into(),
            created_transparent: window_transparent(platform, enabled),
        }
    }

    #[test]
    fn the_mac_material_is_the_sidebar_following_the_window() {
        let e = serde_json::to_value(mac_effects()).unwrap();
        assert_eq!(e["effects"], json!(["sidebar"]), "{e}");
        assert_eq!(e["state"], json!("followsWindowActiveState"), "{e}");
    }

    #[test]
    fn on_by_default_where_there_is_translucency() {
        assert!(default_enabled(Platform::Macos));
        assert!(default_enabled(Platform::Linux));
        assert!(!default_enabled(Platform::Windows));
    }

    #[test]
    fn what_is_active_per_platform() {
        // macOS: siempre transparente, el material va con el ajuste y al toque.
        assert!(window_transparent(Platform::Macos, false));
        assert_eq!(
            active_mode(Platform::Macos, true, true),
            Some(Mode::Vibrancy)
        );
        assert_eq!(active_mode(Platform::Macos, false, true), None);
        // Linux: la ventana se crea transparente solo con el ajuste prendido.
        assert!(window_transparent(Platform::Linux, true));
        assert!(!window_transparent(Platform::Linux, false));
        assert_eq!(
            active_mode(Platform::Linux, true, true),
            Some(Mode::Transparent)
        );
        // Prendido ahora pero creada opaca: se aplica al reabrir.
        assert_eq!(active_mode(Platform::Linux, true, false), None);
        // Apagado ahora con la ventana transparente: la web pinta opaco, no hay modo activo.
        assert_eq!(active_mode(Platform::Linux, false, true), None);
        // Windows: nunca.
        assert!(!window_transparent(Platform::Windows, true));
        assert_eq!(active_mode(Platform::Windows, true, false), None);
    }

    #[test]
    fn parses_only_valid_requests_with_the_token() {
        let ok = |s: &str| parse_request(&url(s), "t0k");
        assert_eq!(
            ok("tauri://localhost/__action/appearance?t=t0k&theme=dark&tr=0"),
            Some(Request {
                theme: Some(Theme::Dark),
                translucency: Some(false)
            })
        );
        assert_eq!(
            ok("tauri://localhost/__action/appearance?t=t0k&tr=1"),
            Some(Request {
                theme: None,
                translucency: Some(true)
            })
        );
        assert_eq!(
            ok("tauri://localhost/__action/appearance?theme=light&t=t0k&x=1"),
            Some(Request {
                theme: Some(Theme::Light),
                translucency: None
            })
        );
        for bad in [
            // sin token, token ajeno o sin nada que pedir
            "tauri://localhost/__action/appearance?theme=dark",
            "tauri://localhost/__action/appearance?t=otro&theme=dark",
            "tauri://localhost/__action/appearance?t=t0k",
            "tauri://localhost/__action/appearance?t=t0k&theme=rojo&tr=2",
            // otra acción, otra ruta u otro origen
            "tauri://localhost/__action/retry?t=t0k&theme=dark",
            "tauri://localhost/__action/appearance/x?t=t0k&theme=dark",
            "http://127.0.0.1:4700/__action/appearance?t=t0k&theme=dark",
        ] {
            assert_eq!(ok(bad), None, "{bad}");
        }
        assert_eq!(
            parse_request(
                &url("tauri://localhost/__action/appearance?t=&theme=dark"),
                ""
            ),
            None
        );
    }

    #[test]
    fn the_token_of_the_local_screen_is_not_this_one() {
        // El token de la pantalla local (que lanza y detiene el server) no sirve acá y viceversa.
        let a = ap(Platform::Linux, true);
        let screen_url = url("tauri://localhost/__action/launch?t=t0k");
        assert!(!is_appearance_url(&screen_url));
        assert_eq!(
            crate::screen::parse_action(&url(&a.action_url()), &a.token),
            None
        );
    }

    #[test]
    fn init_script_declares_the_contract() {
        let s = ap(Platform::Linux, true).init_script("1.2.3", true);
        for part in [
            "\"version\":\"1.2.3\"",
            "\"platform\":\"linux\"",
            "\"translucency\":\"transparent\"",
            "\"translucencyEnabled\":true",
            "\"titleBarInset\":null",
            "setAppearance",
            "tauri://localhost/__action/appearance?t=t0k",
        ] {
            assert!(s.contains(part), "{part}\n{s}");
        }
        // Apagado, o prendido en una ventana creada opaca: nada activo.
        let off = ap(Platform::Macos, false).init_script("1.0.0", false);
        assert!(
            off.contains("\"translucency\":null") && off.contains("\"translucencyEnabled\":false")
        );
        let reopen = Appearance {
            created_transparent: false,
            ..ap(Platform::Linux, true)
        }
        .init_script("1.0.0", true);
        assert!(
            reopen.contains("\"translucency\":null")
                && reopen.contains("\"translucencyEnabled\":true")
        );
        let win = ap(Platform::Windows, false).init_script("1.0.0", false);
        assert!(win.contains("\"platform\":\"windows\"") && win.contains("\"translucency\":null"));
    }

    #[test]
    fn refresh_script_updates_the_state_and_notifies() {
        let s = ap(Platform::Macos, true).refresh_script(false);
        assert!(s.contains("\"translucency\":null") && s.contains("\"translucencyEnabled\":false"));
        assert!(s.contains(EVENT) && s.contains("Object.assign"));
        assert!(
            !s.contains("t0k"),
            "el token no se repite fuera del script de arranque"
        );
    }

    #[test]
    fn init_script_is_valid_javascript() {
        // Con node a mano (si hay): el script de arranque y el de refresco parsean y se comportan.
        let Ok(node) = std::process::Command::new("node").arg("--version").output() else {
            return;
        };
        if !node.status.success() {
            return;
        }
        let a = ap(Platform::Linux, true);
        let program = format!(
            "const events = []; const win = {{ location: {{ href: '' }}, dispatchEvent: (e) => events.push(e.type) }};\n\
             globalThis.window = win; globalThis.CustomEvent = class {{ constructor(t) {{ this.type = t }} }};\n\
             {init}\n\
             const d = window.__CONTROL_PLANE_DESKTOP__;\n\
             if (d.platform !== 'linux' || d.translucency !== 'transparent') throw new Error('estado');\n\
             d.setAppearance({{ theme: 'dark', translucency: false }});\n\
             if (!/^tauri:\\/\\/localhost\\/__action\\/appearance\\?t=t0k&theme=dark&tr=0$/.test(window.location.href)) throw new Error(window.location.href);\n\
             window.location.href = ''; d.setAppearance({{ theme: 'rojo' }}); d.setAppearance(null);\n\
             if (window.location.href !== '') throw new Error('navegó sin nada válido');\n\
             {refresh}\n\
             if (d.translucency !== null || d.translucencyEnabled !== false || events.join() !== '{EVENT}') throw new Error('refresh');\n",
            init = a.init_script("1.0.0", true),
            refresh = a.refresh_script(false),
        );
        let out = std::process::Command::new("node")
            .arg("-e")
            .arg(&program)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
}
