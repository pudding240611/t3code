/// The core owns one thread subscription. Its observer sends an initial (possibly empty)
/// view for every open, then updates in order, but doesn't attach a request ID.
struct ThreadSelection {
    struct Visit: Hashable, Sendable {
        let threadId: String
        fileprivate let generation: UInt64
    }

    private(set) var current: Visit?
    private(set) var opening: Visit?
    private(set) var observedThreadId: String?
    private var generation: UInt64 = 0

    mutating func select(_ id: String?) {
        guard current?.threadId != id else { return }
        generation &+= 1
        current = id.map { Visit(threadId: $0, generation: generation) }
    }

    mutating func resetSession() {
        select(nil)
        opening = nil
        observedThreadId = nil
    }

    // Serialize opens through the first observer notification, not just through the FFI
    // call (which only enqueues a request). Intermediate sidebar selections can be skipped.
    mutating func nextOpen() -> Visit? {
        guard opening == nil, let current, current.threadId != observedThreadId else { return nil }
        opening = current
        return current
    }

    mutating func receive(_ id: String) -> Bool {
        if let opening {
            guard opening.threadId == id else { return false }
            self.opening = nil
            observedThreadId = id
        }
        return observedThreadId == id
    }

    mutating func failOpen(_ visit: Visit) -> Bool {
        guard opening == visit else { return false }
        opening = nil
        return true
    }

    func displayedVisit(threadId: String, hasSnapshot: Bool) -> Visit? {
        guard hasSnapshot, opening == nil, observedThreadId == threadId,
              current?.threadId == threadId else { return nil }
        return current
    }
}
