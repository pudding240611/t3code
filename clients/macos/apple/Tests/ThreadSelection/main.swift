// From clients/macos/apple:
// swiftc -swift-version 5 Sources/ZxczMac/App/ThreadSelection.swift Tests/ThreadSelection/main.swift -o /tmp/zxcz-selection && /tmp/zxcz-selection
var state = ThreadSelection()
precondition(state.nextOpen() == nil)
precondition(!state.receive("A")) // Unsolicited notification from before selection.

state.select("A")
let firstA = state.nextOpen()!
precondition(state.receive("A"))
precondition(state.displayedVisit(threadId: "A", hasSnapshot: false) == nil)
precondition(state.receive("A"))
precondition(state.displayedVisit(threadId: "A", hasSnapshot: true) == firstA)
state.select("A")
precondition(state.nextOpen() == nil)
precondition(state.current == firstA) // Streaming and re-selecting A must not reset its table.

state.select("B")
let b = state.nextOpen()!
precondition(state.displayedVisit(threadId: "A", hasSnapshot: true) == nil)
state.select("A")
let secondA = state.current!
precondition(secondA != firstA)
precondition(state.nextOpen() == nil) // B is still opening.
precondition(!state.receive("A")) // A's old stream is still publishing while B opens.
precondition(state.displayedVisit(threadId: "A", hasSnapshot: true) == nil)
precondition(state.receive("B")) // B arrives after the user has already returned to A.
precondition(state.displayedVisit(threadId: "B", hasSnapshot: true) == nil)
precondition(state.nextOpen() == secondA)
precondition(!state.failOpen(b))
precondition(!state.receive("B"))
precondition(state.receive("A"))
precondition(state.displayedVisit(threadId: "A", hasSnapshot: true) == secondA)
precondition(state.displayedVisit(threadId: "A", hasSnapshot: true) != firstA)

state.select("B")
let failed = state.nextOpen()!
state.select("C")
precondition(state.failOpen(failed))
let c = state.nextOpen()!
precondition(c.threadId == "C")
state.select(nil)
precondition(state.receive("C"))
precondition(state.displayedVisit(threadId: "C", hasSnapshot: true) == nil)
state.resetSession()
precondition(!state.receive("C"))
print("Thread selection checks passed")
