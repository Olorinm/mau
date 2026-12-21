// Compile alongside MauWebView.swift and Telemetry.swift, pass the JS from
// scripts/test-roster-release.sh. Drive real WebKit without opening the user's page.
import WebKit
import AppKit

@main @MainActor final class ReleaseCheck: NSObject, WKScriptMessageHandler {
    var web: MauWebView!
    var window: NSWindow!
    var down = 0, end = 0
    func userContentController(_ userContentController:WKUserContentController,didReceive message:WKScriptMessage) {
        let body = message.body as! [String:Any]
        if body["action"] as? String == "releaseDown" || body["releasePage"] != nil { down += 1 } else { end += 1 }
        web.receiveRelease(body)
    }
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        Task { @MainActor in
            do { try await ReleaseCheck().run(); exit(0) }
            catch { print("Failure",error); exit(1) }
        }
        app.run()
    }
    func run() async throws {
        let fm = FileManager.default
        let folder = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? fm.removeItem(at:folder) }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(self,name:"mauNative")
        let frame = NSRect(x:0,y:0,width:400,height:260)
        window = NSWindow(contentRect:frame,styleMask:[.titled],backing:.buffered,defer:false)
        web = MauWebView(frame:frame,configuration:config)
        window.contentView = web
        window.alphaValue = 0.01
        window.makeKeyAndOrderFront(nil)
        app.activate(ignoringOtherApps:true)
        let script = try String(contentsOfFile:CommandLine.arguments[1],encoding:.utf8)
        let runOff = CommandLine.arguments.contains("--off")
        UserDefaults.standard.set(!runOff,forKey:Telemetry.preference)
        defer { UserDefaults.standard.removeObject(forKey:Telemetry.preference) }
        let logger = Telemetry(root:folder)
        web.diagnostics = logger
        logger.attach(window)
        let html = """
        <div class=mau-roster><button style="position:absolute;left:20px;top:20px;width:150px;height:60px"
          class=mau-roster-thread data-thread-row=fixture onclick="opens++;releaseOpened()">test</button></div>
        <script>
        window.__mauRecording={boot:"test",enabled:\(!runOff)};
        let opens=0,queries=0,drop=false, trace=[];
        for(const k of ["pointerup","pointerdown","pointermove","mousedown","mouseup","click","wheel","scroll","blur","keydown","pointercancel"]) addEventListener(k,e=>trace.push([k,e.button,e.isTrusted,drop,e.timeStamp]),true);
        for(const k of ["pointerup","mouseup","click"]) addEventListener(k,e=>{
          if(drop && e.isTrusted)e.stopImmediatePropagation()
        },true);
        \(script)
        installRelease();
        startRecorder("test",()=>{});
        const release = window.__mauRelease;
        window.__mauRelease=(...args)=>{queries++;return release(...args)};
        </script>
        """
        web.loadHTMLString(html,baseURL:URL(string:"http://127.0.0.1/"))
        func wait(_ ms:UInt64) async throws { try await Task.sleep(nanoseconds:ms*1000000) }
        for _ in 0..<80 {
            try await wait(50)
            if !web.isLoading && window.isKeyWindow && app.isActive { break }
        }
        guard window.isKeyWindow, app.isActive else { throw NSError(domain:"test window failed focus: key=\(window.isKeyWindow) active=\(app.isActive)",code:1) }
        for mode in ["normal","missing","reordered","fallback","drag","long","modified","double","superseded","blur","scroll"] {
            _ = try await web.evaluateJavaScript("trace=[];opens=queries=0;drop=\(mode == "fallback")")
            func event(_ type:NSEvent.EventType,_ shift:CGFloat=0) -> NSEvent {
                NSEvent.mouseEvent(with:type,location:NSPoint(x:60+shift,y:215),
                  modifierFlags:mode=="modified" ? [.shift]:[],timestamp:ProcessInfo.processInfo.systemUptime,
                  windowNumber:window.windowNumber,context:nil,eventNumber:12,clickCount:mode=="double" ? 2:1,pressure:1)!
            }
            let first = event(.leftMouseDown)
            if mode == "normal" {
                web.activationGuardReady = true
                precondition(window.contentView?.hitTest(first.locationInWindow) === web)
                precondition(web.acceptsFirstMouse(for: first))
            }
            web.observe(first)
            if mode=="reordered" { web.mouseUp(with:event(.leftMouseUp)) }
            web.mouseDown(with:first)
            try await wait(mode=="long" ? 810:50)
            if mode=="drag" { web.observe(event(.leftMouseDragged,20)) }
            let up = event(.leftMouseUp)
            web.observe(up)
            if mode=="normal" { web.mouseUp(with:up) }
            if mode=="superseded" { web.observe(event(.leftMouseDown,120)) }
            if mode=="blur" { web.cancelPress() }
            if mode=="scroll" { _ = try await web.evaluateJavaScript("window.dispatchEvent(new WheelEvent('wheel'))") }
            try await wait(430)
            let values = try await web.evaluateJavaScript("[opens,queries]") as! [Int]
            let expected = ["normal":[1,0],"missing":[1,1],"reordered":[1,1],"fallback":[1,2]][mode] ?? [0,0]
            guard values==expected else {
                print(try await web.evaluateJavaScript("JSON.stringify(trace)") ?? "")
                throw NSError(domain:"\(mode) got \(values), expected \(expected), down \(down), end \(end)",code:2)
            }
            print(mode,values)
            web.cancelPress()
            _ = try await web.evaluateJavaScript("drop=true")
            web.mouseUp(with:up)
            try await wait(30)
        }
        logger.stop()
        if runOff { precondition(!fm.fileExists(atPath:folder.path)) }
        else {
            let dir = folder.appendingPathComponent("telemetry")
            let file = try fm.contentsOfDirectory(at:dir,includingPropertiesForKeys:nil).first!
            let lines = try String(contentsOf:file,encoding:.utf8).split(separator:"\n")
            let steps = try lines.compactMap { line -> String? in
                let r = try JSONSerialization.jsonObject(with:Data(line.utf8)) as! [String:Any]
                guard r["ev"] as? String=="click_recovered" else { return nil }
                precondition(r["input_source"] != nil && r["input_context"] != nil && r["editable_focus"] != nil)
                return r["step"] as? String
            }
            precondition(steps == ["replay","replay","replay","fallback"])
        }
        print("WKWebView checks OK. Diagnostics off:",runOff)
    }
}
