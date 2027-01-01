//! `MediaBackend` trait and `tgk-protocol` encoder implementation with
//! `tmux` DCS passthrough (`\x1bPtmux;...\x1b\\`) and Unicode placeholder placement.

use tgk_protocol::kitty::{
    Delete, ImageId, Medium, Pixels, Placement, PlacementId, Quiet, Transmit,
};
use tgk_protocol::placeholder::Writer as PlaceholderWriter;
use tgk_protocol::sequence::{self, Framing};
use thiserror::Error;

use crate::probe::{GraphicsMode, MediaCapability};

#[derive(Debug, Error)]
pub enum MediaError {
    #[error("invalid image id: {0}")]
    InvalidImageId(u32),

    #[error("invalid placeholder dimensions {cols}x{rows}")]
    InvalidDimensions { cols: u16, rows: u16 },

    #[error("image decode failed: {0}")]
    DecodeFailed(String),
}

/// Active image placement inside a reserved terminal cell rect.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CellPlacement {
    pub image_id: u32,
    pub col: u16,
    pub row: u16,
    pub cols: u16,
    pub rows: u16,
}

pub trait MediaBackend {
    fn capability(&self) -> &MediaCapability;

    /// Returns the framing mode (`Direct` or `Tmux` DCS passthrough).
    fn framing(&self) -> Framing {
        if self.capability().in_tmux {
            Framing::Tmux
        } else {
            Framing::Direct
        }
    }

    /// Encodes a Kitty graphics upload + virtual/direct placement sequence for inline RGBA pixels.
    fn encode_rgba_placement(
        &self,
        image_id: u32,
        width_px: u32,
        height_px: u32,
        cols: u16,
        rows: u16,
        rgba: &[u8],
    ) -> Result<Vec<u8>, MediaError>;

    /// Encodes a Kitty graphics upload + placement for compressed PNG bytes (ideal for SSH).
    fn encode_png_placement(
        &self,
        image_id: u32,
        cols: u16,
        rows: u16,
        png_bytes: &[u8],
    ) -> Result<Vec<u8>, MediaError>;

    /// Builds Unicode placeholder rows (`U+10EEEE`) for `tmux`-safe cell reservation.
    fn build_placeholder_rows(
        &self,
        image_id: u32,
        cols: u16,
        rows: u16,
    ) -> Result<Vec<String>, MediaError>;

    /// Encodes cursor-addressed Unicode placeholder rows strictly inside `(col, row, cols, rows)`
    /// wrapped in synchronized output updates (`CSI ? 2026 h` ... `CSI ? 2026 l`).
    fn encode_placeholder_rect(&self, placement: CellPlacement) -> Result<Vec<u8>, MediaError>;

    /// Encodes a Kitty delete command for an off-screen/evicted image ID.
    fn encode_delete_image(&self, image_id: u32) -> Result<Vec<u8>, MediaError>;

    /// Encodes delete commands for multiple evicted/unmounted image IDs.
    fn encode_delete_batch(&self, image_ids: &[u32]) -> Result<Vec<u8>, MediaError> {
        let mut out = Vec::new();
        for &id in image_ids {
            out.extend_from_slice(&self.encode_delete_image(id)?);
        }
        Ok(out)
    }
}

/// Concrete backend powered by `tgk-protocol =0.2.1` (zero runtime deps, no unsafe).
#[derive(Debug, Clone)]
pub struct ProtocolMediaBackend {
    capability: MediaCapability,
}

impl ProtocolMediaBackend {
    pub fn new(capability: MediaCapability) -> Self {
        Self { capability }
    }

    /// Convenience helper wrapping an arbitrary escape sequence in `tmux` DCS passthrough
    /// (`\x1bPtmux;...\x1b\\`) with doubled inner `ESC` bytes.
    pub fn wrap_tmux_passthrough(raw: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(raw.len() + 16);
        Framing::Tmux.write(&mut out, |buf| buf.extend_from_slice(raw));
        out
    }

    fn build_placement(&self, cols: u16, rows: u16) -> Placement {
        let mut placement = Placement::new()
            .id(PlacementId::ONE)
            .keep_cursor()
            .cells(u32::from(cols), u32::from(rows));
        // Virtual placements pair with Unicode placeholders (`U+10EEEE`) so images stay
        // strictly bounded inside reserved ratatui cells across redraws and tmux panes.
        if self.capability.mode == GraphicsMode::UnicodePlaceholder || self.capability.in_tmux {
            placement = placement.virtual_placement();
        }
        placement
    }
}

impl MediaBackend for ProtocolMediaBackend {
    fn capability(&self) -> &MediaCapability {
        &self.capability
    }

    fn encode_rgba_placement(
        &self,
        image_id: u32,
        width_px: u32,
        height_px: u32,
        cols: u16,
        rows: u16,
        rgba: &[u8],
    ) -> Result<Vec<u8>, MediaError> {
        if !self.capability.mode.supports_pixels() {
            return Ok(Vec::new());
        }
        let id = ImageId::new(image_id).ok_or(MediaError::InvalidImageId(image_id))?;
        let pixels = Pixels::rgba(width_px, height_px, Medium::Inline(rgba));
        let placement = self.build_placement(cols, rows);
        let mut out = Vec::new();
        Transmit::new(id, pixels)
            .display(placement)
            .quiet(Quiet::ErrorsOnly)
            .framing(self.framing())
            .encode(&mut out);
        Ok(out)
    }

    fn encode_png_placement(
        &self,
        image_id: u32,
        cols: u16,
        rows: u16,
        png_bytes: &[u8],
    ) -> Result<Vec<u8>, MediaError> {
        if !self.capability.mode.supports_pixels() {
            return Ok(Vec::new());
        }
        let id = ImageId::new(image_id).ok_or(MediaError::InvalidImageId(image_id))?;
        let pixels = Pixels::png(Medium::Inline(png_bytes));
        let placement = self.build_placement(cols, rows);
        let mut out = Vec::new();
        Transmit::new(id, pixels)
            .display(placement)
            .quiet(Quiet::ErrorsOnly)
            .framing(self.framing())
            .encode(&mut out);
        Ok(out)
    }

    fn build_placeholder_rows(
        &self,
        image_id: u32,
        cols: u16,
        rows: u16,
    ) -> Result<Vec<String>, MediaError> {
        let id = ImageId::new(image_id).ok_or(MediaError::InvalidImageId(image_id))?;
        let writer = PlaceholderWriter::new(id, cols, rows)
            .ok_or(MediaError::InvalidDimensions { cols, rows })?;
        let mut result = Vec::with_capacity(usize::from(rows));
        for row_idx in 0..rows {
            let mut buf = Vec::new();
            writer.write_row(row_idx, &mut buf);
            result.push(String::from_utf8_lossy(&buf).into_owned());
        }
        Ok(result)
    }

    fn encode_placeholder_rect(&self, placement: CellPlacement) -> Result<Vec<u8>, MediaError> {
        if !self.capability.mode.supports_pixels() || placement.cols == 0 || placement.rows == 0 {
            return Ok(Vec::new());
        }
        let id = ImageId::new(placement.image_id)
            .ok_or(MediaError::InvalidImageId(placement.image_id))?;
        let writer = PlaceholderWriter::new(id, placement.cols, placement.rows).ok_or(
            MediaError::InvalidDimensions {
                cols: placement.cols,
                rows: placement.rows,
            },
        )?;
        let mut out = Vec::new();
        sequence::begin_synchronized_update(&mut out);
        for row_idx in 0..placement.rows {
            sequence::cursor_to(
                &mut out,
                placement.col,
                placement.row.saturating_add(row_idx),
            );
            writer.write_row(row_idx, &mut out);
        }
        sequence::end_synchronized_update(&mut out);
        Ok(out)
    }

    fn encode_delete_image(&self, image_id: u32) -> Result<Vec<u8>, MediaError> {
        if !self.capability.mode.supports_pixels() {
            return Ok(Vec::new());
        }
        let id = ImageId::new(image_id).ok_or(MediaError::InvalidImageId(image_id))?;
        let mut out = Vec::new();
        Delete::image(id)
            .free()
            .quiet(Quiet::ErrorsOnly)
            .framing(self.framing())
            .encode(&mut out);
        Ok(out)
    }
}

/// No-op backend for headless tests or terminals without graphics support.
#[derive(Debug, Clone)]
pub struct TextOnlyBackend {
    capability: MediaCapability,
}

impl Default for TextOnlyBackend {
    fn default() -> Self {
        Self {
            capability: MediaCapability {
                mode: GraphicsMode::TextOnly,
                terminal: "text".to_string(),
                in_tmux: false,
                over_ssh: false,
                tmux_passthrough_hint: None,
            },
        }
    }
}

impl MediaBackend for TextOnlyBackend {
    fn capability(&self) -> &MediaCapability {
        &self.capability
    }

    fn encode_rgba_placement(
        &self,
        _image_id: u32,
        _width_px: u32,
        _height_px: u32,
        _cols: u16,
        _rows: u16,
        _rgba: &[u8],
    ) -> Result<Vec<u8>, MediaError> {
        Ok(Vec::new())
    }

    fn encode_png_placement(
        &self,
        _image_id: u32,
        _cols: u16,
        _rows: u16,
        _png_bytes: &[u8],
    ) -> Result<Vec<u8>, MediaError> {
        Ok(Vec::new())
    }

    fn build_placeholder_rows(
        &self,
        _image_id: u32,
        cols: u16,
        rows: u16,
    ) -> Result<Vec<String>, MediaError> {
        let blank = " ".repeat(usize::from(cols));
        Ok(vec![blank; usize::from(rows)])
    }

    fn encode_placeholder_rect(&self, _placement: CellPlacement) -> Result<Vec<u8>, MediaError> {
        Ok(Vec::new())
    }

    fn encode_delete_image(&self, _image_id: u32) -> Result<Vec<u8>, MediaError> {
        Ok(Vec::new())
    }
}
