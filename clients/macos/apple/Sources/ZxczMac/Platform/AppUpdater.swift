import AppKit
import Foundation

enum AppUpdaterError: LocalizedError {
    case notAppBundle
    case readOnlyInstallLocation(String)
    case extractionFailed(String)
    case signatureInvalid(String)

    var errorDescription: String? {
        switch self {
        case .notAppBundle:
            return "Auto-update only runs from a packaged .app bundle."
        case .readOnlyInstallLocation(let path):
            return "Cannot update in place at \(path) (read-only). Move zxczCode.app to /Applications first."
        case .extractionFailed(let detail):
            return "Failed to unpack update archive: \(detail)"
        case .signatureInvalid(let detail):
            return "Downloaded update failed signature verification: \(detail)"
        }
    }
}

enum AppUpdater {
    static var currentVersion: String {
        (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.1.0-alpha.1"
    }

    /// Unpacks a SHA-256-verified `.zip`, clears Gatekeeper quarantine, verifies ad-hoc signature,
    /// and schedules an atomic swap + relaunch after the current process exits.
    static func installVerifiedZipAndRelaunch(
        zipPath: String,
        beforeTerminate: @MainActor () -> Void
    ) async throws {
        let bundleUrl = Bundle.main.bundleURL.standardizedFileURL
        guard bundleUrl.pathExtension == "app" else {
            throw AppUpdaterError.notAppBundle
        }
        let parentDir = bundleUrl.deletingLastPathComponent().path
        guard FileManager.default.isWritableFile(atPath: parentDir) else {
            throw AppUpdaterError.readOnlyInstallLocation(bundleUrl.path)
        }

        let stagingDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("zxczCode-update-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: stagingDir, withIntermediateDirectories: true)

        try runTool("/usr/bin/ditto", args: ["-x", "-k", zipPath, stagingDir.path])

        let stagedApp = stagingDir.appendingPathComponent("zxczCode.app")
        guard FileManager.default.fileExists(atPath: stagedApp.path) else {
            throw AppUpdaterError.extractionFailed("zxczCode.app not found inside archive")
        }

        // Strip quarantine xattrs on the staged bundle before swapping into /Applications.
        try? runTool("/usr/bin/xattr", args: ["-cr", stagedApp.path])

        do {
            try runTool("/usr/bin/codesign", args: ["--verify", "--deep", "--strict", stagedApp.path])
        } catch {
            throw AppUpdaterError.signatureInvalid(error.localizedDescription)
        }

        // Remove downloaded zip now that the staged .app is verified.
        try? FileManager.default.removeItem(atPath: zipPath)

        // All paths passed via argv ($1..$4), never string-interpolated into shell code.
        let swapScript = """
        pid="$1"
        target="$2"
        staged="$3"
        stage_dir="$4"
        backup="${target}.updating-backup"
        i=0
        while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 150 ]; do
          sleep 0.1
          i=$((i + 1))
        done
        rm -rf "$backup"
        if mv "$target" "$backup"; then
          if mv "$staged" "$target"; then
            rm -rf "$backup" "$stage_dir"
            /usr/bin/open -n "$target"
            exit 0
          else
            mv "$backup" "$target" 2>/dev/null || true
          fi
        fi
        rm -rf "$stage_dir"
        exit 1
        """

        let helper = Process()
        helper.executableURL = URL(fileURLWithPath: "/bin/sh")
        helper.arguments = [
            "-c",
            swapScript,
            "--",
            String(ProcessInfo.processInfo.processIdentifier),
            bundleUrl.path,
            stagedApp.path,
            stagingDir.path,
        ]
        helper.standardInput = FileHandle.nullDevice
        helper.standardOutput = FileHandle.nullDevice
        helper.standardError = FileHandle.nullDevice
        try helper.run()

        await MainActor.run {
            beforeTerminate()
            NSApplication.shared.terminate(nil)
        }
    }

    private static func runTool(_ path: String, args: [String]) throws {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: path)
        proc.arguments = args
        let errPipe = Pipe()
        proc.standardError = errPipe
        proc.standardOutput = FileHandle.nullDevice
        try proc.run()
        proc.waitUntilExit()
        if proc.terminationStatus != 0 {
            let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
            let msg = String(data: errData, encoding: .utf8) ?? "exit \(proc.terminationStatus)"
            throw AppUpdaterError.extractionFailed(msg.trimmingCharacters(in: .whitespacesAndNewlines))
        }
    }
}
