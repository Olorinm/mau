import AppKit
import WebKit

private typealias Row = [String: Any]

// Used exclusively by the utility queue. No open handle survives an append or manual deletion.
final class TelemetryFiles {
    let directory: URL
    private let limit: Int
    private let fm = FileManager.default
    private let day: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()
    init(directory: URL, limit: Int = 50_000_000) {
        self.directory = directory
        self.limit = limit
    }

    func append(_ data: Data = Data(), now: Date = Date()) throws {
        guard data.count <= limit else { return }
        try fm.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        guard try directory.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink != true else { return }
        let cutoff = day.string(from: Calendar.current.date(byAdding: .day, value: -29, to: now)!) + ".jsonl"
        let files = try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
            .filter { $0.lastPathComponent.range(of: #"^\d{4}-\d\d-\d\d\.jsonl$"#, options: .regularExpression) != nil }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
        var sizes = [(URL, Int)](), total = data.count
        for file in files {
            let info = try file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
            guard info.isRegularFile == true, info.isSymbolicLink != true else { continue }
            let size = info.fileSize ?? 0
            sizes.append((file, size))
            total += size
        }
        for (file, size) in sizes where file.lastPathComponent < cutoff || total > limit {
            try fm.removeItem(at: file)
            total -= size
        }
        guard !data.isEmpty else { return }
        let path = directory.appendingPathComponent(day.string(from: now) + ".jsonl").path
        let fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_NONBLOCK, 0o600)
        guard fd >= 0 else { return }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? file.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1 else { return }
        try file.write(contentsOf: data)
    }
}

// The script bridge is an input boundary too. Never copy arbitrary fields or error text.
enum WebRecord {
    static let numbers = Set("ts event_ts editable_focus button buttons trusted seq original_seq ix thread_events roster_rows streaming input_delay_ms move_px scroll_delta_px press_ms paint_ms previous_ix previous_paint_ms previous_delay_ms duration_ms gap_ms prev_dwell_ms active_ms wait_ms dwell_ms attachments status width_bucket height_bucket roster_width ctx used focused dark collapsed opened open_called clicked moved superseded composing down_connected was_current cancelled has_focus page_changed selected_changed selected_changed_0 page_changed_0 previous_open previous_changed has_quote is_steer allowed render_ms roots_ms timeline_ms layout_ms message_count preview from to end client_height at_end".split(separator: " ").map(String.init))
    static let vocabulary = Set("""
    scroll_write scroll_anomaly commit resize scroll overscroll reversal wheel_write
    activation_click chat_render mousedown mouseup orphan_mouseup orphan_pointerup pointermove recovery_open
    pointerdown pointerup pointercancel click nav_click press_without_click click_no_change slow_commit repeat_click rage_click dead_click ui_hitch ui_timing js_error ws_state api_error nav_switch feature_action msg_send layout_change app_visibility
    thread_new thread_restore thread_archive approval_decide stop_turn side_view_open side_view_close search_close menu_close context_menu_close slash_menu_close
    dm thread subthread group profile settings apps other roster roster_search thread_link inline_card header_parent header_children back search partner_link rail header menu composer stream children add
    full strip away file browser document workspace allow deny always session cancel error rejection longtask event closed connecting reconnecting open
    unauthorized forbidden network_error rate_limited request_timeout invalid_response request_failed local_token_required access_session_expired unexpected_redirect chat_not_found turn_not_running 0 1-20 21-100 101-500 500+
    """.split(whereSeparator: \.isWhitespace).map(String.init))
    static let elements = Set("button span div p aside nav section article textarea input svg path body html i small header other none backdrop mau-roster-thread mau-roster-thread-name mau-roster-row mau-roster-item mau-roster-threads mau-thread-archive mau-roster-info mau-roster mau-roster-resizer mau-header-button mau-thread-children mau-thread-parent room-header-search-button room-composer app-mark app-switch-item modal-overlay agent-modal-overlay mau-apps-veil room-message-stream toast af-scope".split(separator: " ").map(String.init))

    static func clean(_ line: Substring, boot: String, page: String) -> [String: Any]? {
        guard line.utf8.count < 4096,
              let input = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
              input["boot"] as? String == boot, input["page"] as? String == page,
              let event = input["ev"] as? String, vocabulary.contains(event),
              input["ts"] is NSNumber, input["seq"] is NSNumber else { return nil }
        var out: Row = ["v":1, "boot":boot, "page":page, "src":"web", "ev":event]
        for (key, value) in input {
            if numbers.contains(key), value is NSNumber { out[key] = value; continue }
            guard let s = value as? String, s.utf8.count <= 256 else { continue }
            switch key {
            case "build" where s.range(of: #"^[A-Za-z0-9_-]{1,12}$"#, options:.regularExpression) != nil,
                 "agent" where s.range(of: #"^[A-Za-z0-9_-]{1,80}$"#, options:.regularExpression) != nil,
                 "agent_name" where s.range(of: #"^[\p{L}\p{M}\p{N} _.-]{1,64}$"#, options:.regularExpression) != nil:
                if s.range(of: #"^(?:[a-f0-9]{48,}|sk-|gh[pousr]_|Bearer )"#, options: [.regularExpression,.caseInsensitive]) == nil { out[key] = s }
            case "step": if s == "replay" || s == "fallback" { out[key] = s }
            case "thread": if s.range(of: #"^ps-[a-f0-9]{32}$"#, options:.regularExpression) != nil { out[key] = s }
            case "incident": if UUID(uuidString:s) != nil { out[key] = s }
            case "down_rect", "up_rect":
                let parts = s.split(separator:",")
                if parts.count == 4 && parts.allSatisfy({Int($0) != nil}) { out[key] = s }
            case "up_top_els","up","down","target","click":
                if s.split(whereSeparator: { $0 == "." || $0 == "," }).allSatisfy({elements.contains(String($0))}) { out[key] = s }
            case "dest","source","chat_kind","area","kind","code","mode","action","decision","menu_kind","len_bucket","state":
                if vocabulary.contains(s) { out[key] = s }
            default: break
            }
        }
        return out["build"] == nil ? nil : out
    }
}

final class Telemetry {
    static let preference = "MauLocalDiagnostics"
    let boot = UUID().uuidString
    private let queue = DispatchQueue(label: "mau.diagnostics", qos: .utility)
    private let files: TelemetryFiles
    private let build = String((Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "dev").suffix(12))
    private var monitor: Any?
    private var wheel = 0.0, keyTime = 0.0
    private var left = 0.0, right = 416.0
    private(set) var enabled = UserDefaults.standard.object(forKey: preference) as? Bool ?? true
    var notify: ((String?) -> Void)?

    // Queue-owned state. No synchronous callback to AppKit.
    private var page = "startup", serial = 0, counter = 0
    private var pending = [Int: Row](), recent = [Row]()
    private var wheels = [Wheel]()
    private var down = 0
    private var writing: Bool
    init(root: URL) {
        files = TelemetryFiles(directory: root.appendingPathComponent("telemetry", isDirectory: true))
        writing = enabled
        let version = Bundle(for: WKWebView.self).infoDictionary?["CFBundleVersion"] as? String ?? "unknown"
        queue.async { if self.writing {
            try? self.files.append()
            self.write("app_boot",["macos":ProcessInfo.processInfo.operatingSystemVersionString,"webkit":version])
        } }
    }
    func stop() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        queue.sync { flushWheels() }
    }
    func toggle() {
        enabled.toggle()
        UserDefaults.standard.set(enabled, forKey: Self.preference)
        queue.async { [enabled] in
            self.writing = enabled
            self.wheels.removeAll()
            self.pending.removeAll()
            self.recent.removeAll()
            if enabled { self.write("recording_enabled") }
        }
        notify?(nil)
    }
    func reveal() {
        queue.async {
            try? self.files.append()
            DispatchQueue.main.async { NSWorkspace.shared.open(self.files.directory) }
        }
    }
    func lifecycle(_ ev: String) {
        if ev == "window_focus" { keyTime = ProcessInfo.processInfo.systemUptime }
        guard enabled else { return }
        queue.async { self.write(ev) }
    }
    func recovery(_ fields:[String:Any]) {
        guard enabled else { return }
        queue.async { self.raise("click_recovered",fields) }
    }
    func dispatchInfo(_ phase:String,_ number:Int,_ start:Double,_ end:Double,_ source:String,_ context:Bool) {
        guard enabled else { return }
        let fields:Row = [phase+"_event":number,phase+"_start_ms":Int(start*1000),
                          phase+"_us":Int((end-start)*1e6),phase+"_input_source":source,phase+"_input_context":context]
        queue.async {
            let id = self.down
            if self.pending[id] != nil { self.pending[id]?.merge(fields) { _,v in v } }
            else if let i = self.recent.lastIndex(where: { $0["native_ix"] as? Int == id }) {
                self.recent[i].merge(fields) { _,v in v }
            }
        }
    }
    func mark() {
        guard enabled else { return }
        queue.async { self.raise("manual_mark", [:]) }
    }
    private func row(_ ev: String, _ data: Row) -> Row {
        serial += 1
        var result = data
        result["v"] = 1
        result["seq"] = serial
        result["ev"] = ev
        result["ts"] = data["ts"] ?? Int(Date().timeIntervalSince1970 * 1000)
        result["src"] = "native"
        result["boot"] = boot
        result["page"] = data["page"] ?? page
        result["build"] = build
        return result
    }
    private func store(_ rows: [Row]) {
        guard writing else { return }
        var data = Data()
        for r in rows {
            guard let json = try? JSONSerialization.data(withJSONObject: r) else { continue }
            data.append(json)
            data.append(10)
        }
        if !data.isEmpty { try? files.append(data) }
    }
    private func write(_ ev: String, _ data: Row = [:]) { store([row(ev, data)]) }
    private func raise(_ ev: String, _ data: Row) {
        let id = UUID().uuidString
        store([row(ev, data.merging(["incident": id]) { _, v in v })] + context(id))
        DispatchQueue.main.async { if self.enabled { self.notify?(id) } }
    }
    private func context(_ id: String) -> [Row] {
        recent.map { row("native_mouse", $0.merging(["ctx":true, "incident":id]) { _, v in v }) }
    }
    func receive(_ body: [String:Any]) {
        guard enabled, body["boot"] as? String == boot, let page = body["page"] as? String, UUID(uuidString:page) != nil else { return }
        if let a = body["left"] as? Double, let b = body["right"] as? Double { left = a; right = b }
        if body["action"] as? String == "telemetryAck" {
            guard let ix = body["ix"] as? Int, let ts = body["ts"] as? Double, let x = body["x"] as? Double else { return }
            queue.async { self.ack(page, ix, ts, x) }
        } else if let text = body["lines"] as? String {
            queue.async {
                self.page = page
                guard !text.isEmpty, text.utf8.count <= 524288 else { return }
                var rows = text.split(separator:"\n").prefix(128).compactMap { WebRecord.clean($0, boot:self.boot, page:page) }
                for item in rows where item["ctx"] == nil {
                    if let id = item["incident"] as? String { rows += self.context(id) }
                }
                self.store(rows)
            }
        }
    }
    private func ack(_ page: String, _ ix: Int, _ ts: Double, _ x: Double) {
        self.page = page
        let match = pending.compactMap { id, data -> (Int, Double)? in
            guard let start = data["ts"] as? Double, let px = data["x"] as? Double,
                  abs(start-ts) < 500, abs(px-x) < 5 else { return nil }
            return (id, abs(start-ts))
        }.min { $0.1 < $1.1 }
        guard let id = match?.0, var data = pending.removeValue(forKey:id) else { return }
        data["ix"] = ix
        data["page"] = page
        recent.append(data)
        if recent.count > 12 { recent.removeFirst() }
        if (data["pressure"] as? Float ?? 0) > 1 { write("native_pressure",data) }
    }

    // Group continuous wheel samples by phase and direction. The click context is independent.
    private struct Wheel {
        let ts: Double, phase: UInt, momentumPhase: UInt
        var x: Double, y: Double, count = 1
    }
    func scrollWheel(ts: Double, phase: UInt, momentumPhase: UInt, x: Double, y: Double) {
        guard enabled else { return }
        let sample = Wheel(ts: ts, phase: phase, momentumPhase: momentumPhase, x: x, y: y)
        queue.async {
            if var last = self.wheels.last, ts - last.ts < 100, phase == last.phase,
               momentumPhase == last.momentumPhase, x * last.x >= 0, y * last.y >= 0 {
                last.x += x
                last.y += y
                last.count += 1
                self.wheels[self.wheels.count - 1] = last
                return
            }
            if self.wheels.isEmpty {
                self.queue.asyncAfter(deadline: .now() + 2) { self.flushWheels() }
            }
            self.wheels.append(sample)
            if self.wheels.count >= 64 { self.flushWheels() }
        }
    }
    private func flushWheels() {
        guard !wheels.isEmpty else { return }
        store(wheels.map { row("native_wheel", ["ts": $0.ts, "phase": $0.phase, "momentumPhase": $0.momentumPhase,
            "scrollingDeltaX": $0.x, "scrollingDeltaY": $0.y, "count": $0.count]) })
        wheels.removeAll(keepingCapacity: true)
    }

    func attach(_ window: NSWindow) {
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown,.leftMouseUp,.scrollWheel,.pressure]) { [weak self,weak window] e in
            guard let self, self.enabled, let window, e.window === window else { return e }
            if e.type == .scrollWheel {
                self.wheel = e.timestamp
                let time = Date().timeIntervalSince1970 - ProcessInfo.processInfo.systemUptime + e.timestamp
                self.scrollWheel(ts: (time * 1000).rounded(), phase: e.phase.rawValue, momentumPhase: e.momentumPhase.rawValue,
                                 x: e.scrollingDeltaX, y: e.scrollingDeltaY)
                return e
            }
            if e.type == .pressure {
                // AppKit only defines stage on pressure events.
                if e.stage >= 2 {
                    let stage = e.stage, pressure = e.pressure
                    self.queue.async { self.update(stage:stage, pressure:pressure) }
                }
                return e
            }
            let point = e.locationInWindow, height = window.contentLayoutRect.height
            guard point.y >= 0, point.y < height else { return e }
            let up = e.type == .leftMouseUp, time = e.timestamp, now = ProcessInfo.processInfo.systemUptime
            let key = window.isKeyWindow, count = e.clickCount, pressure = e.pressure
            let flags = e.modifierFlags.intersection(.deviceIndependentFlagsMask).rawValue
            let band = point.x >= self.left && point.x < self.right, wheel = self.wheel, focus = self.keyTime
            let wall = Date().timeIntervalSince1970
            self.queue.async {
                let ts = ((wall-now+time)*1000).rounded()
                if up { self.update(up: ts); return }
                self.begin(["ts":ts, "x":Double(point.x), "y":Double(height-point.y), "in_roster_band":band,
                    "is_key_window":key, "click_count":count, "pressure":pressure, "stage":0, "modifiers":flags,
                    "event_lag_ms":Int(max(0,now-time)*1000),
                    "ms_since_key_window":focus > 0 ? Int(max(0,time-focus)*1000) : -1,
                    "ms_since_last_wheel":wheel > 0 ? Int(max(0,time-wheel)*1000) : -1])
            }
            return e
        }
    }
    private func update(up: Double? = nil, stage: Int = 0, pressure: Float = 0) {
        func change(_ data: inout Row) {
            if let up { data["press_ms"] = Int(up - (data["ts"] as? Double ?? up)) }
            else if stage > (data["stage"] as? Int ?? 0) {
                data["stage"] = stage
                data["pressure"] = pressure
                write("native_pressure",data)
            }
        }
        if var data = pending[down] { change(&data); pending[down] = data }
        else if var data = recent.last, data["native_ix"] as? Int == down { change(&data); recent[recent.count-1] = data }
    }
    #if DEBUG
    func mouseDown(ts: Double, x: Double) {
        queue.async { self.begin(["ts":ts, "x":x]) }
    }
    #endif
    private func begin(_ fields: Row) {
        counter += 1
        down = counter
        let id = counter
        pending[id] = fields.merging(["native_ix":id,"page":page]) { _, v in v }
        queue.asyncAfter(deadline:.now() + .milliseconds(500)) {
            guard let data = self.pending.removeValue(forKey:id) else { return }
            self.raise("native_down_no_web",data)
        }
    }
}
