import Foundation

// Usage: swift main.swift path/to/zxczCode.app. No server, login, or running app is needed.
guard CommandLine.arguments.count == 2,
      let app = Bundle(url: URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)),
      let resources = app.resourceURL else {
    fatalError("Expected the path to the packaged zxczCode.app")
}

let examples: [(key: String, argument: String?)] = [
    ("Server connection", nil), ("Offline", nil), ("Connecting…", nil), ("Handshaking…", nil),
    ("Live · v%@", "1.8.0-rc.2"), ("Reconnecting (attempt %@)…", "23"),
    ("Cloudflare Access blocked (HTTP %@)", "403"), ("Sign-in required", nil),
]

for language in ["en", "zh-Hans"] {
    let directory = resources.appendingPathComponent("\(language).lproj", isDirectory: true)
    guard app.localizations.contains(language), let bundle = Bundle(url: directory) else {
        fatalError("Language missing from packaged app: \(language)")
    }
    for (key, argument) in examples {
        let missing = "__missing_translation__"
        let text = bundle.localizedString(forKey: key, value: missing, table: "ConnectionStatus")
        precondition(!text.isEmpty && text != missing, "\(language): missing \(key)")
        precondition(language == "en" ? text == key : text != key, "\(language): untranslated \(key)")
        let parts = text.components(separatedBy: "%@")
        precondition(parts.count == (argument == nil ? 1 : 2) && !parts.joined().contains("%"),
                     "\(language): invalid format for \(key)")
        if let argument {
            precondition(String.localizedStringWithFormat(text, argument).contains(argument),
                         "\(language): lost argument for \(key)")
        }
    }
}
print("Packaged English and Simplified Chinese connection status checks passed")
