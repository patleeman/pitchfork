//! `fk-rex` — Pitchfork hybrid Rust terminal client (`ratatui` + `tgk-protocol`).

use std::io::stdout;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use clap::{Parser, Subcommand, ValueEnum};
use crossterm::event::{DisableMouseCapture, EnableMouseCapture};
use crossterm::execute;
use crossterm::terminal::{
    EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};
use pf_client::{FkdClient, find_fk_binary, is_default_local_launch};
use pf_core::demo::generate_scale_fixture;
use pf_core::{
    ClockCache, LedgerFilter, MainTimelineInput, build_main_ledger_tree_base, build_main_timeline,
    filter_main_ledger_tree,
};
use pf_media::probe_terminal;
use pf_rex::app::App;
use pf_rex::ui::theme::Theme;
use ratatui::Terminal;
use ratatui::backend::CrosstermBackend;

#[derive(Debug, Clone, Copy, ValueEnum)]
enum CliTheme {
    Dark,
    Light,
}

#[derive(Debug, Parser)]
#[command(
    name = "fk-rex",
    version,
    about = "Pitchfork Rust + tgk terminal client"
)]
struct Cli {
    /// Run with neutral offline demo data (no daemon required).
    #[arg(long)]
    demo: bool,

    /// Explicit fkd base URL (overrides env and daemon.json).
    #[arg(long)]
    url: Option<String>,

    /// Explicit fkd Bearer token (overrides env).
    #[arg(long)]
    token: Option<String>,

    /// Saved server profile by name or id from ~/.config/pitchfork/servers.json.
    #[arg(long, value_name = "NAME_OR_ID")]
    server: Option<String>,

    /// Explicit Pitchfork data directory for daemon.json discovery.
    #[arg(long)]
    data_dir: Option<PathBuf>,

    /// Initial color theme (dark or light).
    #[arg(long, value_enum)]
    theme: Option<CliTheme>,

    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Probe terminal graphics capabilities, tmux passthrough, and daemon discovery.
    Doctor,
    /// Run synthetic-scale benchmark for 5,000 ledger entries / 200 projects.
    Bench {
        #[arg(long, default_value_t = 5_000)]
        entries: usize,
        #[arg(long, default_value_t = 200)]
        projects: usize,
    },
}

struct TerminalGuard {
    raw_mode_enabled: bool,
    alt_screen_entered: bool,
    mouse_capture_enabled: bool,
}

impl TerminalGuard {
    fn new() -> Self {
        Self {
            raw_mode_enabled: false,
            alt_screen_entered: false,
            mouse_capture_enabled: false,
        }
    }

    fn enter(&mut self) -> std::io::Result<()> {
        enable_raw_mode()?;
        self.raw_mode_enabled = true;
        execute!(stdout(), EnterAlternateScreen)?;
        self.alt_screen_entered = true;
        execute!(stdout(), EnableMouseCapture)?;
        self.mouse_capture_enabled = true;
        Ok(())
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        if self.mouse_capture_enabled {
            let _ = execute!(stdout(), DisableMouseCapture);
        }
        if self.alt_screen_entered {
            let _ = execute!(stdout(), LeaveAlternateScreen);
        }
        if self.raw_mode_enabled {
            let _ = disable_raw_mode();
        }
    }
}

fn install_panic_hook() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let _ = disable_raw_mode();
        let _ = execute!(stdout(), LeaveAlternateScreen, DisableMouseCapture);
        default_hook(info);
    }));
}

async fn probe_daemon_health(base_url: &str, token: Option<&str>) -> bool {
    let Ok(client) = FkdClient::new(base_url, token.map(ToOwned::to_owned)) else {
        return false;
    };
    tokio::time::timeout(Duration::from_millis(600), client.health())
        .await
        .is_ok_and(|res| res.is_ok())
}

async fn start_local_daemon_bounded(data_dir: Option<&Path>) -> Result<(), String> {
    let current_exe = std::env::current_exe().ok();
    let path_env = std::env::var_os("PATH");
    let Some(fk_bin) = find_fk_binary(current_exe.as_deref(), path_env.as_deref()) else {
        return Err(
            "Local fkd daemon is not running and `fk` was not found beside `fk-rex` or on PATH. Run `fk daemon start` (or `fk setup` if first time)."
                .to_string(),
        );
    };

    let mut cmd = Command::new(&fk_bin);
    cmd.args(["daemon", "start"]);
    if let Some(dir) = data_dir {
        cmd.arg("--data-dir").arg(dir);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let deadline = Instant::now() + Duration::from_secs(8);
    let mut child = cmd.spawn().map_err(|err| {
        format!(
            "Failed to spawn `{} daemon start`: {err}. Run `fk daemon start` or `fk setup`.",
            fk_bin.display()
        )
    })?;

    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => {
                return Err(format!(
                    "`{} daemon start` exited with {status}. Run `fk daemon start` or `fk setup` for details.",
                    fk_bin.display()
                ));
            }
            Ok(None) if Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
            Ok(None) => {
                let _ = child.kill();
                let reap_deadline = Instant::now() + Duration::from_millis(500);
                while Instant::now() < reap_deadline {
                    if matches!(child.try_wait(), Ok(Some(_)) | Err(_)) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                return Err(
                    "Timed out starting local fkd daemon. Run `fk daemon start` or `fk setup`."
                        .to_string(),
                );
            }
            Err(err) => {
                return Err(format!(
                    "Error waiting for `fk daemon start`: {err}. Run `fk daemon start` or `fk setup`."
                ));
            }
        }
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();

    match cli.command {
        Some(Commands::Doctor) => {
            let cap = probe_terminal();
            let disc = pf_client::discover_daemon_with_server(
                cli.url.as_deref(),
                cli.token.as_deref(),
                cli.data_dir.as_deref(),
                cli.server.as_deref(),
            );
            println!("Terminal: {}", cap.terminal);
            println!("Graphics mode: {}", cap.mode.label());
            println!("In tmux: {}", cap.in_tmux);
            println!("Over SSH: {}", cap.over_ssh);
            if let Some(hint) = cap.tmux_passthrough_hint {
                println!("tmux hint: {hint}");
            }
            match disc {
                Ok(disc) => {
                    println!("Daemon URL: {} (source: {})", disc.base_url, disc.source);
                    println!("Bearer token configured: {}", disc.token.is_some());
                }
                Err(err) => println!("Server profiles: error: {err}"),
            }
            return Ok(());
        }
        Some(Commands::Bench { entries, projects }) => {
            let state = generate_scale_fixture(entries, projects);
            let mut clock = ClockCache::new();
            let _ = build_main_timeline(
                MainTimelineInput {
                    ledger: &state.ledger,
                    threads: &state.threads,
                    topics: &state.topics,
                    topic_filters: &[],
                    ledger_tags: &state.ledger_tags,
                    last_seen_seq: Some(entries.saturating_sub(100) as u64),
                    now_ms: Some(1_798_632_100_000),
                },
                &mut clock,
            );
            let t0 = Instant::now();
            let timeline = build_main_timeline(
                MainTimelineInput {
                    ledger: &state.ledger,
                    threads: &state.threads,
                    topics: &state.topics,
                    topic_filters: &[],
                    ledger_tags: &state.ledger_tags,
                    last_seen_seq: Some(entries.saturating_sub(100) as u64),
                    now_ms: Some(1_798_632_100_000),
                },
                &mut clock,
            );
            let timeline_ms = t0.elapsed().as_secs_f64() * 1000.0;

            let t1 = Instant::now();
            let base = build_main_ledger_tree_base(
                &state.threads,
                &state.ledger,
                &state.topics,
                &[],
                Some(1_798_632_100_000),
            );
            let filtered = filter_main_ledger_tree(&base, LedgerFilter::All, "slice 42");
            let ledger_ms = t1.elapsed().as_secs_f64() * 1000.0;

            println!(
                "Scale bench ({entries} entries, {projects} projects): timeline={timeline_ms:.2}ms ({} items), ledger={ledger_ms:.2}ms ({} hits)",
                timeline.len(),
                filtered.len()
            );
            return Ok(());
        }
        None => {}
    }

    install_panic_hook();
    let media_cap = probe_terminal();
    let mut app = if cli.demo {
        App::new_demo(media_cap)
    } else {
        let mut cfg = match pf_client::discover_daemon_with_server(
            cli.url.as_deref(),
            cli.token.as_deref(),
            cli.data_dir.as_deref(),
            cli.server.as_deref(),
        ) {
            Ok(cfg) => cfg,
            Err(err) => return Err(format!("Server selection failed: {err}").into()),
        };
        if is_default_local_launch(
            cli.url.as_deref(),
            cli.server.as_deref(),
            &cfg.base_url,
            &cfg.source,
        ) && !probe_daemon_health(&cfg.base_url, cfg.token.as_deref()).await
        {
            match start_local_daemon_bounded(cli.data_dir.as_deref()).await {
                Ok(()) => {
                    // Re-discover so we pick up whatever port fkd wrote into daemon.json.
                    if let Ok(refreshed) = pf_client::discover_daemon_with_server(
                        cli.url.as_deref(),
                        cli.token.as_deref(),
                        cli.data_dir.as_deref(),
                        cli.server.as_deref(),
                    ) {
                        cfg = refreshed;
                    }
                    let deadline = Instant::now() + Duration::from_secs(3);
                    while Instant::now() < deadline
                        && !probe_daemon_health(&cfg.base_url, cfg.token.as_deref()).await
                    {
                        tokio::time::sleep(Duration::from_millis(120)).await;
                        if let Ok(refreshed) = pf_client::discover_daemon_with_server(
                            cli.url.as_deref(),
                            cli.token.as_deref(),
                            cli.data_dir.as_deref(),
                            cli.server.as_deref(),
                        ) {
                            cfg = refreshed;
                        }
                    }
                }
                Err(hint) => {
                    eprintln!("{hint}");
                }
            }
        }
        let client = FkdClient::new(cfg.base_url, cfg.token)?;
        App::new_live(client, media_cap).await
    };
    if let Some(server) = cli.server.as_deref() {
        app.mark_active_server_for_display(server);
    }
    if let Some(theme) = cli.theme {
        app.theme = match theme {
            CliTheme::Dark => Theme::dark(),
            CliTheme::Light => Theme::light(),
        };
    }

    let mut guard = TerminalGuard::new();
    guard.enter()?;
    let backend = CrosstermBackend::new(stdout());
    let mut terminal = Terminal::new(backend)?;
    terminal.clear()?;
    let res = app.run(&mut terminal).await;
    terminal.show_cursor()?;
    res?;
    Ok(())
}
