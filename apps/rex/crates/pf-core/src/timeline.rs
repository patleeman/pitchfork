//! Main timeline builder with minute-bucketed clock caching and binary-search
//! topic windows matching `apps/desktop/src/lib/timeline.ts`.

use std::collections::{HashMap, HashSet};

use crate::format::{ClockCache, now_unix_ms, parse_iso_ms};
use crate::types::{CompactToolCall, LedgerEntry, LedgerPayload, LedgerTag, ThreadRecord, Topic};

const IDLE_GAP_MS: i64 = 30 * 60_000;
pub const MAX_SILENT_MESSAGE_LENGTH: usize = 512;
const DIRECTIVE_SILENT_TOKEN: &[u8] = b"::silent";
const SILENT_OPEN_TAG: &[u8] = b"<silent";
const SILENT_OPEN_FULL: &[u8] = b"<silent>";
const SILENT_CLOSE_TAG: &[u8] = b"</silent>";
const SILENT_CLOSE_PREFIX: &[u8] = b"</silent";

/// Exact ECMAScript `\s` (WhiteSpace + LineTerminator). Notably excludes U+0085 (NEL).
fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'
            | '\u{000A}'
            | '\u{000B}'
            | '\u{000C}'
            | '\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

fn is_ascii_word_slash_colon(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b':' || b == b'/'
}

fn starts_with_ascii_ci(bytes: &[u8], pattern: &[u8]) -> bool {
    bytes.len() >= pattern.len() && bytes[..pattern.len()].eq_ignore_ascii_case(pattern)
}

fn contains_ascii_ci(haystack: &[u8], needle: &[u8]) -> bool {
    find_ascii_ci(haystack, needle).is_some()
}

fn find_ascii_ci(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    let first = needle[0].to_ascii_lowercase();
    let limit = haystack.len() - needle.len();
    let mut i = 0;
    while i <= limit {
        if haystack[i].to_ascii_lowercase() == first
            && haystack[i..i + needle.len()].eq_ignore_ascii_case(needle)
        {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Matches JS `/^reason\s*=\s*"((?:\\.|[^"\\])*)"$/i` on the trimmed string.
fn parse_silent_directive_reason_ok(inner: &str) -> bool {
    let trimmed = inner.trim_matches(is_js_whitespace);
    if trimmed.is_empty() {
        return true;
    }
    let rest = if starts_with_ascii_ci(trimmed.as_bytes(), b"reason") {
        &trimmed[6..]
    } else {
        return false;
    };
    let rest = rest.trim_start_matches(is_js_whitespace);
    let Some(rest) = rest.strip_prefix('=') else {
        return false;
    };
    let rest = rest.trim_start_matches(is_js_whitespace);
    let Some(rest) = rest.strip_prefix('"') else {
        return false;
    };
    let mut chars = rest.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            let Some(esc) = chars.next() else {
                return false;
            };
            // Match JS regex `.` which excludes LF, CR, LS, PS.
            if matches!(esc, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
                return false;
            }
        } else if ch == '"' {
            return chars.as_str().is_empty();
        }
    }
    false
}

/// Returns true when text is strictly `::silent`, `::silent{reason="..."}`,
/// or legacy `<silent/>`, `<silent />`, `<silent>...</silent>` (case-insensitive,
/// bounded by 512 UTF-16 units on the raw string, trimming JS whitespace including
/// UTF-8 BOM `\u{FEFF}`, allowing escaped quotes inside `reason`, and rejecting
/// nested `<silent`/`</silent` tags).
pub fn is_strictly_silent_message(text: &str) -> bool {
    if text.encode_utf16().count() > MAX_SILENT_MESSAGE_LENGTH {
        return false;
    }
    let trimmed = text.trim_matches(is_js_whitespace);
    if trimmed.is_empty() {
        return false;
    }
    let bytes = trimmed.as_bytes();
    if bytes[0] == b':' {
        if bytes.eq_ignore_ascii_case(DIRECTIVE_SILENT_TOKEN) {
            return true;
        }
        if bytes.len() >= DIRECTIVE_SILENT_TOKEN.len() + 2
            && starts_with_ascii_ci(bytes, DIRECTIVE_SILENT_TOKEN)
            && bytes[DIRECTIVE_SILENT_TOKEN.len()] == b'{'
            && bytes[bytes.len() - 1] == b'}'
        {
            let inner = &trimmed[DIRECTIVE_SILENT_TOKEN.len() + 1..trimmed.len() - 1];
            return parse_silent_directive_reason_ok(inner);
        }
        return false;
    }
    if bytes[0] == b'<' {
        if bytes.len() >= SILENT_OPEN_TAG.len() + 2
            && starts_with_ascii_ci(bytes, SILENT_OPEN_TAG)
            && bytes.ends_with(b"/>")
        {
            let mid = &trimmed[SILENT_OPEN_TAG.len()..trimmed.len() - 2];
            if mid.chars().all(is_js_whitespace) {
                return true;
            }
        }
        if bytes.len() >= SILENT_OPEN_FULL.len() + SILENT_CLOSE_TAG.len()
            && starts_with_ascii_ci(bytes, SILENT_OPEN_FULL)
            && bytes[bytes.len() - SILENT_CLOSE_TAG.len()..].eq_ignore_ascii_case(SILENT_CLOSE_TAG)
        {
            let body = &bytes[SILENT_OPEN_FULL.len()..bytes.len() - SILENT_CLOSE_TAG.len()];
            return !contains_ascii_ci(body, SILENT_OPEN_TAG)
                && !contains_ascii_ci(body, SILENT_CLOSE_PREFIX);
        }
    }
    false
}

fn may_contain_silent_directive(text: &str) -> bool {
    let bytes = text.as_bytes();
    let has_colons = bytes.windows(2).any(|w| w == b"::");
    let has_lt = bytes.contains(&b'<');
    (has_colons && contains_ascii_ci(bytes, DIRECTIVE_SILENT_TOKEN))
        || (has_lt && contains_ascii_ci(bytes, SILENT_OPEN_TAG))
}

fn has_indented_code_prefix(line: &str) -> bool {
    let mut cols = 0usize;
    for b in line.bytes() {
        if b == b' ' {
            cols += 1;
        } else if b == b'\t' {
            cols = (cols / 4) * 4 + 4;
        } else {
            break;
        }
        if cols >= 4 {
            return true;
        }
    }
    false
}

fn has_indented_first_non_blank_line(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut line_start = 0usize;
    while line_start < bytes.len() {
        let mut pos = line_start;
        while pos < bytes.len() && matches!(bytes[pos], b' ' | b'\t' | b'\r') {
            pos += 1;
        }
        if pos >= bytes.len() {
            return false;
        }
        if bytes[pos] == b'\n' {
            line_start = pos + 1;
            continue;
        }
        return has_indented_code_prefix(&text[line_start..pos]);
    }
    false
}

fn parse_fence_open(line: &str) -> Option<(u8, usize)> {
    let bytes = line.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() && i < 3 && matches!(bytes[i], b' ' | b'\t') {
        i += 1;
    }
    let ch = *bytes.get(i)?;
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let mut count = 0usize;
    while i < bytes.len() && bytes[i] == ch {
        count += 1;
        i += 1;
    }
    if count < 3 {
        return None;
    }
    if ch == b'`' && bytes[i..].contains(&b'`') {
        return None;
    }
    Some((ch, count))
}

fn is_fence_closer(line: &str, fence_char: u8, fence_len: usize) -> bool {
    let bytes = line.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() && i < 3 && matches!(bytes[i], b' ' | b'\t') {
        i += 1;
    }
    let mut count = 0usize;
    while i < bytes.len() && bytes[i] == fence_char {
        count += 1;
        i += 1;
    }
    if count < fence_len {
        return false;
    }
    bytes[i..].iter().all(|&b| b == b' ' || b == b'\t')
}

fn advance_backtick_span_on_line(line: &str, open_tick_len: usize) -> usize {
    let bytes = line.as_bytes();
    let mut active = open_tick_len;
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'`' {
            i += 1;
            continue;
        }
        let mut count = 0usize;
        while i + count < bytes.len() && bytes[i + count] == b'`' {
            count += 1;
        }
        if active == 0 {
            active = count;
        } else if count == active {
            active = 0;
        }
        i += count;
    }
    active
}

/// Matches one complete, bounded silent marker (`::silent`, `::silent{reason="..."}`,
/// `<silent/>`, `<silent />`, or `<silent>note</silent>`) starting at byte offset `start`.
/// Returns the exclusive end byte offset, or `None` if invalid or exceeding
/// `MAX_SILENT_MESSAGE_LENGTH` UTF-16 code units.
fn match_silent_marker_at(text: &str, start: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    if start > 0 && is_ascii_word_slash_colon(bytes[start - 1]) {
        return None;
    }
    if start >= bytes.len() {
        return None;
    }
    let tail = &text[start..];
    let tail_bytes = tail.as_bytes();

    if starts_with_ascii_ci(tail_bytes, DIRECTIVE_SILENT_TOKEN) {
        let after = DIRECTIVE_SILENT_TOKEN.len();
        if after == tail_bytes.len() {
            return Some(start + after);
        }
        if tail_bytes[after] == b'{' {
            let mut depth = 0usize;
            let mut in_quotes = false;
            let mut escaped = false;
            let mut utf16_count = DIRECTIVE_SILENT_TOKEN.len();
            for (rel_idx, ch) in tail[after..].char_indices() {
                if utf16_count >= MAX_SILENT_MESSAGE_LENGTH {
                    return None;
                }
                let abs_rel = after + rel_idx;
                if in_quotes {
                    if escaped {
                        escaped = false;
                    } else if ch == '\\' {
                        escaped = true;
                    } else if ch == '"' {
                        in_quotes = false;
                    }
                } else if ch == '"' {
                    in_quotes = true;
                } else if ch == '{' {
                    depth += 1;
                } else if ch == '}' {
                    depth -= 1;
                    if depth == 0 {
                        let inner = &tail[after + 1..abs_rel];
                        return parse_silent_directive_reason_ok(inner)
                            .then_some(start + abs_rel + 1);
                    }
                }
                utf16_count += ch.len_utf16();
            }
            return None;
        }
        return tail[after..]
            .chars()
            .next()
            .is_some_and(is_js_whitespace)
            .then_some(start + after);
    }

    if starts_with_ascii_ci(tail_bytes, SILENT_OPEN_TAG) {
        let after = SILENT_OPEN_TAG.len();
        let mut scan = after;
        let mut utf16_count = after;
        for ch in tail[after..].chars() {
            if utf16_count > MAX_SILENT_MESSAGE_LENGTH {
                return None;
            }
            if is_js_whitespace(ch) {
                utf16_count += ch.len_utf16();
                scan += ch.len_utf8();
            } else {
                break;
            }
        }
        if tail_bytes[scan..].starts_with(b"/>") {
            return (utf16_count + 2 <= MAX_SILENT_MESSAGE_LENGTH).then_some(start + scan + 2);
        }
        if tail_bytes.get(after) == Some(&b'>') {
            let body_start = after + 1;
            let mut max_byte_end = body_start;
            let mut scan_units = SILENT_OPEN_FULL.len();
            for ch in tail[body_start..].chars() {
                if scan_units > MAX_SILENT_MESSAGE_LENGTH {
                    break;
                }
                scan_units += ch.len_utf16();
                max_byte_end += ch.len_utf8();
            }
            let close_rel = find_ascii_ci(&tail_bytes[body_start..max_byte_end], SILENT_CLOSE_TAG)?;
            let body = &tail_bytes[body_start..body_start + close_rel];
            if contains_ascii_ci(body, SILENT_OPEN_TAG)
                || contains_ascii_ci(body, SILENT_CLOSE_PREFIX)
            {
                return None;
            }
            let marker_end_rel = body_start + close_rel + SILENT_CLOSE_TAG.len();
            let marker_utf16 = tail[..marker_end_rel].encode_utf16().count();
            return (marker_utf16 <= MAX_SILENT_MESSAGE_LENGTH).then_some(start + marker_end_rel);
        }
    }

    None
}

fn is_strictly_silent_line(line: &str) -> bool {
    let trimmed = line.trim_matches(is_js_whitespace);
    if trimmed.is_empty() {
        return false;
    }
    let mut pos = 0usize;
    while pos < trimmed.len() {
        let rest = &trimmed[pos..];
        let trimmed_rest = rest.trim_start_matches(is_js_whitespace);
        pos += rest.len() - trimmed_rest.len();
        if pos >= trimmed.len() {
            return true;
        }
        let Some(end) = match_silent_marker_at(trimmed, pos) else {
            return false;
        };
        pos = end;
    }
    true
}

/// Finds the exclusive end byte offset of a malformed nested `<silent>...</silent>` block
/// starting at `start_pos` so inner lines are preserved verbatim.
fn find_malformed_silent_block_end(text: &str, start_pos: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    if !starts_with_ascii_ci(&bytes[start_pos..], SILENT_OPEN_FULL) {
        return None;
    }
    let mut i = start_pos + SILENT_OPEN_FULL.len();
    let mut depth = 1usize;
    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        if starts_with_ascii_ci(&bytes[i..], SILENT_CLOSE_TAG) {
            depth -= 1;
            let after = i + SILENT_CLOSE_TAG.len();
            if depth == 0 {
                return Some(after);
            }
            i = after;
            continue;
        }
        if starts_with_ascii_ci(&bytes[i..], SILENT_OPEN_FULL) {
            depth += 1;
            i += SILENT_OPEN_FULL.len();
            continue;
        }
        i += 1;
    }
    None
}

/// Strips stray leading or standalone-line silent directives (`::silent`, `::silent{reason="..."}`,
/// `<silent/>`, `<silent>...</silent>`) when mixed with real prose, preserving fenced code blocks,
/// indented code blocks (including after leading blank lines), inline/multiline backtick spans,
/// and malformed nested/unclosed `<silent>` blocks verbatim in O(n) linear time.
pub fn strip_silent_directives(text: &str) -> String {
    if !may_contain_silent_directive(text) {
        return text.to_string();
    }

    let bytes = text.as_bytes();
    let mut cursor = 0usize;
    let mut stripped_leading = false;
    while cursor < bytes.len() {
        let mut line_start = cursor;
        let mut pos = cursor;
        while pos < bytes.len() {
            match bytes[pos] {
                b' ' | b'\t' | b'\r' => pos += 1,
                b'\n' => {
                    pos += 1;
                    line_start = pos;
                }
                _ => break,
            }
        }
        if pos >= bytes.len() {
            break;
        }
        let at_line_start = line_start == 0 || bytes[line_start - 1] == b'\n';
        if at_line_start && has_indented_code_prefix(&text[line_start..pos]) {
            break;
        }
        let Some(end) = match_silent_marker_at(text, pos) else {
            break;
        };
        cursor = end;
        stripped_leading = true;
    }

    let working: &str = if stripped_leading {
        let mut after_line_start = cursor;
        let mut scan = cursor;
        while scan < bytes.len() {
            match bytes[scan] {
                b' ' | b'\t' | b'\r' => scan += 1,
                b'\n' => {
                    scan += 1;
                    after_line_start = scan;
                }
                _ => break,
            }
        }
        let at_new_line_start = after_line_start > cursor
            || after_line_start == 0
            || bytes[after_line_start - 1] == b'\n';
        let slice = if at_new_line_start && has_indented_code_prefix(&text[after_line_start..scan])
        {
            &text[after_line_start..]
        } else {
            &text[scan..]
        };
        if slice.is_empty() {
            return String::new();
        }
        slice
    } else {
        text
    };

    if !may_contain_silent_directive(working) {
        return working.to_string();
    }

    let w_bytes = working.as_bytes();
    let mut out_lines: Vec<&str> = Vec::new();
    let mut fence_char: Option<u8> = None;
    let mut fence_len = 0usize;
    let mut backtick_span_len = 0usize;
    let mut removed_line = false;
    let mut just_removed = false;
    let mut line_start = 0usize;

    while line_start < working.len() {
        let nl_idx = w_bytes[line_start..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|rel| line_start + rel);
        let raw_line_end = nl_idx.unwrap_or(working.len());
        let line_end = if raw_line_end > line_start && w_bytes[raw_line_end - 1] == b'\r' {
            raw_line_end - 1
        } else {
            raw_line_end
        };
        let line = &working[line_start..line_end];
        let next_line_start = nl_idx.map(|n| n + 1).unwrap_or(working.len());

        if let Some(active_fence) = fence_char {
            out_lines.push(line);
            just_removed = false;
            if is_fence_closer(line, active_fence, fence_len) {
                fence_char = None;
                fence_len = 0;
            }
            line_start = next_line_start;
            continue;
        }

        if backtick_span_len > 0 {
            out_lines.push(line);
            just_removed = false;
            backtick_span_len = advance_backtick_span_on_line(line, backtick_span_len);
            line_start = next_line_start;
            continue;
        }

        if let Some((ch, count)) = parse_fence_open(line) {
            fence_char = Some(ch);
            fence_len = count;
            out_lines.push(line);
            just_removed = false;
            line_start = next_line_start;
            continue;
        }

        if !has_indented_code_prefix(line) {
            if is_strictly_silent_line(line) {
                removed_line = true;
                just_removed = true;
                line_start = next_line_start;
                continue;
            }
            let trimmed = line.trim_start_matches(is_js_whitespace);
            let starts_dir_brace = starts_with_ascii_ci(trimmed.as_bytes(), b"::silent{");
            let starts_open_silent = starts_with_ascii_ci(trimmed.as_bytes(), SILENT_OPEN_FULL);
            if starts_dir_brace || starts_open_silent {
                let start_pos = line_start + (line.len() - trimmed.len());
                if let Some(end_pos) = match_silent_marker_at(working, start_pos) {
                    let nl_after = w_bytes[end_pos..]
                        .iter()
                        .position(|&b| b == b'\n')
                        .map(|rel| end_pos + rel);
                    let end_line_end = nl_after.unwrap_or(working.len());
                    if working[end_pos..end_line_end].chars().all(is_js_whitespace) {
                        line_start = nl_after.map(|n| n + 1).unwrap_or(working.len());
                        removed_line = true;
                        just_removed = true;
                        continue;
                    }
                } else if starts_open_silent {
                    if let Some(nested_end) = find_malformed_silent_block_end(working, start_pos) {
                        let nl_after = w_bytes[nested_end..]
                            .iter()
                            .position(|&b| b == b'\n')
                            .map(|rel| nested_end + rel);
                        let block_end = nl_after.unwrap_or(working.len());
                        let mut cur = line_start;
                        while cur <= block_end {
                            let nl = w_bytes[cur..]
                                .iter()
                                .position(|&b| b == b'\n')
                                .map(|rel| cur + rel);
                            let raw_end = nl.map(|n| n.min(block_end)).unwrap_or(block_end);
                            let seg_end = if raw_end > cur && w_bytes[raw_end - 1] == b'\r' {
                                raw_end - 1
                            } else {
                                raw_end
                            };
                            out_lines.push(&working[cur..seg_end]);
                            match nl {
                                Some(n) if n < block_end => cur = n + 1,
                                _ => break,
                            }
                        }
                        just_removed = false;
                        line_start = nl_after.map(|n| n + 1).unwrap_or(working.len());
                        continue;
                    }
                    // Unclosed `<silent>` reaches EOF: preserve the remainder verbatim in O(n).
                    if !removed_line {
                        return working.to_string();
                    }
                    let mut cur = line_start;
                    while cur < working.len() {
                        let nl = w_bytes[cur..]
                            .iter()
                            .position(|&b| b == b'\n')
                            .map(|rel| cur + rel);
                        let raw_end = nl.unwrap_or(working.len());
                        let seg_end = if raw_end > cur && w_bytes[raw_end - 1] == b'\r' {
                            raw_end - 1
                        } else {
                            raw_end
                        };
                        out_lines.push(&working[cur..seg_end]);
                        match nl {
                            Some(n) => cur = n + 1,
                            None => break,
                        }
                    }
                    break;
                }
            }
        }

        if just_removed
            && line.chars().all(is_js_whitespace)
            && out_lines
                .last()
                .is_none_or(|prev| prev.chars().all(is_js_whitespace))
        {
            line_start = next_line_start;
            continue;
        }
        just_removed = false;
        if !has_indented_code_prefix(line) {
            backtick_span_len = advance_backtick_span_on_line(line, 0);
        }
        out_lines.push(line);
        line_start = next_line_start;
    }

    if !removed_line {
        return working.to_string();
    }
    let mut out_end = out_lines.len();
    while out_end > 0 && out_lines[out_end - 1].chars().all(is_js_whitespace) {
        out_end -= 1;
    }
    let mut out_start = 0usize;
    if !has_indented_first_non_blank_line(working) {
        while out_start < out_end && out_lines[out_start].chars().all(is_js_whitespace) {
            out_start += 1;
        }
    }
    out_lines[out_start..out_end].join("\n")
}

/// Returns true while streaming output could still complete as strictly `::silent`,
/// `::silent{reason="..."}`, or legacy `<silent/>` / `<silent>note</silent>`, bounded by
/// `MAX_SILENT_MESSAGE_LENGTH` UTF-16 code units so real replies never stall.
pub fn is_potential_silent_prefix(accumulated_text: &str) -> bool {
    let total_units = accumulated_text.encode_utf16().count();
    if total_units > MAX_SILENT_MESSAGE_LENGTH {
        return false;
    }
    if has_indented_first_non_blank_line(accumulated_text) {
        return false;
    }
    let trimmed = accumulated_text.trim_start_matches(is_js_whitespace);
    if trimmed.is_empty() {
        return total_units + DIRECTIVE_SILENT_TOKEN.len() <= MAX_SILENT_MESSAGE_LENGTH;
    }
    let t_bytes = trimmed.as_bytes();
    if t_bytes[0] == b':' {
        let trimmed_units = trimmed.encode_utf16().count();
        if trimmed_units < DIRECTIVE_SILENT_TOKEN.len() {
            return t_bytes.len() <= DIRECTIVE_SILENT_TOKEN.len()
                && DIRECTIVE_SILENT_TOKEN[..t_bytes.len()].eq_ignore_ascii_case(t_bytes)
                && total_units + (DIRECTIVE_SILENT_TOKEN.len() - trimmed_units)
                    <= MAX_SILENT_MESSAGE_LENGTH;
        }
        if !starts_with_ascii_ci(t_bytes, DIRECTIVE_SILENT_TOKEN) {
            return false;
        }
        let rest = &trimmed[DIRECTIVE_SILENT_TOKEN.len()..];
        if rest.is_empty() || rest.chars().all(is_js_whitespace) {
            return true;
        }
        let Some(inner) = rest.strip_prefix('{') else {
            return false;
        };
        let mut in_quotes = false;
        let mut escaped = false;
        let mut close_idx: Option<usize> = None;
        for (idx, ch) in inner.char_indices() {
            if in_quotes {
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    in_quotes = false;
                }
            } else if ch == '"' {
                in_quotes = true;
            } else if ch == '}' {
                close_idx = Some(idx);
                break;
            }
        }
        if let Some(close) = close_idx {
            return inner[close + 1..].chars().all(is_js_whitespace)
                && parse_silent_directive_reason_ok(&inner[..close]);
        }
        let prefix = inner.trim_start_matches(is_js_whitespace);
        if prefix.is_empty() {
            return total_units < MAX_SILENT_MESSAGE_LENGTH;
        }
        let p_bytes = prefix.as_bytes();
        if p_bytes.len() < 6 {
            return b"reason"[..p_bytes.len()].eq_ignore_ascii_case(p_bytes)
                && total_units + (7 - p_bytes.len()).max(1) <= MAX_SILENT_MESSAGE_LENGTH;
        }
        if !starts_with_ascii_ci(p_bytes, b"reason") {
            return false;
        }
        let after_reason = prefix[6..].trim_start_matches(is_js_whitespace);
        if after_reason.is_empty() {
            return total_units < MAX_SILENT_MESSAGE_LENGTH;
        }
        let Some(after_eq) = after_reason.strip_prefix('=') else {
            return false;
        };
        let after_eq = after_eq.trim_start_matches(is_js_whitespace);
        let pad = if in_quotes { 2 } else { 1 };
        if after_eq.is_empty() {
            return total_units + pad <= MAX_SILENT_MESSAGE_LENGTH;
        }
        let Some(quoted) = after_eq.strip_prefix('"') else {
            return false;
        };
        let mut chars = quoted.chars();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                let Some(esc) = chars.next() else {
                    return total_units + pad <= MAX_SILENT_MESSAGE_LENGTH;
                };
                if matches!(esc, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
                    return false;
                }
            } else if ch == '"' {
                return chars.as_str().chars().all(is_js_whitespace)
                    && total_units + pad <= MAX_SILENT_MESSAGE_LENGTH;
            }
        }
        return total_units + pad <= MAX_SILENT_MESSAGE_LENGTH;
    }
    if t_bytes[0] == b'<' {
        let trimmed_units = trimmed.encode_utf16().count();
        if trimmed_units < SILENT_OPEN_TAG.len() {
            return t_bytes.len() <= SILENT_OPEN_TAG.len()
                && SILENT_OPEN_TAG[..t_bytes.len()].eq_ignore_ascii_case(t_bytes)
                && total_units + 9 - trimmed_units <= MAX_SILENT_MESSAGE_LENGTH;
        }
        if !starts_with_ascii_ci(t_bytes, SILENT_OPEN_TAG) {
            return false;
        }
        let rest = &trimmed[SILENT_OPEN_TAG.len()..];
        if rest.is_empty() || rest.chars().all(is_js_whitespace) {
            return total_units + 2 <= MAX_SILENT_MESSAGE_LENGTH;
        }
        let after_ws = rest.trim_start_matches(is_js_whitespace);
        if let Some(after_slash) = after_ws.strip_prefix('/') {
            if after_slash.is_empty() {
                return total_units < MAX_SILENT_MESSAGE_LENGTH;
            }
            if let Some(after_gt) = after_slash.strip_prefix('>') {
                return after_gt.chars().all(is_js_whitespace);
            }
            return false;
        }
        let Some(inner) = rest.strip_prefix('>') else {
            return false;
        };
        let i_bytes = inner.as_bytes();
        if let Some(close_pos) = find_ascii_ci(i_bytes, SILENT_CLOSE_TAG) {
            let body = &i_bytes[..close_pos];
            return !contains_ascii_ci(body, SILENT_OPEN_TAG)
                && !contains_ascii_ci(body, SILENT_CLOSE_PREFIX)
                && inner[close_pos + SILENT_CLOSE_TAG.len()..]
                    .chars()
                    .all(is_js_whitespace);
        }
        if contains_ascii_ci(i_bytes, SILENT_OPEN_TAG) {
            return false;
        }
        let mut remaining = SILENT_CLOSE_TAG.len();
        if let Some(partial_pos) = find_ascii_ci(i_bytes, SILENT_CLOSE_PREFIX) {
            let tail = &i_bytes[partial_pos..];
            if tail.len() > SILENT_CLOSE_TAG.len()
                || !SILENT_CLOSE_TAG[..tail.len()].eq_ignore_ascii_case(tail)
            {
                return false;
            }
            remaining = SILENT_CLOSE_TAG.len() - tail.len();
        } else {
            let max_suffix = i_bytes.len().min(SILENT_CLOSE_TAG.len() - 1);
            for suffix_len in (1..=max_suffix).rev() {
                let tail = &i_bytes[i_bytes.len() - suffix_len..];
                if SILENT_CLOSE_TAG[..suffix_len].eq_ignore_ascii_case(tail) {
                    remaining = SILENT_CLOSE_TAG.len() - suffix_len;
                    break;
                }
            }
        }
        return total_units + remaining <= MAX_SILENT_MESSAGE_LENGTH;
    }
    false
}

/// Strips a trailing incomplete standalone silent candidate (e.g. `Hello\n::sil` or
/// `Hello\n::silent{reason="working"`) when outside fenced code blocks, indented code
/// blocks, multiline backtick spans, and malformed nested `<silent>` tails.
fn strip_trailing_incomplete_silent_line(text: &str) -> String {
    let bytes = text.as_bytes();
    if bytes.is_empty() || !bytes.contains(&b'\n') {
        return text.to_string();
    }
    if !bytes.contains(&b':') && !bytes.contains(&b'<') {
        return text.to_string();
    }

    let mut fence_char: Option<u8> = None;
    let mut fence_len = 0usize;
    let mut backtick_span_len = 0usize;
    let mut line_start = 0usize;

    while line_start < bytes.len() {
        let nl_idx = bytes[line_start..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|rel| line_start + rel);
        let raw_line_end = nl_idx.unwrap_or(bytes.len());
        let line_end = if raw_line_end > line_start && bytes[raw_line_end - 1] == b'\r' {
            raw_line_end - 1
        } else {
            raw_line_end
        };
        let line = &text[line_start..line_end];
        let next_line_start = nl_idx.map(|n| n + 1).unwrap_or(bytes.len());

        if let Some(active_fence) = fence_char {
            if is_fence_closer(line, active_fence, fence_len) {
                fence_char = None;
                fence_len = 0;
            }
            line_start = next_line_start;
            continue;
        }

        if backtick_span_len > 0 {
            backtick_span_len = advance_backtick_span_on_line(line, backtick_span_len);
            line_start = next_line_start;
            continue;
        }

        if let Some((ch, count)) = parse_fence_open(line) {
            fence_char = Some(ch);
            fence_len = count;
            line_start = next_line_start;
            continue;
        }

        if !has_indented_code_prefix(line) {
            if line_start > 0 {
                let trimmed = line.trim_start_matches(is_js_whitespace);
                let t_bytes = trimmed.as_bytes();
                if let Some(&first) = t_bytes.first()
                    && (first == b':' || first == b'<')
                {
                    let tail = &text[line_start..];
                    if tail.len() <= MAX_SILENT_MESSAGE_LENGTH * 4
                        && is_potential_silent_prefix(tail)
                    {
                        let mut cut = line_start;
                        while cut > 0 {
                            let mut prev_end = cut;
                            if bytes[prev_end - 1] == b'\n' {
                                prev_end -= 1;
                            }
                            if prev_end > 0 && bytes[prev_end - 1] == b'\r' {
                                prev_end -= 1;
                            }
                            let mut prev_line_start = prev_end;
                            while prev_line_start > 0 && bytes[prev_line_start - 1] != b'\n' {
                                prev_line_start -= 1;
                            }
                            if text[prev_line_start..prev_end]
                                .chars()
                                .all(is_js_whitespace)
                            {
                                cut = prev_line_start;
                            } else {
                                cut = prev_end;
                                break;
                            }
                        }
                        return text[..cut].to_string();
                    }
                    let trim_pos = line_start + (line.len() - trimmed.len());
                    if starts_with_ascii_ci(t_bytes, SILENT_OPEN_FULL)
                        && contains_ascii_ci(
                            &bytes[trim_pos + SILENT_OPEN_FULL.len()..],
                            SILENT_OPEN_TAG,
                        )
                    {
                        return text.to_string();
                    }
                }
            }
            backtick_span_len = advance_backtick_span_on_line(line, 0);
        }
        line_start = next_line_start;
    }

    text.to_string()
}

/// Cleans live streaming assistant text by buffering potential silent prefixes,
/// stripping completed leading/standalone silent directives, and hiding trailing
/// incomplete silent candidate lines while preserving Markdown code.
pub fn clean_assistant_streaming_text(text: &str) -> String {
    if is_potential_silent_prefix(text) {
        return String::new();
    }
    let stripped = strip_silent_directives(text);
    if is_potential_silent_prefix(&stripped) {
        return String::new();
    }
    strip_trailing_incomplete_silent_line(&stripped)
}

fn clean_assistant_display_text(text: &str) -> String {
    let stripped = strip_silent_directives(text);
    if stripped.is_empty() {
        text.to_string()
    } else {
        stripped
    }
}

fn is_silent_assistant_entry(entry: &LedgerEntry) -> bool {
    if entry.is_quiet_message() {
        return false;
    }
    matches!(
        &entry.payload,
        LedgerPayload::Message { role, text, .. }
            if role == "assistant" && is_strictly_silent_message(text)
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimelineItemKind {
    Day,
    Unread,
    Chapter,
    QuietUpdate,
    ActivityGroup,
    User,
    Assistant,
    Worker,
    Branch,
    Land,
    Discard,
    Approval,
    Wiki,
    Session,
    Unknown,
}

#[derive(Debug, Clone)]
pub struct ActivityGroupEntry {
    pub key: String,
    pub kind: TimelineItemKind,
    pub title: String,
    pub text: String,
    pub thread_id: Option<String>,
    pub wiki_paths: Vec<String>,
    pub at: String,
    pub time_label: String,
    pub outcome: Option<String>,
    pub outcome_summary: Option<String>,
    pub is_monologue: bool,
    pub is_active: bool,
    pub monologue_runs: usize,
    pub monologue_updates: usize,
    pub monologue_running_jobs: usize,
}

#[derive(Debug, Clone)]
pub struct TimelineItem {
    pub key: String,
    pub kind: TimelineItemKind,
    pub seq: Option<u64>,
    pub at: String,
    pub time_label: String,
    pub title: String,
    pub text: String,
    pub actor: Option<String>,
    pub topic_id: Option<String>,
    pub topic_title: Option<String>,
    pub thread_id: Option<String>,
    pub approval_id: Option<String>,
    pub approval_status: Option<String>,
    pub approval_decision: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub role: Option<String>,
    pub outcome: Option<String>,
    pub outcome_summary: Option<String>,
    pub tool_calls: Vec<CompactToolCall>,
    pub unread_count: usize,
    pub wiki_paths: Vec<String>,
    pub activity_entries: Vec<ActivityGroupEntry>,
    pub activity_has_non_monologue: bool,
}

impl TimelineItem {
    fn base(
        key: String,
        kind: TimelineItemKind,
        seq: Option<u64>,
        at: String,
        time_label: String,
    ) -> Self {
        Self {
            key,
            kind,
            seq,
            at,
            time_label,
            title: String::new(),
            text: String::new(),
            actor: None,
            topic_id: None,
            topic_title: None,
            thread_id: None,
            approval_id: None,
            approval_status: None,
            approval_decision: None,
            provider: None,
            model: None,
            role: None,
            outcome: None,
            outcome_summary: None,
            tool_calls: Vec::new(),
            unread_count: 0,
            wiki_paths: Vec::new(),
            activity_entries: Vec::new(),
            activity_has_non_monologue: false,
        }
    }
}

/// Recomputes an `ActivityGroup` item's collapsed header summary, dot outcome,
/// and time range from its current `activity_entries` so late worker landings/discards
/// always stay in sync with expanded rows.
fn recompute_activity_group_summary(
    item: &mut TimelineItem,
    threads: &HashMap<String, ThreadRecord>,
) {
    let Some(first) = item.activity_entries.first() else {
        return;
    };
    let Some(last) = item.activity_entries.last() else {
        return;
    };
    let range = if !first.time_label.is_empty()
        && !last.time_label.is_empty()
        && first.time_label != last.time_label
    {
        format!("{}–{}", first.time_label, last.time_label)
    } else if !last.time_label.is_empty() {
        last.time_label.clone()
    } else {
        first.time_label.clone()
    };

    let mut running = 0usize;
    let mut ready = 0usize;
    let mut failed = 0usize;
    let mut landed = 0usize;
    let mut discarded = 0usize;
    let mut wiki = 0usize;
    let mut mono_runs = 0usize;
    let mut mono_upd = 0usize;
    let mut mono_run_jobs = 0usize;
    let mut any_mono_active = false;
    let mut has_non_mono = false;

    for e in &item.activity_entries {
        if e.is_monologue {
            mono_runs += e.monologue_runs;
            mono_upd += e.monologue_updates;
            mono_run_jobs += e.monologue_running_jobs;
            if e.is_active {
                any_mono_active = true;
            }
        } else {
            has_non_mono = true;
            match e.kind {
                TimelineItemKind::Worker => match e.outcome.as_deref() {
                    Some("landed") => landed += 1,
                    Some("discarded") => discarded += 1,
                    Some("failed") => failed += 1,
                    Some("ready_to_land") => ready += 1,
                    _ => {
                        if let Some(tid) = e.thread_id.as_deref()
                            && let Some(thr) = threads.get(tid)
                        {
                            match thr.status {
                                crate::types::ThreadStatus::Landed => landed += 1,
                                crate::types::ThreadStatus::Discarded => discarded += 1,
                                crate::types::ThreadStatus::Failed => failed += 1,
                                crate::types::ThreadStatus::ReadyToLand
                                | crate::types::ThreadStatus::WaitingApproval
                                | crate::types::ThreadStatus::WaitingHuman => ready += 1,
                                _ => running += 1,
                            }
                        } else {
                            running += 1;
                        }
                    }
                },
                TimelineItemKind::Land => landed += 1,
                TimelineItemKind::Discard => discarded += 1,
                TimelineItemKind::Wiki => wiki += 1,
                _ => {}
            }
        }
    }

    let has_mono = item.activity_entries.iter().any(|e| e.is_monologue);
    let (title, text, any_active) = if has_mono && !has_non_mono {
        let detail = if any_mono_active {
            if mono_run_jobs > 0 {
                format!(
                    " · Running {} {}",
                    mono_run_jobs,
                    if mono_run_jobs == 1 { "job" } else { "jobs" }
                )
            } else {
                " · Running".to_string()
            }
        } else {
            let mut parts: Vec<String> = Vec::new();
            if mono_runs > 1 || (mono_runs == 1 && mono_upd > 0) {
                parts.push(format!(
                    "{mono_runs} {}",
                    if mono_runs == 1 { "run" } else { "runs" }
                ));
            }
            if mono_upd > 0 {
                parts.push(format!(
                    "{mono_upd} {}",
                    if mono_upd == 1 { "update" } else { "updates" }
                ));
            }
            if parts.is_empty() {
                String::new()
            } else {
                format!(" · {}", parts.join(" · "))
            }
        };
        ("Monologue".to_string(), detail, any_mono_active)
    } else {
        let mut parts: Vec<String> = Vec::new();
        if running > 0 {
            parts.push(format!("{running} running"));
        }
        if ready > 0 {
            parts.push(format!("{ready} ready"));
        }
        if failed > 0 {
            parts.push(format!("{failed} failed"));
        }
        if landed > 0 {
            parts.push(format!("{landed} landed"));
        }
        if discarded > 0 {
            parts.push(format!("{discarded} discarded"));
        }
        if wiki > 0 {
            parts.push(format!("{wiki} wiki"));
        }
        if has_mono {
            parts.push("Monologue".to_string());
        }
        let total = running + ready + failed + landed + discarded + wiki + usize::from(has_mono);
        let title_str = if parts.len() <= 2 {
            let exp: Vec<String> = parts
                .into_iter()
                .map(|p| {
                    if p == "1 wiki" {
                        "1 wiki update".to_string()
                    } else if p.ends_with(" wiki") {
                        format!("{p} updates")
                    } else {
                        p
                    }
                })
                .collect();
            exp.join(" · ")
        } else {
            format!(
                "{total} {} · {}",
                if total == 1 { "update" } else { "updates" },
                parts.join(", ")
            )
        };
        (title_str, String::new(), running > 0 || any_mono_active)
    };

    item.at = last.at.clone();
    item.time_label = range;
    item.title = title;
    item.text = text;
    item.outcome = any_active
        .then(|| "active".to_string())
        .or_else(|| (failed > 0).then(|| "failed".to_string()))
        .or_else(|| (ready > 0).then(|| "ready".to_string()));
    item.activity_has_non_monologue = has_non_mono;
}

pub const ACTIVITY_LIVE_GRACE_MS: i64 = 8_000;

/// Returns the indices of active or recently streamed (<8s grace) entries to peek
/// beneath a collapsed ActivityGroup header (max 2 most recent, chronological order).
pub fn activity_preview_indices(item: &TimelineItem, now_ms: i64) -> Vec<usize> {
    if item.kind != TimelineItemKind::ActivityGroup {
        return Vec::new();
    }
    let mut matched: Vec<usize> = Vec::new();
    for (idx, entry) in item.activity_entries.iter().enumerate() {
        if entry.is_active {
            matched.push(idx);
            continue;
        }
        if let Some(ms) = parse_iso_ms(&entry.at)
            && now_ms >= ms
            && now_ms - ms < ACTIVITY_LIVE_GRACE_MS
        {
            matched.push(idx);
        }
    }
    if matched.len() > 2 {
        matched.drain(0..(matched.len() - 2));
    }
    matched
}

pub struct MainTimelineInput<'a> {
    pub ledger: &'a [LedgerEntry],
    pub threads: &'a HashMap<String, ThreadRecord>,
    pub topics: &'a [Topic],
    pub topic_filters: &'a [String],
    pub ledger_tags: &'a HashMap<u64, LedgerTag>,
    pub last_seen_seq: Option<u64>,
    pub now_ms: Option<i64>,
}

#[derive(Debug, Clone, Copy)]
struct WindowSpan<'a> {
    id: &'a str,
    start: u64,
    end: u64,
}

/// Computes half-open `[start, end)` ledger sequence windows for anchored topics.
pub fn topic_windows(topics: &[Topic]) -> Vec<(String, u64, u64)> {
    let mut anchored: Vec<(u64, &str)> = topics
        .iter()
        .filter_map(|t| t.ledger_seq.map(|seq| (seq, t.id.as_str())))
        .collect();
    anchored.sort_by_key(|(seq, _)| *seq);
    let mut out = Vec::with_capacity(anchored.len());
    for (idx, (start, id)) in anchored.iter().enumerate() {
        let end = anchored.get(idx + 1).map(|(s, _)| *s).unwrap_or(u64::MAX);
        out.push(((*id).to_string(), *start, end));
    }
    out
}

fn sorted_window_spans(topics: &[Topic]) -> Vec<WindowSpan<'_>> {
    let mut anchored: Vec<(u64, &str)> = topics
        .iter()
        .filter_map(|t| t.ledger_seq.map(|seq| (seq, t.id.as_str())))
        .collect();
    anchored.sort_by_key(|(seq, _)| *seq);
    let mut spans = Vec::with_capacity(anchored.len());
    for (idx, (start, id)) in anchored.iter().enumerate() {
        let end = anchored.get(idx + 1).map(|(s, _)| *s).unwrap_or(u64::MAX);
        spans.push(WindowSpan {
            id,
            start: *start,
            end,
        });
    }
    spans
}

fn find_topic_in_windows<'a>(spans: &[WindowSpan<'a>], seq: u64) -> Option<&'a str> {
    let mut lo = 0usize;
    let mut hi = spans.len();
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let win = spans[mid];
        if seq < win.start {
            hi = mid;
        } else if seq >= win.end {
            lo = mid + 1;
        } else if win.end == u64::MAX {
            return None;
        } else {
            return Some(win.id);
        }
    }
    None
}

fn in_filter_window(windows: &[(u64, u64)], seq: u64) -> bool {
    let mut lo = 0usize;
    let mut hi = windows.len();
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let (start, end) = windows[mid];
        if seq < start {
            hi = mid;
        } else if seq >= end {
            lo = mid + 1;
        } else {
            return true;
        }
    }
    false
}

fn is_ascending_seq(list: &[LedgerEntry]) -> bool {
    list.windows(2).all(|w| w[1].seq >= w[0].seq)
}

pub fn build_main_timeline(
    input: MainTimelineInput<'_>,
    clock: &mut ClockCache,
) -> Vec<TimelineItem> {
    let now_ms = input.now_ms.unwrap_or_else(now_unix_ms);
    let owned_sorted;
    let ordered: &[LedgerEntry] = if is_ascending_seq(input.ledger) {
        input.ledger
    } else {
        let mut copy = input.ledger.to_vec();
        copy.sort_by_key(|e| e.seq);
        owned_sorted = copy;
        &owned_sorted
    };

    let all_windows = sorted_window_spans(input.topics);
    let mut topic_by_id: HashMap<&str, &Topic> = HashMap::with_capacity(input.topics.len());
    let mut thread_to_topic: HashMap<&str, &Topic> = HashMap::new();
    let mut entry_by_id: HashMap<&str, &LedgerEntry> = HashMap::with_capacity(ordered.len());
    for entry in ordered {
        entry_by_id.insert(entry.id.as_str(), entry);
    }
    for topic in input.topics {
        topic_by_id.insert(topic.id.as_str(), topic);
        for tid in &topic.thread_ids {
            thread_to_topic.insert(tid.as_str(), topic);
        }
    }

    let filter_id_set: HashSet<&str> = input
        .topic_filters
        .iter()
        .map(|s| s.as_str())
        .filter(|id| topic_by_id.contains_key(id))
        .collect();
    let has_filter = !filter_id_set.is_empty();

    let mut filter_windows: Vec<(u64, u64)> = Vec::new();
    let mut filter_thread_set: HashSet<&str> = HashSet::new();
    if has_filter {
        // Only bounded legacy windows [start, end) are eligible as a fallback for
        // older untagged messages; open-ended [ledger_seq, u64::MAX) windows never
        // capture newly arrived untagged messages into the most-recently-anchored topic.
        for win in &all_windows {
            if filter_id_set.contains(win.id) && win.end < u64::MAX {
                filter_windows.push((win.start, win.end));
            }
        }
        filter_windows.sort_by_key(|w| w.0);
        for id in &filter_id_set {
            if let Some(topic) = topic_by_id.get(id) {
                for tid in &topic.thread_ids {
                    filter_thread_set.insert(tid.as_str());
                }
            }
        }
    }

    let resolve_topic = |entry: &LedgerEntry| -> Option<&Topic> {
        if let Some(tag) = input.ledger_tags.get(&entry.seq) {
            if tag.undone == Some(true) {
                return None;
            }
            let tid = tag.topic_id.as_deref().filter(|s| !s.is_empty())?;
            return topic_by_id.get(tid).copied();
        }
        if let LedgerPayload::Message {
            topic_id: Some(tid),
            ..
        } = &entry.payload
            && !tid.is_empty()
        {
            return topic_by_id.get(tid.as_str()).copied();
        }
        if let Some(thread_id) = entry.thread_id()
            && let Some(t) = thread_to_topic.get(thread_id)
        {
            return Some(*t);
        }
        if matches!(&entry.payload, LedgerPayload::Message { .. })
            && let Some(r) = entry.refs.iter().find(|r| r.relation == "replies_to")
            && let Some(target) = entry_by_id.get(r.target.as_str())
        {
            if let Some(target_tag) = input.ledger_tags.get(&target.seq) {
                if target_tag.undone == Some(true) {
                    return None;
                }
                let tid = target_tag.topic_id.as_deref().filter(|s| !s.is_empty())?;
                return topic_by_id.get(tid).copied();
            } else if let LedgerPayload::Message {
                topic_id: Some(tid),
                ..
            } = &target.payload
                && !tid.is_empty()
            {
                return topic_by_id.get(tid.as_str()).copied();
            }
        }
        find_topic_in_windows(&all_windows, entry.seq).and_then(|id| topic_by_id.get(id).copied())
    };

    let in_filter = |entry: &LedgerEntry| -> bool {
        if !has_filter {
            return true;
        }
        // Explicit ledger tag always takes precedence — undone or cleared tags fail closed
        // without falling back to stale entry.topic_id, thread_id, or coarse seq windows.
        if let Some(tag) = input.ledger_tags.get(&entry.seq) {
            if tag.undone == Some(true) {
                return false;
            }
            return tag
                .topic_id
                .as_deref()
                .filter(|s| !s.is_empty())
                .is_some_and(|tid| filter_id_set.contains(tid));
        }
        // Direct Project topicId (e.g. scoped sends and quiet updates) is authoritative.
        if let LedgerPayload::Message {
            topic_id: Some(tid),
            ..
        } = &entry.payload
        {
            return filter_id_set.contains(tid.as_str());
        }
        if let Some(thread_id) = entry.thread_id() {
            if filter_thread_set.contains(thread_id) {
                return true;
            }
            if thread_to_topic.contains_key(thread_id) {
                return false;
            }
        }
        // Never leak untagged quiet updates, approvals, or wiki commits via coarse seq windows.
        if matches!(
            &entry.payload,
            LedgerPayload::Approval { .. } | LedgerPayload::WikiCommit { .. }
        ) || entry.is_quiet_message()
        {
            return false;
        }
        in_filter_window(&filter_windows, entry.seq)
    };

    let cannot_pull_across_topic = |candidate: &LedgerEntry| -> bool {
        if let Some(tag) = input.ledger_tags.get(&candidate.seq) {
            if tag.undone == Some(true) {
                return true;
            }
            let Some(tid) = tag.topic_id.as_deref().filter(|s| !s.is_empty()) else {
                return true;
            };
            return !filter_id_set.contains(tid);
        }
        if let LedgerPayload::Message {
            topic_id: Some(tid),
            ..
        } = &candidate.payload
            && !tid.is_empty()
        {
            return !filter_id_set.contains(tid.as_str());
        }
        if let Some(thread_id) = candidate.thread_id()
            && thread_to_topic.contains_key(thread_id)
            && !filter_thread_set.contains(thread_id)
        {
            return true;
        }
        false
    };

    // Exclude internal reviewer threads (`role === "reviewer"`) from Main Chat while keeping
    // them fully inspectable in Ledger. Identify deterministically from live `threads` and
    // `thread_fork` ledger entries so fork/land/discard rows never leak into Chat.
    let reviewer_ids = crate::types::collect_reviewer_thread_ids(input.threads, ordered);

    // Build Monologue thread ID set so consecutive wakes, jobs, and /monologue/* wiki commits
    // collapse into one quiet single-line row in Main Chat (while surfaced outputs stay visible).
    let monologue_ids = crate::types::collect_monologue_thread_ids(input.threads, ordered);
    let mut fork_origin_by_thread: HashMap<&str, &str> = HashMap::new();
    for entry in ordered {
        if let LedgerPayload::ThreadFork {
            origin, thread_id, ..
        } = &entry.payload
        {
            let e_origin = origin.as_deref().map(str::trim).unwrap_or("");
            if reviewer_ids.contains(thread_id.as_str()) {
                continue;
            }
            if !e_origin.is_empty() {
                fork_origin_by_thread
                    .entry(thread_id.as_str())
                    .or_insert(e_origin);
            }
        }
    }
    let mut wake_ids: HashSet<&str> = HashSet::new();
    for thr in input.threads.values() {
        if reviewer_ids.contains(thr.id.as_str()) {
            continue;
        }
        let t_origin = thr.origin.as_deref().map(str::trim).unwrap_or("");
        let effective_origin = if !t_origin.is_empty() {
            t_origin
        } else {
            fork_origin_by_thread
                .get(thr.id.as_str())
                .copied()
                .unwrap_or("")
        };
        if effective_origin == "monologue"
            || (effective_origin.is_empty()
                && crate::types::is_monologue_title_fallback(Some(thr.title.as_str())))
        {
            wake_ids.insert(thr.id.as_str());
        }
    }
    for entry in ordered {
        if let LedgerPayload::ThreadFork {
            origin,
            thread_id,
            title,
            ..
        } = &entry.payload
        {
            let e_origin = origin.as_deref().map(str::trim).unwrap_or("");
            if reviewer_ids.contains(thread_id.as_str()) {
                continue;
            }
            let t_origin = input
                .threads
                .get(thread_id.as_str())
                .and_then(|t| t.origin.as_deref())
                .map(str::trim)
                .unwrap_or("");
            let resolved_origin = if !e_origin.is_empty() {
                e_origin
            } else {
                t_origin
            };
            if resolved_origin == "monologue"
                || (resolved_origin.is_empty()
                    && crate::types::is_monologue_title_fallback(Some(title.as_str())))
            {
                wake_ids.insert(thread_id.as_str());
            }
        }
    }
    let is_monologue_entry = |entry: &LedgerEntry| -> bool {
        match &entry.payload {
            LedgerPayload::ThreadFork {
                origin,
                thread_id,
                title,
                ..
            } => {
                monologue_ids.contains(thread_id.as_str())
                    || crate::types::is_monologue_fork(
                        origin.as_deref(),
                        title,
                        input.threads.get(thread_id.as_str()),
                    )
            }
            LedgerPayload::ThreadLand { thread_id, .. }
            | LedgerPayload::ThreadDiscard { thread_id, .. } => {
                monologue_ids.contains(thread_id.as_str())
            }
            LedgerPayload::WikiCommit { .. } => {
                crate::types::is_monologue_wiki_commit(entry, &monologue_ids, true)
            }
            _ => false,
        }
    };

    // Build filtered entry list preserving untagged replies_to pairs without cross-project leaks.
    let selected_indices: Vec<usize> = if !has_filter {
        (0..ordered.len()).collect()
    } else {
        let mut keep = vec![false; ordered.len()];
        let mut id_to_idx: HashMap<&str, usize> = HashMap::with_capacity(ordered.len());
        let mut replies_by_target: HashMap<&str, Vec<usize>> = HashMap::new();
        for (idx, entry) in ordered.iter().enumerate() {
            if crate::types::is_reviewer_entry(entry, &reviewer_ids)
                || is_monologue_entry(entry)
                || is_silent_assistant_entry(entry)
            {
                continue;
            }
            id_to_idx.insert(entry.id.as_str(), idx);
            if in_filter(entry) {
                keep[idx] = true;
            }
            if matches!(entry.payload, LedgerPayload::Message { .. })
                && let Some(r) = entry.refs.iter().find(|r| r.relation == "replies_to")
            {
                replies_by_target
                    .entry(r.target.as_str())
                    .or_default()
                    .push(idx);
            }
        }
        for idx in 0..ordered.len() {
            if !keep[idx] {
                continue;
            }
            let entry = &ordered[idx];
            if let LedgerPayload::Message { role, .. } = &entry.payload {
                if role == "assistant" {
                    if let Some(r) = entry.refs.iter().find(|r| r.relation == "replies_to")
                        && let Some(&target_idx) = id_to_idx.get(r.target.as_str())
                        && matches!(
                            &ordered[target_idx].payload,
                            LedgerPayload::Message { role, .. } if role == "human"
                        )
                        && !cannot_pull_across_topic(&ordered[target_idx])
                    {
                        keep[target_idx] = true;
                    }
                } else if let Some(replies) = replies_by_target.get(entry.id.as_str()) {
                    for &ridx in replies {
                        if matches!(
                            &ordered[ridx].payload,
                            LedgerPayload::Message { role, .. } if role == "assistant"
                        ) && !cannot_pull_across_topic(&ordered[ridx])
                        {
                            keep[ridx] = true;
                        }
                    }
                }
            }
        }
        keep.into_iter()
            .enumerate()
            .filter_map(|(idx, k)| k.then_some(idx))
            .collect()
    };

    // Track latest approval status so resolved pairs don't display stale pending buttons.
    let mut approval_latest_status: HashMap<&str, (&str, Option<&str>)> = HashMap::new();
    for entry in ordered {
        if let LedgerPayload::Approval {
            approval_id,
            status,
            decision,
            ..
        } = &entry.payload
        {
            approval_latest_status
                .insert(approval_id.as_str(), (status.as_str(), decision.as_deref()));
        }
    }

    // Index worker fork rows so later land/discard merges directly into them
    // (standalone, currently buffered in `activity_buf`, or already flushed in an `ActivityGroup`).
    #[derive(Clone, Copy)]
    enum WorkerLoc {
        Standalone(usize),
        Buffered(usize),
        Grouped(usize, usize),
    }
    let mut items: Vec<TimelineItem> = Vec::with_capacity(selected_indices.len() + 16);
    let mut activity_buf: Vec<ActivityGroupEntry> = Vec::new();
    let mut activity_start_seq: u64 = 0;
    let mut worker_loc_by_thread: HashMap<String, WorkerLoc> = HashMap::new();
    let mut last_day = String::new();
    let mut last_ms: Option<i64> = None;
    let mut unread_inserted = false;
    let mut forked_mono_ids: HashSet<String> = HashSet::new();
    let mut mono_start_seq: u64 = 0;
    let mut mono_start_at = String::new();
    let mut mono_end_at = String::new();
    let mut mono_start_label = String::new();
    let mut mono_end_label = String::new();
    let mut mono_wakes: usize = 0;
    let mut mono_updates: usize = 0;
    let mut mono_running_jobs: usize = 0;
    let mut mono_active = false;
    let mut mono_count: usize = 0;

    let flush_mono = |activity_buf: &mut Vec<ActivityGroupEntry>,
                      activity_start_seq: &mut u64,
                      start_seq: &mut u64,
                      start_at: &mut String,
                      end_at: &mut String,
                      start_label: &mut String,
                      end_label: &mut String,
                      wakes: &mut usize,
                      updates: &mut usize,
                      running_jobs: &mut usize,
                      active: &mut bool,
                      count: &mut usize| {
        if *count == 0 {
            return;
        }
        if activity_buf.is_empty() {
            *activity_start_seq = *start_seq;
        }
        let range = if !start_label.is_empty() && !end_label.is_empty() && start_label != end_label
        {
            format!("{start_label}–{end_label}")
        } else if !end_label.is_empty() {
            end_label.clone()
        } else {
            start_label.clone()
        };
        let detail = if *active {
            if *running_jobs > 0 {
                format!(
                    " · Running {} {}",
                    *running_jobs,
                    if *running_jobs == 1 { "job" } else { "jobs" }
                )
            } else {
                " · Running".to_string()
            }
        } else {
            let mut parts: Vec<String> = Vec::new();
            if *wakes > 1 || (*wakes == 1 && *updates > 0) {
                parts.push(format!(
                    "{} {}",
                    *wakes,
                    if *wakes == 1 { "run" } else { "runs" }
                ));
            }
            if *updates > 0 {
                parts.push(format!(
                    "{} {}",
                    *updates,
                    if *updates == 1 { "update" } else { "updates" }
                ));
            }
            if parts.is_empty() {
                String::new()
            } else {
                format!(" · {}", parts.join(" · "))
            }
        };
        activity_buf.push(ActivityGroupEntry {
            key: format!("mono:{start_seq}"),
            kind: TimelineItemKind::ActivityGroup,
            title: "Monologue".to_string(),
            text: detail,
            thread_id: None,
            wiki_paths: Vec::new(),
            at: if end_at.is_empty() {
                start_at.clone()
            } else {
                end_at.clone()
            },
            time_label: range,
            outcome: (*active).then(|| "active".to_string()),
            outcome_summary: None,
            is_monologue: true,
            is_active: *active,
            monologue_runs: *wakes,
            monologue_updates: *updates,
            monologue_running_jobs: *running_jobs,
        });
        *start_seq = 0;
        start_at.clear();
        end_at.clear();
        start_label.clear();
        end_label.clear();
        *wakes = 0;
        *updates = 0;
        *running_jobs = 0;
        *active = false;
        *count = 0;
    };

    let flush_activity = |items: &mut Vec<TimelineItem>,
                          activity_buf: &mut Vec<ActivityGroupEntry>,
                          activity_start_seq: &mut u64,
                          worker_loc_by_thread: &mut HashMap<String, WorkerLoc>,
                          mono_start_seq: &mut u64,
                          mono_start_at: &mut String,
                          mono_end_at: &mut String,
                          mono_start_label: &mut String,
                          mono_end_label: &mut String,
                          mono_wakes: &mut usize,
                          mono_updates: &mut usize,
                          mono_running_jobs: &mut usize,
                          mono_active: &mut bool,
                          mono_count: &mut usize| {
        flush_mono(
            activity_buf,
            activity_start_seq,
            mono_start_seq,
            mono_start_at,
            mono_end_at,
            mono_start_label,
            mono_end_label,
            mono_wakes,
            mono_updates,
            mono_running_jobs,
            mono_active,
            mono_count,
        );
        if activity_buf.is_empty() {
            return;
        }
        let has_mono = activity_buf.iter().any(|e| e.is_monologue);
        if activity_buf.len() == 1 && !has_mono {
            let e = activity_buf.remove(0);
            let mut item =
                TimelineItem::base(e.key, e.kind, Some(*activity_start_seq), e.at, e.time_label);
            item.title = e.title;
            item.text = e.text;
            item.thread_id = e.thread_id.clone();
            item.wiki_paths = e.wiki_paths;
            item.outcome = e.outcome;
            item.outcome_summary = e.outcome_summary;
            let idx = items.len();
            if let Some(tid) = e.thread_id {
                worker_loc_by_thread.insert(tid, WorkerLoc::Standalone(idx));
            }
            items.push(item);
            *activity_start_seq = 0;
            return;
        }

        let first = &activity_buf[0];
        let Some(last) = activity_buf.last() else {
            return;
        };
        let has_mono = activity_buf.iter().any(|e| e.is_monologue);
        let has_non_mono = activity_buf.iter().any(|e| !e.is_monologue);
        let _ = has_mono;
        let key = if has_non_mono {
            format!("act:{activity_start_seq}")
        } else {
            first.key.clone()
        };
        let mut item = TimelineItem::base(
            key,
            TimelineItemKind::ActivityGroup,
            Some(*activity_start_seq),
            last.at.clone(),
            last.time_label.clone(),
        );
        let group_idx = items.len();
        for (eidx, e) in activity_buf.iter().enumerate() {
            if e.kind == TimelineItemKind::Worker
                && let Some(tid) = e.thread_id.as_deref()
            {
                worker_loc_by_thread.insert(tid.to_string(), WorkerLoc::Grouped(group_idx, eidx));
            }
        }
        item.activity_entries = std::mem::take(activity_buf);
        recompute_activity_group_summary(&mut item, input.threads);
        items.push(item);
        *activity_start_seq = 0;
    };

    for (pos, &idx) in selected_indices.iter().enumerate() {
        let entry = &ordered[idx];
        let day = clock.day_label(&entry.created_at, now_ms);
        let time_label = clock.clock_time(&entry.created_at);
        let entry_ms = parse_iso_ms(&entry.created_at);

        if crate::types::is_reviewer_entry(entry, &reviewer_ids) || is_silent_assistant_entry(entry)
        {
            continue;
        }

        if is_monologue_entry(entry) {
            if !day.is_empty() && day != last_day {
                flush_activity(
                    &mut items,
                    &mut activity_buf,
                    &mut activity_start_seq,
                    &mut worker_loc_by_thread,
                    &mut mono_start_seq,
                    &mut mono_start_at,
                    &mut mono_end_at,
                    &mut mono_start_label,
                    &mut mono_end_label,
                    &mut mono_wakes,
                    &mut mono_updates,
                    &mut mono_running_jobs,
                    &mut mono_active,
                    &mut mono_count,
                );
                let mut item = TimelineItem::base(
                    format!("day:{}:{day}", entry.seq),
                    TimelineItemKind::Day,
                    Some(entry.seq),
                    entry.created_at.clone(),
                    String::new(),
                );
                item.title = day.clone();
                items.push(item);
                last_day = day;
            }
            let record_span = |s_seq: &mut u64,
                               s_at: &mut String,
                               e_at: &mut String,
                               s_lbl: &mut String,
                               e_lbl: &mut String,
                               cnt: &mut usize| {
                if *cnt == 0 {
                    *s_seq = entry.seq;
                    *s_at = entry.created_at.clone();
                    *s_lbl = time_label.clone();
                }
                *e_at = entry.created_at.clone();
                *e_lbl = time_label.clone();
                *cnt += 1;
            };
            match &entry.payload {
                LedgerPayload::ThreadFork { thread_id, .. } => {
                    forked_mono_ids.insert(thread_id.clone());
                    record_span(
                        &mut mono_start_seq,
                        &mut mono_start_at,
                        &mut mono_end_at,
                        &mut mono_start_label,
                        &mut mono_end_label,
                        &mut mono_count,
                    );
                    let is_wake = wake_ids.contains(thread_id.as_str());
                    if is_wake {
                        mono_wakes += 1;
                    } else {
                        mono_updates += 1;
                    }
                    if let Some(thr) = input.threads.get(thread_id)
                        && thr.sealed_at.is_none()
                    {
                        let is_running = matches!(
                            thr.status,
                            crate::types::ThreadStatus::Active
                                | crate::types::ThreadStatus::WaitingChildren
                        );
                        if thr.status.is_active() {
                            mono_active = true;
                        }
                        if !is_wake && is_running {
                            mono_running_jobs += 1;
                        }
                    }
                }
                LedgerPayload::ThreadLand { thread_id, .. }
                | LedgerPayload::ThreadDiscard { thread_id, .. } => {
                    if forked_mono_ids.contains(thread_id.as_str()) {
                        if mono_count > 0 {
                            mono_end_at = entry.created_at.clone();
                            mono_end_label = time_label.clone();
                        }
                    } else {
                        record_span(
                            &mut mono_start_seq,
                            &mut mono_start_at,
                            &mut mono_end_at,
                            &mut mono_start_label,
                            &mut mono_end_label,
                            &mut mono_count,
                        );
                        if wake_ids.contains(thread_id.as_str()) {
                            mono_wakes += 1;
                        } else {
                            mono_updates += 1;
                        }
                    }
                }
                LedgerPayload::WikiCommit { .. } => {
                    record_span(
                        &mut mono_start_seq,
                        &mut mono_start_at,
                        &mut mono_end_at,
                        &mut mono_start_label,
                        &mut mono_end_label,
                        &mut mono_count,
                    );
                    mono_updates += 1;
                }
                _ => {}
            }
            continue;
        }

        let is_operational = match &entry.payload {
            LedgerPayload::WikiCommit { .. }
            | LedgerPayload::ThreadLand { .. }
            | LedgerPayload::ThreadDiscard { .. } => true,
            LedgerPayload::ThreadFork { thread_id, .. } => !input
                .threads
                .get(thread_id)
                .and_then(|t| t.interactive)
                .unwrap_or(false),
            _ => false,
        };
        let day_changing = !day.is_empty() && day != last_day;
        let unread_pending =
            !unread_inserted && input.last_seen_seq.is_some_and(|seen| entry.seq > seen);

        if day_changing || unread_pending || !is_operational {
            flush_activity(
                &mut items,
                &mut activity_buf,
                &mut activity_start_seq,
                &mut worker_loc_by_thread,
                &mut mono_start_seq,
                &mut mono_start_at,
                &mut mono_end_at,
                &mut mono_start_label,
                &mut mono_end_label,
                &mut mono_wakes,
                &mut mono_updates,
                &mut mono_running_jobs,
                &mut mono_active,
                &mut mono_count,
            );
        } else {
            flush_mono(
                &mut activity_buf,
                &mut activity_start_seq,
                &mut mono_start_seq,
                &mut mono_start_at,
                &mut mono_end_at,
                &mut mono_start_label,
                &mut mono_end_label,
                &mut mono_wakes,
                &mut mono_updates,
                &mut mono_running_jobs,
                &mut mono_active,
                &mut mono_count,
            );
        }

        if !day.is_empty() && day != last_day {
            let mut item = TimelineItem::base(
                format!("day:{}:{day}", entry.seq),
                TimelineItemKind::Day,
                Some(entry.seq),
                entry.created_at.clone(),
                String::new(),
            );
            item.title = day.clone();
            items.push(item);
            last_day = day;
        }

        if !unread_inserted
            && let Some(seen) = input.last_seen_seq
            && entry.seq > seen
        {
            let count = selected_indices[pos..]
                .iter()
                .filter(|&&i| {
                    ordered[i].seq > seen
                        && !ordered[i].is_quiet_message()
                        && !crate::types::is_reviewer_entry(&ordered[i], &reviewer_ids)
                        && !is_monologue_entry(&ordered[i])
                        && !is_silent_assistant_entry(&ordered[i])
                })
                .count();
            if count > 0 {
                let mut item = TimelineItem::base(
                    format!("unread:{seen}"),
                    TimelineItemKind::Unread,
                    Some(seen),
                    entry.created_at.clone(),
                    String::new(),
                );
                item.title = "New since you left".to_string();
                item.unread_count = count;
                items.push(item);
            }
            unread_inserted = true;
        }

        let topic = resolve_topic(entry);
        let topic_id = topic.map(|t| t.id.clone());
        let topic_title = topic.map(|t| t.title.clone());
        let _gap = last_ms
            .zip(entry_ms)
            .is_some_and(|(prev, cur)| cur.saturating_sub(prev) >= IDLE_GAP_MS);
        last_ms = entry_ms;

        match &entry.payload {
            LedgerPayload::Message {
                role,
                text,
                provider,
                model,
                tool_calls,
                visibility,
                quiet,
                ..
            } => {
                let is_quiet = visibility.as_deref() == Some("quiet") || *quiet == Some(true);
                let kind = if is_quiet {
                    TimelineItemKind::QuietUpdate
                } else if role == "human" {
                    TimelineItemKind::User
                } else {
                    TimelineItemKind::Assistant
                };
                let mut item = TimelineItem::base(
                    format!("entry:{}", entry.seq),
                    kind,
                    Some(entry.seq),
                    entry.created_at.clone(),
                    time_label,
                );
                item.text = if kind == TimelineItemKind::Assistant && role == "assistant" {
                    clean_assistant_display_text(text)
                } else {
                    text.clone()
                };
                item.actor = Some(entry.actor.clone());
                item.topic_id = topic_id;
                item.topic_title = topic_title;
                item.provider = provider.clone();
                item.model = model.clone();
                item.role = Some(role.clone());
                item.tool_calls = tool_calls.clone();
                if is_quiet {
                    let first_line = text
                        .lines()
                        .find(|l| !l.trim().is_empty())
                        .unwrap_or("Quiet update");
                    if let Some((head, _)) = first_line.split_once(" — ") {
                        item.title = head.trim().to_string();
                    } else {
                        item.title = first_line.trim().chars().take(64).collect();
                    }
                }
                items.push(item);
            }
            LedgerPayload::ThreadFork {
                thread_id,
                title,
                goal,
                role,
                provider,
                model,
                ..
            } => {
                let is_branch = input
                    .threads
                    .get(thread_id)
                    .and_then(|t| t.interactive)
                    .unwrap_or(false);
                if is_branch {
                    let mut item = TimelineItem::base(
                        format!("fork:{thread_id}"),
                        TimelineItemKind::Branch,
                        Some(entry.seq),
                        entry.created_at.clone(),
                        time_label,
                    );
                    item.thread_id = Some(thread_id.clone());
                    item.title = title.clone();
                    item.text = goal.clone();
                    item.role = Some(role.clone());
                    item.provider = Some(provider.clone());
                    item.model = model.clone();
                    item.topic_id = topic_id;
                    item.topic_title = topic_title;
                    let idx = items.len();
                    worker_loc_by_thread.insert(thread_id.clone(), WorkerLoc::Standalone(idx));
                    items.push(item);
                } else {
                    if activity_buf.is_empty() {
                        activity_start_seq = entry.seq;
                    }
                    let is_active = input.threads.get(thread_id).is_some_and(|t| {
                        t.sealed_at.is_none()
                            && matches!(
                                t.status,
                                crate::types::ThreadStatus::Active
                                    | crate::types::ThreadStatus::WaitingChildren
                            )
                    });
                    let buf_idx = activity_buf.len();
                    worker_loc_by_thread.insert(thread_id.clone(), WorkerLoc::Buffered(buf_idx));
                    activity_buf.push(ActivityGroupEntry {
                        key: format!("fork:{thread_id}"),
                        kind: TimelineItemKind::Worker,
                        title: title.clone(),
                        text: goal.clone(),
                        thread_id: Some(thread_id.clone()),
                        wiki_paths: Vec::new(),
                        at: entry.created_at.clone(),
                        time_label,
                        outcome: None,
                        outcome_summary: None,
                        is_monologue: false,
                        is_active,
                        monologue_runs: 0,
                        monologue_updates: 0,
                        monologue_running_jobs: 0,
                    });
                }
            }
            LedgerPayload::ThreadLand {
                thread_id, summary, ..
            } => {
                if let Some(&loc) = worker_loc_by_thread.get(thread_id) {
                    match loc {
                        WorkerLoc::Buffered(widx) => {
                            if let Some(e) = activity_buf.get_mut(widx) {
                                e.outcome = Some("landed".to_string());
                                e.outcome_summary = Some(summary.clone());
                                e.is_active = false;
                                e.at = entry.created_at.clone();
                                e.time_label = time_label;
                            }
                        }
                        WorkerLoc::Grouped(gidx, eidx) => {
                            if let Some(group) = items.get_mut(gidx) {
                                if let Some(e) = group.activity_entries.get_mut(eidx) {
                                    e.outcome = Some("landed".to_string());
                                    e.outcome_summary = Some(summary.clone());
                                    e.is_active = false;
                                    e.at = entry.created_at.clone();
                                    e.time_label = time_label;
                                }
                                recompute_activity_group_summary(group, input.threads);
                            }
                        }
                        WorkerLoc::Standalone(widx) => {
                            if let Some(it) = items.get_mut(widx) {
                                it.outcome = Some("landed".to_string());
                                it.outcome_summary = Some(summary.clone());
                            }
                        }
                    }
                } else {
                    if activity_buf.is_empty() {
                        activity_start_seq = entry.seq;
                    }
                    activity_buf.push(ActivityGroupEntry {
                        key: format!("land:{}:{}", thread_id, entry.seq),
                        kind: TimelineItemKind::Land,
                        title: input
                            .threads
                            .get(thread_id)
                            .map(|t| t.title.clone())
                            .unwrap_or_else(|| "Worker landed".to_string()),
                        text: crate::format::sanitize_ledger_text(summary),
                        thread_id: Some(thread_id.clone()),
                        wiki_paths: Vec::new(),
                        at: entry.created_at.clone(),
                        time_label,
                        outcome: Some("landed".to_string()),
                        outcome_summary: Some(summary.clone()),
                        is_monologue: false,
                        is_active: false,
                        monologue_runs: 0,
                        monologue_updates: 0,
                        monologue_running_jobs: 0,
                    });
                }
            }
            LedgerPayload::ThreadDiscard {
                thread_id, reason, ..
            } => {
                if let Some(&loc) = worker_loc_by_thread.get(thread_id) {
                    match loc {
                        WorkerLoc::Buffered(widx) => {
                            if let Some(e) = activity_buf.get_mut(widx) {
                                e.outcome = Some("discarded".to_string());
                                e.outcome_summary = Some(reason.clone());
                                e.is_active = false;
                                e.at = entry.created_at.clone();
                                e.time_label = time_label;
                            }
                        }
                        WorkerLoc::Grouped(gidx, eidx) => {
                            if let Some(group) = items.get_mut(gidx) {
                                if let Some(e) = group.activity_entries.get_mut(eidx) {
                                    e.outcome = Some("discarded".to_string());
                                    e.outcome_summary = Some(reason.clone());
                                    e.is_active = false;
                                    e.at = entry.created_at.clone();
                                    e.time_label = time_label;
                                }
                                recompute_activity_group_summary(group, input.threads);
                            }
                        }
                        WorkerLoc::Standalone(widx) => {
                            if let Some(it) = items.get_mut(widx) {
                                it.outcome = Some("discarded".to_string());
                                it.outcome_summary = Some(reason.clone());
                            }
                        }
                    }
                } else {
                    if activity_buf.is_empty() {
                        activity_start_seq = entry.seq;
                    }
                    activity_buf.push(ActivityGroupEntry {
                        key: format!("discard:{}:{}", thread_id, entry.seq),
                        kind: TimelineItemKind::Discard,
                        title: input
                            .threads
                            .get(thread_id)
                            .map(|t| t.title.clone())
                            .unwrap_or_else(|| "Worker discarded".to_string()),
                        text: crate::format::sanitize_ledger_text(reason),
                        thread_id: Some(thread_id.clone()),
                        wiki_paths: Vec::new(),
                        at: entry.created_at.clone(),
                        time_label,
                        outcome: Some("discarded".to_string()),
                        outcome_summary: Some(reason.clone()),
                        is_monologue: false,
                        is_active: false,
                        monologue_runs: 0,
                        monologue_updates: 0,
                        monologue_running_jobs: 0,
                    });
                }
            }
            LedgerPayload::Approval {
                approval_id,
                thread_id,
                status,
                decision,
                summary,
                ..
            } => {
                // Skip superseded `requested` rows when a resolved row already exists later.
                let latest = approval_latest_status
                    .get(approval_id.as_str())
                    .copied()
                    .unwrap_or((status.as_str(), decision.as_deref()));
                if status == "requested" && latest.0 != "requested" {
                    continue;
                }
                let mut item = TimelineItem::base(
                    format!("appr:{}:{}", approval_id, entry.seq),
                    TimelineItemKind::Approval,
                    Some(entry.seq),
                    entry.created_at.clone(),
                    time_label,
                );
                item.approval_id = Some(approval_id.clone());
                item.thread_id = Some(thread_id.clone());
                item.approval_status = Some(latest.0.to_string());
                item.approval_decision = latest.1.map(ToOwned::to_owned);
                item.title = summary.clone();
                item.text = summary.clone();
                item.topic_id = topic_id;
                item.topic_title = topic_title;
                items.push(item);
            }
            LedgerPayload::WikiCommit {
                paths, proposal_id, ..
            } => {
                if activity_buf.is_empty() {
                    activity_start_seq = entry.seq;
                }
                activity_buf.push(ActivityGroupEntry {
                    key: format!("wiki:{}", entry.seq),
                    kind: TimelineItemKind::Wiki,
                    title: "Wiki updated".to_string(),
                    text: paths
                        .iter()
                        .map(|p| crate::format::human_wiki_label(p))
                        .collect::<Vec<_>>()
                        .join(", "),
                    thread_id: proposal_id.clone(),
                    wiki_paths: paths.clone(),
                    at: entry.created_at.clone(),
                    time_label,
                    outcome: None,
                    outcome_summary: None,
                    is_monologue: false,
                    is_active: false,
                    monologue_runs: 0,
                    monologue_updates: 0,
                    monologue_running_jobs: 0,
                });
            }
            LedgerPayload::SegmentSealed {
                provider,
                model,
                reason,
                ..
            } => {
                let mut item = TimelineItem::base(
                    format!("seg:{}", entry.seq),
                    TimelineItemKind::Session,
                    Some(entry.seq),
                    entry.created_at.clone(),
                    time_label,
                );
                item.provider = Some(provider.clone());
                item.model = model.clone();
                item.text = reason.clone();
                items.push(item);
            }
            LedgerPayload::ThreadAttach { title, summary, .. } => {
                let mut item = TimelineItem::base(
                    format!("attach:{}", entry.seq),
                    TimelineItemKind::Branch,
                    Some(entry.seq),
                    entry.created_at.clone(),
                    time_label,
                );
                item.title = title.clone();
                item.text = summary.clone();
                items.push(item);
            }
            LedgerPayload::Unknown => {}
        }
    }

    flush_activity(
        &mut items,
        &mut activity_buf,
        &mut activity_start_seq,
        &mut worker_loc_by_thread,
        &mut mono_start_seq,
        &mut mono_start_at,
        &mut mono_end_at,
        &mut mono_start_label,
        &mut mono_end_label,
        &mut mono_wakes,
        &mut mono_updates,
        &mut mono_running_jobs,
        &mut mono_active,
        &mut mono_count,
    );

    items
}
