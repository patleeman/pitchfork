// Built-in HTML screen previews used only in ?demo=1 preview mode.

export const DEMO_DESIGN_HTML: Record<string, string> = {
  "scr-main": `<!doctype html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box;margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,sans-serif}
    body{background:#12171a;color:#e3ecee;height:100vh;display:flex;flex-direction:column;font-size:12px}
    .bar{height:34px;border-bottom:1px solid #243035;display:flex;align-items:center;padding:0 12px;gap:8px;background:#161d21}
    .dots{display:flex;gap:5px}.dots i{width:9px;height:9px;border-radius:50%;background:#3a484e}
    .body{flex:1;display:flex;position:relative;overflow:hidden}
    .chat{flex:1;padding:18px 26px;display:flex;flex-direction:column;gap:12px}
    .u{align-self:flex-end;background:#1f2a30;padding:8px 12px;border-radius:6px;max-width:75%;border:1px solid #2c3a42}
    .a{color:#c9d6da;line-height:1.5;max-width:85%}
    .card{background:#182025;border:1px solid #26333a;border-radius:6px;padding:10px 12px;display:flex;justify-content:space-between;align-items:center}
    .tag{color:#de8855;font-size:11px;font-weight:600}
    .foot{height:22px;border-top:1px solid #243035;display:flex;justify-content:space-between;align-items:center;padding:0 10px;font-size:10px;color:#7d9199;background:#151b1f}
  </style></head><body>
    <div class="bar"><div class="dots"><i></i><i></i><i></i></div><strong>Main</strong><span style="color:#7d9199">⌄</span></div>
    <div class="body"><div class="chat">
      <div class="u">Verify the thin transcript scrollbar stays subtle in all split layouts.</div>
      <div class="a">Restored the subtle native thin scrollbar with zero right-edge overlay chrome.</div>
      <div class="card"><span>Worker · Canvas zoom physics</span><span class="tag">running</span></div>
    </div></div>
    <div class="foot"><span>● fkd · atlas · 4ms · #19074</span><span>2 workers · 3 tasks</span></div>
  </body></html>`,
  "scr-bench": `<!doctype html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box;margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,sans-serif}
    body{background:#12171a;color:#e3ecee;height:100vh;display:flex;flex-direction:column;font-size:12px}
    .bar{height:34px;border-bottom:1px solid #243035;display:flex;align-items:flex-end;background:#161d21;padding:0 10px;gap:2px}
    .tab{height:28px;padding:0 12px;display:flex;align-items:center;gap:6px;border-radius:5px 5px 0 0;color:#8aa0a8;font-size:11px}
    .tab.on{background:#12171a;color:#e8f0f2;border:1px solid #243035;border-bottom:0;margin-bottom:-1px}
    .dot{width:6px;height:6px;border-radius:50%;background:#e0a448}
    .split{flex:1;display:grid;grid-template-columns:1fr 1.15fr}
    .pane{padding:18px 20px;border-right:1px solid #243035}
    .doc{padding:18px 22px;background:#12171a}
    h2{font-size:15px;margin-bottom:8px}p{color:#a9bac0;line-height:1.55;margin-bottom:10px}
    .bub{display:inline-flex;gap:8px;background:#1d272c;border:1px solid #304048;border-radius:5px;padding:4px 8px;font-size:11px;margin-bottom:10px;box-shadow:0 6px 18px rgba(0,0,0,.35)}
    .hl{background:rgba(224,164,72,.22);border-bottom:1.5px solid #e0a448;padding:0 2px}
  </style></head><body>
    <div class="bar"><div class="tab on"><span class="dot"></span>Desktop Spec</div><div class="tab">Design Canvas</div><div class="tab">Wiki</div></div>
    <div class="split">
      <div class="pane"><h2>Main</h2><p>Inline review bar collects both Page text notes and Design canvas pins into one payload.</p></div>
      <div class="doc"><div class="bub"><strong>B</strong><em>I</em><span>Code</span><span style="color:#e0a448">Comment</span></div>
        <h2>Workbench Architecture</h2><p>Selecting any span reveals a <span class="hl">floating selection bubble bar</span> with zero static formatting chrome.</p>
      </div>
    </div>
  </body></html>`,
  "scr-light": `<!doctype html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box;margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,sans-serif}
    body{background:#f6f8f9;color:#1e2930;height:100vh;display:flex;flex-direction:column;font-size:12px}
    .bar{height:34px;border-bottom:1px solid #dce3e7;display:flex;align-items:center;padding:0 12px;justify-content:space-between;background:#eef2f4}
    .grid{flex:1;padding:18px;display:grid;grid-template-columns:repeat(2,1fr);gap:10px}
    .card{background:#fff;border:1px solid #dce3e7;border-radius:6px;padding:12px;display:flex;flex-direction:column;gap:6px}
    .sw{height:24px;border-radius:4px;display:flex;overflow:hidden;border:1px solid rgba(0,0,0,.08)}
    .sw i{flex:1}
    b{font-size:12px}small{color:#61717a;font-size:11px}
  </style></head><body>
    <div class="bar"><strong>Settings · Appearance</strong><span style="color:#b85c2d;font-weight:600">Mist-Chalk</span></div>
    <div class="grid">
      <div class="card"><div class="sw"><i style="background:#172024"></i><i style="background:#202b30"></i><i style="background:#d97942"></i></div><b>Mineral Dusk</b><small>Petrol slate</small></div>
      <div class="card" style="border-color:#b85c2d"><div class="sw"><i style="background:#f6f8f9"></i><i style="background:#eaeff2"></i><i style="background:#b85c2d"></i></div><b>Mist-Chalk</b><small>Mineral daylight</small></div>
      <div class="card"><div class="sw"><i style="background:#141a2b"></i><i style="background:#1d253b"></i><i style="background:#7dbde8"></i></div><b>Midnight Cobalt</b><small>Obsidian navy</small></div>
      <div class="card"><div class="sw"><i style="background:#16211c"></i><i style="background:#1f2d26"></i><i style="background:#7bc49d"></i></div><b>Nordic Spruce</b><small>Pine charcoal</small></div>
    </div>
  </body></html>`,
};
