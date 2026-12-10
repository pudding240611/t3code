import Foundation

/// A projection of the already-fetched diff. Filtering never changes the source or its order.
struct FilteredDiffFiles<File> {
    let files: [File]
    let selectedFile: File?

    init(_ source: [File], path: KeyPath<File, String>, query: String, selectedPath: String?) {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let matches = needle.isEmpty ? source : source.filter {
            $0[keyPath: path].localizedStandardContains(needle)
        }
        files = matches
        selectedFile = selectedPath.flatMap { selected in
            matches.first { $0[keyPath: path] == selected }
        } ?? matches.first
    }
}
