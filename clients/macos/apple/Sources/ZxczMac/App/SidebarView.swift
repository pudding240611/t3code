import SwiftUI

struct SidebarView: View {
    @Environment(ClientStore.self) private var store

    private var filteredThreads: [FfiThreadRow] {
        let q = store.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return store.sidebar.threads.filter { t in
            if t.archived { return false }
            if !store.showSettledThreads && t.settled { return false }
            if q.isEmpty { return true }
            return t.title.lowercased().contains(q)
                || (t.branch?.lowercased().contains(q) ?? false)
        }
    }

    private var threadsByProject: [String: [FfiThreadRow]] {
        Dictionary(grouping: filteredThreads, by: \.projectId)
    }

    var body: some View {
        @Bindable var bindable = store
        VStack(spacing: 0) {
            List(selection: Binding(
                get: { store.selectedThreadId },
                set: { store.selectThread($0) }
            )) {
                ForEach(store.sidebar.projects.filter { !$0.archived }, id: \.id) { project in
                    let projectThreads = threadsByProject[project.id] ?? []
                    if !projectThreads.isEmpty || store.searchQuery.isEmpty {
                        Section {
                            ForEach(projectThreads, id: \.id) { thread in
                                ThreadSidebarRowView(thread: thread)
                                    .tag(thread.id)
                                    .contextMenu {
                                        Button(thread.pinned ? "Unpin" : "Pin") {
                                            store.setThreadPinned(thread.id, pinned: !thread.pinned)
                                        }
                                        Button(thread.settled ? "Reopen" : "Settle") {
                                            store.setThreadSettled(thread.id, settled: !thread.settled)
                                        }
                                        Divider()
                                        Button("Archive", role: .destructive) {
                                            store.setThreadArchived(thread.id, archived: true)
                                        }
                                    }
                            }
                        } header: {
                            HStack {
                                Text(project.title)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                Spacer()
                                if project.activeThreadCount > 0 {
                                    Text("\(project.activeThreadCount)")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.tertiary)
                                }
                            }
                        }
                    }
                }
            }
            .listStyle(.sidebar)
            .searchable(text: $bindable.searchQuery, placement: .sidebar, prompt: "Filter threads")

            Divider()

            HStack(spacing: 8) {
                connectionStatus
                Spacer()
                Toggle("Settled", isOn: $bindable.showSettledThreads)
                    .toggleStyle(.checkbox)
                    .font(.caption)
                    .controlSize(.small)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
    }

    private var connectionStatus: some View {
        let status = connectionLabel
        return HStack(spacing: 8) {
            ConnectionDotView(state: store.connectionState)
            Text(verbatim: status)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.middle)
        }
        // Speak the state once, without treating the dot or the neighbouring toggle as part of it.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: connectionText("Server connection")))
        .accessibilityValue(Text(verbatim: status))
        .accessibilityAddTraits(.isStaticText)
    }

    private var connectionLabel: String {
        switch store.connectionState {
        case .live(_, let version):
            return connectionText("Live · v%@", value: version)
        case .connecting:
            return connectionText("Connecting…")
        case .handshaking:
            return connectionText("Handshaking…")
        case .reconnecting(let attempt, _, _):
            return connectionText("Reconnecting (attempt %@)…", value: String(attempt))
        case .cfAccessBlocked(let status):
            return connectionText("Cloudflare Access blocked (HTTP %@)", value: String(status))
        case .authRequired:
            return connectionText("Sign-in required")
        case .disconnected:
            return connectionText("Offline")
        }
    }

    private func connectionText(_ english: String, value: String? = nil) -> String {
        // A bare SwiftPM executable has no app resources; its readable fallback is English.
        let format = Bundle.main.localizedString(forKey: english, value: english, table: "ConnectionStatus")
        guard let value else { return format }
        return String.localizedStringWithFormat(format, value)
    }
}

private struct ThreadSidebarRowView: View {
    let thread: FfiThreadRow

    var body: some View {
        HStack(spacing: 6) {
            if thread.isLiveRun {
                ProgressView()
                    .controlSize(.mini)
                    .frame(width: 12, height: 12)
            } else if thread.pendingRequestId != nil {
                Image(systemName: "exclamationmark.circle.fill")
                    .foregroundStyle(.orange)
                    .font(.caption)
            } else if thread.isUnread {
                Circle()
                    .fill(.blue)
                    .frame(width: 6, height: 6)
            } else if thread.pinned {
                Image(systemName: "pin.fill")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(thread.title)
                    .font(.callout.weight(thread.isUnread ? .semibold : .regular))
                    .lineLimit(1)
                if let branch = thread.branch, !branch.isEmpty {
                    Text(branch)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 2)
    }
}

struct ConnectionDotView: View {
    let state: FfiConnectionState

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 8, height: 8)
    }

    private var color: Color {
        switch state {
        case .live: return .green
        case .connecting, .handshaking, .reconnecting: return .yellow
        case .cfAccessBlocked, .authRequired: return .red
        case .disconnected: return .gray
        }
    }
}
