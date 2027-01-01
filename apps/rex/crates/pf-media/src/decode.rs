//! Pure-Rust PNG/JPEG decoding and aspect-preserving downscaling for terminal cells.

use std::io::Cursor;

use image::imageops::FilterType;
use image::{ImageFormat, Rgba, RgbaImage};

use crate::backend::MediaError;

/// Default cell pixel dimensions used when terminal pixel-size queries are unavailable.
pub const DEFAULT_CELL_WIDTH_PX: u32 = 8;
pub const DEFAULT_CELL_HEIGHT_PX: u32 = 16;
/// Safety ceilings checked before decoding pixel buffers.
pub const MAX_IMAGE_DIM_PX: u32 = 8_192;
pub const MAX_IMAGE_TOTAL_PIXELS: u64 = 25_000_000;
pub const MAX_ENCODED_IMAGE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedImage {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// Decodes PNG or JPEG bytes and downscales preserving aspect ratio to fit within
/// `(target_cols * cell_w_px, target_rows * cell_h_px)`.
/// Enforces strict byte and dimension caps prior to decoding pixels.
pub fn decode_and_fit(
    bytes: &[u8],
    target_cols: u16,
    target_rows: u16,
    cell_w_px: u32,
    cell_h_px: u32,
) -> Result<DecodedImage, MediaError> {
    if target_cols == 0 || target_rows == 0 {
        return Err(MediaError::InvalidDimensions {
            cols: target_cols,
            rows: target_rows,
        });
    }
    if bytes.len() > MAX_ENCODED_IMAGE_BYTES {
        return Err(MediaError::DecodeFailed(format!(
            "encoded image exceeds {MAX_ENCODED_IMAGE_BYTES} byte limit"
        )));
    }
    let reader = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| MediaError::DecodeFailed(e.to_string()))?;
    let (src_w, src_h) = reader
        .into_dimensions()
        .map_err(|e| MediaError::DecodeFailed(e.to_string()))?;
    if src_w == 0
        || src_h == 0
        || src_w > MAX_IMAGE_DIM_PX
        || src_h > MAX_IMAGE_DIM_PX
        || (u64::from(src_w) * u64::from(src_h)) > MAX_IMAGE_TOTAL_PIXELS
    {
        return Err(MediaError::DecodeFailed(format!(
            "image dimensions {src_w}x{src_h} exceed safety limits"
        )));
    }
    let img = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| MediaError::DecodeFailed(e.to_string()))?
        .decode()
        .map_err(|e| MediaError::DecodeFailed(e.to_string()))?;
    let max_w = u32::from(target_cols)
        .saturating_mul(cell_w_px.max(1))
        .max(1);
    let max_h = u32::from(target_rows)
        .saturating_mul(cell_h_px.max(1))
        .max(1);

    let fitted = if img.width() > max_w || img.height() > max_h {
        img.resize(max_w, max_h, FilterType::Triangle)
    } else {
        img
    };
    let rgba_img = fitted.to_rgba8();
    let (width, height) = rgba_img.dimensions();
    Ok(DecodedImage {
        width,
        height,
        rgba: rgba_img.into_raw(),
    })
}

/// Computes the cell rectangle `(cols, rows)` that best fits an image of `(width_px, height_px)`
/// inside `(max_cols, max_rows)` while preserving aspect ratio.
pub fn fit_cells(
    width_px: u32,
    height_px: u32,
    max_cols: u16,
    max_rows: u16,
    cell_w_px: u32,
    cell_h_px: u32,
) -> (u16, u16) {
    if width_px == 0 || height_px == 0 || max_cols == 0 || max_rows == 0 {
        return (0, 0);
    }
    let max_w_px = f64::from(max_cols) * f64::from(cell_w_px.max(1));
    let max_h_px = f64::from(max_rows) * f64::from(cell_h_px.max(1));
    let scale = (max_w_px / f64::from(width_px))
        .min(max_h_px / f64::from(height_px))
        .min(1.0);
    let fit_w_px = (f64::from(width_px) * scale).max(f64::from(cell_w_px.max(1)));
    let fit_h_px = (f64::from(height_px) * scale).max(f64::from(cell_h_px.max(1)));
    let cols = (fit_w_px / f64::from(cell_w_px.max(1)))
        .round()
        .clamp(1.0, f64::from(max_cols)) as u16;
    let rows = (fit_h_px / f64::from(cell_h_px.max(1)))
        .round()
        .clamp(1.0, f64::from(max_rows)) as u16;
    (cols, rows)
}

/// Generates a deterministic crisp wireframe UI thumbnail PNG for offline demo mode
/// and Kitty graphics protocol tests.
pub fn generate_demo_thumbnail_png(width: u32, height: u32, seed: u8) -> Vec<u8> {
    let w = width.max(16);
    let h = height.max(16);
    let mut img = RgbaImage::new(w, h);
    let accent = match seed % 3 {
        0 => [96u8, 165, 250],
        1 => [74u8, 222, 128],
        _ => [251u8, 191, 36],
    };
    let sidebar_w = (w / 5).max(4);
    let header_h = (h / 7).max(3);

    for (x, y, px) in img.enumerate_pixels_mut() {
        let mut color = if x < sidebar_w {
            [22, 26, 33, 255]
        } else if y < header_h {
            [28, 33, 42, 255]
        } else {
            let grad = ((y.saturating_mul(14)) / h) as u8;
            [16 + grad / 2, 19 + grad / 2, 25 + grad, 255]
        };
        // Subtle borders
        if x == sidebar_w || y == header_h || x == 0 || y == 0 || x == w - 1 || y == h - 1 {
            color = [52, 60, 74, 255];
        }
        // Accent pill in header & wireframe cards
        if y >= 2 && y < header_h.saturating_sub(1) && x >= sidebar_w + 4 && x < sidebar_w + w / 5 {
            color = [accent[0], accent[1], accent[2], 255];
        }
        if x >= sidebar_w + 6 && x < w.saturating_sub(6) {
            let card_y1 = header_h + 6;
            let card_y2 = header_h + h / 3;
            let card_y3 = card_y2 + 6;
            let card_y4 = (h * 4) / 5;
            if (y >= card_y1 && y < card_y2) || (y >= card_y3 && y < card_y4) {
                color = [32, 38, 48, 255];
            }
        }
        *px = Rgba(color);
    }

    let mut out = Vec::new();
    let _ = img.write_to(&mut Cursor::new(&mut out), ImageFormat::Png);
    out
}
