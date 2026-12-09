import AppKit
import SwiftUI

let command = PaletteResultID.command("first")
let sameNamedThread = PaletteResultID.thread("first")
let last = PaletteResultID.thread("last")
let all = [command, sameNamedThread, last]
precondition(PaletteResultID.selection(in: all, keeping: nil) == command)
precondition(PaletteResultID.selection(in: all, keeping: command, movingBy: -1) == command)
precondition(PaletteResultID.selection(in: all, keeping: command, movingBy: 1) == sameNamedThread)
precondition(PaletteResultID.selection(in: all, keeping: last, movingBy: 1) == last)
precondition(PaletteResultID.selection(in: all, keeping: last, movingBy: -1) == sameNamedThread)
precondition(PaletteResultID.selection(in: [last, sameNamedThread], keeping: sameNamedThread) == sameNamedThread)
precondition(PaletteResultID.selection(in: [last], keeping: sameNamedThread) == last)
precondition(PaletteResultID.selection(in: [], keeping: last) == nil)

@MainActor
func checkFieldEditorCommands() {
    _ = NSApplication.shared
    var moves: [Int] = []
    var opened = 0
    let search = PaletteSearchField(text: .constant(""), move: { moves.append($0) }, submit: { opened += 1 })
    let delegate = search.makeCoordinator()
    let field = NSTextField()
    let editor = NSTextView()
    func handle(_ selector: Selector) -> Bool {
        delegate.control(field, textView: editor, doCommandBy: selector)
    }

    precondition(handle(#selector(NSStandardKeyBindingResponding.moveDown(_:))))
    precondition(handle(#selector(NSStandardKeyBindingResponding.moveUp(_:))))
    precondition(handle(#selector(NSStandardKeyBindingResponding.insertNewline(_:))))
    precondition(!handle(#selector(NSStandardKeyBindingResponding.moveLeft(_:))))
    precondition(!handle(#selector(NSResponder.cancelOperation(_:))))
    precondition(moves == [1, -1] && opened == 1)

    editor.setMarkedText("ni", selectedRange: NSRange(location: 2, length: 0),
                         replacementRange: NSRange(location: NSNotFound, length: 0))
    precondition(editor.hasMarkedText())
    precondition(!handle(#selector(NSStandardKeyBindingResponding.moveDown(_:))))
    precondition(!handle(#selector(NSStandardKeyBindingResponding.moveUp(_:))))
    precondition(!handle(#selector(NSStandardKeyBindingResponding.insertNewline(_:))))
    precondition(moves == [1, -1] && opened == 1)
}

checkFieldEditorCommands()
print("Palette selection and field-editor checks passed")
