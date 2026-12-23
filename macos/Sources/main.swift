import AppKit
import Foundation
import WebKit

private struct MauRuntimeConfig {
    let baseURL: URL
    let infoURL: URL
    let mauDir: URL
    let tokenFile: URL
    let workspacesDir: URL
    let serviceLogFile: URL
    let launchAgentLabel: String
    let repoReadmeFile: URL?

    static func resolve() -> MauRuntimeConfig {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let env = ProcessInfo.processInfo.environment
        let plist = Bundle.main.infoDictionary ?? [:]

        let configRoot: URL = {
            if let custom = env["MAU_CONFIG_DIR"], !custom.isEmpty {
                return URL(fileURLWithPath: custom, isDirectory: true)
            }
            return home.appendingPathComponent(".config/mau", isDirectory: true)
        }()

        var resolvedURL = DesktopLogin.loopbackURL(plist["MauDefaultURL"] as? String)
            ?? URL(string: "http://127.0.0.1:8790")!
        var resolvedDir: URL = {
            if let customDir = plist["MauDefaultDir"] as? String, !customDir.isEmpty {
                return URL(fileURLWithPath: customDir, isDirectory: true)
            }
            return configRoot.appendingPathComponent("native", isDirectory: true)
        }()
        var resolvedTokenFile = resolvedDir.appendingPathComponent("token")

        // Prefer active local session written by `mau local` / `mau macos install`.
        let sessionFile = configRoot.appendingPathComponent("session.json")
        if let data = try? Data(contentsOf: sessionFile),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           (json["login"] as? String) == "local" {
            if let parsed = DesktopLogin.loopbackURL(json["url"] as? String) {
                resolvedURL = parsed
            }
            if let tokPath = json["tokenFile"] as? String, !tokPath.isEmpty {
                resolvedTokenFile = URL(fileURLWithPath: tokPath)
                resolvedDir = resolvedTokenFile.deletingLastPathComponent()
            }
        }

        let label = (plist["MauLaunchAgentLabel"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            ?? "com.local.mau-native"

        let readme: URL? = (plist["MauRepoRoot"] as? String).flatMap { root -> URL? in
            guard !root.isEmpty else { return nil }
            let zh = URL(fileURLWithPath: root, isDirectory: true).appendingPathComponent("README.zh-CN.md")
            if FileManager.default.fileExists(atPath: zh.path) { return zh }
            let en = URL(fileURLWithPath: root, isDirectory: true).appendingPathComponent("README.md")
            return FileManager.default.fileExists(atPath: en.path) ? en : nil
        }

        return MauRuntimeConfig(
            baseURL: resolvedURL,
            infoURL: resolvedURL.appendingPathComponent("_mau/v1/info"),
            mauDir: resolvedDir,
            tokenFile: resolvedTokenFile,
            workspacesDir: resolvedDir.appendingPathComponent("workspaces", isDirectory: true),
            serviceLogFile: resolvedDir.appendingPathComponent("service.log"),
            launchAgentLabel: label,
            repoReadmeFile: readme
        )
    }
}

/// Renders the official Mau pixel-cat mark into a crisp monochrome template NSImage for the macOS menu bar.
private func makeMenuBarCatImage() -> NSImage {
    let size = NSSize(width: 18, height: 18)
    let image = NSImage(size: size, flipped: true) { rect in
        NSColor.black.setFill()
        let rects: [(CGFloat, CGFloat, CGFloat, CGFloat)] = [
            (240.395, 241.461, 69.136, 39.834),
            (240.395, 281.295, 39.506, 222.407),
            (207.473, 500.382, 39.506, 102.905),
            (279.901, 281.295, 59.259, 39.834),
            (319.407, 321.129, 59.259, 39.834),
            (358.914, 360.963, 59.259, 39.834),
            (398.420, 400.797, 217.284, 39.834),
            (589.366, 380.880, 65.844, 59.751),
            (622.288, 360.963, 59.259, 39.834),
            (648.626, 321.129, 65.844, 39.834),
            (681.547, 281.295, 65.844, 39.834),
            (711.177, 241.461, 69.136, 39.834),
            (744.099, 281.295, 39.506, 222.407),
            (777.021, 500.382, 39.506, 102.905),
            (372.082, 553.494, 42.798, 116.183),
            (609.119, 553.494, 42.798, 116.183),
            (161.383, 649.759, 98.765, 33.195),
            (263.440, 682.954, 42.798, 36.515),
            (174.551, 722.788, 88.889, 33.195),
            (757.267, 646.440, 102.058, 36.515),
            (714.469, 686.274, 39.506, 33.195),
            (757.267, 722.788, 88.889, 33.195),
        ]
        let minX: CGFloat = 150, maxX: CGFloat = 870, minY: CGFloat = 200, maxY: CGFloat = 800
        let scale = min((rect.width - 2) / (maxX - minX), (rect.height - 2) / (maxY - minY))
        let offsetX = (rect.width - (maxX - minX) * scale) / 2 - minX * scale
        let offsetY = (rect.height - (maxY - minY) * scale) / 2 - minY * scale
        for (x, y, w, h) in rects {
            NSRect(x: x * scale + offsetX, y: y * scale + offsetY, width: w * scale, height: h * scale).fill()
        }
        return true
    }
    image.isTemplate = true
    return image
}

private final class NoServiceRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

final class MauAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler {
    private var config = MauRuntimeConfig.resolve()
    private lazy var telemetry = Telemetry(root: config.mauDir)
    private var window: NSWindow!
    private var webView: MauWebView!
    private var updateAccessory: (controller: NSTitlebarAccessoryViewController, button: NSButton)?
    private var statusItem: NSStatusItem?
    private var serviceStatusMenuItem: NSMenuItem?
    private var pendingLocalOpen: URL?
    private var localDownloads = Set<ObjectIdentifier>()
    private var downloadDestinations: [ObjectIdentifier: URL] = [:]
    private var isQuitting = false
    private var healthTimer: Timer?
    // A verified URL contains only the instance-scoped desktop bearer.
    private var issued: URL?
    private var verifying = false
    private var renewalRequested = false
    private var lastRestart = Date.distantPast

    private lazy var directSession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.connectionProxyDictionary = [:]
        cfg.timeoutIntervalForRequest = 2.0
        cfg.timeoutIntervalForResource = 3.0
        return URLSession(configuration: cfg, delegate: NoServiceRedirects(), delegateQueue: nil)
    }()

    // MARK: - App Lifecycle

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        setupMainMenu()
        setupStatusBar()
        setupWindowAndWebView()
        showLoadingScreen(message: "正在连接本机 Mau 服务…")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        connectOrStartService(kickstartIfDown: true)
        startStatusPolling()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showMainWindow()
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        webView?.stopPresses()
        telemetry.stop()
        healthTimer?.invalidate()
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "mauNative")
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        isQuitting = true
        return .terminateNow
    }

    // MARK: - Window & WebView

    private func setupWindowAndWebView() {
        let contentRect = NSRect(x: 0, y: 0, width: 1280, height: 840)
        window = NSWindow(
            contentRect: contentRect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Mau"
        window.minSize = NSSize(width: 720, height: 520)
        window.center()
        window.setFrameAutosaveName("MauDesktopMainWindow")
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.tabbingMode = .disallowed

        let webConfig = WKWebViewConfiguration()
        webConfig.websiteDataStore = .default()
        webConfig.preferences.isElementFullscreenEnabled = true
        webConfig.preferences.javaScriptCanOpenWindowsAutomatically = true
        webConfig.defaultWebpagePreferences.allowsContentJavaScript = true
        webConfig.userContentController.add(self, name: "mauNative")

        webView = MauWebView(frame: window.contentView!.bounds, configuration: webConfig)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        if #available(macOS 13.3, *) {
            webView.isInspectable = true
        }
        window.contentView?.addSubview(webView)
        webView.diagnostics = telemetry
        webView.observePresses()
        telemetry.attach(window)
        telemetry.notify = { [weak self] incident in self?.publishDiagnostics(incident) }
        publishDiagnostics(nil)
    }

    func windowDidBecomeKey(_ notification: Notification) { telemetry.lifecycle("window_focus") }
    func windowDidResignKey(_ notification: Notification) { webView?.cancelPress(); telemetry.lifecycle("window_blur") }

    private func publishDiagnostics(_ incident: String?) {
        let scripts = webView.configuration.userContentController
        let settings = "{boot:'\(telemetry.boot)',enabled:\(telemetry.enabled),incident:'\(incident ?? "")'}"
        let origin = config.baseURL.absoluteString
        let source = """
            if (location.origin === '\(origin)') {
                window.__mauFirstMouse = true;
                window.__mauRecording = \(settings);
                dispatchEvent(new CustomEvent('mau:recording', {detail: window.__mauRecording}));
            }
            """
        if incident == nil {
            scripts.removeAllUserScripts()
            scripts.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        if let url = webView.url, isMauLocalOrigin(url) { webView.evaluateJavaScript(source) }
    }
    @objc private func toggleDiagnostics(_ sender: NSMenuItem) {
        telemetry.toggle()
        sender.state = telemetry.enabled ? .on : .off
    }
    @objc private func markDiagnostics() { telemetry.mark() }
    @objc private func revealDiagnostics() { telemetry.reveal() }

    // Right-side accessories take their height from AppKit. Remove the controller when
    // idle so there is no empty reservation next to the window title.
    private func showUpdate(version: String?, restarting: Bool = false, localBuild: Bool = false) {
        guard let version, !version.isEmpty else {
            if let item = updateAccessory,
               let index = window.titlebarAccessoryViewControllers.firstIndex(of: item.controller) {
                window.removeTitlebarAccessoryViewController(at: index)
            }
            updateAccessory = nil
            return
        }
        if updateAccessory == nil {
            let accessory = NSTitlebarAccessoryViewController()
            accessory.layoutAttribute = .trailing
            let container = NSView(frame: NSRect(x: 0, y: 0, width: 40, height: 24))
            let button = NSButton()
            button.isBordered = false
            button.imagePosition = .imageOnly
            button.contentTintColor = .labelColor
            button.target = self
            button.action = #selector(applyUpdate)
            button.translatesAutoresizingMaskIntoConstraints = false
            container.addSubview(button)
            NSLayoutConstraint.activate([
                button.centerXAnchor.constraint(equalTo: container.centerXAnchor, constant: -2),
                button.centerYAnchor.constraint(equalTo: container.centerYAnchor),
                button.widthAnchor.constraint(equalToConstant: 28),
                button.heightAnchor.constraint(equalTo: container.heightAnchor)
            ])
            accessory.view = container
            window.addTitlebarAccessoryViewController(accessory)
            updateAccessory = (accessory, button)
        }
        guard let button = updateAccessory?.button else { return }
        let title = localBuild
            ? (restarting ? "等待任务结束后重启后台服务" : "\(version) 已就绪 · 点击重启")
            : (restarting ? "等待任务结束后重启更新至 \(version)" : "\(version) 已就绪，点击重启更新")
        button.image = NSImage(systemSymbolName: restarting ? "hourglass" : "arrow.down.circle",
                               accessibilityDescription: title)?
            .withSymbolConfiguration(.init(pointSize: 15, weight: .regular))
        button.toolTip = title
        button.setAccessibilityLabel(title)
        button.isEnabled = !restarting
    }

    @objc private func applyUpdate() {
        guard issued != nil, let url = webView.url, isMauLocalOrigin(url) else { return }
        // The console owns the authenticated, idle-only restart. Never kickstart launchd here.
        webView.callAsyncJavaScript("""
            if (location.origin === origin) window.dispatchEvent(new Event("mau:apply-update"));
            """, arguments: ["origin": config.baseURL.absoluteString], in: nil, in: .defaultClient, completionHandler: nil)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if isQuitting { return true }
        sender.orderOut(nil)
        return false
    }

    @objc private func showMainWindow() {
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    // MARK: - Main Menu

    private func setupMainMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu(title: "Mau")
        appMenu.addItem(withTitle: "关于 Mau", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "重启 Mau 后台服务", action: #selector(restartServiceAction), keyEquivalent: "R")
        appMenu.addItem(withTitle: "强制重启后台服务…", action: #selector(forceRestartAction), keyEquivalent: "")
        appMenu.addItem(withTitle: "打开工作区目录", action: #selector(openWorkspacesFolder), keyEquivalent: "")
        appMenu.addItem(withTitle: "查看服务日志", action: #selector(openServiceLog), keyEquivalent: "")
        appMenu.addItem(.separator())
        let toggle = appMenu.addItem(withTitle: "本机体验诊断记录", action: #selector(toggleDiagnostics(_:)), keyEquivalent: "")
        toggle.state = telemetry.enabled ? .on : .off
        let mark = appMenu.addItem(withTitle: "标记刚才卡顿/无响应", action: #selector(markDiagnostics), keyEquivalent: "l")
        mark.keyEquivalentModifierMask = [.command, .option, .shift]
        appMenu.addItem(withTitle: "打开诊断日志目录", action: #selector(revealDiagnostics), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 Mau", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = appMenu.addItem(withTitle: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "显示全部", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 Mau（后台继续运行）", action: #selector(quitApp), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        let pasteMatch = editMenu.addItem(withTitle: "粘贴并匹配样式", action: #selector(NSTextView.pasteAsPlainText(_:)), keyEquivalent: "V")
        pasteMatch.keyEquivalentModifierMask = [.command, .option, .shift]
        editMenu.addItem(withTitle: "删除", action: #selector(NSText.delete(_:)), keyEquivalent: "")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        let viewMenuItem = NSMenuItem()
        let viewMenu = NSMenu(title: "显示")
        viewMenu.addItem(withTitle: "刷新页面", action: #selector(reloadPage), keyEquivalent: "r")
        let reconnectItem = viewMenu.addItem(withTitle: "重新连接", action: #selector(reconnect), keyEquivalent: "r")
        reconnectItem.keyEquivalentModifierMask = [.command, .option]
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "实际大小", action: #selector(zoomReset), keyEquivalent: "0")
        viewMenu.addItem(withTitle: "放大", action: #selector(zoomIn), keyEquivalent: "+")
        viewMenu.addItem(withTitle: "缩小", action: #selector(zoomOut), keyEquivalent: "-")
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "后退", action: #selector(goBack), keyEquivalent: "[")
        viewMenu.addItem(withTitle: "前进", action: #selector(goForward), keyEquivalent: "]")
        viewMenu.addItem(.separator())
        let fullScreenItem = viewMenu.addItem(withTitle: "进入全屏", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fullScreenItem.keyEquivalentModifierMask = [.command, .control]
        viewMenuItem.submenu = viewMenu
        mainMenu.addItem(viewMenuItem)

        let windowMenuItem = NSMenuItem()
        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(withTitle: "关闭窗口（隐藏到后台）", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)

        let helpMenuItem = NSMenuItem()
        let helpMenu = NSMenu(title: "帮助")
        helpMenu.addItem(withTitle: "在浏览器中打开 Mau", action: #selector(openInBrowser), keyEquivalent: "")
        if config.repoReadmeFile != nil {
            helpMenu.addItem(withTitle: "查看 Mau 文档", action: #selector(openDocs), keyEquivalent: "")
        }
        helpMenuItem.submenu = helpMenu
        mainMenu.addItem(helpMenuItem)

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = windowMenu
    }

    // MARK: - Status Bar

    private func setupStatusBar() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.image = makeMenuBarCatImage()
        item.button?.toolTip = "Mau"

        let menu = NSMenu()
        menu.addItem(withTitle: "显示 Mau 窗口", action: #selector(showMainWindow), keyEquivalent: "")
        let status = NSMenuItem(title: "后台服务：检测中…", action: nil, keyEquivalent: "")
        status.isEnabled = false
        menu.addItem(status)
        serviceStatusMenuItem = status

        menu.addItem(.separator())
        menu.addItem(withTitle: "重启 Mau 后台服务", action: #selector(restartServiceAction), keyEquivalent: "")
        menu.addItem(withTitle: "强制重启后台服务…", action: #selector(forceRestartAction), keyEquivalent: "")
        menu.addItem(withTitle: "重新连接", action: #selector(reconnect), keyEquivalent: "")
        menu.addItem(withTitle: "在浏览器中打开", action: #selector(openInBrowser), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "打开工作区目录", action: #selector(openWorkspacesFolder), keyEquivalent: "")
        menu.addItem(withTitle: "查看服务日志", action: #selector(openServiceLog), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "退出 Mau 桌面端", action: #selector(quitApp), keyEquivalent: "")

        item.menu = menu
        statusItem = item
    }

    private func endpointLabel() -> String {
        let host = config.baseURL.host ?? "127.0.0.1"
        let port = config.baseURL.port ?? 8790
        return "\(host):\(port)"
    }

    private func startStatusPolling() {
        healthTimer = Timer.scheduledTimer(withTimeInterval: 15.0, repeats: true) { [weak self] _ in
            guard let self = self else { return }
            self.refreshSession()
        }
    }

    // Share a single challenge between health checks and on-demand renewals.
    private func refreshSession(requested: Bool = false) {
        renewalRequested = renewalRequested || requested
        guard !verifying else { return }
        verifying = true
        let previous = issued
        verifiedConsoleURL { [weak self] url, unavailable in
            DispatchQueue.main.async {
                guard let self else { return }
                self.verifying = false
                let requested = self.renewalRequested
                self.renewalRequested = false
                guard previous == self.issued else { return }
                self.serviceStatusMenuItem?.title = url == nil
                    ? "后台服务：未响应" : "后台服务：运行中 (\(self.endpointLabel()))"
                guard let previous, let page = self.webView.url, self.isMauLocalOrigin(page),
                      requested || (url != nil && previous != url) else { return }
                let token = url?.fragment?.dropFirst("token=".count)
                // Isolated world, main frame only. Recheck origin and the previous
                // session at delivery time in case navigation raced verification.
                self.webView.callAsyncJavaScript("""
                    if (location.origin !== origin || sessionStorage.getItem("mau.localToken") !== previous) return false;
                    window.dispatchEvent(new CustomEvent("mau:desktop-session", {detail: value}));
                    return sessionStorage.getItem("mau.localToken") === value;
                    """, arguments: [
                        "origin": self.config.baseURL.absoluteString,
                        "previous": String(previous.fragment?.dropFirst("token=".count) ?? ""),
                        "value": token.map(String.init) ?? (unavailable ? "unavailable" : "refused")
                    ], in: nil, in: .defaultClient) { [weak self] result in
                        guard case .success(let accepted) = result, accepted as? Bool == true,
                              let url, self?.issued == previous else { return }
                        self?.issued = url
                    }
            }
        }
    }

    // MARK: - Connection & LaunchAgent

    private func readOwnerToken() -> String? {
        guard let raw = try? String(contentsOf: config.tokenFile, encoding: .utf8) else { return nil }
        let token = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return token.isEmpty ? nil : token
    }

    private func verifiedConsoleURL(completion: @escaping (URL?, Bool) -> Void) {
        let base = config.baseURL
        let challenge = UUID().uuidString.lowercased()
        var endpoint = URLComponents(url: config.infoURL, resolvingAgainstBaseURL: false)
        endpoint?.queryItems = [URLQueryItem(name: "desktopChallenge", value: challenge)]
        guard let url = endpoint?.url, let ownerKey = readOwnerToken() else { completion(nil, false); return }
        directSession.dataTask(with: url) { data, response, _ in
            guard let http = response as? HTTPURLResponse, http.statusCode == 200, http.url == url,
                  let data = data else { completion(nil, response == nil); return }
            completion(DesktopLogin.consoleURL(base: base, data: data, challenge: challenge, ownerKey: ownerKey), false)
        }.resume()
    }

    private func kickstartLaunchAgent(forceRestart: Bool) {
        let uid = getuid()
        let label = config.launchAgentLabel
        let plistPath = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents/\(label).plist").path
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            func launchctl(_ arguments: [String]) -> Bool {
                let process = Process()
                process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
                process.arguments = arguments
                do { try process.run() } catch { return false }
                process.waitUntilExit()
                return process.terminationStatus == 0
            }
            let domain = "gui/\(uid)"
            let command = forceRestart ? ["kickstart", "-k"] : ["kickstart"]
            if launchctl(command + ["\(domain)/\(label)"]) { return }
            if FileManager.default.fileExists(atPath: plistPath), launchctl(["bootstrap", domain, plistPath]) { return }
            // On startup the regular connection retry displays its own failure screen.
            if forceRestart {
                DispatchQueue.main.async { [weak self] in
                    self?.showFailure("强制重启未成功，请查看服务日志并检查后台服务是否已安装。")
                }
            }
        }
    }

    private func connectOrStartService(kickstartIfDown: Bool, attempt: Int = 0) {
        if attempt == 0 {
            config = MauRuntimeConfig.resolve()
        }
        verifiedConsoleURL { [weak self] url, _ in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.serviceStatusMenuItem?.title = url != nil
                    ? "后台服务：运行中 (\(self.endpointLabel()))"
                    : "后台服务：启动中…"
                if let url = url {
                    self.issued = url
                    self.webView.load(URLRequest(url: url))
                    return
                }
                if attempt == 0 && kickstartIfDown {
                    self.kickstartLaunchAgent(forceRestart: false)
                }
                if attempt >= 30 {
                    self.serviceStatusMenuItem?.title = "后台服务：未响应"
                    self.showLoadingScreen(message: "无法连接到本机 Mau 服务（\(self.endpointLabel())）。请从菜单栏选择「重启 Mau 后台服务」，或在终端运行 mau macos install。")
                    return
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                    self.connectOrStartService(kickstartIfDown: false, attempt: attempt + 1)
                }
            }
        }
    }

    private func showLoadingScreen(message: String) {
        let escaped = message
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
        let html = """
        <!doctype html>
        <html lang="zh-CN">
        <head>
        <meta charset="utf-8">
        <style>
          :root { color-scheme: light dark; }
          body {
            margin: 0; height: 100vh; display: flex; align-items: center; justify-content: center;
            font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
            background: #1b1d1d; color: #eceeed;
          }
          @media (prefers-color-scheme: light) {
            body { background: #f6f6f5; color: #202424; }
          }
          .card { text-align: center; max-width: 440px; padding: 24px; line-height: 1.6; }
          .title { font-size: 18px; font-weight: 600; margin-bottom: 8px; }
          .msg { font-size: 13px; opacity: 0.78; }
        </style>
        </head>
        <body><div class="card"><div class="title">Mau</div><div class="msg">\(escaped)</div></div></body>
        </html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    // MARK: - Actions

    @objc private func reloadPage() {
        connectOrStartService(kickstartIfDown: true)
    }

    @objc private func reconnect() {
        showMainWindow()
        if issued != nil, let url = webView.url, isMauLocalOrigin(url) {
            refreshSession(requested: true)
            return
        }
        showLoadingScreen(message: "正在重新连接 Mau…")
        connectOrStartService(kickstartIfDown: true)
    }

    @objc private func restartServiceAction() {
        verifiedConsoleURL { [weak self] url, unavailable in
            DispatchQueue.main.async {
                guard let self else { return }
                guard let fragment = url?.fragment, fragment.hasPrefix("token=") else {
                    if unavailable { self.connectOrStartService(kickstartIfDown: true) }
                    else { self.showFailure("无法验证本机服务，未提交重启请求。") }
                    return
                }
                self.submitRestart(token: String(fragment.dropFirst(6)))
            }
        }
    }

    private func showFailure(_ text: String) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = text
        alert.runModal()
    }

    private func submitRestart(token: String) {
        let base = config.baseURL.appendingPathComponent("_mau/v1/local")
        serviceStatusMenuItem?.title = "后台服务：正在申请重启…"
        let session = directSession
        Task { @MainActor in
            do {
                var request = URLRequest(url: base.appendingPathComponent("update"))
                request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
                request.timeoutInterval = 10
                let (body, response) = try await session.data(for: request)
                guard (response as? HTTPURLResponse)?.statusCode == 200, response.url == request.url,
                      let state = try JSONSerialization.jsonObject(with: body) as? [String: Any],
                      let pid = state["pid"] as? Int else { throw URLError(.badServerResponse) }
                request.url = base.appendingPathComponent("restart")
                request.httpMethod = "POST"
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.httpBody = try JSONSerialization.data(withJSONObject: ["pid": pid, "fromHost": false])
                let (_, result) = try await session.data(for: request)
                guard (result as? HTTPURLResponse)?.statusCode == 202, result.url == request.url else {
                    throw URLError(.badServerResponse)
                }
                serviceStatusMenuItem?.title = "后台服务：任务结束后重启"
            } catch {
                serviceStatusMenuItem?.title = "后台服务：重启请求未确认"
                showFailure("无法确认安全重启请求，请从 Mau 菜单选择「查看服务日志」。")
            }
        }
    }

    @objc private func forceRestartAction() {
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = "强制重启后台服务？"
        alert.informativeText = "会立即中断正在运行的任务。"
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: "强制重启")
        guard alert.runModal() == .alertSecondButtonReturn else { return }
        showMainWindow()
        showLoadingScreen(message: "正在强制重启 Mau 后台服务…")
        kickstartLaunchAgent(forceRestart: true)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
            self?.connectOrStartService(kickstartIfDown: false)
        }
    }

    @objc private func zoomReset() { webView.pageZoom = 1.0 }
    @objc private func zoomIn() { webView.pageZoom = min(webView.pageZoom + 0.1, 2.5) }
    @objc private func zoomOut() { webView.pageZoom = max(webView.pageZoom - 0.1, 0.5) }
    @objc private func goBack() { if webView.canGoBack { webView.goBack() } }
    @objc private func goForward() { if webView.canGoForward { webView.goForward() } }

    @objc private func openInBrowser() {
        config = MauRuntimeConfig.resolve()
        verifiedConsoleURL { url, _ in
            DispatchQueue.main.async {
                if let url = url {
                    if !NSWorkspace.shared.open(url) { self.showFailure("无法打开浏览器，请检查默认浏览器设置。") }
                }
                else { self.showMainWindow(); self.showLoadingScreen(message: "无法验证本机 Mau 服务，请检查或重启后台服务。") }
            }
        }
    }

    @objc private func openWorkspacesFolder() {
        config = MauRuntimeConfig.resolve()
        if !NSWorkspace.shared.open(config.workspacesDir) {
            showFailure("无法打开工作区目录，请确认目录已创建且可以访问。")
        }
    }

    @objc private func openServiceLog() {
        config = MauRuntimeConfig.resolve()
        if !NSWorkspace.shared.open(config.serviceLogFile) {
            showFailure("无法打开服务日志，请确认日志已生成且可以访问。")
        }
    }

    @objc private func openDocs() {
        guard let readme = config.repoReadmeFile, NSWorkspace.shared.open(readme) else {
            showFailure("无法打开 Mau 文档，请检查安装目录。")
            return
        }
    }

    @objc private func quitApp() {
        isQuitting = true
        NSApp.terminate(nil)
    }

    // MARK: - WKNavigationDelegate

    private func isMauLocalOrigin(_ url: URL) -> Bool {
        return url.scheme == config.baseURL.scheme && url.host == config.baseURL.host
            && (url.port ?? 80) == (config.baseURL.port ?? 80) && url.user == nil && url.password == nil
    }

    private func isSafeExternalURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        return scheme == "http" || scheme == "https" || scheme == "mailto"
    }

    private func openLocalPath(_ rawPath: String, reveal: Bool) {
        let url = URL(fileURLWithPath: rawPath).standardizedFileURL
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir) else {
            // Never open a different location on a typo or send a filesystem path back to JS.
            webView.evaluateJavaScript("window.dispatchEvent(new Event('mau:path-missing'))")
            return
        }
        if reveal {
            NSWorkspace.shared.activateFileViewerSelecting([url])
            return
        }
        if isDir.boolValue {
            if NSWorkspace.shared.isFilePackage(atPath: url.path) {
                NSWorkspace.shared.activateFileViewerSelecting([url])
            } else {
                NSWorkspace.shared.open(url)
            }
            return
        }
        let unsafeExtensions: Set<String> = [
            "app", "command", "sh", "zsh", "bash", "pkg", "mpkg", "dmg",
            "scpt", "workflow", "action", "tool", "bin", "run",
        ]
        let ext = url.pathExtension.lowercased()
        if unsafeExtensions.contains(ext) || FileManager.default.isExecutableFile(atPath: url.path) {
            NSWorkspace.shared.activateFileViewerSelecting([url])
            return
        }
        NSWorkspace.shared.open(url)
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "mauNative",
              message.frameInfo.isMainFrame,
              let originURL = message.frameInfo.request.url,
              isMauLocalOrigin(originURL),
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else {
            return
        }
        switch action {
        case "activationGuardReady":
            guard message.webView === webView else { return }
            webView.activationGuardReady = true
        case "releaseDown", "releaseEnd":
            guard issued != nil, body["boot"] as? String == telemetry.boot, message.webView === webView else { return }
            webView.receiveRelease(body)
        case "telemetryBatch", "telemetryAck":
            guard issued != nil else { return }
            if action == "telemetryAck", body["releasePage"] != nil, message.webView === webView,
               body["boot"] as? String == telemetry.boot { webView.receiveRelease(body) }
            telemetry.receive(body)
        case "updateState":
            guard issued != nil else { return }
            let version = body["ready"] as? Bool == true ? body["targetVersion"] as? String : nil
            showUpdate(version: version, restarting: body["restarting"] as? Bool == true, localBuild: body["localBuild"] as? Bool == true)
        case "renewSession", "reconnect":
            guard issued != nil else { return }
            refreshSession(requested: true)
        case "restartService":
            guard let session = body["session"] as? String, issued?.fragment == "token=" + session,
                  Date().timeIntervalSince(lastRestart) >= 10 else { return }
            lastRestart = Date()
            restartServiceAction()
        case "openDownload":
            guard let raw = body["url"] as? String, let url = URL(string: raw), url.scheme == "blob",
                  let source = URL(string: String(raw.dropFirst(5))), isMauLocalOrigin(source) else { return }
            pendingLocalOpen = url
        case "openUrl":
            guard let raw = body["url"] as? String,
                  let url = URL(string: raw),
                  let scheme = url.scheme?.lowercased(),
                  scheme == "http" || scheme == "https" else { return }
            NSWorkspace.shared.open(url)
        case "revealPath", "openPath":
            guard let raw = body["path"] as? String, raw.hasPrefix("/") else { return }
            openLocalPath(raw, reveal: action == "revealPath")
        default:
            return
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download)
            return
        }
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        if let targetFrame = navigationAction.targetFrame, !targetFrame.isMainFrame {
            decisionHandler(.allow)
            return
        }
        if url.scheme == "about" || isMauLocalOrigin(url) {
            decisionHandler(.allow)
            return
        }
        if isSafeExternalURL(url) {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(.cancel)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        if let http = navigationResponse.response as? HTTPURLResponse,
           let disposition = http.value(forHTTPHeaderField: "Content-Disposition"),
           disposition.lowercased().contains("attachment") {
            decisionHandler(.download)
            return
        }
        if !navigationResponse.canShowMIMEType {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        if let pendingLocalOpen, navigationAction.request.url == pendingLocalOpen {
            localDownloads.insert(ObjectIdentifier(download))
            self.pendingLocalOpen = nil
        }
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        self.webView.activationGuardReady = false
        self.webView.cancelPress()
        showUpdate(version: nil)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        telemetry.lifecycle("web_process_terminated")
        showUpdate(version: nil)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsError = error as NSError
        if nsError.code == NSURLErrorCancelled { return }
        showLoadingScreen(message: "连接中断：\(error.localizedDescription)。正在尝试重连…")
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            self?.connectOrStartService(kickstartIfDown: true)
        }
    }

    // MARK: - WKUIDelegate

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if isMauLocalOrigin(url) {
                webView.load(navigationAction.request)
            } else if isSafeExternalURL(url) {
                NSWorkspace.shared.open(url)
            }
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Mau"
        alert.informativeText = message
        alert.addButton(withTitle: "好")
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Mau"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { response in
            completionHandler(response == .alertFirstButtonReturn)
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Mau"
        alert.informativeText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { response in
            completionHandler(response == .alertFirstButtonReturn ? field.stringValue : nil)
        }
    }

    // MARK: - WKDownloadDelegate

    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let downloadsDir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Downloads")
        let safeName = suggestedFilename.isEmpty ? "mau-download" : URL(fileURLWithPath: suggestedFilename).lastPathComponent
        let base = URL(fileURLWithPath: safeName).deletingPathExtension().lastPathComponent
        let ext = URL(fileURLWithPath: safeName).pathExtension

        var dest = downloadsDir.appendingPathComponent(safeName)
        var counter = 1
        while FileManager.default.fileExists(atPath: dest.path) {
            let candidate = ext.isEmpty ? "\(base) (\(counter))" : "\(base) (\(counter)).\(ext)"
            dest = downloadsDir.appendingPathComponent(candidate)
            counter += 1
        }
        downloadDestinations[ObjectIdentifier(download)] = dest
        completionHandler(dest)
    }

    func downloadDidFinish(_ download: WKDownload) {
        let key = ObjectIdentifier(download)
        let requested = localDownloads.remove(key) != nil
        guard let dest = downloadDestinations.removeValue(forKey: key) else { return }
        let ext = dest.pathExtension.lowercased()
        if requested && ["html", "htm", "pdf", "txt", "md", "png", "jpg", "jpeg", "mp4", "webm", "mov", "zip"].contains(ext) {
            openLocalPath(dest.path, reveal: false)
        } else if requested && ["js", "ts", "py", "json", "css", "swift", "go", "rs", "sh"].contains(ext),
                  let editor = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.TextEdit") {
            NSWorkspace.shared.open([dest], withApplicationAt: editor, configuration: NSWorkspace.OpenConfiguration())
        } else {
            NSWorkspace.shared.activateFileViewerSelecting([dest])
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        localDownloads.remove(ObjectIdentifier(download))
        downloadDestinations.removeValue(forKey: ObjectIdentifier(download))
        showFailure("下载失败，未能保存文件。请检查网络和下载目录权限后重试。")
    }
}

let app = NSApplication.shared
let delegate = MauAppDelegate()
app.delegate = delegate
app.run()
