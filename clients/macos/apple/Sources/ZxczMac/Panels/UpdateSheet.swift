import AppKit
import SwiftUI

struct UpdateSheet: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Image(systemName: "arrow.down.app.fill")
                    .font(.title)
                    .foregroundStyle(.blue)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Software Update")
                        .font(.title3.bold())
                    Text("Current version: v\(AppUpdater.currentVersion)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
            }

            Divider()

            if store.isCheckingUpdate {
                HStack(spacing: 10) {
                    ProgressView().controlSize(.small)
                    Text("Checking GitHub Releases...")
                }
                .padding(.vertical, 12)
            } else if let info = store.availableUpdate {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text("New version available: v\(info.version)")
                            .font(.headline)
                        Spacer()
                        let mb = Double(info.sizeBytes) / (1024.0 * 1024.0)
                        Text(String(format: "%.1f MB", mb))
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }

                    if !info.notes.isEmpty {
                        ScrollView {
                            Text(info.notes)
                                .font(.callout)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .textSelection(.enabled)
                        }
                        .frame(maxHeight: 160)
                        .padding(8)
                        .background(.quaternary.opacity(0.3), in: RoundedRectangle(cornerRadius: 8))
                    }

                    Text("SHA-256: \(info.sha256Hex.prefix(16))…")
                        .font(.caption2.monospaced())
                        .foregroundStyle(.tertiary)
                }
            } else {
                Text(store.updateStatusMessage ?? "You're up to date.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 12)
            }

            if let err = store.updateError {
                Text(err)
                    .font(.callout)
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
            }

            HStack {
                if let info = store.availableUpdate, let url = URL(string: info.htmlUrl) {
                    Button("View Release") {
                        NSWorkspace.shared.open(url)
                    }
                } else {
                    Button("Check Again") {
                        store.checkForUpdates(interactive: true)
                    }
                    .disabled(store.isCheckingUpdate || store.isInstallingUpdate)
                }

                Spacer()

                Button("Close") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .disabled(store.isInstallingUpdate)

                if store.availableUpdate != nil {
                    Button {
                        store.installAvailableUpdate()
                    } label: {
                        if store.isInstallingUpdate {
                            HStack(spacing: 6) {
                                ProgressView().controlSize(.small)
                                Text("Updating...")
                            }
                        } else {
                            Text("Update & Relaunch")
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
                    .disabled(store.isInstallingUpdate)
                }
            }
        }
        .padding(20)
        .frame(width: 460)
    }
}
