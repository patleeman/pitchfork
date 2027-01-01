use pf_media::{
    GraphicsMode, MediaBackend, MediaCache, MediaCapability, ProtocolMediaBackend, TextOnlyBackend,
};

#[test]
fn protocol_backend_encodes_kitty_upload_placeholder_and_delete() {
    let cap = MediaCapability {
        mode: GraphicsMode::KittyInline,
        terminal: "Rex".into(),
        in_tmux: false,
        over_ssh: true,
        tmux_passthrough_hint: None,
    };
    let backend = ProtocolMediaBackend::new(cap);
    let rgba = [255_u8, 0, 0, 255, 0, 255, 0, 255];
    let upload = backend
        .encode_rgba_placement(42, 2, 1, 6, 3, &rgba)
        .expect("encode upload");
    assert!(upload.starts_with(b"\x1b_G"), "expected Kitty APC header");
    assert!(upload.ends_with(b"\x1b\\"), "expected ST terminator");

    let rows = backend
        .build_placeholder_rows(42, 4, 2)
        .expect("placeholder rows");
    assert_eq!(rows.len(), 2);
    assert!(rows[0].contains('\u{10EEEE}'));

    let delete = backend.encode_delete_image(42).expect("encode delete");
    assert!(delete.starts_with(b"\x1b_Ga=d"));
}

#[test]
fn text_only_backend_emits_no_graphics_escapes() {
    let backend = TextOnlyBackend::default();
    let upload = backend
        .encode_rgba_placement(1, 1, 1, 2, 2, &[0, 0, 0, 255])
        .expect("noop upload");
    assert!(upload.is_empty());
    let rows = backend.build_placeholder_rows(1, 3, 2).expect("blank rows");
    assert_eq!(rows, vec!["   ", "   "]);
}

#[test]
fn media_cache_enforces_lru_budget() {
    let mut cache = MediaCache::new(100);
    let (id1, ev1) = cache.insert("img_a", 60);
    assert!(ev1.is_empty());
    let (id2, ev2) = cache.insert("img_b", 60);
    assert_eq!(ev2, vec![id1]);
    assert_ne!(id1, id2);
    assert_eq!(cache.stats().resident_bytes, 60);
    let cleared = cache.clear();
    assert_eq!(cleared, vec![id2]);
    assert_eq!(cache.stats().entries, 0);
}

#[test]
fn tmux_passthrough_wraps_kitty_transmit_and_delete() {
    let cap = MediaCapability {
        mode: GraphicsMode::UnicodePlaceholder,
        terminal: "Rex".into(),
        in_tmux: true,
        over_ssh: false,
        tmux_passthrough_hint: Some("set -g allow-passthrough on".into()),
    };
    let backend = ProtocolMediaBackend::new(cap);
    let png = pf_media::generate_demo_thumbnail_png(64, 36, 1);
    let upload = backend
        .encode_png_placement(7, 8, 4, &png)
        .expect("png upload in tmux");
    assert!(upload.starts_with(b"\x1bPtmux;"), "expected tmux DCS start");
    assert!(upload.ends_with(b"\x1b\\"), "expected ST end");
    assert!(
        upload.windows(2).any(|w| w == b"\x1b\x1b"),
        "inner ESC bytes must be doubled for tmux passthrough"
    );

    let del = backend.encode_delete_image(7).expect("delete in tmux");
    assert!(del.starts_with(b"\x1bPtmux;\x1b\x1b_Ga=d"));

    let rect_bytes = backend
        .encode_placeholder_rect(pf_media::CellPlacement {
            image_id: 7,
            col: 10,
            row: 5,
            cols: 6,
            rows: 3,
        })
        .expect("placeholder rect");
    assert!(rect_bytes.starts_with(b"\x1b[?2026h"));
    assert!(rect_bytes.ends_with(b"\x1b[?2026l"));
    let as_str = String::from_utf8_lossy(&rect_bytes);
    assert!(
        as_str.contains("\x1b[6;11H"),
        "row 5 col 10 -> 1-based 6;11H"
    );
    assert!(as_str.contains('\u{10EEEE}'));
}

#[test]
fn decode_and_fit_preserves_aspect_and_downscales() {
    let png = pf_media::generate_demo_thumbnail_png(320, 160, 2);
    let decoded = pf_media::decode_and_fit(&png, 10, 10, 8, 16).expect("decode png");
    assert_eq!(decoded.width, 80, "10 cols * 8 px caps width");
    assert_eq!(decoded.height, 40, "2:1 aspect preserved");
    assert_eq!(decoded.rgba.len(), 80 * 40 * 4);

    let (cols, rows) = pf_media::fit_cells(320, 160, 20, 10, 8, 16);
    assert!((1..=20).contains(&cols));
    assert!((1..=10).contains(&rows));
}

#[test]
fn cached_placement_evicts_and_removes_by_key() {
    let mut cache = MediaCache::new(30);
    let p1 = pf_media::CachedPlacement {
        image_id: cache.allocate_id(),
        width_px: 10,
        height_px: 10,
        cols: 2,
        rows: 2,
        transmit_bytes: vec![1; 20],
    };
    let (id1, ev1) = cache.insert_placement("a", p1);
    assert!(ev1.is_empty());
    let p2 = pf_media::CachedPlacement {
        image_id: cache.allocate_id(),
        width_px: 10,
        height_px: 10,
        cols: 2,
        rows: 2,
        transmit_bytes: vec![2; 20],
    };
    let (id2, ev2) = cache.insert_placement("b", p2);
    assert_eq!(ev2, vec![id1]);
    assert!(cache.get_placement("b").is_some());
    assert_eq!(cache.remove("b"), Some(id2));
    assert_eq!(cache.stats().entries, 0);
}

#[test]
fn cache_refuses_single_item_larger_than_budget() {
    let mut cache = MediaCache::new(10);
    let oversized = pf_media::CachedPlacement {
        image_id: cache.allocate_id(),
        width_px: 100,
        height_px: 100,
        cols: 4,
        rows: 4,
        transmit_bytes: vec![7; 64],
    };
    let (_id, _ev) = cache.insert_placement("huge", oversized);
    assert_eq!(cache.stats().entries, 0);
    assert_eq!(cache.stats().resident_bytes, 0);
    assert!(cache.get_placement("huge").is_none());
}

#[test]
fn decode_rejects_oversized_encoded_bytes() {
    let huge = vec![0_u8; pf_media::decode::MAX_ENCODED_IMAGE_BYTES + 1];
    assert!(pf_media::decode_and_fit(&huge, 8, 8, 8, 16).is_err());
}
