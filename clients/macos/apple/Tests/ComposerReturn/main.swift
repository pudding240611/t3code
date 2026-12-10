import AppKit

// From clients/macos/apple: swiftc -swift-version 5 Sources/ZxczMac/Composer/ComposerTextView.swift Tests/ComposerReturn/main.swift -o /tmp/zxcz-composer-return && /tmp/zxcz-composer-return
func check(
    _ expected: ComposerReturnAction,
    _ key: UInt16 = 36,
    _ flags: NSEvent.ModifierFlags = [],
    marked: Bool = false,
    repeated: Bool = false
) {
    let actual = ComposerReturnAction.resolve(
        keyCode: key, modifiers: flags, hasMarkedText: marked, isRepeat: repeated
    )
    precondition(actual == expected, "key=\(key) flags=\(flags.rawValue) marked=\(marked) repeat=\(repeated): expected \(expected), got \(actual)")
}

check(.submit)
check(.submit, 36, .capsLock)
check(.submit, 76, [.numericPad, .capsLock])
check(.submit, 36, [.command, .capsLock])
check(.insertNewline, 36, [.shift, .capsLock])
check(.insertNewline, 76, [.shift, .numericPad], repeated: true)

// Holding the key that committed a Pinyin candidate must not send the just-committed draft.
check(.useTextSystem, 36, [], marked: true)
check(.useTextSystem, 76, [.shift, .numericPad], marked: true)
check(.consumeRepeat, repeated: true)
check(.consumeRepeat, 76, [.command, .numericPad], repeated: true)

check(.useTextSystem, 36, .option)
check(.useTextSystem, 36, [.command, .option])
check(.useTextSystem, 36, [.shift, .control])
check(.useTextSystem, 0, [])
print("Composer Return key checks passed")
