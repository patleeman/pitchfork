//! Formatting helpers with bounded minute-bucketed clock and day caches
//! so deriving 5,000+ timeline rows never churns timestamp formatting.

use std::collections::HashMap;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const CLOCK_CACHE_MAX: usize = 16_384;
const DAY_CACHE_MAX: usize = 4_096;

#[derive(Debug, Default)]
pub struct ClockCache {
    clock: HashMap<String, String>,
    day: HashMap<(i32, u32, u8, i64), String>,
}

impl ClockCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// Formats an ISO-8601 timestamp into a compact 12h clock string (e.g. "2:14 PM")
    /// cached by minute bucket (`YYYY-MM-DDTHH:MM` + timezone suffix).
    pub fn clock_time(&mut self, iso: &str) -> String {
        let key = minute_bucket_key(iso);
        if let Some(cached) = self.clock.get(key) {
            return cached.clone();
        }
        let formatted = OffsetDateTime::parse(iso, &Rfc3339)
            .map(format_clock_hm)
            .unwrap_or_default();
        if self.clock.len() >= CLOCK_CACHE_MAX {
            self.clock.clear();
        }
        self.clock.insert(key.to_string(), formatted.clone());
        formatted
    }

    /// Formats an ISO-8601 timestamp into a day header ("Today", "Yesterday", or "Wed, Dec 30")
    /// cached by `(ref_year, ref_ordinal, hour_bucket)`.
    pub fn day_label(&mut self, iso: &str, now_ms: i64) -> String {
        let Some(ms) = parse_iso_ms(iso) else {
            return String::new();
        };
        let now_dt = OffsetDateTime::from_unix_timestamp_nanos((now_ms as i128) * 1_000_000)
            .unwrap_or(OffsetDateTime::UNIX_EPOCH);
        let hour_bucket = ms.div_euclid(3_600_000);
        let cache_key = (
            now_dt.year(),
            now_dt.ordinal() as u32,
            now_dt.offset().whole_hours().unsigned_abs(),
            hour_bucket,
        );
        if let Some(cached) = self.day.get(&cache_key) {
            return cached.clone();
        }
        let dt = OffsetDateTime::from_unix_timestamp_nanos((ms as i128) * 1_000_000)
            .unwrap_or(OffsetDateTime::UNIX_EPOCH);
        let day_diff = (now_dt.date().to_julian_day()) - (dt.date().to_julian_day());
        let label = match day_diff {
            0 => "Today".to_string(),
            1 => "Yesterday".to_string(),
            _ => format!(
                "{}, {} {}",
                short_weekday(dt.weekday()),
                short_month(dt.month()),
                dt.day()
            ),
        };
        if self.day.len() >= DAY_CACHE_MAX {
            self.day.clear();
        }
        self.day.insert(cache_key, label.clone());
        label
    }
}

/// Fast zero-parse minute-bucket key preserving timezone suffix (`Z` or `±HH:MM`).
pub fn minute_bucket_key(iso: &str) -> &str {
    let bytes = iso.as_bytes();
    if bytes.len() >= 19
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[10] == b'T'
        && bytes[13] == b':'
    {
        iso.get(..16).unwrap_or(iso)
    } else {
        iso
    }
}

pub fn parse_iso_ms(iso: &str) -> Option<i64> {
    let trimmed = iso.trim();
    if trimmed.is_empty() {
        return None;
    }
    let dt = OffsetDateTime::parse(trimmed, &Rfc3339).ok()?;
    Some((dt.unix_timestamp_nanos() / 1_000_000) as i64)
}

fn format_clock_hm(dt: OffsetDateTime) -> String {
    let h24 = dt.hour();
    let m = dt.minute();
    let (h12, suffix) = match h24 {
        0 => (12, "AM"),
        1..=11 => (h24, "AM"),
        12 => (12, "PM"),
        _ => (h24 - 12, "PM"),
    };
    format!("{h12}:{m:02} {suffix}")
}

fn short_weekday(w: time::Weekday) -> &'static str {
    match w {
        time::Weekday::Monday => "Mon",
        time::Weekday::Tuesday => "Tue",
        time::Weekday::Wednesday => "Wed",
        time::Weekday::Thursday => "Thu",
        time::Weekday::Friday => "Fri",
        time::Weekday::Saturday => "Sat",
        time::Weekday::Sunday => "Sun",
    }
}

fn short_month(m: time::Month) -> &'static str {
    match m {
        time::Month::January => "Jan",
        time::Month::February => "Feb",
        time::Month::March => "Mar",
        time::Month::April => "Apr",
        time::Month::May => "May",
        time::Month::June => "Jun",
        time::Month::July => "Jul",
        time::Month::August => "Aug",
        time::Month::September => "Sep",
        time::Month::October => "Oct",
        time::Month::November => "Nov",
        time::Month::December => "Dec",
    }
}

pub fn relative_time(iso: &str, now_ms: i64) -> String {
    let Some(t) = parse_iso_ms(iso) else {
        return String::new();
    };
    let s = ((now_ms - t) / 1000).max(0);
    if s < 45 {
        return "now".to_string();
    }
    let m = (s + 30) / 60;
    if m < 60 {
        return format!("{m}m");
    }
    let h = (m + 30) / 60;
    if h < 24 {
        return format!("{h}h");
    }
    format!("{}d", (h + 12) / 24)
}

pub fn compact_tokens(n: u64) -> String {
    if n >= 1_000_000 {
        let millions = n as f64 / 1_000_000.0;
        if n >= 10_000_000 {
            format!("{millions:.0}M")
        } else {
            let s = format!("{millions:.1}");
            format!("{}M", s.strip_suffix(".0").unwrap_or(&s))
        }
    } else if n >= 1_000 {
        format!("{}k", (n + 500) / 1_000)
    } else {
        n.to_string()
    }
}

pub fn short_sha(sha: &str) -> &str {
    sha.get(..7).unwrap_or(sha)
}

pub fn plain_truncate(text: &str, max_chars: usize) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max_chars {
        return collapsed;
    }
    let mut out = String::with_capacity(max_chars + 1);
    for ch in collapsed.chars().take(max_chars.saturating_sub(1)) {
        out.push(ch);
    }
    out.push('…');
    out
}

pub fn now_unix_ms() -> i64 {
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

/// Returns the current UTC timestamp formatted as RFC 3339 (e.g. `2027-01-01T12:34:56Z`).
pub fn now_iso_utc() -> String {
    OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string())
}

pub fn human_wiki_label(wiki_path: &str) -> String {
    let clean = wiki_path.trim_start_matches('/');
    let clean = clean
        .strip_suffix(".md")
        .or_else(|| clean.strip_suffix(".MD"))
        .unwrap_or(clean);
    if clean.is_empty() || clean == "root" {
        return "Operating Root".to_string();
    }
    let parts: Vec<&str> = clean.split('/').filter(|p| !p.is_empty()).collect();
    let last = parts.last().copied().unwrap_or(clean);
    let base = if last == "index" && parts.len() > 1 {
        parts[parts.len() - 2]
    } else {
        last
    };
    base.split(['-', '_'])
        .filter(|w| !w.is_empty())
        .map(title_case_word)
        .collect::<Vec<_>>()
        .join(" ")
}

fn title_case_word(word: &str) -> String {
    let mut chars = word.chars();
    match chars.next() {
        None => String::new(),
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
    }
}

pub fn model_display_stem(model_id: &str, provider_id: Option<&str>) -> String {
    if model_id.trim().is_empty() {
        return provider_id
            .map(title_case_word)
            .unwrap_or_else(|| "Default".to_string());
    }
    let cleaned = model_id
        .split(['-', '_'])
        .filter(|part| !part.is_empty())
        .map(title_case_word)
        .collect::<Vec<_>>()
        .join(" ");
    if cleaned.is_empty() {
        model_id.to_string()
    } else {
        cleaned
    }
}

/// Converts a wiki path like `/projects/pitchfork/desktop.md` into a clean display label
/// with zero `.md` extensions.
pub fn format_wiki_display_name(wiki_path: &str, title_override: Option<&str>) -> String {
    if let Some(t) = title_override.map(str::trim).filter(|s| !s.is_empty()) {
        return t.to_string();
    }
    human_wiki_label(wiki_path)
}

/// Formats a clean breadcrumb like `Projects / Pitchfork / Desktop` with zero `.md` extensions.
pub fn format_wiki_breadcrumb(wiki_path: &str, title_override: Option<&str>) -> String {
    let clean = wiki_path
        .trim_start_matches('/')
        .strip_suffix(".md")
        .or_else(|| wiki_path.trim_start_matches('/').strip_suffix(".MD"))
        .unwrap_or_else(|| wiki_path.trim_start_matches('/'));
    if clean.is_empty() || clean == "root" {
        return format_wiki_display_name(wiki_path, title_override);
    }
    let parts: Vec<&str> = clean.split('/').filter(|p| !p.is_empty()).collect();
    if parts.len() <= 1 {
        return format_wiki_display_name(wiki_path, title_override);
    }
    let mut folders: Vec<String> = parts[..parts.len() - 1]
        .iter()
        .map(|seg| {
            seg.split(['-', '_'])
                .filter(|w| !w.is_empty())
                .map(title_case_word)
                .collect::<Vec<_>>()
                .join(" ")
        })
        .collect();
    let leaf = format_wiki_display_name(wiki_path, title_override);
    folders.push(leaf);
    folders.join(" / ")
}

/// Produces a clean plain-text excerpt for Library rows/cards, preserving intra-word
/// hyphens such as `end-to-end` and `tgk-protocol`.
pub fn strip_markdown_excerpt(raw: &str, title_to_omit: Option<&str>, max_chars: usize) -> String {
    if raw.trim().is_empty() {
        return String::new();
    }
    let no_frontmatter = strip_leading_frontmatter(raw);
    let no_comments = strip_html_comments(no_frontmatter);
    let mut lines: Vec<String> = Vec::new();
    let mut in_fence = false;

    for raw_line in no_comments.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || trimmed.is_empty() {
            continue;
        }
        // Skip horizontal rules and markdown table separators
        if is_hr_or_table_sep(trimmed) {
            continue;
        }
        let mut line = trimmed;
        // Strip leading blockquote markers
        while let Some(rest) = line.strip_prefix('>') {
            line = rest.trim_start();
        }
        // Strip heading markers
        let hash_count = line.bytes().take_while(|&b| b == b'#').count();
        if (1..=6).contains(&hash_count) && line.as_bytes().get(hash_count) == Some(&b' ') {
            line = line[hash_count + 1..].trim_start();
        }
        // Strip task checkbox bullets and ordinary list bullets (only when followed by space)
        line = strip_list_prefix(line);
        // Handle table rows
        if line.starts_with('|') || line.ends_with('|') {
            line = line.trim_matches('|').trim();
        }
        let cleaned = strip_inline_markdown_preserve_hyphens(line);
        if !cleaned.is_empty() {
            lines.push(cleaned);
        }
    }

    if let Some(title) = title_to_omit.map(str::trim).filter(|t| !t.is_empty())
        && let Some(first) = lines.first()
        && first.eq_ignore_ascii_case(title)
    {
        lines.remove(0);
    }

    let mut joined = lines.join(" ");
    // Handle flattened previews that contain ` | ` or standalone ` - ` separators
    joined = joined.replace(" | ", " · ");
    joined = joined.replace(" - ", " · ");
    joined = joined.replace(" * ", " · ");
    while joined.contains("· ·") {
        joined = joined.replace("· ·", "·");
    }
    let trimmed = joined.trim().trim_matches('·').trim();
    let final_text = if let Some(title) = title_to_omit.map(str::trim).filter(|t| !t.is_empty()) {
        let lower_t = title.to_ascii_lowercase();
        let lower_j = trimmed.to_ascii_lowercase();
        if lower_j.starts_with(&lower_t)
            && trimmed.as_bytes().get(title.len()) == Some(&b' ')
            && trimmed.len() > title.len() + 1
        {
            trimmed[title.len()..].trim()
        } else {
            trimmed
        }
    } else {
        trimmed
    };

    plain_truncate_word_boundary(final_text, max_chars)
}

fn strip_leading_frontmatter(raw: &str) -> &str {
    let trimmed = raw.trim_start_matches('\u{feff}');
    if let Some(rest) = trimmed.strip_prefix("---\n")
        && let Some(end) = rest.find("\n---")
    {
        let after = &rest[end + 4..];
        return after.trim_start_matches(['\r', '\n']);
    }
    if let Some(rest) = trimmed.strip_prefix("---\r\n")
        && let Some(end) = rest.find("\r\n---")
    {
        let after = &rest[end + 5..];
        return after.trim_start_matches(['\r', '\n']);
    }
    trimmed
}

fn strip_html_comments(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        if let Some(end) = rest[start + 4..].find("-->") {
            out.push(' ');
            rest = &rest[start + 4 + end + 3..];
        } else {
            return out;
        }
    }
    out.push_str(rest);
    out
}

fn is_hr_or_table_sep(line: &str) -> bool {
    if line.len() >= 3
        && line.bytes().all(|b| matches!(b, b'-' | b'*' | b'_' | b' '))
        && line.bytes().filter(|b| !b.is_ascii_whitespace()).count() >= 3
    {
        return true;
    }
    line.contains('-') && line.bytes().all(|b| matches!(b, b'|' | b'-' | b':' | b' '))
}

fn strip_list_prefix(mut line: &str) -> &str {
    for prefix in ["- [ ] ", "- [x] ", "- [X] ", "* [ ] ", "* [x] ", "* [X] "] {
        if let Some(rest) = line.strip_prefix(prefix) {
            return rest.trim_start();
        }
    }
    for prefix in ["- ", "* ", "+ "] {
        if let Some(rest) = line.strip_prefix(prefix) {
            return rest.trim_start();
        }
    }
    let digits = line.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits > 0
        && let Some(after) = line.as_bytes().get(digits)
        && (*after == b'.' || *after == b')')
        && line.as_bytes().get(digits + 1) == Some(&b' ')
    {
        line = line[digits + 2..].trim_start();
    }
    line
}

fn strip_inline_markdown_preserve_hyphens(input: &str) -> String {
    // Strip markdown images ![alt](url) -> alt and links [label](url) -> label
    let mut s = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '!'
            && i + 1 < chars.len()
            && chars[i + 1] == '['
            && let Some(close_bracket) = find_char(&chars, i + 2, ']')
            && close_bracket + 1 < chars.len()
            && chars[close_bracket + 1] == '('
            && let Some(close_paren) = find_char(&chars, close_bracket + 2, ')')
        {
            for &c in &chars[i + 2..close_bracket] {
                s.push(c);
            }
            i = close_paren + 1;
            continue;
        }
        if chars[i] == '['
            && let Some(close_bracket) = find_char(&chars, i + 1, ']')
            && close_bracket + 1 < chars.len()
            && chars[close_bracket + 1] == '('
            && let Some(close_paren) = find_char(&chars, close_bracket + 2, ')')
        {
            for &c in &chars[i + 1..close_bracket] {
                s.push(c);
            }
            i = close_paren + 1;
            continue;
        }
        // Strip backticks, tildes (~~), bold (** / __) without touching hyphens or single `_` inside words
        let c = chars[i];
        if c == '`' {
            i += 1;
            continue;
        }
        if (c == '*' || c == '_' || c == '~') && i + 1 < chars.len() && chars[i + 1] == c {
            i += 2;
            continue;
        }
        if c == '*' {
            i += 1;
            continue;
        }
        if c == '_' {
            let prev_alnum = i > 0 && chars[i - 1].is_alphanumeric();
            let next_alnum = i + 1 < chars.len() && chars[i + 1].is_alphanumeric();
            if !(prev_alnum && next_alnum) {
                i += 1;
                continue;
            }
        }
        s.push(c);
        i += 1;
    }
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn find_char(chars: &[char], start: usize, target: char) -> Option<usize> {
    (start..chars.len()).find(|&idx| chars[idx] == target)
}

fn plain_truncate_word_boundary(text: &str, max_chars: usize) -> String {
    let clean = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let total = clean.chars().count();
    if total <= max_chars {
        return clean;
    }
    let target = max_chars.saturating_sub(1);
    let slice: String = clean.chars().take(target).collect();
    let boundary = if let Some(idx) = slice.rfind(' ')
        && slice[..idx].chars().count() > (target * 3) / 5
    {
        slice[..idx].trim_end()
    } else {
        slice.trim_end()
    };
    format!("{boundary}…")
}

/// Deterministic plain-English sanitization for Ledger rows: strips standalone SHAs,
/// internal prefixed IDs (`thr_...`, `pc_...`, `dc_...`, `dsn_...`, `seg_...`, etc.),
/// and quoted/punctuation-wrapped filesystem or `.md` paths while preserving real
/// English words and hyphenated terms like `end-to-end` or `dark/light`.
pub fn sanitize_ledger_text(raw: &str) -> String {
    let mut out_tokens: Vec<String> = Vec::new();
    for token in raw.split_whitespace() {
        let stripped = token.trim_matches(|c: char| {
            matches!(
                c,
                '(' | ')' | '[' | ']' | '{' | '}' | ',' | ';' | ':' | '.' | '`' | '"' | '\''
            )
        });
        if stripped.is_empty() {
            continue;
        }
        if is_internal_id(stripped) || is_standalone_sha(stripped) {
            continue;
        }
        if stripped.ends_with(".md") || stripped.ends_with(".MD") {
            let label = human_wiki_label(stripped);
            if !label.is_empty() {
                out_tokens.push(label);
            }
            continue;
        }
        if is_raw_fs_path(stripped) {
            continue;
        }
        let cleaned = token.trim_matches('`');
        if !cleaned.is_empty() {
            out_tokens.push(cleaned.to_string());
        }
    }
    out_tokens.join(" ")
}

fn is_internal_id(s: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "thr_", "ent_", "pg_", "des_", "dsn_", "apr_", "top_", "q_", "cull_", "prop_", "rev_",
        "pc_", "dc_", "seg_", "cmt_", "dcmt_", "rep_", "scr_",
    ];
    PREFIXES.iter().any(|p| {
        s.strip_prefix(p).is_some_and(|rest| {
            rest.len() >= 4
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
    })
}

fn is_standalone_sha(s: &str) -> bool {
    let len = s.len();
    if !(7..=40).contains(&len) || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return false;
    }
    // Preserve common English words composed solely of [a-f] letters.
    let lower = s.to_ascii_lowercase();
    const HEX_WORDS: &[&str] = &[
        "acceded",
        "baggage",
        "beaded",
        "beefed",
        "cabbed",
        "cabbage",
        "decaffeinated",
        "deeded",
        "defaced",
        "effaced",
        "fabbed",
        "facade",
        "facaded",
        "feedback",
    ];
    if HEX_WORDS.contains(&lower.as_str()) {
        return false;
    }
    // Strip any standalone 7..=40 char lowercase hex SHA (including all-letter SHAs like deadbeef).
    s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        || (s.bytes().any(|b| b.is_ascii_digit()) && len >= 7)
}

fn is_raw_fs_path(s: &str) -> bool {
    if (s.starts_with("./") || s.starts_with("../") || s.starts_with("~/"))
        && s.matches('/').count() >= 1
    {
        return true;
    }
    // Strip absolute Unix paths including extensionless root paths like /tmp or /var/log,
    // without touching ordinary slash-pairs like dark/light or Chat/Ledger.
    s.starts_with('/')
        && s.len() >= 2
        && !s.contains("://")
        && s.bytes()
            .skip(1)
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'_' | b'-' | b'.'))
}
