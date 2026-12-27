// stepgate for macOS: the local page in a window, a menu bar item with the number of open decisions,
// and a notification for each new one. The page and the server stay the only place with rules.
import AppKit
import UserNotifications
import WebKit

struct RunItem: Decodable { let id: String; let goal: String; let open: Int; let project: String }
struct RunList: Decodable { let runs: [RunItem] }
struct Decision: Decodable { let id: String; let q: String; let status: String; let askedAt: String }
struct Snapshot: Decodable { let decisions: [Decision] }
struct Health: Decodable { let app: String }
struct Waiting { let id: String; let run: String; let goal: String; let project: String; let question: String; let asked: Date }

let info = Bundle.main.infoDictionary ?? [:]
let environment = ProcessInfo.processInfo.environment
let port = Int(environment["WF_PORT"] ?? "") ?? 4517
/// A question open for this long is told once more. WF_REMIND_S: for tests.
let remindAfter = TimeInterval(environment["WF_REMIND_S"] ?? "") ?? 3600
let base = URL(string: "http://127.0.0.1:\(port)/")!

/// Asks the CLI for the status: it starts the server when none runs. Returns what went wrong, or nil.
func startServer() async -> String? {
  await withCheckedContinuation { done in
    DispatchQueue.global().async {
      let node = [info["WFNode"] as? String, "/opt/homebrew/bin/node", "/usr/local/bin/node"].compactMap { $0 }
        .first { FileManager.default.isExecutableFile(atPath: $0) }
      guard let node, let cli = info["WFCli"] as? String else { return done.resume(returning: "node was not found. Install node, then run npm run app again.") }
      let process = Process()
      let errors = Pipe()
      process.executableURL = URL(fileURLWithPath: node)
      process.arguments = [cli, "status"]
      process.standardOutput = FileHandle.nullDevice
      process.standardError = errors
      do { try process.run() } catch { return done.resume(returning: error.localizedDescription) }
      let text = String(decoding: errors.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
      process.waitUntilExit()
      done.resume(returning: process.terminationStatus == 0 ? nil : text.isEmpty ? "wf status: code \(process.terminationStatus)" : text)
    }
  }
}

func fetch<T: Decodable>(_ path: String, as type: T.Type) async throws -> T {
  var request = URLRequest(url: URL(string: path, relativeTo: base)!)
  request.timeoutInterval = 10
  return try JSONDecoder().decode(type, from: try await URLSession.shared.data(for: request).0)
}

@MainActor
final class App: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, UNUserNotificationCenterDelegate {
  private var window: NSWindow!
  private var web: WKWebView!
  private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  private var waiting: [Waiting] = []
  private var told = Set<String>() // decision ids that had their notification
  private var reminded = Set<String>() // and their reminder
  private var pageUp = false
  private var muted = false // macOS does not show our notifications
  private var wanted = base // what to open once the server answers

  func applicationDidFinishLaunching(_ note: Notification) {
    NSApp.mainMenu = mainMenu()
    let screen = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1440, height: 900)
    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: min(1360, screen.width * 0.92), height: min(880, screen.height * 0.92)),
      styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = "stepgate"
    window.isReleasedWhenClosed = false
    window.minSize = NSSize(width: 380, height: 480)
    window.center()
    window.setFrameAutosaveName("main")
    web = WKWebView(frame: .zero)
    web.navigationDelegate = self
    web.uiDelegate = self
    web.allowsBackForwardNavigationGestures = true
    web.underPageBackgroundColor = .windowBackgroundColor
    window.contentView = web
    window.makeKeyAndOrderFront(nil)
    NSApp.activate()
    showCount()
    let center = UNUserNotificationCenter.current()
    center.delegate = self
    Task {
      do { _ = try await center.requestAuthorization(options: [.alert, .sound]) } catch { NSLog("notifications: %@", "\(error)") }
      await checkMuted()
    }
    Task { await follow() }
    Task { while true { try? await Task.sleep(for: .seconds(min(30, remindAfter / 2))); await tell() } } // a quiet hour sends no event
  }

  // ---- server

  /// Follows the event stream for as long as the app lives. A server that is only restarting gets a few seconds first.
  private func follow() async {
    var misses = 0
    while true {
      do {
        let health = try await fetch("health", as: Health.self)
        guard health.app == "stepgate" else { throw URLError(.cannotParseResponse) }
        misses = 0
        if !pageUp { pageUp = true; web.load(URLRequest(url: wanted)) }
        var request = URLRequest(url: URL(string: "api/events", relativeTo: base)!)
        request.timeoutInterval = 60 // the server pings every 15 s
        let (bytes, _) = try await URLSession.shared.bytes(for: request)
        await refresh()
        for try await line in bytes.lines where line.hasPrefix("data:") { await refresh() }
      } catch {
        misses += 1
        if !pageUp || misses == 5 {
          if let problem = await startServer(), !pageUp { show(problem) }
        }
      }
      try? await Task.sleep(for: .seconds(misses > 5 ? 10 : 1))
    }
  }

  private func refresh() async {
    guard let list = try? await fetch("api/runs", as: RunList.self) else { return }
    var now: [Waiting] = []
    for run in list.runs where run.open > 0 {
      guard let snapshot = try? await fetch("api/runs/\(run.id)", as: Snapshot.self) else { return } // keep the last known state
      let project = URL(fileURLWithPath: run.project).lastPathComponent
      now += snapshot.decisions.filter { $0.status == "open" }
        .map { Waiting(id: $0.id, run: run.id, goal: run.goal, project: project, question: $0.q, asked: time($0.askedAt)) }
    }
    let center = UNUserNotificationCenter.current()
    let gone = waiting.map(\.id).filter { id in !now.contains { $0.id == id } }
    center.removeDeliveredNotifications(withIdentifiers: gone + gone.map(lateId))
    waiting = now
    showCount()
    await tell()
  }

  private func time(_ iso: String) -> Date { (try? Date(iso, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))) ?? Date() }
  private func lateId(_ id: String) -> String { "\(id)-late" }

  /// One notification for each new question, one more when it has waited too long. An old question that is new to this app gets only the second.
  private func tell() async {
    let center = UNUserNotificationCenter.current()
    for one in waiting {
      let late = Date().timeIntervalSince(one.asked) >= remindAfter
      guard late ? !reminded.contains(one.id) : !told.contains(one.id) else { continue }
      told.insert(one.id)
      if late { reminded.insert(one.id) }
      let content = UNMutableNotificationContent()
      content.title = late ? "\(one.project): still waiting for you, for \(waited(one.asked))" : "\(one.project): needs your decision"
      content.subtitle = one.goal
      content.body = one.question
      content.sound = .default
      content.userInfo = ["run": one.run]
      do {
        try await center.add(UNNotificationRequest(identifier: late ? lateId(one.id) : one.id, content: content, trigger: nil))
        NSLog("notifications: sent %@", late ? lateId(one.id) : one.id)
        if late { center.removeDeliveredNotifications(withIdentifiers: [one.id]) }
      } catch {
        told.remove(one.id)
        reminded.remove(one.id)
        NSLog("notifications: %@", "\(error)")
      }
    }
  }

  private func waited(_ from: Date) -> String {
    let minutes = Int(Date().timeIntervalSince(from) / 60)
    return minutes < 60 ? "\(minutes) min" : minutes % 60 == 0 ? "\(minutes / 60) h" : "\(minutes / 60) h \(minutes % 60) min"
  }

  /// The owner may change this in System Settings at any time.
  private func checkMuted() async {
    let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    NSLog("notifications: status %d", status.rawValue)
    let was = muted
    muted = status != .authorized && status != .provisional
    showCount()
    if was, !muted { await refresh() } // tell what could not be told before
  }
  func applicationDidBecomeActive(_ note: Notification) { Task { await checkMuted() } }

  private func show(_ problem: String) {
    let safe = problem.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
    web.loadHTMLString("<meta name=color-scheme content='light dark'><body style='font:15px system-ui;padding:30vh 48px;text-align:center'><b>The server did not start</b><p>\(safe)", baseURL: nil)
  }

  // ---- menu bar item, Dock and menus

  private func showCount() {
    let count = waiting.count
    let image = NSImage(systemSymbolName: count > 0 ? "checkmark.shield.fill" : "checkmark.shield", accessibilityDescription: "stepgate")
    image?.isTemplate = true
    item.button?.image = image
    item.button?.title = count > 0 ? " \(count)" : ""
    item.button?.toolTip = count > 0 ? "Needs your decision: \(count)" : "stepgate"
    NSApp.dockTile.badgeLabel = count > 0 ? String(count) : nil
    let menu = NSMenu()
    if waiting.isEmpty { menu.addItem(withTitle: "Nothing waits for you", action: nil, keyEquivalent: "") }
    for one in waiting {
      let entry = menu.addItem(withTitle: "\(one.project): \(one.question)", action: #selector(openWaiting(_:)), keyEquivalent: "")
      entry.representedObject = one.run
    }
    menu.addItem(.separator())
    if muted { menu.addItem(withTitle: "Turn on notifications…", action: #selector(openSettings), keyEquivalent: "") }
    menu.addItem(withTitle: "Open stepgate", action: #selector(openWindow), keyEquivalent: "")
    menu.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
    item.menu = menu
  }

  @objc private func openWaiting(_ sender: NSMenuItem) { open(run: sender.representedObject as? String) }
  @objc private func openWindow() { open(run: nil) }
  @objc private func openSettings() { NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension")!) }
  @objc private func reload() { web.reload() }
  @objc private func openInBrowser() { NSWorkspace.shared.open(pageUp ? web.url ?? base : base) }

  private func open(run: String?) {
    if let run { wanted = URL(string: "?run=\(run)", relativeTo: base)!.absoluteURL }
    if run != nil, pageUp { web.load(URLRequest(url: wanted)) }
    window.makeKeyAndOrderFront(nil)
    NSApp.activate()
  }

  private func mainMenu() -> NSMenu {
    let bar = NSMenu()
    func add(_ title: String, _ entries: [(String, Selector, String)]) {
      let menu = NSMenu(title: title)
      for (name, action, key) in entries { menu.addItem(withTitle: name, action: action, keyEquivalent: key) }
      let holder = NSMenuItem()
      holder.submenu = menu
      bar.addItem(holder)
    }
    add("stepgate", [("Hide stepgate", #selector(NSApplication.hide(_:)), "h"), ("Quit stepgate", #selector(NSApplication.terminate(_:)), "q")])
    add("Edit", [("Undo", Selector(("undo:")), "z"), ("Redo", Selector(("redo:")), "Z"), ("Cut", #selector(NSText.cut(_:)), "x"),
      ("Copy", #selector(NSText.copy(_:)), "c"), ("Paste", #selector(NSText.paste(_:)), "v"), ("Select All", #selector(NSText.selectAll(_:)), "a")])
    add("View", [("Reload", #selector(reload), "r"), ("Open in Browser", #selector(openInBrowser), "b")])
    add("Window", [("Open Window", #selector(openWindow), "0"), ("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"), ("Close", #selector(NSWindow.performClose(_:)), "w")])
    return bar
  }

  // The menu bar item stays when the window is closed; the server stays when the app quits.
  func applicationShouldTerminateAfterLastWindowClosed(_ app: NSApplication) -> Bool { false }
  func applicationShouldHandleReopen(_ app: NSApplication, hasVisibleWindows: Bool) -> Bool { open(run: nil); return true }

  // ---- web view

  /// Only our own page lives in the window. Links to evidence and to the web open in the browser.
  func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
    guard let url = action.request.url, action.targetFrame?.isMainFrame == true, url.scheme != "about" else {
      return decisionHandler(.allow) // no target frame: createWebView below decides
    }
    let ours = url.host == base.host && url.port == base.port && url.path == "/"
    if !ours, ["http", "https"].contains(url.scheme) { NSWorkspace.shared.open(url) }
    decisionHandler(ours ? .allow : .cancel)
  }
  func webView(_ view: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = action.request.url, ["http", "https"].contains(url.scheme) { NSWorkspace.shared.open(url) }
    return nil
  }
  func webViewWebContentProcessDidTerminate(_ view: WKWebView) { view.reload() }
  func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    if (error as NSError).code != NSURLErrorCancelled { pageUp = false } // follow() loads it again
  }

  // ---- notifications

  nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent note: UNNotification) async -> UNNotificationPresentationOptions {
    await MainActor.run { window.isKeyWindow } ? [] : [.banner, .list, .sound] // the open page shows it already
  }
  nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
    let run = response.notification.request.content.userInfo["run"] as? String
    await MainActor.run { open(run: run) }
  }
}

/// `stepgate --icon out.png`: used by the build script.
func drawIcon(to path: String) {
  let size = 1024
  let image = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
    isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: image)
  let box = NSBezierPath(roundedRect: NSRect(x: 100, y: 100, width: 824, height: 824), xRadius: 186, yRadius: 186)
  NSGradient(starting: NSColor(srgbRed: 0.24, green: 0.45, blue: 0.96, alpha: 1), ending: NSColor(srgbRed: 0.11, green: 0.27, blue: 0.74, alpha: 1))!.draw(in: box, angle: -90)
  func stroke(_ color: NSColor, _ width: CGFloat, _ points: [(CGFloat, CGFloat)]) {
    let path = NSBezierPath()
    path.lineWidth = width
    path.lineCapStyle = .round
    path.lineJoinStyle = .round
    for (i, p) in points.enumerated() { if i == 0 { path.move(to: NSPoint(x: p.0, y: p.1)) } else { path.line(to: NSPoint(x: p.0, y: p.1)) } }
    color.setStroke()
    path.stroke()
  }
  stroke(.white, 84, [(300, 520), (450, 370), (730, 680)])
  try! image.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: path))
}

if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "--icon" {
  drawIcon(to: CommandLine.arguments[2])
} else {
  MainActor.assumeIsolated {
    let app = App()
    NSApplication.shared.delegate = app
    NSApplication.shared.setActivationPolicy(.regular)
    withExtendedLifetime(app) { NSApplication.shared.run() }
  }
}
