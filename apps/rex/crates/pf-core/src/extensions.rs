//! Client-agnostic Extension System v2 types, fail-closed capability metadata,
//! ANSI/OSC/bidi terminal sanitizer, declarative `configSchema` parser, and
//! plain-text permission review card formatter shared across `pf-core`,
//! `pf-client`, and `pf-rex`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Strips ANSI CSI/OSC escape sequences, C0/C1 control characters (preserving `\n`
/// and `\t`), and Unicode bidi override controls from untrusted extension text.
pub fn sanitize_terminal_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '\x1b' {
            if i + 1 < chars.len() {
                match chars[i + 1] {
                    '[' => {
                        i += 2;
                        while i < chars.len() && !('\x40'..='\x7e').contains(&chars[i]) {
                            i += 1;
                        }
                        if i < chars.len() {
                            i += 1;
                        }
                        continue;
                    }
                    ']' => {
                        i += 2;
                        while i < chars.len() {
                            if chars[i] == '\x07' || chars[i] == '\u{009c}' {
                                i += 1;
                                break;
                            }
                            if chars[i] == '\x1b' && i + 1 < chars.len() && chars[i + 1] == '\\' {
                                i += 2;
                                break;
                            }
                            i += 1;
                        }
                        continue;
                    }
                    _ => {}
                }
            }
            i += 1;
            continue;
        }
        // Handle 8-bit C1 CSI (0x9B) sequences the same way as ESC [ ... final-byte.
        if ch == '\u{009b}' {
            i += 1;
            while i < chars.len() && !('\x40'..='\x7e').contains(&chars[i]) {
                i += 1;
            }
            if i < chars.len() {
                i += 1;
            }
            continue;
        }
        // Handle 8-bit C1 OSC (0x9D) sequences terminated by BEL, 8-bit ST (0x9C), or ESC \.
        if ch == '\u{009d}' {
            i += 1;
            while i < chars.len() {
                if chars[i] == '\x07' || chars[i] == '\u{009c}' {
                    i += 1;
                    break;
                }
                if chars[i] == '\x1b' && i + 1 < chars.len() && chars[i + 1] == '\\' {
                    i += 2;
                    break;
                }
                i += 1;
            }
            continue;
        }
        let code = ch as u32;
        let is_safe_ws = ch == '\n' || ch == '\t';
        let is_ctrl = code < 0x20 || (0x7f..=0x9f).contains(&code);
        let is_bidi = matches!(
            code,
            0x202a..=0x202e | 0x2066..=0x2069 | 0x200e | 0x200f | 0x061c
        );
        if is_safe_ws || (!is_ctrl && !is_bidi) {
            out.push(ch);
        }
        i += 1;
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CapabilityRisk {
    Low,
    Medium,
    High,
}

impl CapabilityRisk {
    pub fn label(self) -> &'static str {
        match self {
            Self::Low => "LOW",
            Self::Medium => "STD",
            Self::High => "HIGH RISK",
        }
    }
}

pub fn capability_risk(cap: &str) -> CapabilityRisk {
    match cap {
        "ui:frontend" | "routes:public" | "network:outbound" | "secrets:request" => {
            CapabilityRisk::High
        }
        "ui:web-panel"
        | "sqlite:local"
        | "services:background"
        | "hooks:runtime"
        | "providers:register"
        | "decision:register"
        | "ai:register"
        | "tools:mcp"
        | "attention:write"
        | "rpc:cross-ext"
        | "files:write" => CapabilityRisk::Medium,
        _ => CapabilityRisk::Low,
    }
}

pub fn capability_description(cap: &str) -> &'static str {
    match cap {
        "ui:frontend" => "Loads trusted Desktop-only React UI code (same-origin renderer access).",
        "ui:web-panel" => "Renders sandboxed HTML/JS panels with strict CSP (no direct network).",
        "ui:slots" => "Contributes native declarative views, actions, and forms.",
        "routes:private" => "Mounts authenticated HTTP routes under /ext/<id>/.",
        "routes:public" => "Mounts unauthenticated public HTTP routes.",
        "network:outbound" => "Makes SSRF-checked outbound HTTP requests via daemon proxy.",
        "secrets:request" => "Requests user-supplied secrets via the Attention queue.",
        "sqlite:local" => "Uses an isolated SQLite database under the extension data directory.",
        "settings:own" => "Reads and writes its own non-secret settings namespace.",
        "services:background" => "Runs background services or scheduled jobs inside fkd.",
        "hooks:runtime" => "Subscribes to daemon lifecycle and dispatch hooks.",
        "tools:mcp" => "Registers MCP agent tools.",
        "attention:write" => "Creates and updates extension-scoped Attention items.",
        "providers:register" => "Registers agent execution providers.",
        "decision:register" => "Registers decision model providers.",
        "ai:register" => "Registers helper completion or transcription services.",
        "themes:register" => "Registers validated color theme token packs.",
        "rpc:cross-ext" => "Calls exported RPC methods on other extensions.",
        "resources:read" | "threads:read" | "projects:read" | "wiki:read" | "files:read" => {
            "Reads scoped workspace resources."
        }
        "files:write" => "Writes workspace files.",
        _ => "Declared extension capability.",
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionViewDescriptor {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_view_kind")]
    pub kind: String,
}

fn default_view_kind() -> String {
    "list_detail".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionCommandDescriptor {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub usage: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionToolDescriptor {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub supervisor_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionWebPanelDescriptor {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub asset: String,
    #[serde(default)]
    pub fallback_view_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionDecisionProviderDescriptor {
    pub id: String,
    pub display_name: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionRouteDescriptor {
    pub method: String,
    pub path: String,
    #[serde(default, rename = "public")]
    pub is_public: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionHookHealth {
    #[serde(default)]
    pub owner: String,
    #[serde(default)]
    pub failures: u32,
    #[serde(default)]
    pub consecutive_failures: u32,
    #[serde(default)]
    pub tripped: bool,
    #[serde(default)]
    pub tripped_at: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub last_error_at: Option<String>,
    #[serde(default)]
    pub last_hook: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub views: Vec<ExtensionViewDescriptor>,
    #[serde(default)]
    pub commands: Vec<ExtensionCommandDescriptor>,
    #[serde(default)]
    pub tools: Vec<ExtensionToolDescriptor>,
    #[serde(default)]
    pub panels: Vec<ExtensionWebPanelDescriptor>,
    #[serde(default)]
    pub decision_providers: Vec<ExtensionDecisionProviderDescriptor>,
    #[serde(default)]
    pub routes: Vec<ExtensionRouteDescriptor>,
    #[serde(default)]
    pub approved_hash: Option<String>,
    #[serde(default)]
    pub manifest_hash: Option<String>,
    #[serde(default)]
    pub hook_health: Option<ExtensionHookHealth>,
    #[serde(default)]
    pub config_schema: Option<Value>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub loaded: Option<bool>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub approved: Option<bool>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub approved_capabilities: Vec<String>,
    #[serde(default)]
    pub escalated_capabilities: Vec<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub load_error: Option<String>,
}

impl ExtensionManifest {
    pub fn is_user(&self) -> bool {
        self.source.as_deref() == Some("user")
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.unwrap_or(!self.is_user())
    }

    /// Fails closed for user extensions when `approved` metadata is absent.
    pub fn is_approved(&self) -> bool {
        self.approved.unwrap_or(!self.is_user())
    }

    pub fn has_escalation(&self) -> bool {
        !self.escalated_capabilities.is_empty() || self.status.as_deref() == Some("escalation")
    }

    pub fn needs_approval(&self) -> bool {
        self.is_user()
            && (!self.is_approved()
                || self.has_escalation()
                || self.status.as_deref() == Some("unapproved"))
    }

    pub fn has_tripped_hook_breaker(&self) -> bool {
        self.hook_health.as_ref().is_some_and(|h| h.tripped)
    }

    pub fn is_tier_c_frontend(&self) -> bool {
        self.capabilities.iter().any(|c| c == "ui:frontend")
    }

    pub fn has_tier_b_panel(&self) -> bool {
        !self.panels.is_empty()
    }

    pub fn preferred_fallback_view_id(&self) -> Option<&str> {
        self.panels
            .iter()
            .find_map(|p| p.fallback_view_id.as_deref().filter(|s| !s.is_empty()))
            .or_else(|| self.views.first().map(|v| v.id.as_str()))
    }

    pub fn display_hash_prefix(&self) -> Option<String> {
        let raw = self
            .manifest_hash
            .as_deref()
            .filter(|s| !s.is_empty())
            .or_else(|| self.approved_hash.as_deref().filter(|s| !s.is_empty()))?;
        let take = if raw.starts_with("sha256:") { 19 } else { 12 };
        Some(raw.chars().take(take).collect())
    }

    pub fn status_label(&self) -> &'static str {
        if self.has_tripped_hook_breaker() {
            return "Breaker tripped";
        }
        if !self.is_user() {
            return "Built-in";
        }
        if self
            .load_error
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
        {
            return "Error";
        }
        if self.has_escalation() {
            return "Escalation";
        }
        if !self.is_approved() || self.status.as_deref() == Some("unapproved") {
            return "Needs approval";
        }
        if !self.is_enabled() {
            return "Disabled";
        }
        "Enabled"
    }

    pub fn tier_label(&self) -> &'static str {
        if self.is_tier_c_frontend() {
            "Desktop-only"
        } else if self.has_tier_b_panel() {
            "Tier B"
        } else if !self.views.is_empty() {
            "Tier A"
        } else {
            "Headless"
        }
    }

    pub fn settings_fields(&self) -> Vec<ExtensionConfigField> {
        parse_config_schema(self.config_schema.as_ref())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionsSnapshot {
    #[serde(default)]
    pub extensions: Vec<ExtensionManifest>,
    #[serde(default = "default_true")]
    pub registry_ok: bool,
    #[serde(default)]
    pub registry_error: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionLifecycleResult {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub approved: Option<bool>,
    #[serde(default)]
    pub loaded: Option<bool>,
    #[serde(default)]
    pub unloaded: Option<bool>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub approved_capabilities: Vec<String>,
    #[serde(default)]
    pub escalated_capabilities: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionReloadResult {
    #[serde(default)]
    pub ok: Option<bool>,
    #[serde(default)]
    pub loaded: Vec<String>,
    #[serde(default)]
    pub unloaded: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionDeleteResult {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub unloaded: Option<bool>,
    #[serde(default)]
    pub removed_dir: Option<bool>,
    #[serde(default)]
    pub removed_registry: Option<bool>,
}

// ── Tier-A Declarative Views, Actions & Forms ───────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionActionFieldChoice {
    pub value: String,
    pub label: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionActionFieldDef {
    pub name: String,
    pub label: String,
    pub kind: String,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub placeholder: Option<String>,
    #[serde(default)]
    pub default_value: Option<Value>,
    #[serde(default)]
    pub options: Vec<String>,
    #[serde(default)]
    pub choices: Vec<ExtensionActionFieldChoice>,
    #[serde(default)]
    pub allow_custom: bool,
}

impl ExtensionActionFieldDef {
    pub fn resolved_choices(&self) -> Vec<ExtensionActionFieldChoice> {
        if !self.choices.is_empty() {
            return self.choices.clone();
        }
        self.options
            .iter()
            .map(|opt| ExtensionActionFieldChoice {
                value: opt.clone(),
                label: opt.clone(),
                description: None,
            })
            .collect()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionViewActionDef {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub style: Option<String>,
    #[serde(default)]
    pub confirm: Option<String>,
    #[serde(default)]
    pub fields: Vec<ExtensionActionFieldDef>,
    #[serde(default)]
    pub payload: Option<serde_json::Map<String, Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionViewItem {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub badge: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub detail_markdown: Option<String>,
    #[serde(default)]
    pub actions: Vec<ExtensionViewActionDef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct ExtensionKvEntry {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionViewPayload {
    pub kind: String,
    pub title: String,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub empty_message: Option<String>,
    #[serde(default)]
    pub items: Vec<ExtensionViewItem>,
    #[serde(default)]
    pub columns: Vec<String>,
    #[serde(default)]
    pub rows: Vec<Vec<String>>,
    #[serde(default)]
    pub markdown: Option<String>,
    #[serde(default)]
    pub entries: Vec<ExtensionKvEntry>,
    #[serde(default)]
    pub global_actions: Vec<ExtensionViewActionDef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionActionResult {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub data: Option<Value>,
    #[serde(default)]
    pub refresh: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionOpenViewTarget {
    pub extension_id: String,
    pub view_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionCommandResult {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub output: Option<String>,
    #[serde(default)]
    pub data: Option<Value>,
    #[serde(default)]
    pub open_view: Option<ExtensionOpenViewTarget>,
}

// ── Declarative `configSchema` Settings ─────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExtensionConfigFieldKind {
    String,
    Number,
    Integer,
    Boolean,
    Select,
    Secret,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ExtensionConfigField {
    pub key: String,
    pub title: String,
    pub description: Option<String>,
    pub kind: ExtensionConfigFieldKind,
    pub required: bool,
    pub enum_values: Vec<String>,
    pub default_value: Option<Value>,
    pub minimum: Option<f64>,
    pub maximum: Option<f64>,
}

pub fn parse_config_schema(schema: Option<&Value>) -> Vec<ExtensionConfigField> {
    let Some(root) = schema.and_then(Value::as_object) else {
        return Vec::new();
    };
    let Some(props) = root.get("properties").and_then(Value::as_object) else {
        return Vec::new();
    };
    let required: Vec<String> = root
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();

    let sorted: BTreeMap<&String, &Value> = props.iter().collect();
    let mut fields = Vec::new();
    for (key, val) in sorted {
        let Some(obj) = val.as_object() else {
            continue;
        };
        let raw_type = obj.get("type").and_then(Value::as_str).unwrap_or("string");
        let format = obj
            .get("format")
            .and_then(Value::as_str)
            .map(str::to_ascii_lowercase);
        let is_secret = obj.get("secret").and_then(Value::as_bool) == Some(true)
            || obj.get("x-secret").and_then(Value::as_bool) == Some(true)
            || format.as_deref() == Some("password");
        let enum_values: Vec<String> = obj
            .get("enum")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| match v {
                        Value::String(s) => Some(s.clone()),
                        Value::Number(n) => Some(n.to_string()),
                        Value::Bool(b) => Some(b.to_string()),
                        _ => None,
                    })
                    .collect()
            })
            .unwrap_or_default();
        let kind = if is_secret {
            ExtensionConfigFieldKind::Secret
        } else if !enum_values.is_empty() {
            ExtensionConfigFieldKind::Select
        } else {
            match raw_type {
                "boolean" => ExtensionConfigFieldKind::Boolean,
                "integer" => ExtensionConfigFieldKind::Integer,
                "number" => ExtensionConfigFieldKind::Number,
                _ => ExtensionConfigFieldKind::String,
            }
        };
        fields.push(ExtensionConfigField {
            key: key.clone(),
            title: obj
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or(key)
                .to_string(),
            description: obj
                .get("description")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            kind,
            required: required.iter().any(|r| r == key),
            enum_values,
            default_value: obj.get("default").cloned(),
            minimum: obj.get("minimum").and_then(Value::as_f64),
            maximum: obj.get("maximum").and_then(Value::as_f64),
        });
    }
    fields
}

pub fn validate_config_field(field: &ExtensionConfigField, raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if field.required && trimmed.is_empty() && field.kind != ExtensionConfigFieldKind::Boolean {
        return Some(format!("{} is required.", field.title));
    }
    if trimmed.is_empty() {
        return None;
    }
    match field.kind {
        ExtensionConfigFieldKind::Integer => {
            let Ok(num) = trimmed.parse::<i64>() else {
                return Some(format!("{} must be a whole number.", field.title));
            };
            if let Some(min) = field.minimum
                && (num as f64) < min
            {
                return Some(format!("{} must be at least {}.", field.title, min as i64));
            }
            if let Some(max) = field.maximum
                && (num as f64) > max
            {
                return Some(format!("{} must be at most {}.", field.title, max as i64));
            }
        }
        ExtensionConfigFieldKind::Number => {
            let Ok(num) = trimmed.parse::<f64>() else {
                return Some(format!("{} must be a number.", field.title));
            };
            if !num.is_finite() {
                return Some(format!("{} must be a finite number.", field.title));
            }
            if let Some(min) = field.minimum
                && num < min
            {
                return Some(format!("{} must be at least {min}.", field.title));
            }
            if let Some(max) = field.maximum
                && num > max
            {
                return Some(format!("{} must be at most {max}.", field.title));
            }
        }
        ExtensionConfigFieldKind::Select => {
            if !field.enum_values.is_empty() && !field.enum_values.iter().any(|v| v == raw) {
                return Some(format!("Choose a valid option for {}.", field.title));
            }
        }
        ExtensionConfigFieldKind::String
        | ExtensionConfigFieldKind::Secret
        | ExtensionConfigFieldKind::Boolean => {}
    }
    None
}

/// Formats a sanitized plain-text Permission & Capability Review Card matching CLI parity.
pub fn format_extension_review_card(ext: &ExtensionManifest) -> Vec<String> {
    let mut lines = Vec::new();
    lines.push(format!(
        "{} v{} ({})",
        sanitize_terminal_text(&ext.name),
        sanitize_terminal_text(&ext.version),
        sanitize_terminal_text(&ext.id)
    ));
    if !ext.description.trim().is_empty() {
        lines.push(sanitize_terminal_text(&ext.description));
    }
    if let Some(hash) = ext.display_hash_prefix() {
        lines.push(format!("SHA-256: {}...", sanitize_terminal_text(&hash)));
    }
    lines.push(format!("Status:  {}", ext.status_label()));
    if ext.is_tier_c_frontend() {
        lines.push(
            "Warning: Desktop-only React UI (ui:frontend). Terminal shows fallback view."
                .to_string(),
        );
    }
    if ext.has_escalation() {
        lines.push(format!(
            "Escalation paused: {}",
            ext.escalated_capabilities
                .iter()
                .map(|c| sanitize_terminal_text(c))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    if let Some(hook) = &ext.hook_health
        && hook.tripped
    {
        lines.push(format!(
            "Hook breaker tripped: {} consecutive failures",
            hook.consecutive_failures
        ));
    }
    lines.push(String::new());
    if ext.capabilities.is_empty() {
        lines.push("Capabilities: none requested".to_string());
    } else {
        lines.push("Capabilities:".to_string());
        for cap in &ext.capabilities {
            let clean = sanitize_terminal_text(cap);
            let risk = capability_risk(cap);
            let is_new = ext.is_user()
                && (ext.escalated_capabilities.contains(cap)
                    || !ext.approved_capabilities.contains(cap));
            let tag = if is_new {
                format!(" [NEW · {}]", risk.label())
            } else {
                format!(" [{}]", risk.label())
            };
            lines.push(format!("  - {clean}{tag}"));
            lines.push(format!("    {}", capability_description(cap)));
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sanitizes_ansi_osc_and_bidi_controls() {
        let dirty = "\x1b[31mEvil\x1b[0m \x1b]0;spoof\x07\x1b]0;st\u{009c}\u{009d}0;c1osc\u{009c}ok\u{202e}rtl\0\u{009b}2J";
        let clean = sanitize_terminal_text(dirty);
        assert_eq!(clean, "Evil okrtl");
    }

    #[test]
    fn manifest_fail_closed_and_review_card() {
        let ext: ExtensionManifest = serde_json::from_value(json!({
            "id": "metrics",
            "name": "Metrics \u{001b}[31mPanel",
            "version": "1.0.0",
            "description": "Tier B",
            "source": "user",
            "capabilities": ["ui:web-panel", "ui:frontend", "network:outbound"],
            "approvedCapabilities": ["ui:web-panel"],
            "escalatedCapabilities": ["ui:frontend", "network:outbound"],
            "manifestHash": "sha256:abcdef0123456789abcdef0123",
            "hookHealth": { "owner": "metrics", "failures": 5, "consecutiveFailures": 5, "tripped": true },
            "views": [{ "id": "fallback", "title": "Summary", "kind": "kv" }]
        }))
        .expect("decode");

        assert!(ext.needs_approval());
        assert!(ext.has_escalation());
        assert!(ext.has_tripped_hook_breaker());
        assert!(ext.is_tier_c_frontend());
        assert_eq!(ext.preferred_fallback_view_id(), Some("fallback"));
        assert_eq!(ext.status_label(), "Breaker tripped");
        let card = format_extension_review_card(&ext).join("\n");
        assert!(!card.contains('\x1b'));
        assert!(card.contains("HIGH RISK"));
        assert!(card.contains("Desktop-only React UI"));
        assert!(card.contains("SHA-256: sha256:abcdef012345..."));
    }

    #[test]
    fn config_schema_parse_and_validate() {
        let schema = json!({
            "type": "object",
            "required": ["env", "interval"],
            "properties": {
                "env": { "type": "string", "title": "Environment", "enum": ["prod", "staging"] },
                "interval": { "type": "integer", "title": "Interval", "minimum": 10, "maximum": 120 },
                "token": { "type": "string", "title": "Token", "format": "password" }
            }
        });
        let fields = parse_config_schema(Some(&schema));
        assert_eq!(fields.len(), 3);
        let interval = fields.iter().find(|f| f.key == "interval").unwrap();
        assert!(validate_config_field(interval, "5").is_some());
        assert!(validate_config_field(interval, "abc").is_some());
        assert!(validate_config_field(interval, "60").is_none());
        let token = fields.iter().find(|f| f.key == "token").unwrap();
        assert_eq!(token.kind, ExtensionConfigFieldKind::Secret);
    }
}
