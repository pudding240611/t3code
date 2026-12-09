import AppKit
import SwiftUI

enum PaletteResultID: Hashable {
    case command(String)
    case thread(String)

    static func selection(in visible: [Self], keeping previous: Self?, movingBy step: Int = 0) -> Self? {
        guard !visible.isEmpty else { return nil }
        let index = previous.flatMap { visible.firstIndex(of: $0) } ?? 0
        return visible[min(max(index + step, 0), visible.count - 1)]
    }
}

struct PaletteSearchField: NSViewRepresentable {
    @Binding var text: String
    var move: (Int) -> Void
    var submit: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> NSTextField {
        let field = InitiallyFocusedField()
        field.isBezeled = false
        field.isBordered = false
        field.drawsBackground = false
        field.font = .preferredFont(forTextStyle: .title3, options: [:])
        field.placeholderString = "Jump to thread or run command..."
        field.setAccessibilityLabel("Search commands and threads")
        field.setAccessibilityHelp("Use the Up and Down arrows to choose a result, then press Return to open it.")
        field.setContentHuggingPriority(.defaultLow, for: .horizontal)
        field.delegate = context.coordinator
        return field
    }

    func updateNSView(_ field: NSTextField, context: Context) {
        context.coordinator.parent = self
        let editor = field.currentEditor() as? NSTextView
        if editor?.hasMarkedText() != true, field.stringValue != text {
            field.stringValue = text
        }
    }

    final class Coordinator: NSObject, NSTextFieldDelegate {
        var parent: PaletteSearchField

        init(_ parent: PaletteSearchField) { self.parent = parent }

        func controlTextDidChange(_ notification: Notification) {
            guard let field = notification.object as? NSTextField else { return }
            let editor = field.currentEditor() as? NSTextView
            guard editor?.hasMarkedText() != true else { return }
            parent.text = editor?.string ?? field.stringValue
        }

        func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
            // The field editor gets commands after the input method. Never use its candidate keys.
            guard !textView.hasMarkedText() else { return false }
            let key = NSApplication.shared.currentEvent
            if let key, key.type == .keyDown,
               !key.modifierFlags.intersection([.command, .control, .option, .shift]).isEmpty {
                return false
            }
            switch selector {
            case #selector(NSStandardKeyBindingResponding.moveUp(_:)): parent.move(-1)
            case #selector(NSStandardKeyBindingResponding.moveDown(_:)): parent.move(1)
            case #selector(NSStandardKeyBindingResponding.insertNewline(_:)):
                if key?.type == .keyDown, key?.isARepeat == true { return true }
                parent.submit()
            default: return false
            }
            return true
        }
    }

    private final class InitiallyFocusedField: NSTextField {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            window?.makeFirstResponder(self)
        }
    }
}
