//! Pure domain models, reducers, timeline derivation, ledger tree builder,
//! model effort grouping, skill autocomplete, and neutral demo fixtures for Pitchfork.

pub mod attention;
pub mod demo;
pub mod extensions;
pub mod format;
pub mod ledger_tree;
pub mod library;
pub mod models;
pub mod projects;
pub mod servers;
pub mod skills;
pub mod state;
pub mod timeline;
pub mod types;

pub use attention::*;
pub use extensions::*;
pub use format::{
    ClockCache, compact_tokens, format_wiki_breadcrumb, format_wiki_display_name, now_iso_utc,
    parse_iso_ms, plain_truncate, relative_time, sanitize_ledger_text, short_sha,
    strip_markdown_excerpt,
};
pub use ledger_tree::{
    LedgerFilter, LedgerTone, LedgerTreeChild, LedgerTreeItem, LedgerTreeKind, LedgerTreeSection,
    build_main_ledger_tree, build_main_ledger_tree_base, build_main_ledger_tree_with_summaries,
    filter_main_ledger_tree,
};
pub use library::{
    ArtifactKind, InlineArtifactLink, LibraryKindFilter, LibraryViewMode, UnifiedLibraryItem,
    WikiMeta, build_unified_library, extract_inline_links, extract_wiki_metadata,
    is_pending_cull_status, looks_like_url, strip_duplicate_leading_h1, strip_wiki_frontmatter,
};
pub use models::{
    CollapsedModelGroup, FormattedModelName, collapse_model_effort_variants,
    filter_collapsed_model_groups, format_context_window_badge, format_model_display_name,
    format_provider_display_name, format_reasoning_effort_label, parse_baked_effort_variant,
    visible_providers_for_picker,
};
pub use projects::{
    PartitionedProjects, ProjectBlurb, ProjectBlurbTone, ProjectSortMode, format_cadence_short,
    is_delegated_project, latest_project_activity_iso, partition_and_sort_projects,
    project_row_blurb, project_row_blurb_with_monologue,
};
pub use servers::{
    ServerProfile, ServerStore, ServersError, load, load_from, parse_store, resolve_profile_token,
    save, save_bytes_atomic, save_to, serialize_store, servers_file, servers_file_from,
    validate_server_url, write_profile_token_file,
};
pub use skills::{
    SlashSuggestion, build_slash_suggestions, build_slash_suggestions_with_extensions,
    builtin_commands,
};
pub use state::{
    ActiveTurn, ActiveTurnTool, AppState, MainSurface, MainViewMode, Toast, ToastLevel,
    effective_topic_filters,
};
pub use timeline::{
    ACTIVITY_LIVE_GRACE_MS, ActivityGroupEntry, MAX_SILENT_MESSAGE_LENGTH, MainTimelineInput,
    TimelineItem, TimelineItemKind, activity_preview_indices, build_main_timeline,
    clean_assistant_streaming_text, is_potential_silent_prefix, is_strictly_silent_message,
    strip_silent_directives, topic_windows,
};
pub use types::*;
