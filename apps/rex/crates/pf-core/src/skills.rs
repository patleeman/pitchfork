//! Dynamic `/<skill>` slash autocomplete merging built-in client commands
//! with installed skills returned by `GET /api/v1/skills`.

use crate::extensions::ExtensionManifest;
use crate::types::InstalledSkill;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlashSuggestion {
    pub command: String,
    pub title: String,
    pub summary: String,
    pub source: String,
    pub is_builtin: bool,
    pub extension_id: Option<String>,
    pub command_name: Option<String>,
}

pub fn builtin_commands() -> Vec<SlashSuggestion> {
    vec![
        SlashSuggestion {
            command: "/new".to_string(),
            title: "New segment".to_string(),
            summary: "Reset the active Main conversation segment".to_string(),
            source: "builtin".to_string(),
            is_builtin: true,
            extension_id: None,
            command_name: None,
        },
        SlashSuggestion {
            command: "/ledger".to_string(),
            title: "Ledger view".to_string(),
            summary: "Toggle Main between Chat and Ledger views".to_string(),
            source: "builtin".to_string(),
            is_builtin: true,
            extension_id: None,
            command_name: None,
        },
        SlashSuggestion {
            command: "/inbox".to_string(),
            title: "Attention queue".to_string(),
            summary: "Open unified Attention queue (decisions and pending approvals)".to_string(),
            source: "builtin".to_string(),
            is_builtin: true,
            extension_id: None,
            command_name: None,
        },
        SlashSuggestion {
            command: "/projects".to_string(),
            title: "All Projects".to_string(),
            summary: "Clear active Project filter and show all Main activity".to_string(),
            source: "builtin".to_string(),
            is_builtin: true,
            extension_id: None,
            command_name: None,
        },
        SlashSuggestion {
            command: "/model".to_string(),
            title: "Model picker".to_string(),
            summary: "Open the collapsed model and reasoning selector".to_string(),
            source: "builtin".to_string(),
            is_builtin: true,
            extension_id: None,
            command_name: None,
        },
        SlashSuggestion {
            command: "/help".to_string(),
            title: "Keyboard help".to_string(),
            summary: "Show keyboard shortcuts and navigation hints".to_string(),
            source: "builtin".to_string(),
            is_builtin: true,
            extension_id: None,
            command_name: None,
        },
        SlashSuggestion {
            command: "/servers".to_string(),
            title: "Server switcher".to_string(),
            summary: "Switch, add, or remove saved fkd server profiles".to_string(),
            source: "builtin".to_string(),
            is_builtin: true,
            extension_id: None,
            command_name: None,
        },
    ]
}

/// Extracts an active leading `/query` token if the composer input starts with `/`
/// on its first token (no whitespace yet).
pub fn active_slash_query(draft: &str) -> Option<&str> {
    let trimmed_start = draft.trim_start_matches('\n');
    let rest = trimmed_start.strip_prefix('/')?;
    if rest.contains(char::is_whitespace) {
        return None;
    }
    Some(rest)
}

/// Builds ranked autocomplete suggestions merging built-in commands and dynamic skills.
pub fn build_slash_suggestions(query: &str, skills: &[InstalledSkill]) -> Vec<SlashSuggestion> {
    build_slash_suggestions_with_extensions(query, skills, &[])
}

/// Builds ranked autocomplete suggestions merging built-in commands, installed skills,
/// and enabled extension slash commands without duplicates.
pub fn build_slash_suggestions_with_extensions(
    query: &str,
    skills: &[InstalledSkill],
    extensions: &[ExtensionManifest],
) -> Vec<SlashSuggestion> {
    let needle = query.trim().trim_start_matches('/').to_ascii_lowercase();
    let mut all = builtin_commands();
    for ext in extensions {
        if !ext.is_enabled() || (ext.is_user() && ext.loaded != Some(true)) {
            continue;
        }
        for c in &ext.commands {
            let cmd_name = c.name.trim().trim_start_matches('/');
            if cmd_name.is_empty() {
                continue;
            }
            let command = format!("/{cmd_name}");
            if all
                .iter()
                .any(|existing| existing.command.eq_ignore_ascii_case(&command))
            {
                continue;
            }
            all.push(SlashSuggestion {
                command,
                title: ext.name.clone(),
                summary: c.description.clone(),
                source: ext.id.clone(),
                is_builtin: false,
                extension_id: Some(ext.id.clone()),
                command_name: Some(cmd_name.to_string()),
            });
        }
    }
    for skill in skills {
        let slug = skill.slug.trim().trim_start_matches('/');
        if slug.is_empty() {
            continue;
        }
        let command = format!("/{slug}");
        if all
            .iter()
            .any(|existing| existing.command.eq_ignore_ascii_case(&command))
        {
            continue;
        }
        all.push(SlashSuggestion {
            command,
            title: if skill.title.trim().is_empty() {
                slug.to_string()
            } else {
                skill.title.clone()
            },
            summary: skill.summary.clone(),
            source: skill.source.clone(),
            is_builtin: false,
            extension_id: None,
            command_name: None,
        });
    }

    if needle.is_empty() {
        return all;
    }

    let mut scored: Vec<(u8, SlashSuggestion)> = Vec::new();
    for item in all {
        let slug = item.command.trim_start_matches('/').to_ascii_lowercase();
        let title = item.title.to_ascii_lowercase();
        let summary = item.summary.to_ascii_lowercase();
        let score = if slug == needle {
            0
        } else if slug.starts_with(&needle) {
            1
        } else if slug.contains(&needle) || title.starts_with(&needle) {
            2
        } else if fuzzy_subseq(&slug, &needle) || summary.contains(&needle) {
            3
        } else {
            continue;
        };
        scored.push((score, item));
    }

    scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.command.cmp(&b.1.command)));
    scored.into_iter().map(|(_, item)| item).collect()
}

fn fuzzy_subseq(haystack: &str, needle: &str) -> bool {
    let mut chars = needle.chars();
    let Some(mut target) = chars.next() else {
        return true;
    };
    for ch in haystack.chars() {
        if ch == target {
            match chars.next() {
                Some(next) => target = next,
                None => return true,
            }
        }
    }
    false
}
