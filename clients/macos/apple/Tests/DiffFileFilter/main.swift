import Foundation

// From clients/macos/apple:
// swiftc -swift-version 5 Sources/ZxczMac/Diff/FilteredDiffFiles.swift Tests/DiffFileFilter/main.swift -o /tmp/zxcz-diff-filter && /tmp/zxcz-diff-filter
struct File {
    let path: String
}

let files = ["Sources/Sidebar.swift", "Tests/Sidebar.swift", "Sources/路径/Café.swift", "notes/[draft].md"].map(File.init)
func check(_ query: String, _ selection: String?, _ paths: [String], _ active: String?,
           in source: [File] = files, line: UInt = #line) {
    let result = FilteredDiffFiles(source, path: \.path, query: query, selectedPath: selection)
    precondition(result.files.map(\.path) == paths, "Missing or out-of-order files at \(line)")
    precondition(result.selectedFile?.path == active, "Unexpected selection at \(line)")
}
let all = files.map(\.path)
check("", nil, all, all[0])
check("  \n", all[1], all, all[1])
check("sideBar", all[1], Array(all[0...1]), all[1])
check("  tests/side  ", all[0], [all[1]], all[1])
check("路径/cafe", nil, [all[2]], all[2])
check("[draft]", nil, [all[3]], all[3])
check("nothing", all[1], [], nil)
check("", all[1], all, all[1])
check("sidebar", all[0], [all[1]], all[1], in: [files[1]])
check("", all[0], [], nil, in: [])
print("Diff file filter checks passed")
