//! High-contrast neutral color tokens for dark and light terminals.
//! Every semantic foreground/background pair meets WCAG AA (>= 4.5:1).

use ratatui::style::Color;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThemeKind {
    Dark,
    Light,
}

#[derive(Debug, Clone, Copy)]
pub struct Theme {
    pub kind: ThemeKind,
    pub bg: Color,
    pub surface: Color,
    pub sidebar_bg: Color,
    pub active_bg: Color,
    pub border: Color,
    pub text: Color,
    pub heading: Color,
    pub muted: Color,
    pub subtle: Color,
    pub accent: Color,
    pub on_accent: Color,
    pub success: Color,
    pub warning: Color,
    pub danger: Color,
    pub info: Color,
}

impl Theme {
    pub fn dark() -> Self {
        Self {
            kind: ThemeKind::Dark,
            bg: Color::Rgb(16, 18, 22),
            surface: Color::Rgb(24, 27, 33),
            sidebar_bg: Color::Rgb(19, 22, 27),
            active_bg: Color::Rgb(34, 42, 54),
            border: Color::Rgb(56, 64, 78),
            text: Color::Rgb(226, 232, 240),
            heading: Color::Rgb(248, 250, 252),
            muted: Color::Rgb(176, 186, 200),
            subtle: Color::Rgb(148, 160, 178),
            accent: Color::Rgb(96, 165, 250),
            on_accent: Color::Rgb(11, 15, 25),
            success: Color::Rgb(74, 222, 128),
            warning: Color::Rgb(251, 191, 36),
            danger: Color::Rgb(252, 129, 129),
            info: Color::Rgb(72, 198, 252),
        }
    }

    pub fn light() -> Self {
        Self {
            kind: ThemeKind::Light,
            bg: Color::Rgb(248, 250, 252),
            surface: Color::Rgb(241, 245, 249),
            sidebar_bg: Color::Rgb(237, 242, 247),
            active_bg: Color::Rgb(219, 234, 254),
            border: Color::Rgb(186, 198, 214),
            text: Color::Rgb(15, 23, 42),
            heading: Color::Rgb(9, 14, 26),
            muted: Color::Rgb(51, 65, 85),
            subtle: Color::Rgb(71, 85, 105),
            accent: Color::Rgb(29, 78, 216),
            on_accent: Color::Rgb(255, 255, 255),
            success: Color::Rgb(21, 114, 52),
            warning: Color::Rgb(146, 64, 14),
            danger: Color::Rgb(185, 28, 28),
            info: Color::Rgb(3, 95, 148),
        }
    }

    pub fn toggle(self) -> Self {
        match self.kind {
            ThemeKind::Dark => Self::light(),
            ThemeKind::Light => Self::dark(),
        }
    }
}

/// Computes WCAG 2.1 contrast ratio between two `Color::Rgb` colors.
pub fn wcag_contrast_ratio(fg: Color, bg: Color) -> f64 {
    let l1 = relative_luminance(fg);
    let l2 = relative_luminance(bg);
    let (hi, lo) = if l1 >= l2 { (l1, l2) } else { (l2, l1) };
    (hi + 0.05) / (lo + 0.05)
}

fn relative_luminance(c: Color) -> f64 {
    let (r, g, b) = match c {
        Color::Rgb(r, g, b) => (r, g, b),
        _ => (0, 0, 0),
    };
    0.2126 * channel_lin(r) + 0.7152 * channel_lin(g) + 0.0722 * channel_lin(b)
}

fn channel_lin(v: u8) -> f64 {
    let s = f64::from(v) / 255.0;
    if s <= 0.03928 {
        s / 12.92
    } else {
        ((s + 0.055) / 1.055).powf(2.4)
    }
}
