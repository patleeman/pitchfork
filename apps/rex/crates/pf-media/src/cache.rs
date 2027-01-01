//! Bounded LRU image-ID allocator, byte-budget accounting (< 64 MB default),
//! and cached encoded Kitty placements.

use std::collections::VecDeque;

/// Default ceiling matching the spec's 64 MB resident placement budget.
pub const DEFAULT_MEDIA_BUDGET_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct CachedPlacement {
    pub image_id: u32,
    pub width_px: u32,
    pub height_px: u32,
    pub cols: u16,
    pub rows: u16,
    pub transmit_bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
struct CacheEntry {
    image_id: u32,
    bytes: usize,
    key: String,
    placement: Option<CachedPlacement>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MediaCacheStats {
    pub entries: usize,
    pub resident_bytes: usize,
    pub budget_bytes: usize,
}

#[derive(Debug)]
pub struct MediaCache {
    next_id: u32,
    budget_bytes: usize,
    resident_bytes: usize,
    entries: VecDeque<CacheEntry>,
}

impl MediaCache {
    pub fn new(budget_bytes: usize) -> Self {
        Self {
            next_id: 1,
            budget_bytes,
            resident_bytes: 0,
            entries: VecDeque::new(),
        }
    }

    pub fn stats(&self) -> MediaCacheStats {
        MediaCacheStats {
            entries: self.entries.len(),
            resident_bytes: self.resident_bytes,
            budget_bytes: self.budget_bytes,
        }
    }

    /// Allocates or promotes an image ID for `key`, returning `(image_id, evicted_ids)`.
    pub fn insert(&mut self, key: impl Into<String>, bytes: usize) -> (u32, Vec<u32>) {
        let key = key.into();
        let mut evicted = Vec::new();
        if let Some(pos) = self.entries.iter().position(|e| e.key == key)
            && let Some(mut existing) = self.entries.remove(pos)
        {
            self.resident_bytes = self.resident_bytes.saturating_sub(existing.bytes);
            existing.bytes = bytes;
            let id = existing.image_id;
            self.resident_bytes = self.resident_bytes.saturating_add(bytes);
            self.entries.push_back(existing);
            self.evict_over_budget(&mut evicted);
            return (id, evicted);
        }

        let image_id = self.next_id;
        self.next_id = self.next_id.checked_add(1).unwrap_or(1);
        if bytes > self.budget_bytes {
            return (image_id, evicted);
        }
        self.resident_bytes = self.resident_bytes.saturating_add(bytes);
        self.entries.push_back(CacheEntry {
            image_id,
            bytes,
            key,
            placement: None,
        });
        self.evict_over_budget(&mut evicted);
        (image_id, evicted)
    }

    /// Stores a fully encoded Kitty placement under `key` and returns `(image_id, evicted_ids)`.
    /// Refuses to retain a single item exceeding `budget_bytes`.
    pub fn insert_placement(
        &mut self,
        key: impl Into<String>,
        placement: CachedPlacement,
    ) -> (u32, Vec<u32>) {
        let key = key.into();
        let bytes = placement.transmit_bytes.len().max(1);
        let mut evicted = Vec::new();
        if let Some(pos) = self.entries.iter().position(|e| e.key == key)
            && let Some(mut existing) = self.entries.remove(pos)
        {
            self.resident_bytes = self.resident_bytes.saturating_sub(existing.bytes);
            if bytes > self.budget_bytes {
                evicted.push(existing.image_id);
                return (placement.image_id, evicted);
            }
            existing.bytes = bytes;
            existing.image_id = placement.image_id;
            existing.placement = Some(placement);
            let id = existing.image_id;
            self.resident_bytes = self.resident_bytes.saturating_add(bytes);
            self.entries.push_back(existing);
            self.evict_over_budget(&mut evicted);
            return (id, evicted);
        }

        let image_id = placement.image_id;
        if bytes > self.budget_bytes {
            return (image_id, evicted);
        }
        self.resident_bytes = self.resident_bytes.saturating_add(bytes);
        self.entries.push_back(CacheEntry {
            image_id,
            bytes,
            key,
            placement: Some(placement),
        });
        self.evict_over_budget(&mut evicted);
        (image_id, evicted)
    }

    /// Allocates the next non-zero Kitty image ID.
    pub fn allocate_id(&mut self) -> u32 {
        let id = self.next_id;
        self.next_id = self.next_id.checked_add(1).unwrap_or(1);
        id
    }

    /// Looks up a cached placement and promotes it to MRU.
    pub fn get_placement(&mut self, key: &str) -> Option<CachedPlacement> {
        let pos = self.entries.iter().position(|e| e.key == key)?;
        let entry = self.entries.remove(pos)?;
        let cloned = entry.placement.clone();
        self.entries.push_back(entry);
        cloned
    }

    /// Removes a specific key (e.g. when a design thumbnail revision changes) and returns its ID.
    pub fn remove(&mut self, key: &str) -> Option<u32> {
        let pos = self.entries.iter().position(|e| e.key == key)?;
        let removed = self.entries.remove(pos)?;
        self.resident_bytes = self.resident_bytes.saturating_sub(removed.bytes);
        Some(removed.image_id)
    }

    /// Removes every cache entry whose key starts with `prefix`, returning their image IDs.
    pub fn remove_by_prefix(&mut self, prefix: &str) -> Vec<u32> {
        let mut removed = Vec::new();
        let mut kept = VecDeque::with_capacity(self.entries.len());
        while let Some(entry) = self.entries.pop_front() {
            if entry.key.starts_with(prefix) {
                self.resident_bytes = self.resident_bytes.saturating_sub(entry.bytes);
                removed.push(entry.image_id);
            } else {
                kept.push_back(entry);
            }
        }
        self.entries = kept;
        removed
    }

    pub fn clear(&mut self) -> Vec<u32> {
        self.resident_bytes = 0;
        self.entries.drain(..).map(|e| e.image_id).collect()
    }

    fn evict_over_budget(&mut self, evicted: &mut Vec<u32>) {
        while self.resident_bytes > self.budget_bytes && !self.entries.is_empty() {
            if let Some(old) = self.entries.pop_front() {
                self.resident_bytes = self.resident_bytes.saturating_sub(old.bytes);
                evicted.push(old.image_id);
            }
        }
    }
}

impl Default for MediaCache {
    fn default() -> Self {
        Self::new(DEFAULT_MEDIA_BUDGET_BYTES)
    }
}
