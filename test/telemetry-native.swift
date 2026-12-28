// swiftc -DDEBUG macos/Sources/Telemetry.swift test/telemetry-native.swift -o /tmp/.../check
import Foundation

@main struct Check {
    static func main() throws {
        let fm = FileManager.default
        let folder = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? fm.removeItem(at: folder) }
        let size = TelemetryFiles(directory:folder, limit:100)
        func ago(_ n: Int) -> Date { Calendar.current.date(byAdding:.day, value:-n, to:Date())! }
        func names() throws -> [String] { try fm.contentsOfDirectory(atPath: folder.path) }
        try size.append(Data(count:20), now:ago(31))
        try size.append(Data(count:30), now:ago(29))
        try size.append(Data(count:40))
        let two = try names()
        precondition(two.count == 2)
        try size.append(Data(count:40))
        let one = try names()
        precondition(one.count == 1 && one.first == two.sorted().last)
        let app = Telemetry(root:folder)
        let page = UUID().uuidString
        let base: [String:Any] = ["page":page,"boot":app.boot]
        let ts = (Date().timeIntervalSince1970 * 1000).rounded()
        let row = base.merging(["ev":"nav_click","seq":1,"ts":ts,"build":"test","move_px":4,
                                "title":"secret","token":"secret","up":"/secret/path","agent_name":"../secret",
                                "up_top_els":"span.mau-roster-thread-name,button.mau-roster-thread",
                                "decision":"secret","source":"https://secret","used":true]) { a,_ in a }
        let raw = String(decoding:try JSONSerialization.data(withJSONObject:row),as:UTF8.self)
        app.receive(base.merging(["action":"telemetryBatch","lines":raw]) { a,_ in a })
        for event in ["orphan_mouseup","mousedown","mouseup","pointermove","recovery_open"] {
            var sample = row
            sample["ev"] = event
            sample["editable_focus"] = true
            sample["input_source"] = "secret"
            sample["step"] = event == "recovery_open" ? "fallback" : "secret"
            let text = String(decoding:try JSONSerialization.data(withJSONObject:sample),as:UTF8.self)
            let cleaned = WebRecord.clean(Substring(text),boot:app.boot,page:page)!
            precondition(cleaned["input_source"] == nil && cleaned["editable_focus"] as? Bool == true)
            precondition(cleaned["step"] as? String == (event == "recovery_open" ? "fallback" : nil))
        }
        for source in ["resize", "commit", "scroll"] {
            var sample = row
            sample.merge(["ev":"scroll_anomaly", "source":source, "kind":"overscroll", "from":42.5, "to":56,
                          "end":54, "client_height":820, "at_end":true, "moved":13.5]) { _,v in v }
            let text = String(decoding:try JSONSerialization.data(withJSONObject:sample),as:UTF8.self)
            let cleaned = WebRecord.clean(Substring(text),boot:app.boot,page:page)!
            for key in ["source","kind","from","to","end","client_height","at_end","moved"] { precondition(cleaned[key] != nil) }
            precondition(cleaned["title"] == nil && cleaned["token"] == nil)
        }
        for i in 0..<40 { app.scrollWheel(ts:ts+Double(i),phase:4,momentumPhase:0,x:0.5,y:-1) }
        app.scrollWheel(ts:ts+50,phase:4,momentumPhase:0,x:0,y:1)
        app.scrollWheel(ts:ts+55,phase:0,momentumPhase:4,x:0,y:2)
        app.mouseDown(ts:ts,x:10)
        app.mouseDown(ts:ts+30,x:80)
        app.receive(base.merging(["action":"telemetryAck","ts":ts+30,"ix":2,"x":80.0]) { a,_ in a })
        app.mark()
        Thread.sleep(forTimeInterval:0.7)
        app.stop()
        let dir = folder.appendingPathComponent("telemetry")
        let file = try fm.contentsOfDirectory(at:dir,includingPropertiesForKeys:nil).first!
        let contents = try String(contentsOf:file,encoding:.utf8)
        precondition(!contents.contains("secret"))
        let rows = try contents.split(separator:"\n").map { try JSONSerialization.jsonObject(with:Data($0.utf8)) as! [String:Any] }
        let wheels = rows.filter { $0["ev"] as? String == "native_wheel" }
        precondition(wheels.count == 3 && wheels[0]["count"] as? Int == 40 && wheels[0]["ts"] as? Double == ts)
        precondition(wheels[0]["scrollingDeltaX"] as? Double == 20 && wheels[0]["scrollingDeltaY"] as? Double == -40)
        precondition(wheels[1]["phase"] as? Int == 4 && wheels[2]["momentumPhase"] as? Int == 4)
        let lost = rows.filter { $0["ev"] as? String == "native_down_no_web" }
        precondition(lost.count == 1 && lost[0]["x"] as? Double == 10)
        precondition(rows.contains { $0["ev"] as? String == "manual_mark" })
        precondition(rows.contains { $0["ev"] as? String == "native_mouse" && $0["ix"] as? Int == 2 })
        precondition(rows.contains { $0["ev"] as? String == "nav_click" && $0["move_px"] as? Int == 4 && $0["up_top_els"] != nil })
        let mode = try fm.attributesOfItem(atPath:file.path)[.posixPermissions] as? Int
        precondition(mode == 0o600)
        print("Native recorder OK: capacity, 30 days, privacy, permissions, mark, matched and missed ACK")
    }
}
