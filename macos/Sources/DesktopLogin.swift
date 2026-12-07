import CryptoKit
import Foundation

struct DesktopLogin {
    static func loopbackURL(_ raw: String?) -> URL? {
        guard let raw = raw, let url = URLComponents(string: raw),
              url.scheme == "http", let host = url.host?.lowercased(),
              ["localhost", "127.0.0.1", "[::1]"].contains(host),
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              url.path.isEmpty || url.path == "/", (1...65535).contains(url.port ?? 80) else { return nil }
        let address = host == "localhost" ? "127.0.0.1" : host
        return URL(string: "http://\(address):\(url.port ?? 80)")
    }

    struct Info: Decodable {
        struct Proof: Decodable { let instance: String; let proof: String }
        let login: String
        let desktop: Proof
    }

    static func consoleURL(base: URL, data: Data, challenge: String, ownerKey: String) -> URL? {
        guard let info = try? JSONDecoder().decode(Info.self, from: data), info.login == "local",
              UUID(uuidString: info.desktop.instance) != nil,
              let origin = loopbackURL(base.absoluteString) else { return nil }
        let key = SymmetricKey(data: Data(ownerKey.utf8))
        let context = "\(origin.absoluteString)\n\(info.desktop.instance)"
        func mac(_ message: String) -> String {
            HMAC<SHA256>.authenticationCode(for: Data(message.utf8), using: key)
                .map { String(format: "%02x", $0) }.joined()
        }
        guard mac("mau-desktop-server-v1\n\(context)\n\(challenge)") == info.desktop.proof else { return nil }
        var components = URLComponents(url: origin, resolvingAgainstBaseURL: false)
        components?.fragment = "token=" + mac("mau-desktop-session-v1\n\(context)")
        return components?.url
    }
}
