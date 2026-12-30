//! El micrófono, para dictar: quién puede pedirlo.
//!
//! En Linux, wry no atiende `permission-request` de WebKitGTK, y sin nadie que lo atienda el pedido
//! se rechaza solo: [`install`] lo atiende y deja pasar únicamente el micrófono, y únicamente si la
//! página es la del dashboard de esta corrida. En macOS wry ya responde que sí y el permiso lo pide
//! el sistema (`Info.plist` y `Entitlements.plist`).

#[cfg(any(target_os = "linux", test))]
use tauri::Url;

/// Lo que pide una captura.
#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Capture {
    pub audio: bool,
    pub video: bool,
    /// Capturar la pantalla (`getDisplayMedia`).
    pub display: bool,
}

/// Solo audio, y solo desde la página del dashboard (`http://127.0.0.1:<puerto>`).
#[cfg(any(target_os = "linux", test))]
pub fn allow_capture(page: Option<&str>, port: u16, capture: Capture) -> bool {
    let microphone_only = capture.audio && !capture.video && !capture.display;
    microphone_only
        && page
            .and_then(|p| Url::parse(p).ok())
            .is_some_and(|url| crate::window::is_dashboard(&url, port))
}

/// Atiende los pedidos de captura de la ventana. `port` es la misma guarda que usa la navegación:
/// 0 mientras no hay dashboard. El resto de los permisos queda como estaba: rechazado.
#[cfg(target_os = "linux")]
pub fn install<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    port: std::sync::Arc<std::sync::atomic::AtomicU16>,
) -> tauri::Result<()> {
    use std::sync::atomic::Ordering;
    use webkit2gtk::glib::prelude::*;
    use webkit2gtk::{
        PermissionRequestExt, SettingsExt, UserMediaPermissionRequest,
        UserMediaPermissionRequestExt, WebViewExt,
    };

    window.with_webview(move |platform| {
        let webview = platform.inner();
        // En 2.52 ya viene prendido; en versiones anteriores, no.
        if let Some(settings) = WebViewExt::settings(&webview) {
            settings.set_enable_media_stream(true);
        }
        webview.connect_permission_request(move |view, request| {
            let Some(media) = request.downcast_ref::<UserMediaPermissionRequest>() else {
                // `false`: sigue la respuesta por defecto de WebKitGTK, que es rechazar.
                return false;
            };
            let capture = Capture {
                audio: media.is_for_audio_device(),
                video: media.is_for_video_device(),
                // SAFETY: `media` es un WebKitUserMediaPermissionRequest vivo durante la señal.
                display: unsafe {
                    webkit2gtk::ffi::webkit_user_media_permission_is_for_display_device(
                        media.as_ptr(),
                    ) != 0
                },
            };
            let page = view.uri();
            if allow_capture(page.as_deref(), port.load(Ordering::SeqCst), capture) {
                request.allow();
            } else {
                eprintln!("Rechacé un pedido de captura ({capture:?}).");
                request.deny();
            }
            true
        });
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIC: Capture = Capture {
        audio: true,
        video: false,
        display: false,
    };
    const DASHBOARD: &str = "http://127.0.0.1:4710/p/a/s/b";

    #[test]
    fn the_dashboard_can_use_the_microphone() {
        assert!(allow_capture(Some(DASHBOARD), 4710, MIC));
        assert!(allow_capture(Some("http://127.0.0.1:4710/"), 4710, MIC));
    }

    #[test]
    fn anything_but_audio_alone_is_denied() {
        for capture in [
            Capture { video: true, ..MIC },
            Capture {
                audio: false,
                video: true,
                display: false,
            },
            Capture {
                display: true,
                ..MIC
            },
            Capture {
                audio: false,
                video: false,
                display: true,
            },
            Capture {
                audio: false,
                video: false,
                display: false,
            },
        ] {
            assert!(
                !allow_capture(Some(DASHBOARD), 4710, capture),
                "{capture:?}"
            );
        }
    }

    #[test]
    fn other_pages_are_denied() {
        for page in [
            "http://127.0.0.1:4700/",
            "http://127.0.0.1/",
            "http://localhost:4710/",
            "https://127.0.0.1:4710/",
            "http://user:pw@127.0.0.1:4710/",
            "http://127.0.0.1.evil.com:4710/",
            "https://docs.claude.com/",
            "tauri://localhost/index.html",
            "about:blank",
            "data:text/html,x",
            "no es una url",
        ] {
            assert!(!allow_capture(Some(page), 4710, MIC), "{page}");
        }
        assert!(!allow_capture(None, 4710, MIC));
    }

    #[test]
    fn without_a_dashboard_port_nothing_is_allowed() {
        assert!(!allow_capture(Some(DASHBOARD), 0, MIC));
        assert!(!allow_capture(Some("http://127.0.0.1:0/"), 0, MIC));
    }
}
