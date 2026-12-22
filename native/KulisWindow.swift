// KulisWindow.swift - the macOS window for Kulis: one native window (WKWebView) around the local dashboard.
//
// Built by setup/package.sh into a self-contained Kulis.app: the macOS release download, or ~/Applications/Kulis.app
// from a source checkout (setup/install-app.sh). Not used on other platforms.
//
// What it does:
//   1. Reads Contents/Resources/launch.json: { server, port, version } written by setup/package.sh (server is relative to
//      Contents/Resources).
//   2. If a Kulis server already answers on that port, shows it. Otherwise starts `<server> serve`
//      as a child, reads the "listening on http://127.0.0.1:<port>" line from its stdout and shows that.
//   3. Menu bar item (NSStatusItem) that lives as long as the app: running agents, whether something needs
//      the user, today's API-equivalent cost and the most used limit. Polls GET /api/summary every few seconds
//      (falls back to /api/snapshot totals while an older server answers 404). Its menu lists the sessions that
//      need attention (clicking one opens that session) and the limit windows, plus "Open first waiting",
//      "Mini HUD", "Start at Login", "Open Kulis" and "Quit Kulis".
//   4. Optional Mini HUD: a floating non-activating NSPanel loading the loopback page hud.html. It shows and
//      hides from the menu (or the app stays untouched while hidden) and can be dragged anywhere.
//   5. Closing the main window only hides it: the server and the menu bar item keep running. While the window is
//      hidden the app is an accessory (no Dock icon, no app menu); "Open Kulis", the menu bar item, a click on
//      the Dock icon or launching the app again brings the window back and restores the Dock icon. The Dock
//      badge shows how many sessions are waiting for the user.
//   6. Quit (menu bar, app menu, Cmd-Q) stops the child it started; after a crash or a force quit the child
//      notices that its stdin closed and quits by itself. A server it did not start is left alone.
//   7. Downloads: `<a download>` links (including blob: URLs) are saved by WKDownload into ~/Downloads under a
//      non-clobbering name and revealed in Finder; a failure shows an alert.
//   8. Global hotkey Option+Cmd+K opens the first waiting session.
//
// Invariants:
//   - Loads only http://127.0.0.1:<port>: the main dashboard and the Mini HUD page (hud.html), both served by
//     the same loopback server. Any other navigation is handed to the default browser.
//     The only extra scheme allowed is blob:, which the page itself creates for downloads.
//   - Read-only like the rest of Kulis: this file starts and stops the Kulis server and nothing else. The only
//     network traffic this file makes is GET requests to the loopback server (/api/health, /api/summary,
//     /api/snapshot); the HUD page itself polls /api/summary over the same loopback server.
//   - No extra files are written: the only file it writes is a download the user triggered, into ~/Downloads.
//   - `--make-icon <dir>` renders the icon PNGs for iconutil and exits without opening a window.

import Cocoa
import WebKit
import Carbon
import ServiceManagement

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

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKDownloadDelegate, NSWindowDelegate, NSMenuDelegate {
    var window: NSWindow!
    var web: WKWebView!
    var lifeline: Pipe?            // the child's stdin: it closes when this app dies in any way, and the server then quits
    var child: Process?            // only set when this app started the server
    var base: URL?                 // http://127.0.0.1:<port>, set once the server is known
    var stderrTail = ""
    var quitting = false
    var starting = false           // a start() is probing: a second one would spawn a second server
    var statusItem: NSStatusItem!
    var summary: [String: Any]?    // last /api/summary (or snapshot-derived) payload; nil = server unreachable
    var summaryMissing = false     // the server answered 404 for /api/summary: use /api/snapshot totals
    var pollCount = 0
    var deadPolls = 0              // consecutive unanswered polls of an adopted (external) server
    var pollTimer: Timer?
    var downloadTargets: [ObjectIdentifier: URL] = [:]
    var hudPanel: NSPanel?        // optional floating Mini HUD
    var hudWeb: WKWebView?        // the HUD's own page; never shares the main web view
    var hudNeedsLoad = false      // HUD was opened before the server address was known
    var pendingSessionId: String? // open requested before the main page finished loading
    var lastWaiting = 0           // last waiting count shown, so attention is requested once per rise
    var hotKeyRef: EventHotKeyRef?
    var hotKeyHandlerRef: EventHandlerRef?

    func applicationDidFinishLaunching(_ note: Notification) {
        buildMenu()
        buildStatusItem()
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
        registerHotKey()
        start()
        pollTimer = Timer(timeInterval: 4, repeats: true) { [weak self] _ in self?.poll() }
        RunLoop.main.add(pollTimer!, forMode: .common) // common mode: keep ticking while the menu is open
    }

    // MARK: server

    func start() {
        if starting { return }
        guard let url = Bundle.main.url(forResource: "launch", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let cfg = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let program = cfg["server"] as? String else {
            note_("Kulis is not installed correctly.", detail: "Download Kulis again, or run setup/install-app.sh in the source folder."); return
        }
        // Relative paths (the downloadable release bundle carries its server under Contents/Resources)
        // resolve against Resources, so the bundle keeps working wherever the user moves it.
        let resources = Bundle.main.resourcePath ?? ""
        let resolve = { (p: String) in p.hasPrefix("/") ? p : (resources as NSString).appendingPathComponent(p) }
        let server = resolve(program)
        let port = (cfg["port"] as? Int) ?? 4317
        let extra = Array(CommandLine.arguments.dropFirst()).filter { !$0.hasPrefix("-psn") && !$0.hasPrefix("-NS") && !$0.hasPrefix("-Apple") }
        // `kulis` accepts both --flag value and --flag=value: match either spelling.
        let has = { (f: String) in extra.contains(where: { $0 == f || $0.hasPrefix(f + "=") }) }
        let wantsOwn = has("--demo") || has("--port") || has("--vault") // explicit flags always get their own server
        starting = true
        probe(port: port) { alive in
            self.starting = false
            if alive && !wantsOwn { self.show(port: port); return }
            guard FileManager.default.isExecutableFile(atPath: server) else {
                self.note_("Kulis cannot find its files.", detail: "Its server file is missing. Download Kulis again, or run setup/install-app.sh in the source folder."); return
            }
            var args = ["serve"] + extra
            // The usual port is taken by something that is not Kulis (or by a non-demo Kulis): let the OS pick one.
            if !has("--port") && (alive || self.portBusy(port)) { args += ["--port", "0"] }
            self.spawn(server: server, args: args)
        }
    }

    func spawn(server: String, args: [String]) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: server)
        p.arguments = args
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin:" + (env["PATH"] ?? "") // Finder launches have a bare PATH; osascript lives in /usr/bin
        env["KULIS_LIFELINE"] = "stdin"
        p.environment = env
        let life = Pipe()
        p.standardInput = life
        let out = Pipe(), err = Pipe()
        p.standardOutput = out; p.standardError = err
        var buf = ""
        out.fileHandleForReading.readabilityHandler = { h in
            let d = h.availableData
            if d.isEmpty { h.readabilityHandler = nil; return } // EOF: the child exited
            guard let s = String(data: d, encoding: .utf8) else { return }
            buf += s
            if self.base == nil, let r = buf.range(of: #"http://127\.0\.0\.1:\d+(?=\D)"#, options: .regularExpression), // whole number only
               let port = Int(buf[r].split(separator: ":").last ?? "") {
                DispatchQueue.main.async { self.show(port: port) }
            }
            if buf.count > 8000 { buf = String(buf.suffix(2000)) }
        }
        err.fileHandleForReading.readabilityHandler = { h in
            let d = h.availableData
            if d.isEmpty { h.readabilityHandler = nil; return } // EOF
            guard let s = String(data: d, encoding: .utf8) else { return }
            DispatchQueue.main.async { self.stderrTail = String((self.stderrTail + s).suffix(600)) }
        }
        p.terminationHandler = { proc in
            DispatchQueue.main.async {
                // Only the server we track: a stray child (lost a race for the port) must not tear down the page.
                if self.quitting || self.child !== proc { return }
                self.child = nil; self.base = nil
                self.note_("The Kulis server stopped.", detail: self.stderrTail.isEmpty ? "Exit code \(proc.terminationStatus). Quit and open Kulis again." : self.stderrTail)
            }
        }
        do { try p.run(); child = p; lifeline = life } catch { note_("Kulis could not start its server.", detail: error.localizedDescription) }
    }

    func show(port: Int) {
        guard base == nil, let u = URL(string: "http://127.0.0.1:\(port)/") else { return }
        base = u
        web.load(URLRequest(url: u))
        if hudPanel != nil { hudNeedsLoad = false; loadHud() } // reload the HUD whenever the server address changes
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
        let isMain = webView === web
        if isMain && action.shouldPerformDownload { decisionHandler(.download); return } // <a download>, blob: included
        let local = u.scheme == "about" || (isMain && u.scheme == "blob") || (u.host == "127.0.0.1" && u.port == base?.port)
        if local { decisionHandler(.allow) } else { NSWorkspace.shared.open(u); decisionHandler(.cancel) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if webView === web { decisionHandler(response.canShowMIMEType ? .allow : .download); return }
        decisionHandler(response.canShowMIMEType ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        guard webView === web else { return } // downloads exist only on the main page
        download.delegate = self
    }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        guard webView === web else { return }
        download.delegate = self
    }

    // MARK: downloads

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let dir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first ?? URL(fileURLWithPath: NSHomeDirectory() + "/Downloads")
        var name = (suggestedFilename as NSString).lastPathComponent.trimmingCharacters(in: .whitespaces)
        if name.isEmpty || name == "." || name == ".." { name = "kulis-download" }
        let ext = (name as NSString).pathExtension, stem = (name as NSString).deletingPathExtension
        var dest = dir.appendingPathComponent(name), n = 1
        while FileManager.default.fileExists(atPath: dest.path) { // never overwrite: "name 2.png", "name 3.png", ...
            n += 1
            dest = dir.appendingPathComponent(ext.isEmpty ? "\(stem) \(n)" : "\(stem) \(n).\(ext)")
        }
        downloadTargets[ObjectIdentifier(download)] = dest
        completionHandler(dest)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let dest = downloadTargets.removeValue(forKey: ObjectIdentifier(download)) else { return }
        NSWorkspace.shared.activateFileViewerSelecting([dest]) // the brief confirmation: Finder shows the saved file
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloadTargets.removeValue(forKey: ObjectIdentifier(download))
        let a = NSAlert(); a.messageText = "The download failed"; a.informativeText = error.localizedDescription
        if window.isVisible { a.beginSheetModal(for: window, completionHandler: nil) } else { a.runModal() }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard webView === web else { return } // a HUD load failure never reloads the main page
        // The server printed its address a moment before it accepted connections: try once more.
        if let u = base { DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self.web.load(URLRequest(url: u)) } }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === web else { return }
        if let id = pendingSessionId { pendingSessionId = nil; sendOpenSession(id) }
    }

    @objc func reload(_ sender: Any?) { if let u = base { web.load(URLRequest(url: u)) } }

    // MARK: lifecycle

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false } // the menu bar item keeps the app alive
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { openWindow(nil); return true } // Dock click, relaunch from Finder
    func applicationWillTerminate(_ note: Notification) {
        quitting = true
        pollTimer?.invalidate()
        if let ref = hotKeyRef { UnregisterEventHotKey(ref); hotKeyRef = nil }
        if let handler = hotKeyHandlerRef { RemoveEventHandler(handler); hotKeyHandlerRef = nil }
        if let p = child, p.isRunning { p.terminate() } // SIGTERM: the server closes its watchers and exits
    }

    /// Closing hides the window instead: server and menu bar item stay. No Dock icon while hidden (accessory).
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        NSApp.setActivationPolicy(.accessory)
        return false
    }

    @objc func openWindow(_ sender: Any?) {
        NSApp.setActivationPolicy(.regular)
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        if base == nil && child == nil { start() } // the server went away while the window was hidden
    }

    @objc func quit(_ sender: Any?) { NSApp.terminate(nil) }

    // MARK: session bridge

    /// Open the main window and ask the page to show one session. If the page is not ready yet, keep the id
    /// until didFinish so the call is never lost.
    func openSession(_ id: String) {
        openWindow(nil)
        if base != nil, let w = web, w.url != nil, !w.isLoading { sendOpenSession(id) }
        else { pendingSessionId = id }
    }

    /// Evaluate `window.kulisOpenSession(id)` with the id safely encoded as a JSON string.
    func sendOpenSession(_ id: String) {
        guard let w = web,
              let data = try? JSONSerialization.data(withJSONObject: [id]),
              let arr = String(data: data, encoding: .utf8), arr.count >= 2 else { return }
        let json = String(arr.dropFirst().dropLast()) // strip the array brackets: one valid JSON string literal
        w.evaluateJavaScript("window.kulisOpenSession?.(\(json))", completionHandler: nil)
    }

    @objc func openAttention(_ sender: NSMenuItem) {
        if let id = sender.representedObject as? String, !id.isEmpty { openSession(id) }
        else { openWindow(nil) }
    }

    @objc func openFirstWaiting(_ sender: Any?) {
        if let first = attentionList().first, let id = first["id"] as? String, !id.isEmpty { openSession(id) }
        else { openWindow(nil) }
    }

    // MARK: Mini HUD

    /// Floating HUD panel, created on first use and hidden (not destroyed) when toggled off.
    @objc func toggleHud(_ sender: Any?) {
        if let p = hudPanel, p.isVisible { p.orderOut(nil); return }
        let p = hudPanel ?? makeHud()
        if base == nil { hudNeedsLoad = true }
        else if hudWeb?.url == nil || hudNeedsLoad { hudNeedsLoad = false; loadHud() }
        p.orderFrontRegardless()
    }

    func makeHud() -> NSPanel {
        let w = CGFloat(330), h = CGFloat(250)
        let p = NSPanel(contentRect: NSRect(x: 0, y: 0, width: w, height: h),
                        styleMask: [.titled, .closable, .nonactivatingPanel, .fullSizeContentView],
                        backing: .buffered, defer: false)
        p.title = "Kulis HUD"
        p.titleVisibility = .hidden
        p.titlebarAppearsTransparent = true
        p.isMovableByWindowBackground = true
        p.isFloatingPanel = true
        p.level = .floating
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        p.hidesOnDeactivate = false
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true
        p.isReleasedWhenClosed = false
        if !p.setFrameUsingName("KulisHUD"), let vf = NSScreen.main?.visibleFrame { // default: top-right corner
            p.setFrameOrigin(NSPoint(x: vf.maxX - w - 16, y: vf.maxY - h - 16))
        }
        p.setFrameAutosaveName("KulisHUD")
        let hud = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
        hud.navigationDelegate = self
        hud.setValue(false, forKey: "drawsBackground") // transparent panel, no white flash
        hud.translatesAutoresizingMaskIntoConstraints = false
        let holder = NSView()
        holder.addSubview(hud)
        NSLayoutConstraint.activate([
            hud.topAnchor.constraint(equalTo: holder.topAnchor), hud.bottomAnchor.constraint(equalTo: holder.bottomAnchor),
            hud.leadingAnchor.constraint(equalTo: holder.leadingAnchor), hud.trailingAnchor.constraint(equalTo: holder.trailingAnchor),
        ])
        p.contentView = holder
        hudWeb = hud
        hudPanel = p
        return p
    }

    func loadHud() {
        guard let b = base, let hud = hudWeb else { return }
        hud.load(URLRequest(url: b.appendingPathComponent("hud.html")))
    }

    // MARK: login item and hotkey

    @available(macOS 13.0, *)
    func loginEnabled() -> Bool {
        let st = SMAppService.mainApp.status
        return st == .enabled || st == .requiresApproval
    }

    @objc func toggleLogin(_ sender: Any?) {
        if #available(macOS 13.0, *) {
            do {
                if loginEnabled() { try SMAppService.mainApp.unregister() }
                else { try SMAppService.mainApp.register() }
            } catch { NSApp.presentError(error) }
        }
    }

    /// Option+Cmd+K: open the first waiting session, even while the app is in the background.
    func registerHotKey() {
        let signature: OSType = 0x4B554C49 // 'KULI'
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let status = InstallEventHandler(GetApplicationEventTarget(), { _, event, userData -> OSStatus in
            guard let userData = userData else { return noErr }
            let app = Unmanaged<AppDelegate>.fromOpaque(userData).takeUnretainedValue()
            var hk = EventHotKeyID()
            if GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size, nil, &hk) == noErr,
               hk.signature == 0x4B554C49 {
                DispatchQueue.main.async { app.openFirstWaiting(nil) }
            }
            return noErr
        }, 1, &spec, Unmanaged.passUnretained(self).toOpaque(), &hotKeyHandlerRef)
        guard status == noErr else { return }
        let id = EventHotKeyID(signature: signature, id: 1)
        RegisterEventHotKey(UInt32(kVK_ANSI_K), UInt32(cmdKey | optionKey), id, GetApplicationEventTarget(), 0, &hotKeyRef)
    }

    // MARK: menu bar item

    func buildStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        let img = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { r in
            // Template version of the favicon mark: curtain valance over a dot.
            func p(_ x: CGFloat, _ y: CGFloat) -> NSPoint { NSPoint(x: 1 + x * 16 / 32, y: 1 + (32 - y) * 16 / 32) }
            let c = NSBezierPath()
            c.move(to: p(3, 4)); c.line(to: p(29, 4)); c.line(to: p(29, 9))
            c.curve(to: p(20, 14), controlPoint1: p(25, 9), controlPoint2: p(25, 14))
            c.curve(to: p(12, 9), controlPoint1: p(16, 14), controlPoint2: p(16, 9))
            c.curve(to: p(3, 14), controlPoint1: p(8, 9), controlPoint2: p(7, 14))
            c.close(); NSColor.black.setFill(); c.fill()
            NSBezierPath(ovalIn: NSRect(x: p(16, 23).x - 3.5, y: p(16, 23).y - 3.5, width: 7, height: 7)).fill()
            return true
        }
        img.isTemplate = true
        statusItem.button?.image = img
        statusItem.button?.imagePosition = .imageLeading
        let menu = NSMenu(); menu.delegate = self; menu.autoenablesItems = false
        statusItem.menu = menu
        renderStatus()
    }

    /// Fetch the summary. /api/summary is preferred; a 404 (older server) falls back to the totals in /api/snapshot.
    func poll() {
        pollCount += 1
        guard let b = base else { summary = nil; renderStatus(); return }
        if summaryMissing && pollCount % 10 != 0 { fetchSnapshotTotals(b); return } // re-probe /api/summary now and then
        fetch(b.appendingPathComponent("api/summary")) { code, obj in
            if code != 0 { self.deadPolls = 0 } // only consecutive unanswered polls count as a dead server
            if code == 200, let o = obj {
                self.summaryMissing = false; self.summary = o; self.renderStatus()
            } else if code == 404 {
                self.summaryMissing = true; self.fetchSnapshotTotals(b)
            } else {
                self.summary = nil; self.renderStatus()
                // An adopted server (not our child) that stopped answering is never restarted by
                // terminationHandler: after a few failed polls forget it and start (or adopt) again.
                if self.child == nil && code == 0 {
                    self.deadPolls += 1
                    if self.deadPolls >= 3 { self.deadPolls = 0; self.base = nil; self.start() }
                }
            }
        }
    }

    func fetchSnapshotTotals(_ b: URL) {
        fetch(b.appendingPathComponent("api/snapshot")) { code, obj in
            guard code == 200, let t = obj?["totals"] as? [String: Any] else { self.summary = nil; self.renderStatus(); return }
            let waiting = (t["waiting"] as? NSNumber)?.intValue ?? 0
            self.summary = ["running": t["running"] ?? 0, "waiting": waiting, "attention": [], "limits": [],
                            "fallback": true] // snapshot totals are all-time: no "today" cost from them
            self.renderStatus()
        }
    }

    func fetch(_ url: URL, done: @escaping (Int, [String: Any]?) -> Void) {
        var req = URLRequest(url: url); req.timeoutInterval = 2.5; req.cachePolicy = .reloadIgnoringLocalCacheData
        URLSession.shared.dataTask(with: req) { data, resp, _ in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            let obj = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            DispatchQueue.main.async { done(code, obj) }
        }.resume()
    }

    func num(_ v: Any?) -> Double? { (v as? NSNumber)?.doubleValue }
    /// Sessions that need the human. "tool-quiet" is a soft hint (a slow tool, not a request): older servers still
    /// list it, so it is filtered here as well as on the server.
    func attentionList() -> [[String: Any]] { ((summary?["attention"] as? [[String: Any]]) ?? []).filter { ($0["kind"] as? String) != "tool-quiet" } }
    func limitList() -> [[String: Any]] { (summary?["limits"] as? [[String: Any]]) ?? [] }
    func needsUser() -> Int { max(attentionList().count, Int(num(summary?["waiting"]) ?? 0)) }
    func usd(_ v: Double) -> String { String(format: "$%.2f", v) }
    // Same rule as the web roundPct: a real value never reads as 0% or 100%.
    func pctText(_ p: Double) -> String { p > 0 && p < 0.5 ? "<1%" : p >= 99.5 && p < 100 ? ">99%" : "\(Int(p.rounded()))%" }

    /// Menu bar text: "<running> · $<today>[ · <worst limit>%]", with an orange "!" prefix when something needs the user.
    func renderStatus() {
        guard let btn = statusItem?.button else { return }
        let font = NSFont.monospacedDigitSystemFont(ofSize: NSFont.systemFontSize, weight: .medium)
        guard let s = summary else {
            btn.attributedTitle = NSAttributedString(string: base == nil ? " …" : " –", attributes: [.font: font])
            btn.toolTip = base == nil ? "Kulis: server not running" : "Kulis: server not answering"
            NSApp.dockTile.badgeLabel = nil // unknown waiting count: clear the badge, keep lastWaiting so a flaky poll never re-alerts
            return
        }
        let running = Int(num(s["running"]) ?? 0), waiting = needsUser()
        // null = today's usage is all unpriced: unknown, never shown as $0.
        let costText = (s["fallback"] as? Bool) == true ? "–" : num((s["today"] as? [String: Any])?["apiEquivalentUsd"]).map { usd($0) } ?? "unpriced"
        var text = " \(running) · \(costText)"
        if let worst = limitList().compactMap({ num($0["usedPct"]) }).max() { text += " · \(pctText(worst))" }
        let out = NSMutableAttributedString()
        if waiting > 0 { out.append(NSAttributedString(string: " !\(waiting)", attributes: [.font: font, .foregroundColor: NSColor(srgbRed: 0xf0 / 255.0, green: 0x8a / 255.0, blue: 0x5d / 255.0, alpha: 1)])) }
        out.append(NSAttributedString(string: text, attributes: [.font: font]))
        btn.attributedTitle = out
        btn.toolTip = "Kulis: \(running) running, \(waiting) need you, \(costText) today (API equivalent)"
        updateBadge(waiting)
    }

    /// Dock badge shows how many sessions wait; a fresh rise from zero also bounces the Dock icon once.
    func updateBadge(_ waiting: Int) {
        NSApp.dockTile.badgeLabel = waiting > 0 ? "\(waiting)" : nil
        if waiting > 0 && lastWaiting == 0 { _ = NSApp.requestUserAttention(.informationalRequest) }
        lastWaiting = waiting
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        func label(_ t: String, bold: Bool = false) {
            let i = NSMenuItem(title: t, action: nil, keyEquivalent: ""); i.isEnabled = false
            if bold { i.attributedTitle = NSAttributedString(string: t, attributes: [.font: NSFont.menuFont(ofSize: 0).withWeight(.semibold), .foregroundColor: NSColor.secondaryLabelColor]) }
            menu.addItem(i)
        }
        if let s = summary {
            let running = Int(num(s["running"]) ?? 0)
            let costText = (s["fallback"] as? Bool) == true ? "–" : num((s["today"] as? [String: Any])?["apiEquivalentUsd"]).map { usd($0) } ?? "unpriced"
            label("\(running) running · \(costText) today (API equivalent)")
            let att = attentionList()
            if !att.isEmpty {
                menu.addItem(.separator()); label("Needs you", bold: true)
                for a in att.prefix(12) {
                    let kind = (a["kind"] as? String) ?? ""
                    let what = ["input": "waiting for input", "permission": "waiting for permission", "stalled": "stalled"][kind] ?? kind
                    let i = NSMenuItem(title: "\((a["label"] as? String) ?? "session") — \(what)", action: #selector(openAttention(_:)), keyEquivalent: ""); i.target = self
                    i.representedObject = a["id"]
                    menu.addItem(i)
                }
                if att.count > 12 { label("+\(att.count - 12) more") }
            } else if needsUser() > 0 {
                menu.addItem(.separator()); label("\(needsUser()) waiting for you")
            }
            let lims = limitList()
            if !lims.isEmpty {
                menu.addItem(.separator()); label("Limits", bold: true)
                for l in lims {
                    let pct = num(l["usedPct"]).map { pctText($0) } ?? "n/a"
                    var t = "\((l["label"] as? String) ?? "limit"): \(pct)"
                    if (l["estimated"] as? Bool) == true { t += " (est.)" }
                    if let r = num(l["resetsAt"]) { t += " · resets \(resetText(r))" }
                    label(t)
                }
            }
        } else {
            label(base == nil ? "Server not running" : "Server not answering")
        }
        menu.addItem(.separator())
        let first = NSMenuItem(title: "Open first waiting", action: #selector(openFirstWaiting(_:)), keyEquivalent: ""); first.target = self
        first.isEnabled = needsUser() > 0 || !attentionList().isEmpty
        menu.addItem(first)
        let hud = NSMenuItem(title: "Mini HUD", action: #selector(toggleHud(_:)), keyEquivalent: ""); hud.target = self
        hud.state = (hudPanel?.isVisible == true) ? .on : .off
        menu.addItem(hud)
        let login = NSMenuItem(title: "Start at Login", action: #selector(toggleLogin(_:)), keyEquivalent: ""); login.target = self
        if #available(macOS 13.0, *) { login.state = loginEnabled() ? .on : .off } else { login.isEnabled = false }
        menu.addItem(login)
        menu.addItem(.separator())
        let open = NSMenuItem(title: "Open Kulis", action: #selector(openWindow(_:)), keyEquivalent: ""); open.target = self; menu.addItem(open)
        let q = NSMenuItem(title: "Quit Kulis", action: #selector(quit(_:)), keyEquivalent: ""); q.target = self; menu.addItem(q)
    }

    /// "in 2h 10m" for a reset time given in epoch milliseconds (seconds are accepted too).
    func resetText(_ t: Double) -> String {
        let secs = (t > 1e11 ? t / 1000 : t) - Date().timeIntervalSince1970
        if secs <= 0 { return "now" }
        let m = Int(secs / 60)
        if m < 60 { return "in \(m)m" }
        if m < 48 * 60 { return "in \(m / 60)h \(m % 60)m" }
        return "in \(m / 1440)d"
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

extension NSFont {
    func withWeight(_ w: NSFont.Weight) -> NSFont { NSFont.systemFont(ofSize: pointSize, weight: w) }
}

if let i = CommandLine.arguments.firstIndex(of: "--make-icon"), i + 1 < CommandLine.arguments.count {
    exit(writeIconset(to: CommandLine.arguments[i + 1]) ? 0 : 1)
}
let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
