//! Coordinates non-blocking image decoding via `pf-media` (strictly off the UI
//! thread via `tokio::task::spawn_blocking`), bounded 64 MB LRU placement caching,
//! bounded 32 MB LRU raw image byte caching, Kitty graphics transmission (with `tmux`
//! DCS passthrough), Unicode placeholder rendering strictly inside reserved `ratatui`
//! cells, and explicit Kitty delete commands whenever placements scroll out, resize,
//! are invalidated, or are evicted.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{self, Write};

use pf_media::{
    CachedPlacement, CellPlacement, MediaBackend, MediaCache, MediaCapability, ProtocolMediaBackend,
};
use ratatui::layout::Rect;

/// Ceiling for raw downloaded PNG/JPEG bytes retained outside `MediaCache` (32 MiB).
pub const MAX_RAW_MEDIA_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct MediaSlot {
    pub key: String,
    pub design_id: Option<String>,
    pub thumbnail_rev: Option<String>,
    pub rect: Rect,
    pub seed: u8,
}

#[derive(Debug)]
pub struct MediaOverlayManager {
    pub backend: ProtocolMediaBackend,
    pub cache: MediaCache,
    /// Bounded LRU raw PNG/JPEG bytes fetched asynchronously from fkd (or demo generator / zoom target).
    pub raw_bytes: HashMap<String, Vec<u8>>,
    raw_order: VecDeque<String>,
    raw_resident_bytes: usize,
    raw_budget_bytes: usize,
    /// Keys currently being fetched/decoded off the UI thread.
    pub inflight: HashSet<String>,
    /// Currently visible image IDs placed on the terminal screen.
    active_ids: HashMap<String, u32>,
    /// Evicted / invalidated / replaced Kitty image IDs waiting to be flushed to the terminal.
    pending_deletes: Vec<u32>,
}

impl MediaOverlayManager {
    pub fn new(capability: MediaCapability) -> Self {
        Self::with_raw_budget(capability, MAX_RAW_MEDIA_BYTES)
    }

    pub fn with_raw_budget(capability: MediaCapability, raw_budget_bytes: usize) -> Self {
        Self {
            backend: ProtocolMediaBackend::new(capability),
            cache: MediaCache::default(),
            raw_bytes: HashMap::new(),
            raw_order: VecDeque::new(),
            raw_resident_bytes: 0,
            raw_budget_bytes,
            inflight: HashSet::new(),
            active_ids: HashMap::new(),
            pending_deletes: Vec::new(),
        }
    }

    pub fn capability(&self) -> &MediaCapability {
        self.backend.capability()
    }

    pub fn raw_resident_bytes(&self) -> usize {
        self.raw_resident_bytes
    }

    /// Reads raw bytes for `key` and refreshes its LRU recency so hot entries survive eviction.
    pub fn get_raw_bytes(&mut self, key: &str) -> Option<Vec<u8>> {
        let bytes = self.raw_bytes.get(key)?.clone();
        if let Some(pos) = self.raw_order.iter().position(|k| k == key) {
            self.raw_order.remove(pos);
            self.raw_order.push_back(key.to_string());
        }
        Some(bytes)
    }

    /// Inserts raw encoded bytes under `key`, evicting LRU entries whenever total exceeds budget.
    /// Refuses to retain a single item exceeding `raw_budget_bytes`.
    pub fn store_raw_bytes(&mut self, key: impl Into<String>, bytes: Vec<u8>) {
        let key = key.into();
        if let Some(old) = self.raw_bytes.remove(&key) {
            self.raw_resident_bytes = self.raw_resident_bytes.saturating_sub(old.len());
            self.raw_order.retain(|k| k != &key);
        }
        if bytes.len() > self.raw_budget_bytes {
            return;
        }
        while self.raw_resident_bytes.saturating_add(bytes.len()) > self.raw_budget_bytes
            && let Some(oldest) = self.raw_order.pop_front()
        {
            if let Some(removed) = self.raw_bytes.remove(&oldest) {
                self.raw_resident_bytes = self.raw_resident_bytes.saturating_sub(removed.len());
            }
        }
        self.raw_resident_bytes = self.raw_resident_bytes.saturating_add(bytes.len());
        self.raw_order.push_back(key.clone());
        self.raw_bytes.insert(key, bytes);
    }

    /// Queues invalidated image IDs for deletion on the next flush so Kitty never leaks them.
    pub fn invalidate_design(&mut self, design_id: &str) -> Vec<u32> {
        let prefixes = [
            format!("design_thumb:{design_id}:"),
            format!("zoom:{design_id}:"),
        ];
        let drop_keys: Vec<String> = self
            .raw_bytes
            .keys()
            .filter(|k| prefixes.iter().any(|p| k.starts_with(p)))
            .cloned()
            .collect();
        for k in drop_keys {
            if let Some(removed) = self.raw_bytes.remove(&k) {
                self.raw_resident_bytes = self.raw_resident_bytes.saturating_sub(removed.len());
            }
            self.raw_order.retain(|rk| rk != &k);
        }
        self.inflight
            .retain(|k| !prefixes.iter().any(|p| k.starts_with(p)));
        let mut deleted = Vec::new();
        let keys: Vec<String> = self
            .active_ids
            .keys()
            .filter(|k| prefixes.iter().any(|p| k.starts_with(p)))
            .cloned()
            .collect();
        for k in keys {
            if let Some(id) = self.active_ids.remove(&k) {
                deleted.push(id);
            }
        }
        for p in &prefixes {
            deleted.extend(self.cache.remove_by_prefix(p));
        }
        deleted.sort_unstable();
        deleted.dedup();
        self.pending_deletes.extend(deleted.iter().copied());
        deleted
    }

    /// Stores a placement produced on a background blocking thread and queues any evicted IDs.
    pub fn store_encoded_placement(&mut self, cache_key: String, placement: CachedPlacement) {
        let (_, evicted) = self.cache.insert_placement(cache_key, placement);
        self.pending_deletes.extend(evicted);
    }

    /// Returns whether a placement for `key` at `rect` is already cached.
    pub fn has_cached_placement(&mut self, key: &str, rect: Rect) -> bool {
        let cache_key = format!("{key}@{}x{}", rect.width, rect.height);
        self.cache.get_placement(&cache_key).is_some()
    }

    /// Pure byte generator: reconciles visible `slots` against currently active Kitty image IDs
    /// and cached placements (never decoding on the UI thread!).
    pub fn build_flush_bytes(&mut self, slots: &[MediaSlot]) -> Vec<u8> {
        if !self.backend.capability().mode.supports_pixels() {
            self.pending_deletes.clear();
            return Vec::new();
        }
        let mut out = Vec::new();
        let desired_keys: HashSet<&str> = slots.iter().map(|s| s.key.as_str()).collect();

        // Collect pending invalidation/eviction deletes plus any image IDs that scrolled out.
        let removed_keys: Vec<String> = self
            .active_ids
            .keys()
            .filter(|k| !desired_keys.contains(k.as_str()))
            .cloned()
            .collect();
        let mut to_delete = std::mem::take(&mut self.pending_deletes);
        for k in removed_keys {
            if let Some(id) = self.active_ids.remove(&k) {
                to_delete.push(id);
            }
        }

        // Pre-scan slot replacements (e.g. viewport resize changed placement ID) so superseded
        // active image IDs are explicitly deleted before transmitting replacements.
        let mut to_emit: Vec<(&MediaSlot, CachedPlacement, bool)> = Vec::with_capacity(slots.len());
        for slot in slots {
            if slot.rect.width < 2 || slot.rect.height < 1 {
                continue;
            }
            let cache_key = format!("{}@{}x{}", slot.key, slot.rect.width, slot.rect.height);
            let Some(placement) = self.cache.get_placement(&cache_key) else {
                continue;
            };
            let prev = self.active_ids.get(&slot.key).copied();
            let is_new = prev != Some(placement.image_id);
            if is_new && let Some(old_id) = prev {
                to_delete.push(old_id);
            }
            to_emit.push((slot, placement, is_new));
        }

        to_delete.sort_unstable();
        to_delete.dedup();
        if !to_delete.is_empty()
            && let Ok(bytes) = self.backend.encode_delete_batch(&to_delete)
        {
            out.extend_from_slice(&bytes);
        }

        // Emit cached placements and synchronized Unicode placeholder rows strictly inside rects.
        for (slot, placement, is_new) in to_emit {
            if is_new {
                out.extend_from_slice(&placement.transmit_bytes);
                self.active_ids.insert(slot.key.clone(), placement.image_id);
            }

            let cell_placement = CellPlacement {
                image_id: placement.image_id,
                col: slot.rect.x,
                row: slot.rect.y,
                cols: slot.rect.width,
                rows: slot.rect.height,
            };
            if let Ok(ph) = self.backend.encode_placeholder_rect(cell_placement) {
                out.extend_from_slice(&ph);
            }
        }

        out
    }

    /// Writes pending Kitty transmit/delete + placeholder bytes to stdout when pixel mode is active.
    pub fn flush_to_writer<W: Write>(
        &mut self,
        slots: &[MediaSlot],
        writer: &mut W,
    ) -> io::Result<()> {
        let bytes = self.build_flush_bytes(slots);
        if !bytes.is_empty() {
            writer.write_all(&bytes)?;
            writer.flush()?;
        }
        Ok(())
    }

    /// Clears all resident Kitty image IDs, decoded LRU cache entries, raw
    /// image bytes/LRU order, and pending/inflight keys (used on exit/reset
    /// and server switches).
    pub fn clear_all_bytes(&mut self) -> Vec<u8> {
        self.raw_bytes.clear();
        self.raw_order.clear();
        self.raw_resident_bytes = 0;
        self.inflight.clear();
        let mut ids: Vec<u32> = std::mem::take(&mut self.pending_deletes);
        ids.extend(self.active_ids.drain().map(|(_, id)| id));
        ids.extend(self.cache.clear());
        ids.sort_unstable();
        ids.dedup();
        self.backend.encode_delete_batch(&ids).unwrap_or_default()
    }
}
