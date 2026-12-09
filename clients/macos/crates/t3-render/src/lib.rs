use std::collections::HashMap;

use pulldown_cmark::{CodeBlockKind, Event, Options, Parser, Tag, TagEnd};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StyledSpan {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub code: bool,
    pub strikethrough: bool,
    pub link_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum RenderedBlock {
    Heading {
        level: u8,
        spans: Vec<StyledSpan>,
    },
    Paragraph {
        spans: Vec<StyledSpan>,
    },
    CodeBlock {
        language: Option<String>,
        code: String,
    },
    Quote {
        spans: Vec<StyledSpan>,
    },
    ListItem {
        ordered_index: Option<u32>,
        spans: Vec<StyledSpan>,
    },
    ThematicBreak,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DiffLineKind {
    Context,
    Added,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffHunk {
    pub header: String,
    pub old_start: u32,
    pub new_start: u32,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffFile {
    pub path: String,
    pub old_path: Option<String>,
    pub additions: u32,
    pub deletions: u32,
    pub is_binary: bool,
    pub hunks: Vec<DiffHunk>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedDiff {
    pub files: Vec<DiffFile>,
    pub total_additions: u32,
    pub total_deletions: u32,
    pub truncated: bool,
}

/// Parses CommonMark + GFM Markdown into flat UniFFI-friendly styled blocks.
pub fn parse_markdown(input: &str) -> Vec<RenderedBlock> {
    if input.trim().is_empty() {
        return Vec::new();
    }
    let mut opts = Options::empty();
    opts.insert(Options::ENABLE_STRIKETHROUGH);
    opts.insert(Options::ENABLE_TASKLISTS);
    opts.insert(Options::ENABLE_TABLES);

    let parser = Parser::new_ext(input, opts);
    let mut blocks: Vec<RenderedBlock> = Vec::new();

    let mut spans: Vec<StyledSpan> = Vec::new();
    let mut bold_depth: usize = 0;
    let mut italic_depth: usize = 0;
    let mut strike_depth: usize = 0;
    let mut link_stack: Vec<String> = Vec::new();
    let mut in_quote: usize = 0;
    let mut heading_level: Option<u8> = None;
    let mut list_stack: Vec<Option<u64>> = Vec::new();
    let mut active_list_index: Option<u32> = None;
    let mut in_list_item = false;
    let mut code_block: Option<(Option<String>, String)> = None;

    let flush_spans = |blocks: &mut Vec<RenderedBlock>,
                       spans: &mut Vec<StyledSpan>,
                       heading_level: Option<u8>,
                       in_quote: usize,
                       in_list_item: bool,
                       active_list_index: Option<u32>| {
        if spans.is_empty() {
            return;
        }
        let taken = std::mem::take(spans);
        if let Some(level) = heading_level {
            blocks.push(RenderedBlock::Heading {
                level,
                spans: taken,
            });
        } else if in_list_item {
            blocks.push(RenderedBlock::ListItem {
                ordered_index: active_list_index,
                spans: taken,
            });
        } else if in_quote > 0 {
            blocks.push(RenderedBlock::Quote { spans: taken });
        } else {
            blocks.push(RenderedBlock::Paragraph { spans: taken });
        }
    };

    for event in parser {
        match event {
            Event::Start(tag) => match tag {
                Tag::Heading { level, .. } => {
                    flush_spans(
                        &mut blocks,
                        &mut spans,
                        heading_level,
                        in_quote,
                        in_list_item,
                        active_list_index,
                    );
                    heading_level = Some(level as u8);
                }
                Tag::Paragraph => {}
                Tag::BlockQuote(_) => {
                    in_quote += 1;
                }
                Tag::CodeBlock(kind) => {
                    flush_spans(
                        &mut blocks,
                        &mut spans,
                        heading_level,
                        in_quote,
                        in_list_item,
                        active_list_index,
                    );
                    let lang = match kind {
                        CodeBlockKind::Fenced(info) => {
                            let first = info.split_whitespace().next().unwrap_or("").trim();
                            if first.is_empty() {
                                None
                            } else {
                                Some(first.to_string())
                            }
                        }
                        CodeBlockKind::Indented => None,
                    };
                    code_block = Some((lang, String::new()));
                }
                Tag::List(start) => {
                    flush_spans(
                        &mut blocks,
                        &mut spans,
                        heading_level,
                        in_quote,
                        in_list_item,
                        active_list_index,
                    );
                    list_stack.push(start);
                }
                Tag::Item => {
                    flush_spans(
                        &mut blocks,
                        &mut spans,
                        heading_level,
                        in_quote,
                        in_list_item,
                        active_list_index,
                    );
                    in_list_item = true;
                    active_list_index = list_stack.last_mut().and_then(|opt| {
                        opt.as_mut().map(|n| {
                            let cur = *n;
                            *n += 1;
                            cur as u32
                        })
                    });
                }
                Tag::Strong => bold_depth += 1,
                Tag::Emphasis => italic_depth += 1,
                Tag::Strikethrough => strike_depth += 1,
                Tag::Link { dest_url, .. } => link_stack.push(dest_url.to_string()),
                _ => {}
            },
            Event::End(tag_end) => match tag_end {
                TagEnd::Heading(_) => {
                    flush_spans(
                        &mut blocks,
                        &mut spans,
                        heading_level,
                        in_quote,
                        in_list_item,
                        active_list_index,
                    );
                    heading_level = None;
                }
                TagEnd::Paragraph => {
                    flush_spans(
                        &mut blocks,
                        &mut spans,
                        heading_level,
                        in_quote,
                        in_list_item,
                        active_list_index,
                    );
                }
                TagEnd::BlockQuote(_) => {
                    flush_spans(
                        &mut blocks,
                        &mut spans,
                        heading_level,
                        in_quote,
                        in_list_item,
                        active_list_index,
                    );
                    in_quote = in_quote.saturating_sub(1);
                }
                TagEnd::CodeBlock => {
                    if let Some((language, mut code)) = code_block.take() {
                        if code.ends_with('\n') {
                            code.pop();
                        }
                        blocks.push(RenderedBlock::CodeBlock { language, code });
                    }
                }
                TagEnd::List(_) => {
                    list_stack.pop();
                }
                TagEnd::Item => {
                    flush_spans(
                        &mut blocks,
                        &mut spans,
                        heading_level,
                        in_quote,
                        in_list_item,
                        active_list_index,
                    );
                    in_list_item = false;
                    active_list_index = None;
                }
                TagEnd::Strong => bold_depth = bold_depth.saturating_sub(1),
                TagEnd::Emphasis => italic_depth = italic_depth.saturating_sub(1),
                TagEnd::Strikethrough => strike_depth = strike_depth.saturating_sub(1),
                TagEnd::Link => {
                    link_stack.pop();
                }
                TagEnd::TableHead | TagEnd::TableRow => {
                    flush_spans(
                        &mut blocks,
                        &mut spans,
                        heading_level,
                        in_quote,
                        in_list_item,
                        active_list_index,
                    );
                }
                TagEnd::TableCell => {
                    push_span(
                        &mut spans,
                        " | ",
                        false,
                        false,
                        false,
                        false,
                        None,
                    );
                }
                _ => {}
            },
            Event::Text(text) => {
                if let Some((_, ref mut buf)) = code_block {
                    buf.push_str(&text);
                } else {
                    push_span(
                        &mut spans,
                        &text,
                        bold_depth > 0,
                        italic_depth > 0,
                        false,
                        strike_depth > 0,
                        link_stack.last().cloned(),
                    );
                }
            }
            Event::Code(code) => {
                push_span(
                    &mut spans,
                    &code,
                    bold_depth > 0,
                    italic_depth > 0,
                    true,
                    strike_depth > 0,
                    link_stack.last().cloned(),
                );
            }
            Event::SoftBreak => {
                if let Some((_, ref mut buf)) = code_block {
                    buf.push('\n');
                } else {
                    push_span(
                        &mut spans,
                        " ",
                        bold_depth > 0,
                        italic_depth > 0,
                        false,
                        strike_depth > 0,
                        link_stack.last().cloned(),
                    );
                }
            }
            Event::HardBreak => {
                if let Some((_, ref mut buf)) = code_block {
                    buf.push('\n');
                } else {
                    push_span(
                        &mut spans,
                        "\n",
                        bold_depth > 0,
                        italic_depth > 0,
                        false,
                        strike_depth > 0,
                        link_stack.last().cloned(),
                    );
                }
            }
            Event::TaskListMarker(checked) => {
                push_span(
                    &mut spans,
                    if checked { "[x] " } else { "[ ] " },
                    false,
                    false,
                    true,
                    false,
                    None,
                );
            }
            Event::Rule => {
                flush_spans(
                    &mut blocks,
                    &mut spans,
                    heading_level,
                    in_quote,
                    in_list_item,
                    active_list_index,
                );
                blocks.push(RenderedBlock::ThematicBreak);
            }
            _ => {}
        }
    }

    flush_spans(
        &mut blocks,
        &mut spans,
        heading_level,
        in_quote,
        in_list_item,
        active_list_index,
    );
    blocks
}

fn push_span(
    spans: &mut Vec<StyledSpan>,
    text: &str,
    bold: bool,
    italic: bool,
    code: bool,
    strikethrough: bool,
    link_url: Option<String>,
) {
    if text.is_empty() {
        return;
    }
    if let Some(last) = spans.last_mut()
        && last.bold == bold
        && last.italic == italic
        && last.code == code
        && last.strikethrough == strikethrough
        && last.link_url == link_url
    {
        last.text.push_str(text);
        return;
    }
    spans.push(StyledSpan {
        text: text.to_string(),
        bold,
        italic,
        code,
        strikethrough,
        link_url,
    });
}

/// Parses a standard git unified diff into structured files, hunks, and numbered lines.
pub fn parse_unified_diff(raw: &str) -> ParsedDiff {
    let truncated = raw.ends_with("\n\n[truncated]") || raw.contains("\n[truncated]");
    let mut files: Vec<DiffFile> = Vec::new();
    let mut current_file: Option<DiffFile> = None;
    let mut current_hunk: Option<DiffHunk> = None;
    let (mut old, mut new) = (HunkRange::default(), HunkRange::default());
    let mut awaiting_git_paths = false;

    let finish_hunk = |file: &mut Option<DiffFile>, hunk: &mut Option<DiffHunk>| {
        if let (Some(f), Some(h)) = (file.as_mut(), hunk.take()) {
            f.hunks.push(h);
        }
    };
    let finish_file =
        |files: &mut Vec<DiffFile>, file: &mut Option<DiffFile>, hunk: &mut Option<DiffHunk>| {
            finish_hunk(file, hunk);
            if let Some(f) = file.take() {
                files.push(f);
            }
        };

    for line in raw.lines() {
        if let Some(rest) = line.strip_prefix("diff --git ") {
            finish_file(&mut files, &mut current_file, &mut current_hunk);
            awaiting_git_paths = true;
            let (old_p, new_p) = parse_diff_git_header(rest);
            current_file = Some(DiffFile {
                path: new_p.clone(),
                old_path: if old_p != new_p { Some(old_p) } else { None },
                additions: 0,
                deletions: 0,
                is_binary: false,
                hunks: Vec::new(),
            });
            continue;
        }
        if line.starts_with("Binary files ") || line == "GIT binary patch" {
            awaiting_git_paths = false;
            if let Some(f) = current_file.as_mut() {
                f.is_binary = true;
            }
            continue;
        }
        // "--- " and "+++ " can also be ordinary removed/added lines.
        let in_hunk = current_hunk.is_some() && (old.remaining != 0 || new.remaining != 0);
        if !in_hunk
            && let Some(rest) = line.strip_prefix("--- ")
        {
            if !awaiting_git_paths {
                finish_file(&mut files, &mut current_file, &mut current_hunk);
                current_file = Some(DiffFile {
                    path: file_header_path(rest).to_string(),
                    old_path: None,
                    additions: 0,
                    deletions: 0,
                    is_binary: false,
                    hunks: Vec::new(),
                });
            }
            awaiting_git_paths = false;
            continue;
        }
        if !in_hunk
            && let Some(rest) = line.strip_prefix("+++ ")
        {
            let p = file_header_path(rest);
            if p != "/dev/null"
                && let Some(f) = current_file.as_mut()
            {
                f.path = p.to_string();
            }
            continue;
        }
        if let Some((old_range, new_range)) = parse_hunk_ranges(line) {
            finish_hunk(&mut current_file, &mut current_hunk);
            awaiting_git_paths = false;
            (old, new) = (old_range, new_range);
            current_hunk = Some(DiffHunk {
                header: line.to_string(),
                old_start: old.next,
                new_start: new.next,
                lines: Vec::new(),
            });
            continue;
        }
        if let Some(hunk) = current_hunk.as_mut() {
            if new.remaining != 0
                && let Some(text) = line.strip_prefix('+')
            {
                if let Some(f) = current_file.as_mut() {
                    f.additions += 1;
                }
                hunk.lines.push(DiffLine {
                    kind: DiffLineKind::Added,
                    old_line: None,
                    new_line: Some(new.take_line()),
                    text: text.to_string(),
                });
            } else if old.remaining != 0
                && let Some(text) = line.strip_prefix('-')
            {
                if let Some(f) = current_file.as_mut() {
                    f.deletions += 1;
                }
                hunk.lines.push(DiffLine {
                    kind: DiffLineKind::Removed,
                    old_line: Some(old.take_line()),
                    new_line: None,
                    text: text.to_string(),
                });
            } else if old.remaining != 0
                && new.remaining != 0
                && let Some(text) = line.strip_prefix(' ')
            {
                hunk.lines.push(DiffLine {
                    kind: DiffLineKind::Context,
                    old_line: Some(old.take_line()),
                    new_line: Some(new.take_line()),
                    text: text.to_string(),
                });
            }
        }
    }
    finish_file(&mut files, &mut current_file, &mut current_hunk);

    let total_additions = files.iter().map(|f| f.additions).sum();
    let total_deletions = files.iter().map(|f| f.deletions).sum();

    ParsedDiff {
        files,
        total_additions,
        total_deletions,
        truncated,
    }
}

fn file_header_path(rest: &str) -> &str {
    // Bare unified diffs may have a tab-separated timestamp after the path.
    strip_ab_prefix(rest.split_once('\t').map_or(rest, |(path, _)| path))
}

fn strip_ab_prefix(p: &str) -> &str {
    p.trim()
        .strip_prefix("a/")
        .or_else(|| p.trim().strip_prefix("b/"))
        .unwrap_or(p.trim())
}

fn parse_diff_git_header(rest: &str) -> (String, String) {
    if let Some((a, b)) = rest.split_once(" b/") {
        (strip_ab_prefix(a).to_string(), b.trim().to_string())
    } else {
        let mut parts = rest.split_whitespace();
        let a = strip_ab_prefix(parts.next().unwrap_or("")).to_string();
        let b = strip_ab_prefix(parts.next().unwrap_or(&a)).to_string();
        (a, b)
    }
}

#[derive(Default)]
struct HunkRange {
    next: u32,
    remaining: u32,
}

impl HunkRange {
    fn parse(field: &str) -> Option<Self> {
        let (start, count) = field.split_once(',').unwrap_or((field, "1"));
        Some(Self {
            next: start.parse().ok()?,
            remaining: count.parse().ok()?,
        })
    }

    fn take_line(&mut self) -> u32 {
        let line = self.next;
        self.next = line.saturating_add(1);
        self.remaining -= 1;
        line
    }
}

fn parse_hunk_ranges(header: &str) -> Option<(HunkRange, HunkRange)> {
    let mut fields = header.strip_prefix("@@ ")?.split_ascii_whitespace();
    let old = HunkRange::parse(fields.next()?.strip_prefix('-')?)?;
    let new = HunkRange::parse(fields.next()?.strip_prefix('+')?)?;
    (fields.next() == Some("@@")).then_some((old, new))
}

/// Content-hashed cache for rendered Markdown blocks so 30Hz streaming only re-parses active rows.
#[derive(Default)]
pub struct RenderCache {
    entries: HashMap<String, (u64, Vec<RenderedBlock>)>,
}

impl RenderCache {
    pub fn get_or_parse(&mut self, item_id: &str, markdown: &str) -> Vec<RenderedBlock> {
        let hash = fnv1a_64(markdown.as_bytes());
        if let Some((cached_hash, blocks)) = self.entries.get(item_id)
            && *cached_hash == hash
        {
            return blocks.clone();
        }
        let parsed = parse_markdown(markdown);
        if self.entries.len() > 2_048 {
            self.entries.clear();
        }
        self.entries
            .insert(item_id.to_string(), (hash, parsed.clone()));
        parsed
    }
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_markdown_headings_inline_styles_lists_and_code_blocks() {
        let md = "# Title\n\nHello **bold** and `inline` [link](https://example.com).\n\n```rust\nfn main() {}\n```\n\n- [x] Done\n- Pending";
        let blocks = parse_markdown(md);
        assert!(matches!(blocks[0], RenderedBlock::Heading { level: 1, .. }));
        assert!(matches!(blocks[1], RenderedBlock::Paragraph { .. }));
        assert!(matches!(
            &blocks[2],
            RenderedBlock::CodeBlock { language: Some(lang), code } if lang == "rust" && code == "fn main() {}"
        ));
        assert!(matches!(blocks[3], RenderedBlock::ListItem { .. }));
        assert!(matches!(blocks[4], RenderedBlock::ListItem { .. }));
    }

    const TABLE_HEADER: &str = "| Plan | Cost |\n| --- | --- |";

    #[test]
    fn streamed_table_header_stays_separate_from_data_rows() {
        let mut cache = RenderCache::default();
        let header = cache.get_or_parse("reply", TABLE_HEADER);
        assert_eq!(header.len(), 1);

        let markdown = format!("{TABLE_HEADER}\n| Basic | 10 |\n| Pro | 20 |");
        let rows = cache.get_or_parse("reply", &markdown);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows.first(), header.first());
        assert_eq!(rows, parse_markdown(&markdown));
    }

    #[test]
    fn table_header_without_data_stays_separate_from_the_next_paragraph() {
        let expected = [
            parse_markdown(TABLE_HEADER),
            parse_markdown("After the table."),
        ]
        .concat();
        assert_eq!(
            parse_markdown(&format!("{TABLE_HEADER}\n\nAfter the table.")),
            expected
        );
    }

    #[test]
    fn parses_unified_diff_with_line_numbers_and_counts() {
        let diff = "\
diff --git a/src/lib.rs b/src/lib.rs
--- a/src/lib.rs
+++ b/src/lib.rs
@@ -10,3 +10,4 @@ fn demo() {
 let a = 1;
-let b = 2;
+let b = 3;
+let c = 4;
";
        let parsed = parse_unified_diff(diff);
        assert_eq!(parsed.files.len(), 1);
        assert_eq!(parsed.files[0].path, "src/lib.rs");
        assert_eq!(parsed.total_additions, 2);
        assert_eq!(parsed.total_deletions, 1);
        assert!(!parsed.truncated);
        let lines = &parsed.files[0].hunks[0].lines;
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0].old_line, Some(10));
        assert_eq!(lines[0].new_line, Some(10));
        assert_eq!(lines[1].kind, DiffLineKind::Removed);
        assert_eq!(lines[1].old_line, Some(11));
        assert_eq!(lines[2].kind, DiffLineKind::Added);
        assert_eq!(lines[2].new_line, Some(11));
        assert_eq!(lines[3].new_line, Some(12));
    }

    #[test]
    fn keeps_header_like_content_in_git_hunks() {
        // git diff --no-index old/notes.md new/notes.md
        let patch = "\
diff --git a/old/notes.md b/new/notes.md
index 759d3da..d720670 100644
--- a/old/notes.md
+++ b/new/notes.md
@@ -1,3 +1,3 @@
 before
--- previous label
+++ revised label
 after
";
        let parsed = parse_unified_diff(patch);
        assert_eq!(parsed.files.len(), 1);
        let file = &parsed.files[0];
        assert_eq!(file.path, "new/notes.md");
        assert_eq!((parsed.total_additions, parsed.total_deletions), (1, 1));
        assert_eq!(file.hunks.len(), 1);
        let lines: Vec<_> = file.hunks[0]
            .lines
            .iter()
            .map(|l| (l.kind, l.old_line, l.new_line, l.text.as_str()))
            .collect();
        assert_eq!(
            lines,
            [
                (DiffLineKind::Context, Some(1), Some(1), "before"),
                (DiffLineKind::Removed, Some(2), None, "-- previous label"),
                (DiffLineKind::Added, None, Some(2), "++ revised label"),
                (DiffLineKind::Context, Some(3), Some(3), "after"),
            ]
        );
    }

    #[test]
    fn separates_bare_files_after_zero_and_omitted_hunk_counts() {
        let patch = "\
--- /dev/null
+++ b/added.txt\t2026-01-01 00:00:00 +0000
@@ -0,0 +1 @@
+++ first label
\\ No newline at end of file
--- a/removed.txt\t2026-01-01 00:00:00 +0000
+++ /dev/null
@@ -1 +0,0 @@
--- last label
\\ No newline at end of file
";
        let parsed = parse_unified_diff(patch);
        assert_eq!(parsed.files.len(), 2);
        let (added, removed) = (&parsed.files[0], &parsed.files[1]);
        assert_eq!(
            (added.path.as_str(), added.additions, added.deletions),
            ("added.txt", 1, 0)
        );
        assert_eq!(
            (removed.path.as_str(), removed.additions, removed.deletions),
            ("removed.txt", 0, 1)
        );
        assert_eq!((added.hunks.len(), removed.hunks.len()), (1, 1));
        assert_eq!(added.hunks[0].lines.len(), 1);
        assert_eq!(removed.hunks[0].lines.len(), 1);
        assert_eq!(added.hunks[0].lines[0].text, "++ first label");
        assert_eq!(removed.hunks[0].lines[0].text, "-- last label");
    }

    #[test]
    fn parses_hunk_ranges_without_reading_the_optional_section_as_a_range() {
        let patch = "\
--- a/notes.txt
+++ b/notes.txt
@@ -2 +2 @@ Section -8 +9
-old
+new
@@ -6 +6 @@
-old end
+new end
";
        let parsed = parse_unified_diff(patch);
        let hunks = &parsed.files[0].hunks;
        assert_eq!(hunks.len(), 2);
        assert_eq!((hunks[0].old_start, hunks[0].new_start), (2, 2));
        assert_eq!((hunks[1].old_start, hunks[1].new_start), (6, 6));
    }

    #[test]
    fn render_cache_hits_on_identical_content_and_invalidates_on_change() {
        let mut cache = RenderCache::default();
        let a = cache.get_or_parse("item-1", "Hello");
        let b = cache.get_or_parse("item-1", "Hello");
        assert_eq!(a, b);
        let c = cache.get_or_parse("item-1", "Hello world");
        assert_ne!(a, c);
    }
}
