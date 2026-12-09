import AppKit
import Foundation
import Observation

@Observable
@MainActor
final class ClientStore {
    private let core: T3ClientCore
    private var observerBridge: ObserverBridge?

    var profiles: [FfiServerProfile] = []
    var activeProfile: FfiServerProfile?
    var connectionState: FfiConnectionState = .disconnected
    var sidebar: FfiSidebarViewModel = FfiSidebarViewModel(
        status: .empty,
        snapshotSequence: nil,
        generation: 0,
        projects: [],
        threads: [],
        hud: FfiHudSummary(
            activeRunCount: 0,
            pendingApprovalCount: 0,
            pendingInputCount: 0,
            unreadThreadCount: 0
        )
    )
    var selectedThreadId: String?
    var activeThread: FfiThreadDetailViewModel?
    var composerText: String = ""
    var showPairingSheet: Bool = false
    var showSettledThreads: Bool = false
    var searchQuery: String = ""
    var errorBanner: String?
    var isSending: Bool = false

    init() {
        let supportDir = FileManager.default
            .urls(for: .applicationSupportDirectory, in: .userDomainMask)
            .first!
            .appendingPathComponent("zxczCodeMac", isDirectory: true)
        try? FileManager.default.createDirectory(at: supportDir, withIntermediateDirectories: true)
        let dbPath = supportDir.appendingPathComponent("cache.sqlite").path
        self.core = try! T3ClientCore(cacheDbPath: dbPath)
        refreshProfiles()
        if let first = profiles.first {
            connectProfile(first)
        } else {
            showPairingSheet = true
        }
    }

    func refreshProfiles() {
        profiles = (try? core.listProfiles()) ?? []
    }

    func inspectServer(
        url: String,
        cfClientId: String?,
        cfClientSecret: String?
    ) async throws -> FfiServerDescriptor {
        let coreRef = self.core
        return try await Task.detached(priority: .userInitiated) {
            try coreRef.inspectServer(
                url: url,
                cfClientId: cfClientId,
                cfClientSecret: cfClientSecret
            )
        }.value
    }

    func pairAndConnect(
        url: String,
        pairingToken: String,
        label: String,
        useDpop: Bool,
        cfClientId: String?,
        cfClientSecret: String?
    ) async throws {
        let coreRef = self.core
        let paired = try await Task.detached(priority: .userInitiated) {
            try coreRef.pairServer(
                url: url,
                pairingToken: pairingToken,
                label: label,
                useDpop: useDpop,
                cfClientId: cfClientId,
                cfClientSecret: cfClientSecret
            )
        }.value

        let creds = StoredCredentials(
            accessToken: paired.accessToken,
            tokenType: paired.tokenType,
            expiresAtEpochSecs: paired.expiresAtEpochSecs,
            dpopPrivateKeyPem: paired.dpopPrivateKeyPem,
            cfClientId: cfClientId,
            cfClientSecret: cfClientSecret
        )
        try LoginKeychainStore.save(creds, for: paired.environmentId)
        refreshProfiles()
        if let profile = profiles.first(where: { $0.environmentId == paired.environmentId }) {
            connectProfile(profile)
        }
        showPairingSheet = false
    }

    func connectProfile(_ profile: FfiServerProfile) {
        guard let creds = LoginKeychainStore.load(for: profile.environmentId) else {
            errorBanner = "Missing Keychain credentials for \(profile.label). Please re-pair."
            showPairingSheet = true
            return
        }
        errorBanner = nil
        activeProfile = profile
        let bridge = ObserverBridge(store: self)
        observerBridge = bridge
        do {
            try core.connect(
                environmentId: profile.environmentId,
                url: profile.url,
                accessToken: creds.accessToken,
                expiresAtEpochSecs: creds.expiresAtEpochSecs,
                dpopPrivateKeyPem: creds.dpopPrivateKeyPem,
                cfClientId: creds.cfClientId,
                cfClientSecret: creds.cfClientSecret,
                observer: bridge
            )
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    func reconnectNow() {
        errorBanner = nil
        do {
            try core.reconnectNow()
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    func disconnect() {
        core.disconnect()
        connectionState = .disconnected
    }

    func selectThread(_ threadId: String?) {
        if let prevId = selectedThreadId, let envId = activeProfile?.environmentId {
            try? core.saveDraft(environmentId: envId, threadId: prevId, text: composerText)
        }
        selectedThreadId = threadId
        guard let threadId else {
            activeThread = nil
            composerText = ""
            return
        }
        if let envId = activeProfile?.environmentId {
            composerText = (try? core.loadDraft(environmentId: envId, threadId: threadId)) ?? ""
        }
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            do {
                try coreRef.openThread(threadId: threadId)
                try? coreRef.markThreadVisited(threadId: threadId)
            } catch {
                await MainActor.run {
                    self.errorBanner = error.localizedDescription
                }
            }
        }
    }

    func persistCurrentDraft() {
        guard let envId = activeProfile?.environmentId, let threadId = selectedThreadId else { return }
        try? core.saveDraft(environmentId: envId, threadId: threadId, text: composerText)
    }

    func sendCurrentMessage() {
        let trimmed = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let threadId = selectedThreadId, !isSending else { return }
        let steerRunId = activeThread?.activeRunId
        let textToSend = composerText
        composerText = ""
        isSending = true
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            do {
                try coreRef.sendMessage(threadId: threadId, text: textToSend, steerRunId: steerRunId)
                await MainActor.run { self.isSending = false }
            } catch {
                await MainActor.run {
                    self.composerText = textToSend
                    self.isSending = false
                    self.errorBanner = error.localizedDescription
                }
            }
        }
    }

    func interruptActiveRun() {
        guard let threadId = selectedThreadId, let runId = activeThread?.activeRunId else { return }
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            do {
                try coreRef.interruptRun(threadId: threadId, runId: runId)
            } catch {
                await MainActor.run { self.errorBanner = error.localizedDescription }
            }
        }
    }

    func respondApproval(threadId: String, requestId: String, decision: String, feedback: String? = nil) {
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            do {
                try coreRef.respondApproval(
                    threadId: threadId,
                    requestId: requestId,
                    decision: decision,
                    feedback: feedback
                )
            } catch {
                await MainActor.run { self.errorBanner = error.localizedDescription }
            }
        }
    }

    func setThreadPinned(_ threadId: String, pinned: Bool) {
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            try? coreRef.setThreadPinned(threadId: threadId, pinned: pinned)
        }
    }

    func setThreadSettled(_ threadId: String, settled: Bool) {
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            try? coreRef.setThreadSettled(threadId: threadId, settled: settled)
        }
    }

    func setThreadArchived(_ threadId: String, archived: Bool) {
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            try? coreRef.setThreadArchived(threadId: threadId, archived: archived)
        }
    }

    func openSelectedThreadInBrowser() {
        guard let base = activeProfile?.url.trimmingCharacters(in: CharacterSet(charactersIn: "/")) else {
            return
        }
        let target: String
        if let tid = selectedThreadId,
           let encoded = tid.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) {
            target = "\(base)/\(encoded)"
        } else {
            target = base
        }
        if let url = URL(string: target) {
            NSWorkspace.shared.open(url)
        }
    }

    // MARK: - Observer callbacks (MainActor)

    fileprivate func handleConnectionChanged(_ state: FfiConnectionState) {
        connectionState = state
        switch state {
        case .cfAccessBlocked(let status):
            errorBanner = "Cloudflare Access blocked the connection (HTTP \(status)). Check your Service Token."
        case .authRequired(let reason):
            errorBanner = "Authentication expired: \(reason). Please re-pair."
        case .live:
            errorBanner = nil
        default:
            break
        }
    }

    fileprivate func handleTokenRenewed(environmentId: String, accessToken: String, expiresAt: Int64?) {
        guard var existing = LoginKeychainStore.load(for: environmentId) else { return }
        existing.accessToken = accessToken
        existing.expiresAtEpochSecs = expiresAt
        try? LoginKeychainStore.save(existing, for: environmentId)
    }

    fileprivate func handleSidebarUpdated(_ view: FfiSidebarViewModel) {
        sidebar = view
    }

    fileprivate func handleThreadUpdated(_ view: FfiThreadDetailViewModel) {
        if view.threadId == selectedThreadId {
            activeThread = view
        }
    }
}

private final class ObserverBridge: ClientObserver, @unchecked Sendable {
    private weak var store: ClientStore?

    init(store: ClientStore) {
        self.store = store
    }

    func onConnectionChanged(state: FfiConnectionState) {
        Task { @MainActor [weak store] in
            store?.handleConnectionChanged(state)
        }
    }

    func onTokenRenewed(environmentId: String, accessToken: String, expiresAtEpochSecs: Int64?) {
        Task { @MainActor [weak store] in
            store?.handleTokenRenewed(
                environmentId: environmentId,
                accessToken: accessToken,
                expiresAt: expiresAtEpochSecs
            )
        }
    }

    func onSidebarUpdated(view: FfiSidebarViewModel) {
        Task { @MainActor [weak store] in
            store?.handleSidebarUpdated(view)
        }
    }

    func onThreadUpdated(view: FfiThreadDetailViewModel) {
        Task { @MainActor [weak store] in
            store?.handleThreadUpdated(view)
        }
    }
}
