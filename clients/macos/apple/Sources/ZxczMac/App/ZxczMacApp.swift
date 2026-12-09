import SwiftUI

@main
struct ZxczMacApp: App {
    @State private var store = ClientStore()

    var body: some Scene {
        WindowGroup("zxcz Code") {
            MainContentView()
                .environment(store)
                .frame(minWidth: 860, minHeight: 560)
        }
        .commands {
            CommandGroup(after: .appSettings) {
                Button("Connect / Pair Server...") {
                    store.showPairingSheet = true
                }
                .keyboardShortcut(",", modifiers: [.command, .shift])

                Button("Reconnect Now") {
                    store.reconnectNow()
                }
                .keyboardShortcut("r", modifiers: .command)

                Button("Open Thread in Browser") {
                    store.openSelectedThreadInBrowser()
                }
                .keyboardShortcut("o", modifiers: [.command, .shift])
            }
        }

        MenuBarExtra {
            MenuBarHudView()
                .environment(store)
        } label: {
            let hud = store.sidebar.hud
            HStack(spacing: 4) {
                Image(systemName: hud.pendingApprovalCount > 0 ? "exclamationmark.bubble.fill" : "terminal.fill")
                if hud.activeRunCount > 0 {
                    Text("\(hud.activeRunCount)")
                        .monospacedDigit()
                }
            }
        }
        .menuBarExtraStyle(.menu)
    }
}

private struct MainContentView: View {
    @Environment(ClientStore.self) private var store

    var body: some View {
        @Bindable var bindable = store
        NavigationSplitView {
            SidebarView()
                .navigationSplitViewColumnWidth(min: 220, ideal: 260, max: 360)
        } detail: {
            ThreadDetailView()
        }
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if let profile = store.activeProfile {
                    Text(profile.label)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Button {
                    store.openSelectedThreadInBrowser()
                } label: {
                    Label("Open in Browser", systemImage: "safari")
                }
                .help("Open current thread in Web browser (⌘⇧O)")

                Button {
                    store.showPairingSheet = true
                } label: {
                    Label("Server Connection", systemImage: "link.badge.plus")
                }
            }
        }
        .sheet(isPresented: $bindable.showPairingSheet) {
            PairingSheet()
                .environment(store)
        }
    }
}

private struct ThreadDetailView: View {
    @Environment(ClientStore.self) private var store

    var body: some View {
        @Bindable var bindable = store
        VStack(spacing: 0) {
            if let banner = store.errorBanner {
                HStack {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.yellow)
                    Text(banner)
                        .font(.callout)
                        .lineLimit(2)
                    Spacer()
                    Button("Reconnect") {
                        store.reconnectNow()
                    }
                    .controlSize(.small)
                    Button("Re-pair") {
                        store.showPairingSheet = true
                    }
                    .controlSize(.small)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(.red.opacity(0.14))
            }

            if let thread = store.activeThread {
                // Header strip
                HStack(spacing: 10) {
                    Text(thread.title.isEmpty ? "Thread" : thread.title)
                        .font(.headline)
                        .lineLimit(1)
                    if let model = thread.modelLabel {
                        Text(model)
                            .font(.caption.monospaced())
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(.quaternary, in: Capsule())
                    }
                    if let mode = thread.interactionMode {
                        Text(mode)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    if thread.hasMoreHistory {
                        Text("Bounded window")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)

                Divider()

                TranscriptTableView(rows: thread.rows)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                if !thread.pendingRequests.isEmpty {
                    VStack(spacing: 8) {
                        ForEach(thread.pendingRequests, id: \.requestId) { req in
                            ApprovalBannerView(request: req)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                }

                Divider()

                // Composer bar
                HStack(alignment: .bottom, spacing: 10) {
                    ComposerTextView(
                        text: $bindable.composerText,
                        onSubmit: { store.sendCurrentMessage() },
                        onTextChanged: { store.persistCurrentDraft() }
                    )
                    .frame(minHeight: 40, maxHeight: 140)
                    .background(.background, in: RoundedRectangle(cornerRadius: 8))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8)
                            .stroke(.separator, lineWidth: 1)
                    )

                    if thread.activeRunId != nil {
                        Button(role: .destructive) {
                            store.interruptActiveRun()
                        } label: {
                            Image(systemName: "stop.circle.fill")
                                .font(.title2)
                        }
                        .buttonStyle(.plain)
                        .help("Stop active run")
                    }

                    Button {
                        store.sendCurrentMessage()
                    } label: {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.title2)
                    }
                    .buttonStyle(.plain)
                    .disabled(store.isSending || store.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .help(thread.activeRunId != nil ? "Steer active run (↩)" : "Send message (↩)")
                }
                .padding(12)
            } else {
                ContentUnavailableView(
                    "Select a Thread",
                    systemImage: "bubble.left.and.bubble.right",
                    description: Text("Choose a conversation from the sidebar or pair a server.")
                )
            }
        }
    }
}

private struct MenuBarHudView: View {
    @Environment(ClientStore.self) private var store

    var body: some View {
        let hud = store.sidebar.hud
        Text("Active runs: \(hud.activeRunCount)")
        Text("Pending approvals: \(hud.pendingApprovalCount)")
        Text("Unread threads: \(hud.unreadThreadCount)")
        Divider()
        Button("Reconnect Now") {
            store.reconnectNow()
        }
        Button("Open in Browser") {
            store.openSelectedThreadInBrowser()
        }
        Divider()
        Button("Quit zxcz Code") {
            store.disconnect()
            NSApplication.shared.terminate(nil)
        }
    }
}
