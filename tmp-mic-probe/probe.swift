// Prueba temporal: ¿un WKWebView en http://127.0.0.1 da acceso a getUserMedia y AudioWorklet?
import AVFoundation
import Cocoa
import WebKit

setbuf(stdout, nil)
let args = CommandLine.arguments
let url = URL(string: args[1])!
let mock = args.contains("--mock")

final class Probe: NSObject, WKUIDelegate, WKScriptMessageHandler, WKNavigationDelegate {
  func webView(
    _ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
    initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
    decisionHandler: @escaping (WKPermissionDecision) -> Void
  ) {
    // Lo mismo que hace wry 0.55.1: Grant.
    print("delegate: pedido de \(origin.protocol)://\(origin.host):\(origin.port), tipo \(type.rawValue) -> grant")
    decisionHandler(.grant)
  }
  func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
    let s = m.body as! String
    if s == "FIN" { exit(0) }
    print("js: \(s)")
  }
  func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) {
    print("navegación: \(e)")
    exit(3)
  }
}

print("macOS \(ProcessInfo.processInfo.operatingSystemVersionString)")
print("TCC micrófono (0 sin decidir, 1 restringido, 2 negado, 3 permitido): \(AVCaptureDevice.authorizationStatus(for: .audio).rawValue)")
print("entradas de audio según AVFoundation: \(AVCaptureDevice.devices(for: .audio).map { $0.localizedName })")

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let probe = Probe()
let cfg = WKWebViewConfiguration()
cfg.mediaTypesRequiringUserActionForPlayback = []
cfg.userContentController.add(probe, name: "log")
if mock {
  // Preferencia privada de WebKit: dispositivos de captura simulados (no usa ningún micrófono).
  cfg.preferences.setValue(true, forKey: "mockCaptureDevicesEnabled")
  print("con dispositivos de captura simulados de WebKit")
}
let frame = NSRect(x: 0, y: 0, width: 600, height: 400)
let web = WKWebView(frame: frame, configuration: cfg)
web.uiDelegate = probe
web.navigationDelegate = probe
let win = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
win.contentView = web
win.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
web.load(URLRequest(url: url))
DispatchQueue.main.asyncAfter(deadline: .now() + 60) {
  print("TIMEOUT de 60 s")
  exit(2)
}
app.run()
