//! Top-level responsive renderer supporting wide desktop panes (`140×42`)
//! down to narrow `46×24` Rex panes with zero panics, zero startup occlusion,
//! and top-level modal rendering (model picker works on every surface).

use pf_core::{AppState, MainSurface, TimelineItem};
use pf_media::{MediaCapability, ZoomTarget};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use ratatui::widgets::{Clear, Paragraph};

use crate::ui::attention::{render_attention_drawer, render_dock};
use crate::ui::composer::{ComposerState, render_composer, render_model_picker_popup};
use crate::ui::extensions::{
    ExtensionUiState, render_extension_action_form_modal, render_extension_confirm_modal,
    render_extension_review_modal, render_extension_settings_modal, render_extension_view,
};
use crate::ui::library::{LibraryUiState, render_library_view};
use crate::ui::main_view::{MainViewLayout, render_main_view};
use crate::ui::media_overlay::MediaSlot;
use crate::ui::modals::{render_help_modal, render_new_project_modal};
use crate::ui::new_tab::{NewTabUiState, render_new_tab_view};
use crate::ui::rail::{RailHitZone, render_rail, truncate_to_width};
use crate::ui::reader::{ReaderUiState, render_design_reader, render_page_reader};
use crate::ui::server_switcher::render_server_switcher;
use crate::ui::settings::render_settings_view;
use crate::ui::theme::Theme;
use crate::ui::wiki::{WikiTreeHit, WikiUiState, render_wiki_view};
use crate::ui::zoom::render_zoom_overlay;

pub struct RenderView<'a> {
    pub state: &'a AppState,
    pub timeline: &'a [TimelineItem],
    pub composer: &'a ComposerState,
    pub library_ui: &'a LibraryUiState,
    pub reader_ui: &'a ReaderUiState,
    pub wiki_ui: &'a WikiUiState,
    pub new_tab_ui: &'a NewTabUiState,
    pub ext_ui: &'a ExtensionUiState,
    pub zoom_target: Option<&'a ZoomTarget>,
    pub tg_available: bool,
    pub theme: &'a Theme,
    pub media_cap: &'a MediaCapability,
    pub rail_open: bool,
    pub narrow_drawer_open: bool,
    pub attention_open: bool,
    pub attention_selected: usize,
    pub secret_entry: Option<(String, String)>,
    pub discuss_attached: Option<String>,
    pub new_project_open: bool,
    pub new_project_title: &'a str,
    pub new_project_delegated: bool,
    pub goal_editing: bool,
    pub goal_draft: &'a str,
    pub ledger_searching: bool,
    pub ledger_manual_scroll: bool,
    pub settings_scroll: usize,
    pub help_open: bool,
    pub now_ms: i64,
    /// Subtle active-server name for the header (multi-profile / remote only).
    pub server_badge: Option<&'a str>,
    /// Shared `servers.json` profiles for the switcher + Settings server list.
    pub server_store: &'a pf_core::servers::ServerStore,
    pub server_switcher: &'a crate::ui::server_switcher::ServerSwitcherUiState,
}

pub struct FrameLayout {
    pub workspace_width: u16,
    pub rail_area: Option<Rect>,
    pub rail_hits: Vec<RailHitZone>,
    pub wiki_hits: Vec<WikiTreeHit>,
    pub main_layout: Option<MainViewLayout>,
    pub composer_area: Option<Rect>,
    pub media_slots: Vec<MediaSlot>,
}

pub fn render_app(frame: &mut Frame, view: &RenderView<'_>) -> FrameLayout {
    let full = frame.area();
    frame.render_widget(
        Paragraph::new("").style(Style::default().bg(view.theme.bg)),
        full,
    );

    let has_toast = view.state.toast.is_some();
    let root_chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints(if has_toast {
            vec![Constraint::Min(1), Constraint::Length(1)]
        } else {
            vec![Constraint::Min(1)]
        })
        .split(full);
    let workspace = root_chunks[0];

    let mut media_slots: Vec<MediaSlot> = Vec::new();

    // Fullscreen visual zoom takes over the workspace cleanly
    if let Some(zoom) = view.zoom_target {
        render_zoom_overlay(
            frame,
            workspace,
            zoom,
            view.tg_available,
            view.theme,
            &mut media_slots,
        );
        render_toast_if_any(frame, view, &root_chunks);
        return FrameLayout {
            workspace_width: workspace.width,
            rail_area: None,
            rail_hits: Vec::new(),
            wiki_hits: Vec::new(),
            main_layout: None,
            composer_area: None,
            media_slots,
        };
    }

    let is_wide = workspace.width >= 80;
    let show_inline_rail = is_wide && view.rail_open;
    let show_narrow_drawer = !is_wide && view.narrow_drawer_open;
    let (mut final_rail_area, content_area) = if show_inline_rail {
        let cols = Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Length(28), Constraint::Min(20)])
            .split(workspace);
        (Some(cols[0]), cols[1])
    } else {
        (None, workspace)
    };

    let rail_hits = if let Some(ra) = final_rail_area {
        render_rail(frame, ra, view.state, view.theme, view.now_ms)
    } else {
        Vec::new()
    };

    let show_composer = view.state.main_surface == MainSurface::Main;
    let (surface_area, dock_area, composer_area) = if show_composer {
        let has_attention = !view.state.open_attention_items().is_empty();
        let dock_h: u16 = if has_attention && content_area.height >= 6 {
            1
        } else {
            0
        };
        let has_queue = !view.state.visible_main_queue().is_empty() && content_area.height >= 16;
        let has_discuss = view.discuss_attached.is_some();
        let base_composer_h: u16 = if has_queue {
            5
        } else if content_area.height < 14 {
            3
        } else {
            4
        };
        let discuss_h: u16 = if has_discuss { 1 } else { 0 };
        let composer_h = (base_composer_h + discuss_h)
            .min(content_area.height.saturating_sub(dock_h + 1))
            .max(1);
        let split = Layout::default()
            .direction(Direction::Vertical)
            .constraints(if dock_h > 0 {
                vec![
                    Constraint::Min(1),
                    Constraint::Length(1),
                    Constraint::Length(composer_h),
                ]
            } else {
                vec![Constraint::Min(1), Constraint::Length(composer_h)]
            })
            .split(content_area);
        if dock_h > 0 {
            (split[0], Some(split[1]), Some(split[2]))
        } else {
            (split[0], None, Some(split[1]))
        }
    } else {
        (content_area, None, None)
    };

    let mut wiki_hits: Vec<WikiTreeHit> = Vec::new();
    let main_layout = match view.state.main_surface {
        MainSurface::Main => Some(render_main_view(
            frame,
            surface_area,
            &crate::ui::main_view::MainViewParams {
                state: view.state,
                timeline: view.timeline,
                theme: view.theme,
                goal_editing: view.goal_editing,
                goal_draft: view.goal_draft,
                ledger_searching: view.ledger_searching,
                ledger_manual_scroll: view.ledger_manual_scroll,
                now_ms: view.now_ms,
                server_badge: view.server_badge,
            },
        )),
        MainSurface::Library => {
            render_library_view(
                frame,
                surface_area,
                view.state,
                view.library_ui,
                view.theme,
                view.now_ms,
                &mut media_slots,
            );
            None
        }
        MainSurface::PageReader => {
            render_page_reader(
                frame,
                surface_area,
                view.state,
                view.reader_ui,
                view.theme,
                view.now_ms,
            );
            None
        }
        MainSurface::DesignReader => {
            render_design_reader(
                frame,
                surface_area,
                view.state,
                view.reader_ui,
                view.theme,
                view.now_ms,
                &mut media_slots,
            );
            None
        }
        MainSurface::Wiki => {
            wiki_hits = render_wiki_view(frame, surface_area, view.state, view.wiki_ui, view.theme);
            None
        }
        MainSurface::NewTab => {
            render_new_tab_view(
                frame,
                surface_area,
                view.state,
                view.new_tab_ui,
                view.theme,
                view.now_ms,
            );
            None
        }
        MainSurface::Settings => {
            render_settings_view(
                frame,
                surface_area,
                crate::ui::settings::SettingsViewParams {
                    state: view.state,
                    cap: view.media_cap,
                    store: view.server_store,
                    tg_available: view.tg_available,
                    scroll: view.settings_scroll,
                    selected_ext: view.ext_ui.selected_ext,
                    theme: view.theme,
                },
            );
            None
        }
        MainSurface::ExtensionView => {
            render_extension_view(frame, surface_area, view.state, view.ext_ui, view.theme);
            None
        }
    };

    if let Some(da) = dock_area {
        render_dock(frame, da, view.state, view.theme);
    }
    if let Some(ca) = composer_area {
        render_composer(
            frame,
            ca,
            view.state,
            view.composer,
            view.theme,
            view.discuss_attached.as_deref(),
        );
    }

    // Clear media slots whenever an opaque modal/drawer occludes the workspace
    let occluded = view.attention_open
        || view.new_project_open
        || view.help_open
        || view.server_switcher.open
        || view.composer.model_picker_open
        || view.library_ui.new_modal_open
        || view.ext_ui.has_modal()
        || show_narrow_drawer;
    if occluded {
        media_slots.clear();
        wiki_hits.clear();
    }

    // Narrow modal rail drawer ONLY when explicitly toggled open via Ctrl+B
    let final_rail_hits = if show_narrow_drawer {
        let drawer_w = workspace.width.clamp(20, 30).min(workspace.width);
        let drawer = Rect::new(workspace.x, workspace.y, drawer_w, workspace.height);
        frame.render_widget(Clear, drawer);
        final_rail_area = Some(drawer);
        render_rail(frame, drawer, view.state, view.theme, view.now_ms)
    } else {
        rail_hits
    };

    // Top-level Model & Reasoning Picker modal works on EVERY surface (including Settings)
    if view.composer.model_picker_open {
        let (anchor, centered) = match dock_area.or(composer_area) {
            Some(a) if a.y >= 6 => (a, false),
            _ => (workspace, true),
        };
        render_model_picker_popup(
            frame,
            anchor,
            view.state,
            view.composer,
            view.theme,
            centered,
        );
    }

    if view.attention_open {
        render_attention_drawer(
            frame,
            workspace,
            dock_area.map(|d| d.y),
            view.state,
            view.attention_selected,
            view.secret_entry.as_ref().map(|(_, b)| b.as_str()),
            view.theme,
        );
    }
    if view.new_project_open {
        render_new_project_modal(
            frame,
            workspace,
            view.new_project_title,
            view.new_project_delegated,
            view.theme,
        );
    }
    if view.help_open {
        render_help_modal(frame, workspace, view.theme);
    }
    if view.server_switcher.open {
        render_server_switcher(
            frame,
            workspace,
            view.server_switcher,
            view.server_store,
            view.theme,
        );
    }
    if let Some(ext_id) = view.ext_ui.review_ext_id.as_deref()
        && let Some(ext) = view.state.extensions.iter().find(|e| e.id == ext_id)
    {
        render_extension_review_modal(frame, workspace, ext, view.theme);
    }
    if let Some(modal) = view.ext_ui.settings_modal.as_ref() {
        render_extension_settings_modal(frame, workspace, modal, view.theme);
    }
    if let Some(form) = view.ext_ui.pending_form.as_ref() {
        render_extension_action_form_modal(frame, workspace, form, view.theme);
    }
    if let Some(confirm) = view.ext_ui.pending_confirm.as_ref() {
        let body = confirm
            .action
            .confirm
            .as_deref()
            .unwrap_or("Run this extension action?");
        render_extension_confirm_modal(frame, workspace, &confirm.action.label, body, view.theme);
    }
    if let Some(del_id) = view.ext_ui.pending_delete_ext_id.as_deref() {
        render_extension_confirm_modal(
            frame,
            workspace,
            "Remove Extension",
            &format!("Remove '{del_id}' and its approval record from your daemon?"),
            view.theme,
        );
    }

    render_toast_if_any(frame, view, &root_chunks);

    FrameLayout {
        workspace_width: workspace.width,
        rail_area: final_rail_area,
        rail_hits: final_rail_hits,
        wiki_hits,
        main_layout,
        composer_area,
        media_slots,
    }
}

fn render_toast_if_any(frame: &mut Frame, view: &RenderView<'_>, root_chunks: &[Rect]) {
    if root_chunks.len() > 1
        && let Some(toast) = view.state.toast.as_ref()
    {
        let fg = match toast.level {
            pf_core::ToastLevel::Info => view.theme.info,
            pf_core::ToastLevel::Error => view.theme.danger,
        };
        let bar = Line::from(Span::styled(
            truncate_to_width(
                &format!(" {}", toast.message),
                root_chunks[1].width as usize,
            ),
            Style::default().fg(fg).bg(view.theme.surface),
        ));
        frame.render_widget(Paragraph::new(bar), root_chunks[1]);
    }
}
