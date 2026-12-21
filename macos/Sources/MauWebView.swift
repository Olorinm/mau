import AppKit
import WebKit
import Carbon.HIToolbox

private func keyboardSource() -> String {
    guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
          let value = TISGetInputSourceProperty(source,kTISPropertyInputSourceID) else { return "unknown" }
    let id = Unmanaged<CFString>.fromOpaque(value).takeUnretainedValue() as String
    return id.range(of: #"^[A-Za-z0-9._-]{1,128}$"#,options:.regularExpression) == nil ? "unknown" : id
}

// Main-thread only. A token is valid for exactly one native press and one document.
final class MauWebView: WKWebView {
    private final class Press {
        let point: CGPoint, timestamp: Double, time: Double
        var up: NSEvent?
        var ix: Int?
        var page = ""
        var replayed = false
        var metadata = [String:Any]()
        init(_ e:NSEvent, point:CGPoint) {
            self.point = point
            time = e.timestamp
            timestamp = (Date().timeIntervalSince1970 - ProcessInfo.processInfo.systemUptime + time)*1000
        }
    }
    weak var diagnostics: Telemetry?
    private var press: Press?
    private var monitor: Any?
    private var replaying = false
    private var clock: Double { ProcessInfo.processInfo.systemUptime }

    var activationGuardReady = false

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        guard let event, event.type == .leftMouseDown, event.window === window,
              activationGuardReady else { return super.acceptsFirstMouse(for: event) }
        // WebKit delivers the original press. No synthetic event, focus change or release replay.
        cancelPress()
        diagnostics?.lifecycle("first_mouse_accepted")
        evaluateJavaScript("window.dispatchEvent(new Event('mau:first-mouse'))")
        return true
    }

    func observePresses() {
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown,.leftMouseUp,.leftMouseDragged,
            .rightMouseDown,.otherMouseDown,.pressure,.scrollWheel,.keyDown,.flagsChanged,.beginGesture]) { [weak self] event in
            self?.observe(event)
            return event
        }
    }
    func stopPresses() {
        cancelPress()
        if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
    }
    func cancelPress() { press?.up = nil; press = nil }
    private func position(_ event: NSEvent) -> CGPoint {
        let p = convert(event.locationInWindow, from:nil)
        return CGPoint(x:p.x,y:isFlipped ? p.y : bounds.height-p.y)
    }
    private var ready: Bool {
        window?.isKeyWindow == true && NSApp.isActive && !isHiddenOrHasHiddenAncestor && pageZoom == 1 && magnification == 1
    }
    func observe(_ e:NSEvent) {
        if e.type == .leftMouseDown { cancelPress() }
        else if press == nil { return }
        guard ready, e.window === window, e.modifierFlags.intersection(.deviceIndependentFlagsMask).isEmpty else { cancelPress(); return }
        switch e.type {
        case .leftMouseDown:
            let p = position(e)
            guard e.clickCount == 1, bounds.contains(p), clock-e.timestamp < 0.8 else { return }
            let candidate = Press(e,point:p)
            press = candidate
            DispatchQueue.main.asyncAfter(deadline:.now()+1.5) { [weak self, weak candidate] in
                if self?.press === candidate { self?.cancelPress() }
            }
        case .pressure:
            if e.stage >= 2 { cancelPress() }
        case .leftMouseDragged, .leftMouseUp:
            guard let candidate = press, candidate.up == nil else { cancelPress(); return }
            let p = position(e)
            guard hypot(candidate.point.x-p.x,candidate.point.y-p.y)<8,
                  e.timestamp >= candidate.time, e.timestamp-candidate.time < 0.8 else { cancelPress(); return }
            if e.type == .leftMouseDragged { return }
            guard e.clickCount == 1 else { cancelPress(); return }
            candidate.up = e
            DispatchQueue.main.asyncAfter(deadline:.now()+0.15) { [weak self, weak candidate] in
                guard let self, let candidate, self.press === candidate else { return }
                self.check(candidate, fallback:false)
            }
        default: cancelPress()
        }
    }
    func receiveRelease(_ body:[String:Any]) {
        guard let p = press, let ix = body["ix"] as? Int, let page = (body["releasePage"] ?? body["page"]) as? String,
              UUID(uuidString:page) != nil else { return }
        if body["action"] as? String == "releaseEnd" {
            if p.ix == ix && p.page == page { cancelPress() }
            return
        }
        guard p.ix == nil, let x = body["x"] as? Double, let y = body["y"] as? Double,
              let ts = body["ts"] as? Double, abs(ts-p.timestamp)<30,
              hypot(p.point.x-x,p.point.y-y)<3 else { return }
        p.ix = ix
        p.page = page
        p.metadata["editable_focus"] = body["editable_focus"] as? Bool ?? false
    }
    private func check(_ p:Press, fallback:Bool) {
        guard let up = p.up, let ix = p.ix, fallback == p.replayed, ready,
              NSEvent.pressedMouseButtons == 0, clock-up.timestamp < 0.55 else { cancelPress(); return }
        let point = position(up)
        let step = fallback ? "fallback" : "replay"
        let deadline = (Date().timeIntervalSince1970 + 0.55 - (clock-up.timestamp))*1000
        let args:[String:Any] = ["token":p.page,"ix":ix,"step":step,"x":point.x,"y":point.y,"deadline":deadline]
        let fields = p.metadata.merging(["step":step,"ix":ix]) { _,new in new }
        callAsyncJavaScript("return window.__mauRelease?.(token,ix,step,x,y,deadline) === true",
                            arguments:args,in:nil,in:.page) { [weak self, weak p] result in
            guard let self else { return }
            let accepted = (try? result.get() as? Bool) == true
            // The synchronous fallback click may have already sent releaseEnd.
            if fallback && accepted { self.diagnostics?.recovery(fields) }
            guard let p, self.press === p else { return }
            guard accepted, !fallback, !p.replayed, self.ready, NSEvent.pressedMouseButtons == 0,
                  let original = p.up, self.clock-original.timestamp < 0.55 else { self.cancelPress(); return }
            p.replayed = true
            self.diagnostics?.recovery(fields)
            self.replaying = true
            self.mouseUp(with:original)
            self.replaying = false
            DispatchQueue.main.asyncAfter(deadline:.now()+0.1) { [weak self, weak p] in
                guard let self, let p, self.press === p else { return }
                self.check(p,fallback:true)
            }
        }
    }
    override func mouseDown(with event:NSEvent) {
        guard diagnostics?.enabled == true else { super.mouseDown(with:event); return }
        let source = keyboardSource(), context = inputContext != nil
        press?.metadata["input_source"] = source
        press?.metadata["input_context"] = context
        let start = clock
        super.mouseDown(with:event)
        diagnostics?.dispatchInfo("down",event.eventNumber,start,clock,source,context)
    }
    override func mouseUp(with event:NSEvent) {
        guard diagnostics?.enabled == true else { super.mouseUp(with:event); return }
        let source = keyboardSource(), context = inputContext != nil, start = clock
        super.mouseUp(with:event)
        diagnostics?.dispatchInfo(replaying ? "replay" : "up",event.eventNumber,start,clock,source,context)
    }
}
