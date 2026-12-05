// KulisWindow.swift - the macOS window for Kulis: one native window (WKWebView) around the local dashboard.
//
// Built by `kulis install-app` (src/desktop.js) into ~/Applications/Kulis.app. Not used on other platforms.
//
// What it does:
//   1. Reads Contents/Resources/launch.json: { node, script, port } written by the installer.
//   2. If a Kulis server already answers on that port, shows it. Otherwise starts `node <script> serve`
//      as a child, reads the "listening on http://127.0.0.1:<port>" line from its stdout and shows that.
//   3. Quitting the app (or closing the window) stops the child it started. A server it did not start is left alone.
//
// Invariants:
//   - Loads only http://127.0.0.1:<port>. Any other navigation is handed to the default browser.
//   - Read-only like the rest of Kulis: this file starts and stops the Kulis server and nothing else.
//   - `--make-icon <dir>` renders the icon PNGs for iconutil and exits without opening a window.

import Cocoa
import WebKit

let INK = NSColor(srgbRed: 0x0d / 255.0, green: 0x0b / 255.0, blue: 0x14 / 255.0, alpha: 1)

// MARK: - Icon rendering (same mark as the favicon in web/index.html, on a 32-unit grid)

func drawMark(in size: CGFloat) {
    let inset = size * 0.1, s = (size - inset * 2) / 32.0
    // SVG coordinates have y pointing down; AppKit's point up.
    func p(_ x: CGFloat, _ y: CGFloat) -> NSPoint { NSPoint(x: inset + x * s, y: inset + (32 - y) * s) }
    let plate = NSBezierPath(roundedRect: NSRect(x: inset, y: inset, width: 32 * s, height: 32 * s), xRadius: 7.2 * s, yRadius: 7.2 * s)
    NSColor(srgbRed: 0x14 / 255.0, green: 0x12 / 255.0, blue: 0x1c / 255.0, alpha: 1).setFill(); plate.fill()
    let curtain = NSBezierPath()
    curtain.move(to: p(4, 5)); curtain.line(to: p(28, 5)); curtain.line(to: p(28, 8))
    curtain.curve(to: p(20, 13), controlPoint1: p(24, 8), controlPoint2: p(24, 13))
    curtain.curve(to: p(12, 8), controlPoint1: p(16, 13), controlPoint2: p(16, 8))
    curtain.curve(to: p(4, 13), controlPoint1: p(8, 8), controlPoint2: p(8, 13))
    curtain.close()
    NSColor(srgbRed: 0xc8 / 255.0, green: 0x34 / 255.0, blue: 0x4a / 255.0, alpha: 1).setFill(); curtain.fill()
    let c = p(16, 22), r = 4 * s
    NSColor(srgbRed: 0xf0 / 255.0, green: 0x8a / 255.0, blue: 0x5d / 255.0, alpha: 1).setFill()
    NSBezierPath(ovalIn: NSRect(x: c.x - r, y: c.y - r, width: r * 2, height: r * 2)).fill()
}

func writeIconset(to dir: String) -> Bool {
    let fm = FileManager.default
    try? fm.createDirectory(atPath: dir, withIntermediateDirectories: true)
    for (name, px) in [("16x16", 16), ("16x16@2x", 32), ("32x32", 32), ("32x32@2x", 64), ("128x128", 128), ("128x128@2x", 256), ("256x256", 256), ("256x256@2x", 512), ("512x512", 512), ("512x512@2x", 1024)] {
        guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
              let ctx = NSGraphicsContext(bitmapImageRep: rep) else { return false }
        NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current = ctx
        drawMark(in: CGFloat(px))
        NSGraphicsContext.restoreGraphicsState()
        guard let png = rep.representation(using: .png, properties: [:]) else { return false }
        do { try png.write(to: URL(fileURLWithPath: "\(dir)/icon_\(name).png")) } catch { return false }
    }
    return true
}

// MARK: - App

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, NSWindowDelegate {
    var window: NSWindow!
    var web: WKWebView!
    var child: Process?            // only set when this app started the server
    var base: URL?                 // http://127.0.0.1:<port>, set once the server is known
    var stderrTail = ""
    var quitting = false

    func applicationDidFinishLaunching(_ note: Notification) {
        buildMenu()
        let cfg = WKWebViewConfiguration()
        web = WKWebView(frame: .zero, configuration: cfg)
        web.navigationDelegate = self
        web.setValue(false, forKey: "drawsBackground") // no white flash before the page paints
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1360, height: 860), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.title = "Kulis"
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.backgroundColor = INK
        window.appearance = NSAppearance(named: .darkAqua)
        window.minSize = NSSize(width: 760, height: 520)
        window.delegate = self
        // The page has no drag region of its own, so keep the real title bar above the web view.
        let holder = NSView()
        holder.addSubview(web)
        web.translatesAutoresizingMaskIntoConstraints = false
        window.contentView = holder
        let guide = window.contentLayoutGuide as! NSLayoutGuide
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: guide.topAnchor), web.bottomAnchor.constraint(equalTo: holder.bottomAnchor),
            web.leadingAnchor.constraint(equalTo: holder.leadingAnchor), web.trailingAnchor.constraint(equalTo: holder.trailingAnchor),
        ])
        window.center()
        window.setFrameAutosaveName("KulisMain")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        note_("Raising the curtain…", detail: "")
        start()
    }

    // MARK: server

    func start() {
        guard let url = Bundle.main.url(forResource: "launch", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let cfg = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let node = cfg["node"] as? String, let script = cfg["script"] as? String else {
            note_("Kulis is not installed correctly.", detail: "Run `kulis install-app` again from the Kulis folder."); return
        }
        let port = (cfg["port"] as? Int) ?? 4317
        let extra = Array(CommandLine.arguments.dropFirst()).filter { !$0.hasPrefix("-psn") && !$0.hasPrefix("-NS") && !$0.hasPrefix("-Apple") }
        let wantsOwn = extra.contains("--demo") || extra.contains("--port") // explicit flags always get their own server
        probe(port: port) { alive in
            if alive && !wantsOwn { self.show(port: port); return }
            guard FileManager.default.isExecutableFile(atPath: node), FileManager.default.fileExists(atPath: script) else {
                self.note_("Kulis cannot find its files.", detail: "The Kulis folder or Node moved. Run `kulis install-app` again from the Kulis folder."); return
            }
            var args = [script, "serve"] + extra
            // The usual port is taken by something that is not Kulis (or by a non-demo Kulis): let the OS pick one.
            if !extra.contains("--port") && (alive || self.portBusy(port)) { args += ["--port", "0"] }
            self.spawn(node: node, args: args)
        }
    }

    func spawn(node: String, args: [String]) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = args
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin:" + (env["PATH"] ?? "") // Finder launches have a bare PATH; osascript lives in /usr/bin
        p.environment = env
        let out = Pipe(), err = Pipe()
        p.standardOutput = out; p.standardError = err
        var buf = ""
        out.fileHandleForReading.readabilityHandler = { h in
            guard let s = String(data: h.availableData, encoding: .utf8), !s.isEmpty else { return }
            buf += s
            if self.base == nil, let r = buf.range(of: #"http://127\.0\.0\.1:(\d+)"#, options: .regularExpression),
               let port = Int(buf[r].split(separator: ":").last ?? "") {
                DispatchQueue.main.async { self.show(port: port) }
            }
            if buf.count > 8000 { buf = String(buf.suffix(2000)) }
        }
        err.fileHandleForReading.readabilityHandler = { h in
            guard let s = String(data: h.availableData, encoding: .utf8), !s.isEmpty else { return }
            DispatchQueue.main.async { self.stderrTail = String((self.stderrTail + s).suffix(600)) }
        }
        p.terminationHandler = { proc in
            DispatchQueue.main.async {
                if self.quitting { return }
                self.child = nil; self.base = nil
                self.note_("The Kulis server stopped.", detail: self.stderrTail.isEmpty ? "Exit code \(proc.terminationStatus). Quit and open Kulis again." : self.stderrTail)
            }
        }
        do { try p.run(); child = p } catch { note_("Kulis could not start Node.", detail: error.localizedDescription) }
    }

    func show(port: Int) {
        guard base == nil, let u = URL(string: "http://127.0.0.1:\(port)/") else { return }
        base = u
        web.load(URLRequest(url: u))
    }

    /// True when a Kulis server answers /api/health on the port.
    func probe(port: Int, done: @escaping (Bool) -> Void) {
        guard let u = URL(string: "http://127.0.0.1:\(port)/api/health") else { done(false); return }
        var req = URLRequest(url: u); req.timeoutInterval = 1.2
        URLSession.shared.dataTask(with: req) { data, resp, _ in
            let ok = (resp as? HTTPURLResponse)?.statusCode == 200 && (data.flatMap { String(data: $0, encoding: .utf8) }?.contains("adapters") ?? false)
            DispatchQueue.main.async { done(ok) }
        }.resume()
    }

    /// True when something already listens on the loopback port (bind fails).
    func portBusy(_ port: Int) -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0); if fd < 0 { return false }
        defer { close(fd) }
        var one: Int32 = 1; setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
        var addr = sockaddr_in(); addr.sin_family = sa_family_t(AF_INET); addr.sin_port = in_port_t(port).bigEndian; addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        let r = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
        return r != 0
    }

    // MARK: window content

    /// A plain message page in the theatre colours, used while starting and for errors.
    func note_(_ title: String, detail: String) {
        func esc(_ s: String) -> String { s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;") }
        let html = """
        <!doctype html><meta charset="utf-8"><body style="margin:0;height:100vh;display:grid;place-items:center;background:#0d0b14;color:#ece8f5;font:15px -apple-system,sans-serif">
        <div style="text-align:center;max-width:560px;padding:24px"><div style="font:700 30px 'Bodoni 72',Didot,Georgia,serif">\(esc(title))</div>
        <pre style="white-space:pre-wrap;color:#9a93b0;font:12px ui-monospace,Menlo,monospace;margin-top:14px">\(esc(detail))</pre></div>
        """
        web.loadHTMLString(html, baseURL: nil)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let u = action.request.url else { decisionHandler(.cancel); return }
        let local = u.scheme == "about" || (u.host == "127.0.0.1" && u.port == base?.port)
        if local { decisionHandler(.allow) } else { NSWorkspace.shared.open(u); decisionHandler(.cancel) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        // The server printed its address a moment before it accepted connections: try once more.
        if let u = base { DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self.web.load(URLRequest(url: u)) } }
    }

    @objc func reload(_ sender: Any?) { if let u = base { web.load(URLRequest(url: u)) } }

    // MARK: lifecycle

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ note: Notification) {
        quitting = true
        if let p = child, p.isRunning { p.terminate() } // SIGTERM: the server closes its watchers and exits
    }

    func buildMenu() {
        let main = NSMenu()
        func add(_ title: String, _ items: [NSMenuItem]) { let m = NSMenu(title: title); items.forEach { m.addItem($0) }; let i = NSMenuItem(); i.submenu = m; main.addItem(i) }
        func item(_ t: String, _ sel: Selector?, _ key: String, target: AnyObject? = nil) -> NSMenuItem { let i = NSMenuItem(title: t, action: sel, keyEquivalent: key); i.target = target; return i }
        add("Kulis", [item("About Kulis", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), ""), .separator(),
                      item("Hide Kulis", #selector(NSApplication.hide(_:)), "h"), .separator(), item("Quit Kulis", #selector(NSApplication.terminate(_:)), "q")])
        add("Edit", [item("Copy", #selector(NSText.copy(_:)), "c"), item("Paste", #selector(NSText.paste(_:)), "v"), item("Select All", #selector(NSText.selectAll(_:)), "a")])
        add("View", [item("Reload", #selector(reload(_:)), "r", target: self), item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f")])
        add("Window", [item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"), item("Close", #selector(NSWindow.performClose(_:)), "w")])
        NSApp.mainMenu = main
    }
}

if let i = CommandLine.arguments.firstIndex(of: "--make-icon"), i + 1 < CommandLine.arguments.count {
    exit(writeIconset(to: CommandLine.arguments[i + 1]) ? 0 : 1)
}
let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
