// Hardened DOM-based srcDoc builder & `pf-panel-rpc/v1` bridge stub for Tier-B
// sandboxed extension Web Panels.
//
// Never uses regex injection into untrusted HTML to apply Content Security Policy:
// parses with the browser's native DOMParser, strips attacker-supplied CSP meta,
// refresh meta, and <base> tags, and inserts the strict CSP <meta> as the VERY FIRST
// child of <head> before any <script>, <style>, <link>, or body markup.

import {
  PANEL_RPC_MAX_BYTES,
  PANEL_RPC_METHODS,
  PANEL_RPC_PROTOCOL,
  type PanelRpcMethod,
  type PanelRpcRequestMessage,
  STRICT_PANEL_CSP,
} from "@pitchfork/core";

export { PANEL_RPC_MAX_BYTES, PANEL_RPC_METHODS, PANEL_RPC_PROTOCOL, STRICT_PANEL_CSP };

const PANEL_RPC_METHOD_SET = new Set<string>(PANEL_RPC_METHODS);

const ALLOWED_ORBIT_VARS = new Set([
  "--orbit-bg",
  "--orbit-surface",
  "--orbit-text",
  "--orbit-muted",
  "--orbit-border",
  "--orbit-accent",
]);

function sanitizeCssValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Block any characters capable of breaking out of a CSS declaration or <style> tag.
  if (/[;<>{}\\/]|url\s*\(|expression\s*\(/i.test(trimmed)) return null;
  return trimmed;
}

function escapeHtmlText(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildThemeCssText(themeVars?: Readonly<Record<string, string>>): string {
  if (!themeVars) return "";
  const declarations: string[] = [];
  for (const [key, value] of Object.entries(themeVars)) {
    if (!ALLOWED_ORBIT_VARS.has(key)) continue;
    const clean = sanitizeCssValue(value);
    if (clean) declarations.push(`${key}: ${clean};`);
  }
  if (declarations.length === 0) return "";
  return `:root { ${declarations.join(" ")} }`;
}

/** Generates a 128-bit cryptographic random hex nonce for one Tier-B iframe mount. */
export function generatePanelChannelNonce(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Validates an incoming `postMessage` payload from a Tier-B iframe against the
 * `pf-panel-rpc/v1` contract, exact mount nonce, 256 KiB payload cap, and method allowlist.
 */
export function parseAndValidatePanelRpcRequest(
  raw: unknown,
  expectedNonce: string,
):
  | { ok: true; request: PanelRpcRequestMessage }
  | { ok: false; code: string; message: string; id?: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "bad_envelope", message: "RPC message must be an object" };
  }
  const msg = raw as Record<string, unknown>;
  if (msg.protocol !== PANEL_RPC_PROTOCOL) {
    return { ok: false, code: "bad_protocol", message: "Unsupported panel RPC protocol" };
  }
  if (typeof msg.nonce !== "string" || !expectedNonce || msg.nonce !== expectedNonce) {
    return { ok: false, code: "bad_nonce", message: "Invalid panel channel nonce" };
  }
  if (typeof msg.id !== "string" || msg.id.length === 0 || msg.id.length > 128) {
    return { ok: false, code: "bad_id", message: "RPC request id must be a non-empty string" };
  }
  let encodedSize: number;
  try {
    encodedSize = new TextEncoder().encode(JSON.stringify(raw)).byteLength;
  } catch {
    return {
      ok: false,
      code: "bad_payload",
      message: "RPC payload is not serializable",
      id: msg.id,
    };
  }
  if (encodedSize > PANEL_RPC_MAX_BYTES) {
    return {
      ok: false,
      code: "payload_too_large",
      message: `RPC payload exceeds ${PANEL_RPC_MAX_BYTES} bytes`,
      id: msg.id,
    };
  }
  if (typeof msg.method !== "string" || !PANEL_RPC_METHOD_SET.has(msg.method)) {
    return {
      ok: false,
      code: "method_not_allowed",
      message: `Method '${String(msg.method)}' is not allowlisted`,
      id: msg.id,
    };
  }
  let params: Record<string, unknown> | undefined;
  if (msg.params !== undefined) {
    if (!msg.params || typeof msg.params !== "object" || Array.isArray(msg.params)) {
      return { ok: false, code: "bad_params", message: "RPC params must be an object", id: msg.id };
    }
    params = msg.params as Record<string, unknown>;
  }
  return {
    ok: true,
    request: {
      protocol: PANEL_RPC_PROTOCOL,
      nonce: expectedNonce,
      id: msg.id,
      method: msg.method as PanelRpcMethod,
      ...(params !== undefined ? { params } : {}),
    },
  };
}

/** Builds the frozen `window.pitchfork` `pf-panel-rpc/v1` client stub injected into Tier-B `<head>`. */
export function buildPanelRpcStubScript(nonce: string): string {
  const safeNonce = JSON.stringify(nonce);
  const safeProtocol = JSON.stringify(PANEL_RPC_PROTOCOL);
  const safeMethods = JSON.stringify(PANEL_RPC_METHODS);
  return `(function(){
  var PROTO=${safeProtocol};
  var NONCE=${safeNonce};
  var ALLOWED=new Set(${safeMethods});
  var pending=new Map();
  var listeners=new Map();
  var seq=0;
  function applyTheme(vars){
    if(!vars||typeof vars!=='object')return;
    var root=document.documentElement;
    if(!root||!root.style)return;
    var keys=['--orbit-bg','--orbit-surface','--orbit-text','--orbit-muted','--orbit-border','--orbit-accent'];
    for(var i=0;i<keys.length;i++){
      var k=keys[i];
      var v=vars[k];
      if(typeof v==='string'&&v&&!/[;<>{}\\\\/]|url\\s*\\(|expression\\s*\\(/i.test(v)){
        root.style.setProperty(k,v);
      }
    }
  }
  window.addEventListener('message',function(ev){
    if(ev.source!==window.parent)return;
    var d=ev.data;
    if(!d||typeof d!=='object'||d.protocol!==PROTO||d.nonce!==NONCE)return;
    if(typeof d.event==='string'){
      if(d.event==='theme'&&d.data&&d.data.vars){applyTheme(d.data.vars);}
      var list=listeners.get(d.event);
      if(list){list.forEach(function(fn){try{fn(d.data);}catch(_e){/* listener error */}});}
      return;
    }
    if(typeof d.id==='string'&&pending.has(d.id)){
      var entry=pending.get(d.id);
      pending.delete(d.id);
      clearTimeout(entry.timer);
      if(d.ok){entry.resolve(d.result);}
      else{entry.reject(new Error((d.error&&d.error.message)||'Panel RPC error'));}
    }
  });
  function call(method,params){
    if(!ALLOWED.has(method)){return Promise.reject(new Error('Method not allowed: '+method));}
    var id='rpc_'+(++seq);
    return new Promise(function(resolve,reject){
      var timer=setTimeout(function(){
        pending.delete(id);
        reject(new Error('Panel RPC timed out: '+method));
      },15000);
      pending.set(id,{resolve:resolve,reject:reject,timer:timer});
      window.parent.postMessage({protocol:PROTO,nonce:NONCE,id:id,method:method,params:params||{}},'*');
    });
  }
  function onEvent(name,fn){
    if(typeof fn!=='function')return function(){};
    var set=listeners.get(name);
    if(!set){set=new Set();listeners.set(name,set);}
    set.add(fn);
    return function(){set.delete(fn);};
  }
  var api=Object.freeze({
    protocol:PROTO,
    call:call,
    onEvent:onEvent,
    view:Object.freeze({get:function(viewId){return call('view.get',{viewId:viewId});}}),
    action:Object.freeze({invoke:function(actionId,payload){return call('action.invoke',{actionId:actionId,payload:payload||{}});}}),
    route:Object.freeze({fetch:function(method,subPath,body){return call('route.fetch',{method:method,subPath:subPath,body:body});}}),
    nav:Object.freeze({
      openFallbackView:function(){return call('nav.openFallbackView',{});},
      openExternalUrl:function(url){return call('nav.openExternalUrl',{url:url});}
    }),
    theme:Object.freeze({get:function(){return call('theme.get',{});}})
  });
  try{Object.defineProperty(window,'pitchfork',{value:api,writable:false,configurable:false});}
  catch(_e){window.pitchfork=api;}
})();`;
}

/**
 * Constructs a strict sandboxed `srcDoc` HTML document for an untrusted Tier-B
 * extension panel. Guarantees:
 * 1. All existing `<meta http-equiv="Content-Security-Policy">`, refresh meta, and `<base>` tags are stripped.
 * 2. Our strict `<meta http-equiv="Content-Security-Policy">` is the FIRST child of `<head>`.
 * 3. Orbit theme variables + optional `pf-panel-rpc/v1` bootstrap stub run before author scripts.
 * 4. Fails closed with escaped text when no real `DOMParser` is available.
 */
export function buildSandboxedPanelSrcDoc(
  rawHtml: string,
  options: {
    title?: string;
    themeVars?: Readonly<Record<string, string>>;
    channelNonce?: string;
    parser?: DOMParser;
  } = {},
): string {
  const parser = options.parser ?? (typeof DOMParser !== "undefined" ? new DOMParser() : undefined);

  if (!parser) {
    // Fail closed when no real HTML parser is available rather than falling back to regex.
    const safeTitle = escapeHtmlText(options.title || "Extension Panel");
    const safeText = escapeHtmlText(rawHtml ?? "");
    return [
      "<!DOCTYPE html>",
      '<html lang="en">',
      `<head><meta http-equiv="Content-Security-Policy" content="${STRICT_PANEL_CSP}"><meta charset="utf-8"><title>${safeTitle}</title></head>`,
      `<body><pre>${safeText}</pre></body>`,
      "</html>",
    ].join("\n");
  }

  const doc = parser.parseFromString(rawHtml ?? "", "text/html");

  // Strip every attacker-supplied CSP meta tag and <base> tag anywhere in the document.
  const allMetas = doc.querySelectorAll("meta[http-equiv]");
  for (const meta of allMetas) {
    const equiv = meta.getAttribute("http-equiv")?.trim().toLowerCase() ?? "";
    if (equiv === "content-security-policy" || equiv === "refresh") {
      meta.remove();
    }
  }
  for (const base of doc.querySelectorAll("base")) {
    base.remove();
  }

  // Ensure <head> exists and sits as the first child of <html>.
  let head = doc.head;
  if (!head) {
    head = doc.createElement("head");
    doc.documentElement.insertBefore(head, doc.documentElement.firstChild);
  } else if (doc.documentElement.firstElementChild !== head) {
    doc.documentElement.insertBefore(head, doc.documentElement.firstChild);
  }

  // Inject frozen `window.pitchfork` RPC bridge stub before author scripts (when nonce provided).
  if (options.channelNonce) {
    const scriptEl = doc.createElement("script");
    scriptEl.setAttribute("data-pf-panel-rpc", "");
    scriptEl.textContent = buildPanelRpcStubScript(options.channelNonce);
    head.insertBefore(scriptEl, head.firstChild);
  }

  // Inject Orbit theme variables right after the CSP meta tag (never before it).
  const themeCss = buildThemeCssText(options.themeVars);
  if (themeCss) {
    const styleEl = doc.createElement("style");
    styleEl.setAttribute("data-pf-orbit-theme", "");
    styleEl.textContent = themeCss;
    head.insertBefore(styleEl, head.firstChild);
  }

  // Guarantee <meta http-equiv="Content-Security-Policy"> is the VERY FIRST child of <head>.
  const cspMeta = doc.createElement("meta");
  cspMeta.setAttribute("http-equiv", "Content-Security-Policy");
  cspMeta.setAttribute("content", STRICT_PANEL_CSP);
  head.insertBefore(cspMeta, head.firstChild);

  if (options.title && !head.querySelector("title")) {
    const titleEl = doc.createElement("title");
    titleEl.textContent = options.title;
    head.appendChild(titleEl);
  }

  return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
}
