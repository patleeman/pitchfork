//! Collapsed model + reasoning effort grouping matching
//! `apps/desktop/src/components/ModelReasoningPicker.tsx`.
//!
//! Only collapses models that genuinely carry an explicit provider-baked effort suffix;
//! unrelated model IDs sharing a friendly label remain distinct rows.

use std::collections::HashMap;

use crate::format::{compact_tokens, model_display_stem};
use crate::types::{ModelInfo, ProviderStatus};

const EFFORT_ORDER: &[&str] = &["off", "none", "low", "medium", "high", "xhigh", "max"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FormattedModelName {
    pub label: String,
    pub route: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ParsedEffortVariant {
    pub base_label: String,
    pub route: Option<String>,
    pub effort: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CollapsedModelGroup {
    pub group_key: String,
    pub base_label: String,
    pub route: Option<String>,
    pub context_window: Option<u64>,
    pub reasoning_levels: Vec<String>,
    pub variants_by_level: HashMap<String, ModelInfo>,
    pub default_model: ModelInfo,
    pub has_baked_variants: bool,
}

impl CollapsedModelGroup {
    /// Resolves the concrete wire `ModelInfo` for the chosen reasoning effort level.
    pub fn model_for_level(&self, level: Option<&str>) -> &ModelInfo {
        if let Some(lvl) = level {
            let norm = lvl.trim().to_ascii_lowercase();
            if let Some(variant) = self.variants_by_level.get(&norm) {
                return variant;
            }
        }
        &self.default_model
    }
}

pub fn visible_providers_for_picker(providers: &[ProviderStatus]) -> Vec<&ProviderStatus> {
    providers
        .iter()
        .filter(|p| p.enabled != Some(false))
        .collect()
}

/// Formats provider IDs (including `claude-code` and `acp-*` presets) into clean UI labels.
pub fn format_provider_display_name(provider_id: &str) -> String {
    let raw = provider_id.trim();
    match raw.to_ascii_lowercase().as_str() {
        "" => "Unknown".to_string(),
        "claude-code" | "claude" => "Claude Code".to_string(),
        "codex" => "Codex".to_string(),
        "antigravity" => "Antigravity".to_string(),
        "opencode" => "OpenCode".to_string(),
        "pi" => "Pi".to_string(),
        "acp" => "ACP".to_string(),
        "acp-gemini" => "Gemini CLI (ACP)".to_string(),
        "acp-cursor" => "Cursor (ACP)".to_string(),
        "acp-grok" => "Grok (ACP)".to_string(),
        "acp-copilot" => "Copilot CLI (ACP)".to_string(),
        "acp-goose" => "Goose (ACP)".to_string(),
        "acp-qwen" => "Qwen Code (ACP)".to_string(),
        "acp-kimi" => "Kimi (ACP)".to_string(),
        "acp-mistral" => "Mistral Vibe (ACP)".to_string(),
        "acp-omp" => "OMP (ACP)".to_string(),
        "acp-hermes" => "Hermes (ACP)".to_string(),
        "acp-opencode" => "OpenCode (ACP)".to_string(),
        other => {
            if let Some(rest) = other.strip_prefix("acp-") {
                let label = title_case_slug(rest);
                if label.is_empty() {
                    "ACP".to_string()
                } else {
                    format!("{label} (ACP)")
                }
            } else {
                title_case_slug(other)
            }
        }
    }
}

fn title_case_slug(slug: &str) -> String {
    slug.split(['-', '_'])
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                None => String::new(),
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn format_reasoning_effort_label(level: &str) -> String {
    match level.trim().to_ascii_lowercase().as_str() {
        "" => String::new(),
        "off" | "none" => "Off".to_string(),
        "low" => "Low".to_string(),
        "medium" => "Medium".to_string(),
        "high" => "High".to_string(),
        "xhigh" => "XHigh".to_string(),
        "max" => "Max".to_string(),
        other => {
            let mut chars = other.chars();
            match chars.next() {
                None => String::new(),
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
            }
        }
    }
}

pub fn format_context_window_badge(tokens: Option<u64>) -> Option<String> {
    tokens
        .filter(|&t| t > 0)
        .map(|t| compact_tokens(t).to_ascii_uppercase())
}

pub fn format_model_display_name(
    model: &ModelInfo,
    provider_id: Option<&str>,
) -> FormattedModelName {
    let raw_id = model.id.trim();
    let raw_label = model.label.trim();
    let provider_key = provider_id.unwrap_or("").trim().to_ascii_lowercase();

    let (route, bare_id, route_prefix) = if let Some(slash_idx) = raw_id.find('/')
        && slash_idx > 0
        && slash_idx < raw_id.len() - 1
    {
        let prefix = raw_id[..slash_idx].trim();
        let rest = raw_id[slash_idx + 1..].trim();
        let kept_route = if prefix.to_ascii_lowercase() != provider_key {
            Some(prefix.to_string())
        } else {
            None
        };
        (kept_route, rest, Some(prefix))
    } else {
        (None, raw_id, None)
    };

    let mut label = if !raw_label.is_empty() {
        raw_label.to_string()
    } else {
        model_display_stem(bare_id, provider_id)
    };

    if let Some(prefix) = route_prefix {
        let full_prefix = format!("{prefix}/");
        if label
            .to_ascii_lowercase()
            .starts_with(&full_prefix.to_ascii_lowercase())
        {
            let rest = label[full_prefix.len()..].trim();
            if !rest.is_empty() {
                label = rest.to_string();
            }
        }
    }

    let brand_prefixes: &[&str] = match provider_key.as_str() {
        "claude" | "claude-code" | "anthropic" => &["anthropic ", "claude "],
        "codex" | "openai" => &["openai "],
        "antigravity" | "gemini" => &["google "],
        _ => &[],
    };
    let lower = label.to_ascii_lowercase();
    for prefix in brand_prefixes {
        if lower.starts_with(prefix) {
            let rest = label[prefix.len()..].trim();
            if !rest.is_empty() {
                label = rest.to_string();
                break;
            }
        }
    }

    FormattedModelName { label, route }
}

pub fn parse_baked_effort_variant(
    model: &ModelInfo,
    provider_id: Option<&str>,
) -> ParsedEffortVariant {
    let display = format_model_display_name(model, provider_id);

    if let Some((base, effort)) = strip_paren_effort(&display.label) {
        return ParsedEffortVariant {
            base_label: base.to_string(),
            route: display.route,
            effort: Some(effort.to_string()),
        };
    }

    if model.label.trim().is_empty()
        && let Some((stripped_id, effort)) = strip_dash_effort(model.id.trim())
    {
        let stripped = ModelInfo {
            id: stripped_id.to_string(),
            label: String::new(),
            context_window: model.context_window,
            reasoning_levels: model.reasoning_levels.clone(),
            is_default: model.is_default,
        };
        let base_label = format_model_display_name(&stripped, provider_id).label;
        return ParsedEffortVariant {
            base_label,
            route: display.route,
            effort: Some(effort.to_string()),
        };
    }

    ParsedEffortVariant {
        base_label: display.label,
        route: display.route,
        effort: None,
    }
}

pub fn collapse_model_effort_variants(
    models: &[ModelInfo],
    provider_id: Option<&str>,
) -> Vec<CollapsedModelGroup> {
    let mut groups: Vec<CollapsedModelGroup> = Vec::new();
    let mut index_by_key: HashMap<String, usize> = HashMap::new();

    for model in models {
        let parsed = parse_baked_effort_variant(model, provider_id);
        let route_key = parsed.route.as_deref().unwrap_or("").to_ascii_lowercase();
        let group_key = match parsed.effort.as_deref() {
            Some(_) => format!(
                "{route_key}::effort::{}",
                parsed.base_label.to_ascii_lowercase()
            ),
            None => format!("{route_key}::id::{}", model.id.trim().to_ascii_lowercase()),
        };

        let idx = if let Some(&existing) = index_by_key.get(&group_key) {
            existing
        } else {
            let next_idx = groups.len();
            index_by_key.insert(group_key.clone(), next_idx);
            groups.push(CollapsedModelGroup {
                group_key,
                base_label: parsed.base_label.clone(),
                route: parsed.route.clone(),
                context_window: model.context_window,
                reasoning_levels: Vec::new(),
                variants_by_level: HashMap::new(),
                default_model: model.clone(),
                has_baked_variants: parsed.effort.is_some(),
            });
            next_idx
        };

        let group = &mut groups[idx];
        if let Some(cw) = model.context_window
            && group.context_window.is_none_or(|cur| cw > cur)
        {
            group.context_window = Some(cw);
        }

        if let Some(effort) = parsed.effort {
            group.has_baked_variants = true;
            group
                .variants_by_level
                .insert(effort.clone(), model.clone());
            if !group.reasoning_levels.contains(&effort) {
                group.reasoning_levels.push(effort.clone());
            }
            if (model.is_default == Some(true) || effort == "high" || effort == "medium")
                && (model.is_default == Some(true) || group.default_model.is_default != Some(true))
            {
                group.default_model = model.clone();
            }
        } else {
            for lvl in &model.reasoning_levels {
                let norm = lvl.trim().to_ascii_lowercase();
                if !norm.is_empty() && !group.reasoning_levels.contains(&norm) {
                    group.reasoning_levels.push(norm);
                }
            }
            if model.is_default == Some(true) {
                group.default_model = model.clone();
            }
        }
    }

    for group in &mut groups {
        group.reasoning_levels.sort_by(|a, b| {
            let ia = EFFORT_ORDER
                .iter()
                .position(|&x| x == a.as_str())
                .unwrap_or(EFFORT_ORDER.len());
            let ib = EFFORT_ORDER
                .iter()
                .position(|&x| x == b.as_str())
                .unwrap_or(EFFORT_ORDER.len());
            ia.cmp(&ib).then_with(|| a.cmp(b))
        });
    }

    groups
}

pub fn filter_collapsed_model_groups<'a>(
    groups: &'a [CollapsedModelGroup],
    query: &str,
) -> Vec<&'a CollapsedModelGroup> {
    let trimmed = query.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return groups.iter().collect();
    }
    let tokens: Vec<&str> = trimmed.split_whitespace().collect();
    groups
        .iter()
        .filter(|group| {
            let mut hay = format!(
                "{} {} {}",
                group.base_label,
                group.route.as_deref().unwrap_or(""),
                group.default_model.id
            )
            .to_ascii_lowercase();
            for variant in group.variants_by_level.values() {
                hay.push(' ');
                hay.push_str(&variant.id.to_ascii_lowercase());
            }
            tokens.iter().all(|tok| hay.contains(tok))
        })
        .collect()
}

fn is_effort_token(token: &str) -> bool {
    EFFORT_ORDER.contains(&token.to_ascii_lowercase().as_str())
}

fn strip_paren_effort(label: &str) -> Option<(&str, &str)> {
    let trimmed = label.trim_end();
    let without_close = trimmed.strip_suffix(')')?;
    let open_idx = without_close.rfind('(')?;
    let inside = without_close[open_idx + 1..].trim();
    if !is_effort_token(inside) {
        return None;
    }
    let base = without_close[..open_idx].trim();
    if base.is_empty() {
        None
    } else {
        Some((base, inside_lowercase_static(inside)?))
    }
}

fn strip_dash_effort(id: &str) -> Option<(&str, &'static str)> {
    let dash_idx = id.rfind('-')?;
    let suffix = &id[dash_idx + 1..];
    let effort = inside_lowercase_static(suffix)?;
    let base = id[..dash_idx].trim();
    if base.is_empty() {
        None
    } else {
        Some((base, effort))
    }
}

fn inside_lowercase_static(raw: &str) -> Option<&'static str> {
    match raw.to_ascii_lowercase().as_str() {
        "off" => Some("off"),
        "none" => Some("none"),
        "low" => Some("low"),
        "medium" => Some("medium"),
        "high" => Some("high"),
        "xhigh" => Some("xhigh"),
        "max" => Some("max"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_display_names_format_claude_code_and_acp_presets() {
        assert_eq!(format_provider_display_name("claude-code"), "Claude Code");
        assert_eq!(
            format_provider_display_name("acp-gemini"),
            "Gemini CLI (ACP)"
        );
        assert_eq!(
            format_provider_display_name("acp-copilot"),
            "Copilot CLI (ACP)"
        );
        assert_eq!(
            format_provider_display_name("acp-custom-agent"),
            "Custom Agent (ACP)"
        );
        assert_eq!(format_provider_display_name("codex"), "Codex");

        let model = ModelInfo {
            id: "claude-sonnet-4".to_string(),
            label: "Claude Sonnet 4".to_string(),
            context_window: None,
            reasoning_levels: Vec::new(),
            is_default: None,
        };
        assert_eq!(
            format_model_display_name(&model, Some("claude-code")).label,
            "Sonnet 4"
        );
    }
}
