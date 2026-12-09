import AppKit
import SwiftUI

/// High-performance AppKit `NSTableView` + TextKit 2 `NSTextView` transcript renderer.
/// Uses `usesAutomaticRowHeights = true` and targeted row reloads so 30Hz streaming updates
/// only invalidate the actively streaming row at 120Hz with full native text selection & copy.
struct TranscriptTableView: NSViewRepresentable {
    let rows: [FfiTranscriptRow]

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scrollView = NSScrollView()
        scrollView.hasVerticalScroller = true
        scrollView.autohidesScrollers = true
        scrollView.drawsBackground = false

        let tableView = NSTableView()
        tableView.headerView = nil
        tableView.backgroundColor = .clear
        tableView.selectionHighlightStyle = .none
        tableView.intercellSpacing = NSSize(width: 0, height: 10)
        tableView.usesAutomaticRowHeights = true
        tableView.columnAutoresizingStyle = .uniformColumnAutoresizingStyle

        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn"))
        column.resizingMask = .autoresizingMask
        tableView.addTableColumn(column)

        tableView.delegate = context.coordinator
        tableView.dataSource = context.coordinator

        scrollView.documentView = tableView
        context.coordinator.tableView = tableView
        context.coordinator.scrollView = scrollView
        return scrollView
    }

    func updateNSView(_ scrollView: NSScrollView, context: Context) {
        context.coordinator.apply(rows: rows)
    }

    final class Coordinator: NSObject, NSTableViewDataSource, NSTableViewDelegate {
        weak var tableView: NSTableView?
        weak var scrollView: NSScrollView?
        private var rows: [FfiTranscriptRow] = []

        private func isPinnedNearBottom() -> Bool {
            guard let scrollView, let docView = scrollView.documentView else { return true }
            let visibleBottom = scrollView.contentView.bounds.maxY
            return docView.bounds.height - visibleBottom < 90
        }

        private func scrollToBottomIfNeeded(wasPinned: Bool) {
            guard wasPinned, let tableView, !rows.isEmpty else { return }
            tableView.scrollRowToVisible(rows.count - 1)
        }

        func apply(rows next: [FfiTranscriptRow]) {
            guard let tableView else {
                self.rows = next
                return
            }
            let wasPinned = isPinnedNearBottom()
            let prev = self.rows

            // Fast path: streaming update touching only the trailing row.
            if prev.count == next.count, !prev.isEmpty {
                var changedIndexes = IndexSet()
                for i in 0..<prev.count where prev[i] != next[i] {
                    changedIndexes.insert(i)
                }
                self.rows = next
                if changedIndexes.isEmpty { return }
                if changedIndexes.count <= 4 {
                    tableView.reloadData(forRowIndexes: changedIndexes, columnIndexes: IndexSet(integer: 0))
                    tableView.noteHeightOfRows(withIndexesChanged: changedIndexes)
                    scrollToBottomIfNeeded(wasPinned: wasPinned)
                    return
                }
            }

            self.rows = next
            tableView.reloadData()
            scrollToBottomIfNeeded(wasPinned: wasPinned)
        }

        func numberOfRows(in tableView: NSTableView) -> Int {
            rows.count
        }

        func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
            let item = rows[row]
            let cellId = NSUserInterfaceItemIdentifier("TranscriptCell")
            let cell = (tableView.makeView(withIdentifier: cellId, owner: self) as? TranscriptCellView)
                ?? TranscriptCellView(identifier: cellId)
            cell.configure(with: item)
            return cell
        }
    }
}

private final class TranscriptCellView: NSTableCellView {
    private let card = NSView()
    private let headerLabel = NSTextField(labelWithString: "")
    private let bodyTextView = NSTextView()

    init(identifier: NSUserInterfaceItemIdentifier) {
        super.init(frame: .zero)
        self.identifier = identifier
        wantsLayer = true

        card.wantsLayer = true
        card.layer?.cornerRadius = 10
        card.translatesAutoresizingMaskIntoConstraints = false
        addSubview(card)

        headerLabel.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        headerLabel.textColor = .secondaryLabelColor
        headerLabel.translatesAutoresizingMaskIntoConstraints = false
        card.addSubview(headerLabel)

        bodyTextView.isEditable = false
        bodyTextView.isSelectable = true
        bodyTextView.drawsBackground = false
        bodyTextView.isVerticallyResizable = false
        bodyTextView.isHorizontallyResizable = false
        bodyTextView.textContainerInset = .zero
        bodyTextView.textContainer?.lineFragmentPadding = 0
        bodyTextView.textContainer?.widthTracksTextView = true
        bodyTextView.translatesAutoresizingMaskIntoConstraints = false
        card.addSubview(bodyTextView)

        NSLayoutConstraint.activate([
            card.topAnchor.constraint(equalTo: topAnchor, constant: 2),
            card.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -2),
            card.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16),
            card.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16),

            headerLabel.topAnchor.constraint(equalTo: card.topAnchor, constant: 10),
            headerLabel.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
            headerLabel.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -12),

            bodyTextView.topAnchor.constraint(equalTo: headerLabel.bottomAnchor, constant: 6),
            bodyTextView.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
            bodyTextView.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -12),
            bodyTextView.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -10),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func configure(with row: FfiTranscriptRow) {
        let isUser = row.itemType == "user_message"
        let isCodeLike = row.itemType == "command_execution" || row.itemType == "file_change"
        let isError = row.itemType == "error"

        let badge: String
        switch row.itemType {
        case "user_message": badge = "You"
        case "assistant_message": badge = row.streaming ? "Assistant · streaming..." : "Assistant"
        case "reasoning": badge = row.streaming ? "Thinking..." : "Thinking"
        case "command_execution": badge = row.title ?? "Shell Command"
        case "file_change": badge = "File · \(row.title ?? "")"
        case "proposed_plan": badge = "Proposed Plan"
        case "subagent": badge = "Subagent"
        case "error": badge = "Error"
        default: badge = row.title ?? row.itemType
        }
        headerLabel.stringValue = badge

        if isUser {
            card.layer?.backgroundColor = NSColor.controlAccentColor.withAlphaComponent(0.14).cgColor
        } else if isError {
            card.layer?.backgroundColor = NSColor.systemRed.withAlphaComponent(0.14).cgColor
        } else if isCodeLike || row.itemType == "reasoning" {
            card.layer?.backgroundColor = NSColor.textBackgroundColor.withAlphaComponent(0.55).cgColor
        } else {
            card.layer?.backgroundColor = NSColor.controlBackgroundColor.withAlphaComponent(0.5).cgColor
        }

        var combined = row.text ?? ""
        if let detail = row.detail, !detail.isEmpty {
            if !combined.isEmpty { combined += "\n\n" }
            combined += detail
        }
        if combined.isEmpty {
            combined = row.status ?? ""
        }

        let font: NSFont = isCodeLike
            ? NSFont.monospacedSystemFont(ofSize: 12, weight: .regular)
            : (row.itemType == "reasoning"
                ? NSFont.systemFont(ofSize: 12.5, weight: .regular)
                : NSFont.systemFont(ofSize: 13.5, weight: .regular))
        let color: NSColor = row.itemType == "reasoning" ? .secondaryLabelColor : .labelColor

        let attrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: color,
        ]
        bodyTextView.textStorage?.setAttributedString(NSAttributedString(string: combined, attributes: attrs))
        bodyTextView.invalidateIntrinsicContentSize()
    }
}
