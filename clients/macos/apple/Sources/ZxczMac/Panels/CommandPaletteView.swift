import SwiftUI

struct CommandPaletteView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var query: String = ""
    @State private var selection: PaletteResultID?

    private struct ActionItem: Identifiable {
        let id: String
        let title: String
        let subtitle: String
        let icon: String
        let run: () -> Void
    }

    private var actions: [ActionItem] {
        var list: [ActionItem] = [
            ActionItem(id: "new-thread", title: "New Thread", subtitle: "⌘N", icon: "plus.bubble") {
                dismiss()
                store.showNewThreadSheet = true
            },
            ActionItem(id: "diff", title: "Inspect Thread Diff", subtitle: "⌘D", icon: "doc.text.magnifyingglass") {
                dismiss()
                store.showDiffInspector = true
            },
            ActionItem(id: "quota", title: "Open Quota & Host Telemetry", subtitle: "⌘⇧D", icon: "gauge.with.dots.needle.50percent") {
                dismiss()
                store.openControlCenter(.quota)
            },
            ActionItem(id: "dispatch", title: "Open Dispatch Proposals", subtitle: "Triage", icon: "tray.full") {
                dismiss()
                store.openControlCenter(.dispatch)
            },
            ActionItem(id: "webcodex", title: "Open WebCodex Hub & Mac Runners", subtitle: "Remote Workspace", icon: "laptopcomputer.and.iphone") {
                dismiss()
                store.openControlCenter(.webcodex)
            },
            ActionItem(id: "browser", title: "Open Current Thread in Browser", subtitle: "⌘⇧O", icon: "safari") {
                dismiss()
                store.openSelectedThreadInBrowser()
            },
            ActionItem(id: "reconnect", title: "Reconnect Server Now", subtitle: "⌘R", icon: "arrow.clockwise") {
                dismiss()
                store.reconnectNow()
            },
            ActionItem(id: "updates", title: "Check for Updates...", subtitle: "v\(AppUpdater.currentVersion)", icon: "arrow.down.app") {
                dismiss()
                store.checkForUpdates(interactive: true)
            },
        ]

        if let thread = store.activeThread {
            let nextMode = thread.interactionMode == "plan" ? "default" : "plan"
            list.insert(
                ActionItem(
                    id: "toggle-plan",
                    title: nextMode == "plan" ? "Switch to Plan Mode" : "Switch to Default Mode",
                    subtitle: thread.title,
                    icon: "list.bullet.clipboard"
                ) {
                    dismiss()
                    store.setActiveThreadInteractionMode(nextMode)
                },
                at: 1
            )
        }

        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if q.isEmpty { return list }
        return list.filter { $0.title.lowercased().contains(q) || $0.subtitle.lowercased().contains(q) }
    }

    private var matchingThreads: [FfiThreadRow] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let base = store.sidebar.threads.filter { !$0.archived }
        if q.isEmpty { return Array(base.prefix(8)) }
        return Array(base.filter {
            $0.title.lowercased().contains(q) || ($0.branch?.lowercased().contains(q) ?? false)
        }.prefix(12))
    }

    private func resultIDs(_ commands: [ActionItem], _ threads: [FfiThreadRow]) -> [PaletteResultID] {
        commands.map { .command($0.id) } + threads.map { .thread($0.id) }
    }

    private func moveSelection(_ step: Int) {
        selection = PaletteResultID.selection(
            in: resultIDs(actions, matchingThreads), keeping: selection, movingBy: step
        )
    }

    private func openThread(_ id: String) {
        dismiss()
        store.selectThread(id)
    }

    private func runSelection() {
        let commands = actions
        let threads = matchingThreads
        guard let selected = PaletteResultID.selection(in: resultIDs(commands, threads), keeping: selection) else { return }
        switch selected {
        case .command(let id): commands.first { $0.id == id }?.run()
        case .thread(let id): openThread(id)
        }
    }

    var body: some View {
        let commands = actions
        let threads = matchingThreads
        let ids = resultIDs(commands, threads)
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(.secondary)
                PaletteSearchField(text: $query, move: moveSelection, submit: runSelection)
                Button("Esc") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .buttonStyle(.plain)
                    .font(.caption)
                    .foregroundStyle(.tertiary)
            }
            .padding(14)

            Divider()

            ScrollViewReader { reader in
                List(selection: $selection) {
                    if !commands.isEmpty {
                        Section("Commands") {
                            ForEach(commands) { item in
                                Button {
                                    item.run()
                                } label: {
                                    HStack {
                                        Image(systemName: item.icon)
                                            .frame(width: 20)
                                            .foregroundStyle(.secondary)
                                        Text(item.title)
                                        Spacer()
                                        Text(item.subtitle)
                                            .font(.caption)
                                            .foregroundStyle(.tertiary)
                                    }
                                }
                                .buttonStyle(.plain)
                                .tag(PaletteResultID.command(item.id))
                                .id(PaletteResultID.command(item.id))
                            }
                        }
                    }

                    if !threads.isEmpty {
                        Section("Threads") {
                            ForEach(threads, id: \.id) { thread in
                                Button {
                                    openThread(thread.id)
                                } label: {
                                    HStack {
                                        Image(systemName: thread.isLiveRun ? "bolt.fill" : "bubble.left")
                                            .frame(width: 20)
                                            .foregroundStyle(thread.isLiveRun ? .green : .secondary)
                                        Text(thread.title)
                                            .lineLimit(1)
                                        Spacer()
                                        if let branch = thread.branch {
                                            Text(branch)
                                                .font(.caption2.monospaced())
                                                .foregroundStyle(.tertiary)
                                        }
                                    }
                                }
                                .buttonStyle(.plain)
                                .tag(PaletteResultID.thread(thread.id))
                                .id(PaletteResultID.thread(thread.id))
                            }
                        }
                    }
                }
                .listStyle(.inset)
                .onChange(of: ids, initial: true) { _, visible in
                    selection = PaletteResultID.selection(in: visible, keeping: selection)
                }
                .onChange(of: selection) { _, selected in
                    if let selected { reader.scrollTo(selected) }
                }
            }
        }
        .frame(width: 560, height: 420)
    }
}
