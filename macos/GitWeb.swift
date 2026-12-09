import Cocoa
import Foundation
import WebKit

private let appDisplayName = "Git 工作台"
private let preferredPort = 8777
private let serverAppName = "git-web"

private func log(_ message: String) {
    FileHandle.standardError.write(("[GitWeb] " + message + "\n").data(using: .utf8)!)
}

// MARK: - Server lifecycle

final class ServerManager {
    static let shared = ServerManager()

    private(set) var port: Int?
    private var process: Process?
    private var ownsProcess = false
    private var portFile: URL?
    private var logHandle: FileHandle?
    private var starting = false
    private var callbacks: [(Bool) -> Void] = []

    private let healthSession: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 1.2
        // 127.0.0.1 must never go through a system HTTP proxy.
        configuration.connectionProxyDictionary = [:]
        return URLSession(configuration: configuration)
    }()

    var baseURL: URL? {
        guard let port else { return nil }
        return URL(string: "http://127.0.0.1:\(port)/")
    }

    var expectedVersion: String {
        (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "1.0.0"
    }

    var logURL: URL {
        let dir = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/GitWeb", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("server.log")
    }

    func ensure(completion: @escaping (Bool) -> Void) {
        precondition(Thread.isMainThread)
        if let port {
            checkHealth(port: port) { health in
                if health?.version == self.expectedVersion {
                    completion(true)
                } else {
                    self.port = nil
                    self.ensure(completion: completion)
                }
            }
            return
        }
        if starting {
            callbacks.append(completion)
            return
        }
        starting = true
        callbacks.append(completion)

        // Reuse a server that is already serving this version (for example one
        // started by start.command, or by a previous launch of the app).
        checkHealth(port: preferredPort) { health in
            if let health, health.version == self.expectedVersion {
                self.port = preferredPort
                self.ownsProcess = false
                self.finish(true)
                return
            }
            if health == nil {
                // Prefer 8777 so browser links keep working.  If another
                // program owns that port, fall back to an ephemeral port.
                self.launch(preferred: preferredPort, allowFallback: true)
            } else {
                // An older git-web is on 8777; keep it for browser tabs and
                // run the app's current server on a private port.
                self.launch(preferred: 0, allowFallback: false)
            }
        }
    }

    func shutdown() {
        if ownsProcess, let process, process.isRunning {
            process.terminate()
        }
        if let portFile {
            try? FileManager.default.removeItem(at: portFile)
        }
    }

    private func finish(_ ok: Bool) {
        starting = false
        let pending = callbacks
        callbacks = []
        pending.forEach { $0(ok) }
    }

    private struct Health {
        let version: String
    }

    private func checkHealth(port: Int, completion: @escaping (Health?) -> Void) {
        guard let url = URL(string: "http://127.0.0.1:\(port)/api/health") else {
            completion(nil)
            return
        }
        var request = URLRequest(url: url)
        request.timeoutInterval = 1.2
        request.cachePolicy = .reloadIgnoringLocalCacheData
        healthSession.dataTask(with: request) { data, _, _ in
            let health: Health?
            if
                let data,
                let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                object["ok"] as? Bool == true,
                object["app"] as? String == serverAppName
            {
                health = Health(version: (object["version"] as? String) ?? "")
            } else {
                health = nil
            }
            DispatchQueue.main.async { completion(health) }
        }.resume()
    }

    private func launch(preferred: Int, allowFallback: Bool) {
        guard let python = pythonURL, let server = serverURL else {
            log("bundled Python or server.py is missing")
            finish(false)
            return
        }

        let file = FileManager.default.temporaryDirectory
            .appendingPathComponent("gitweb-port-\(UUID().uuidString)")
        try? FileManager.default.removeItem(at: file)

        let task = Process()
        task.executableURL = python
        task.arguments = [
            server.path,
            "--port", String(preferred),
            "--port-file", file.path,
            "--parent-pid", String(ProcessInfo.processInfo.processIdentifier),
        ]
        task.currentDirectoryURL = server.deletingLastPathComponent()

        var env = ProcessInfo.processInfo.environment
        // A GUI app does not inherit the shell PATH.  Add the usual Homebrew
        // locations so git, opencode and other helpers can be found.
        let extraPath = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        env["PATH"] = extraPath + ":" + (env["PATH"] ?? "")
        env["PYTHONUNBUFFERED"] = "1"
        env["PYTHONUTF8"] = "1"
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        env["GIT_TERMINAL_PROMPT"] = "0"
        task.environment = env

        do {
            let handle = try makeLogHandle()
            self.logHandle = handle
            task.standardOutput = handle
            task.standardError = handle
            try task.run()
        } catch {
            log("failed to launch server: \(error)")
            finish(false)
            return
        }

        self.process = task
        self.ownsProcess = true
        self.portFile = file
        log("starting server on \(preferred == 0 ? "an ephemeral port" : String(preferred))")

        waitForPort(file: file, process: task, deadline: Date().addingTimeInterval(10)) { actual in
            guard let actual else {
                log("server did not write a port file")
                self.stopFailedProcess()
                if allowFallback {
                    self.launch(preferred: 0, allowFallback: false)
                } else {
                    self.finish(false)
                }
                return
            }
            self.waitForHealth(port: actual, deadline: Date().addingTimeInterval(6)) { ok in
                guard ok else {
                    log("server health check failed on port \(actual)")
                    self.stopFailedProcess()
                    if allowFallback {
                        self.launch(preferred: 0, allowFallback: false)
                    } else {
                        self.finish(false)
                    }
                    return
                }
                self.port = actual
                log("server ready on port \(actual)")
                self.finish(true)
            }
        }
    }

    private func stopFailedProcess() {
        if let process, process.isRunning {
            process.terminate()
        }
        process = nil
        portFile = nil
        try? logHandle?.close()
        logHandle = nil
    }

    private func waitForPort(
        file: URL,
        process: Process,
        deadline: Date,
        completion: @escaping (Int?) -> Void
    ) {
        if let text = try? String(contentsOf: file, encoding: .utf8),
           let value = Int(text.trimmingCharacters(in: .whitespacesAndNewlines)) {
            completion(value)
            return
        }
        if !process.isRunning || Date() > deadline {
            completion(nil)
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
            self.waitForPort(file: file, process: process, deadline: deadline, completion: completion)
        }
    }

    private func waitForHealth(port: Int, deadline: Date, completion: @escaping (Bool) -> Void) {
        checkHealth(port: port) { health in
            if health?.version == self.expectedVersion {
                completion(true)
                return
            }
            if Date() > deadline {
                completion(false)
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                self.waitForHealth(port: port, deadline: deadline, completion: completion)
            }
        }
    }

    private func makeLogHandle() throws -> FileHandle {
        let url = logURL
        if !FileManager.default.fileExists(atPath: url.path) {
            FileManager.default.createFile(atPath: url.path, contents: nil)
        }
        let handle = try FileHandle(forWritingTo: url)
        try handle.seekToEnd()
        let stamp = ISO8601DateFormatter().string(from: Date())
        if let data = "\n===== \(stamp) =====\n".data(using: .utf8) {
            try handle.write(contentsOf: data)
        }
        return handle
    }

    private var pythonURL: URL? {
        if let override = ProcessInfo.processInfo.environment["GITWEB_PYTHON"],
           FileManager.default.isExecutableFile(atPath: override) {
            return URL(fileURLWithPath: override)
        }
        guard let resources = Bundle.main.resourceURL else { return nil }
        let bundled = resources.appendingPathComponent("python/bin/python3")
        if FileManager.default.isExecutableFile(atPath: bundled.path) {
            return bundled
        }
        return nil
    }

    private var serverURL: URL? {
        guard let resources = Bundle.main.resourceURL else { return nil }
        let bundled = resources.appendingPathComponent("server/server.py")
        if FileManager.default.fileExists(atPath: bundled.path) {
            return bundled
        }
        return nil
    }
}

// MARK: - Browser window

final class WindowController: NSWindowController, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate {
    let webView: WKWebView
    private var titleObservation: NSKeyValueObservation?
    private let initialURL: URL

    init(url: URL) {
        self.initialURL = url

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.applicationNameForUserAgent = "GitWebApp/1.0"
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = true
        self.webView = WKWebView(frame: .zero, configuration: configuration)

        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let width = min(1320, screen.width - 80)
        let height = min(860, screen.height - 80)
        let cascade = CGFloat((AppDelegate.shared?.windowCount ?? 0) % 8) * 26
        let originX = min(max(screen.minX + 14, screen.midX - width / 2 + cascade), screen.maxX - width - 14)
        let originY = min(max(screen.minY + 14, screen.midY - height / 2 - cascade), screen.maxY - height - 14)
        let frame = NSRect(
            x: originX,
            y: originY,
            width: width,
            height: height
        )
        let window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = appDisplayName
        window.minSize = NSSize(width: 760, height: 520)
        window.isReleasedWhenClosed = false
        window.tabbingMode = .disallowed
        window.collectionBehavior = [.fullScreenPrimary]
        window.contentView = webView
        webView.autoresizingMask = [.width, .height]
        webView.allowsMagnification = true

        super.init(window: window)

        window.delegate = self
        webView.navigationDelegate = self
        webView.uiDelegate = self
        titleObservation = webView.observe(\.title, options: [.new]) { [weak self] view, _ in
            let title = (view.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            self?.window?.title = title.isEmpty ? appDisplayName : title
        }
        webView.load(URLRequest(url: initialURL))
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func windowWillClose(_ notification: Notification) {
        titleObservation?.invalidate()
        AppDelegate.shared?.windowClosed(self)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        let title = (webView.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        window?.title = title.isEmpty ? appDisplayName : title
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        log("page load failed: \(error.localizedDescription)")
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain,
           nsError.code == NSURLErrorCannotConnectToHost || nsError.code == NSURLErrorNetworkConnectionLost {
            // The helper server died (for example it was killed or the app was
            // updated).  Start a fresh one, then reload this window.
            ServerManager.shared.ensure { [weak self] ok in
                if ok { self?.webView.reload() }
            }
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        let scheme = (url.scheme ?? "").lowercased()
        if scheme == "http" || scheme == "https" {
            let host = (url.host ?? "").lowercased()
            if host == "127.0.0.1" || host == "localhost" || host == "::1" {
                decisionHandler(.allow)
            } else {
                NSWorkspace.shared.open(url)
                decisionHandler(.cancel)
            }
            return
        }
        if scheme == "about" || scheme == "data" || scheme == "blob" {
            decisionHandler(.allow)
            return
        }
        // mailto:, gitweb: and other OS-level links belong to the system.
        NSWorkspace.shared.open(url)
        decisionHandler(.cancel)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            let scheme = (url.scheme ?? "").lowercased()
            let host = (url.host ?? "").lowercased()
            if scheme == "http" || scheme == "https" {
                if host != "127.0.0.1" && host != "localhost" && host != "::1" {
                    NSWorkspace.shared.open(url)
                    return nil
                }
            } else if scheme != "about" && scheme != "data" && scheme != "blob" {
                NSWorkspace.shared.open(url)
                return nil
            }
            AppDelegate.shared?.openWindow(url: url)
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "好")
        present(alert) { _ in completionHandler() }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: "确定")
        present(alert) { completionHandler($0 == .alertSecondButtonReturn) }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = prompt
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: "确定")
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        present(alert) { response in
            completionHandler(response == .alertSecondButtonReturn ? field.stringValue : nil)
        }
    }

    private func present(_ alert: NSAlert, completion: @escaping (NSApplication.ModalResponse) -> Void) {
        if let window {
            alert.beginSheetModal(for: window, completionHandler: completion)
        } else {
            completion(alert.runModal())
        }
    }
}

// MARK: - App

@main
final class AppDelegate: NSObject, NSApplicationDelegate {
    static private(set) var shared: AppDelegate?

    private var windows: [WindowController] = []
    private var pendingURLs: [URL] = []
    private var pendingPaths: [String] = []
    private var autoHomeController: WindowController?
    private var ready = false
    private var startupFailureShown = false

    var windowCount: Int { windows.count }

    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        shared = delegate
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        app.run()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        ServerManager.shared.ensure { [weak self] ok in
            DispatchQueue.main.async {
                guard let self else { return }
                self.ready = true
                guard ok else {
                    self.showStartupFailure()
                    return
                }
                let queued = self.pendingURLs
                let queuedPaths = self.pendingPaths
                self.pendingURLs = []
                self.pendingPaths = []
                if queued.isEmpty && queuedPaths.isEmpty {
                    self.openHome(auto: true)
                } else {
                    for url in queued { self.openLink(url) }
                    for path in queuedPaths { self.openRepository(path: path) }
                }
                NSApp.activate(ignoringOtherApps: true)
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        ServerManager.shared.shutdown()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if windows.isEmpty {
            openHome()
        } else {
            windows.last?.window?.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
        true
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls {
            if url.isFileURL {
                handleFileOpen(url.path)
            } else {
                handleLink(url)
            }
        }
    }

    private func handleFileOpen(_ path: String) {
        if !ready {
            pendingPaths.append(path)
            return
        }
        openRepository(path: path)
    }

    private func handleLink(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(), scheme == "gitweb" || scheme == "git-web" else {
            return
        }
        if !ready {
            pendingURLs.append(url)
            return
        }
        openLink(url)
    }

    private func openLink(_ url: URL) {
        guard let base = ServerManager.shared.baseURL else { return }
        let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        var items = components?.queryItems ?? []
        let host = (url.host ?? "").lowercased()
        if host == "home" {
            items = []
        }
        var target = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        target.path = "/"
        target.queryItems = items.isEmpty ? nil : items
        openWindow(url: target.url ?? base)
    }

    private func openRepository(path: String, view: String = "worktree", tab: String = "status", filePath: String? = nil) {
        guard let base = ServerManager.shared.baseURL else { return }
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        components.path = "/"
        var items = [
            URLQueryItem(name: "repo", value: path),
            URLQueryItem(name: "view", value: view),
        ]
        if view == "git" {
            items.append(URLQueryItem(name: "tab", value: tab))
        }
        if let filePath, !filePath.isEmpty {
            items.append(URLQueryItem(name: "path", value: filePath))
        }
        components.queryItems = items
        openWindow(url: components.url ?? base)
    }

    private func openHome(auto: Bool = false) {
        guard let base = ServerManager.shared.baseURL else { return }
        let controller = openWindow(url: base)
        autoHomeController = auto ? controller : nil
    }

    @discardableResult
    func openWindow(url: URL) -> WindowController? {
        if !ready {
            pendingURLs.append(url)
            return nil
        }
        // When macOS delivers a gitweb:// link just after launch, the automatic
        // home window may already be on screen.  Replace it instead of leaving
        // a stray empty window behind.
        if let home = autoHomeController,
           windows.count == 1,
           windows[0] === home,
           isHomeURL(home.webView.url) {
            autoHomeController = nil
            home.close()
        }
        let controller = WindowController(url: url)
        windows.append(controller)
        controller.showWindow(nil)
        controller.window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        return controller
    }

    private func isHomeURL(_ url: URL?) -> Bool {
        guard let url, let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return true
        }
        return components.queryItems?.isEmpty ?? true
    }

    func windowClosed(_ controller: WindowController) {
        windows.removeAll { $0 === controller }
        if autoHomeController === controller {
            autoHomeController = nil
        }
    }

    private var currentWindow: WindowController? {
        if let key = NSApp.keyWindow, let controller = key.windowController as? WindowController {
            return controller
        }
        return windows.last
    }

    // MARK: Menu

    private func buildMenu() {
        let mainMenu = NSMenu()

        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu(title: appDisplayName)
        appItem.submenu = appMenu
        appMenu.addItem(withTitle: "关于 \(appDisplayName)", action: #selector(showAbout), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 \(appDisplayName)", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = NSMenuItem(title: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(hideOthers)
        appMenu.addItem(withTitle: "显示全部", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 \(appDisplayName)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        let fileItem = NSMenuItem()
        mainMenu.addItem(fileItem)
        let fileMenu = NSMenu(title: "文件")
        fileItem.submenu = fileMenu
        fileMenu.addItem(withTitle: "新建窗口", action: #selector(newWindow), keyEquivalent: "n")
        fileMenu.addItem(withTitle: "打开仓库…", action: #selector(openRepositoryPanel), keyEquivalent: "o")
        fileMenu.addItem(.separator())
        fileMenu.addItem(withTitle: "复制当前页面链接", action: #selector(copyPageLink), keyEquivalent: "C")
        fileMenu.addItem(withTitle: "在浏览器中打开", action: #selector(openInBrowser), keyEquivalent: "")
        fileMenu.addItem(.separator())
        fileMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")

        let editItem = NSMenuItem()
        mainMenu.addItem(editItem)
        let editMenu = NSMenu(title: "编辑")
        editItem.submenu = editMenu
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = NSMenuItem(title: "重做", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redo)
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")

        let viewItem = NSMenuItem()
        mainMenu.addItem(viewItem)
        let viewMenu = NSMenu(title: "显示")
        viewItem.submenu = viewMenu
        viewMenu.addItem(withTitle: "重新载入", action: #selector(reloadPage), keyEquivalent: "r")
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "放大", action: #selector(zoomIn), keyEquivalent: "+")
        viewMenu.addItem(withTitle: "缩小", action: #selector(zoomOut), keyEquivalent: "-")
        viewMenu.addItem(withTitle: "实际大小", action: #selector(zoomReset), keyEquivalent: "0")

        let windowItem = NSMenuItem()
        mainMenu.addItem(windowItem)
        let windowMenu = NSMenu(title: "窗口")
        windowItem.submenu = windowMenu
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(.separator())
        windowMenu.addItem(withTitle: "全部置于前面", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        NSApp.windowsMenu = windowMenu

        let helpItem = NSMenuItem()
        mainMenu.addItem(helpItem)
        let helpMenu = NSMenu(title: "帮助")
        helpItem.submenu = helpMenu
        helpMenu.addItem(withTitle: "链接怎么用", action: #selector(showLinkHelp), keyEquivalent: "")
        helpMenu.addItem(withTitle: "打开服务日志", action: #selector(openLog), keyEquivalent: "")
        helpMenu.addItem(.separator())
        helpMenu.addItem(withTitle: "GitHub 项目主页", action: #selector(openGitHub), keyEquivalent: "")
        NSApp.helpMenu = helpMenu

        NSApp.mainMenu = mainMenu
    }

    @objc private func showAbout() {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.0.0"
        let credits = NSAttributedString(
            string: "本地 Git 工作台\n多窗口 · 链接打开 · 文件管理 + Git 管理",
            attributes: [.font: NSFont.systemFont(ofSize: 11)]
        )
        NSApp.orderFrontStandardAboutPanel(options: [
            .applicationName: appDisplayName,
            .applicationVersion: version,
            .credits: credits,
        ])
    }

    @objc private func newWindow() {
        openHome()
    }

    @objc private func openRepositoryPanel() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = true
        panel.canCreateDirectories = false
        panel.prompt = "打开"
        panel.message = "选择一个或多个 Git 仓库"
        panel.directoryURL = URL(fileURLWithPath: NSHomeDirectory())
        guard panel.runModal() == .OK else { return }
        for url in panel.urls {
            openRepository(path: url.path)
        }
    }

    @objc private func copyPageLink() {
        guard let webView = currentWindow?.webView else { return }
        webView.evaluateJavaScript("window.GitWeb && window.GitWeb.appLink ? window.GitWeb.appLink() : ''") { value, _ in
            guard let link = value as? String, !link.isEmpty else { return }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(link, forType: .string)
            webView.evaluateJavaScript("window.GitWeb && window.GitWeb.toast && window.GitWeb.toast('已复制应用链接')")
        }
    }

    @objc private func openInBrowser() {
        guard let url = currentWindow?.webView.url else {
            if let base = ServerManager.shared.baseURL { NSWorkspace.shared.open(base) }
            return
        }
        NSWorkspace.shared.open(url)
    }

    @objc private func reloadPage() {
        currentWindow?.webView.reload()
    }

    @objc private func zoomIn() {
        guard let view = currentWindow?.webView else { return }
        view.pageZoom = min(3.0, view.pageZoom + 0.1)
    }

    @objc private func zoomOut() {
        guard let view = currentWindow?.webView else { return }
        view.pageZoom = max(0.5, view.pageZoom - 0.1)
    }

    @objc private func zoomReset() {
        currentWindow?.webView.pageZoom = 1.0
    }

    @objc private func showLinkHelp() {
        if currentWindow == nil { openHome() }
        currentWindow?.webView.evaluateJavaScript("window.GitWeb && window.GitWeb.showLinkHelp && window.GitWeb.showLinkHelp()")
    }

    @objc private func openLog() {
        NSWorkspace.shared.open(ServerManager.shared.logURL)
    }

    @objc private func openGitHub() {
        if let url = URL(string: "https://github.com/fv3b/git-web") {
            NSWorkspace.shared.open(url)
        }
    }

    private func showStartupFailure() {
        guard !startupFailureShown else { return }
        startupFailureShown = true
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = "Git 工作台服务启动失败"
        alert.informativeText = "请查看服务日志，或重新安装应用。\n\n日志：\(ServerManager.shared.logURL.path)"
        alert.addButton(withTitle: "打开日志")
        alert.addButton(withTitle: "退出")
        if alert.runModal() == .alertFirstButtonReturn {
            NSWorkspace.shared.open(ServerManager.shared.logURL)
        }
        NSApp.terminate(nil)
    }
}
