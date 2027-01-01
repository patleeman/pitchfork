/**
 * Client-agnostic Extension Protocol shared across:
 * - `fkd` daemon host (loads built-in + user extensions),
 * - CLI (`fk ext ...`, `fk <command> ...`),
 * - Terminal client (`apps/rex` / `fk-rex`),
 * - Stdio RPC (`fk --mode rpc`), and
 * - Desktop and Mobile clients.
 *
 * Extensions declare structured `views`, `actions`, `commands`, and MCP `tools` on the
 * daemon rather than coupling to a single UI toolkit.
 */

export type ExtensionActionFieldKind =
  "text" | "textarea" | "select" | "boolean" | "number" | "secret";

export interface ExtensionActionFieldChoice {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export interface ExtensionActionFieldDef {
  readonly name: string;
  readonly label: string;
  readonly kind: ExtensionActionFieldKind;
  readonly required?: boolean;
  readonly placeholder?: string;
  readonly defaultValue?: string | number | boolean;
  readonly options?: readonly string[];
  /** Optional rich choices (value + display label + description) for `select` fields. */
  readonly choices?: readonly ExtensionActionFieldChoice[];
  /** When true on a `select` field, lets users enter a custom value not in `options`/`choices`. */
  readonly allowCustom?: boolean;
}

export interface ExtensionViewActionDef {
  readonly id: string;
  readonly label: string;
  /** Optional single-key shortcut hint for TUI/desktop clients (for example "r", "t", "d"). */
  readonly key?: string;
  readonly style?: "default" | "primary" | "danger";
  /** Optional confirmation prompt shown by clients before invoking destructive actions. */
  readonly confirm?: string;
  /** Optional declarative form fields rendered natively by TUI, Desktop, and Mobile clients. */
  readonly fields?: readonly ExtensionActionFieldDef[];
  /** Optional static payload merged with item context and submitted form values when invoked. */
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface ExtensionViewItem {
  readonly id: string;
  readonly label: string;
  readonly badge?: string;
  readonly description?: string;
  /** Markdown detail pane rendered natively by TUI, Desktop, and Mobile clients. */
  readonly detailMarkdown?: string;
  readonly actions?: readonly ExtensionViewActionDef[];
}

export interface ExtensionListDetailViewPayload {
  readonly kind: "list_detail";
  readonly title: string;
  readonly summary?: string;
  readonly emptyMessage?: string;
  readonly items: readonly ExtensionViewItem[];
  readonly globalActions?: readonly ExtensionViewActionDef[];
}

export interface ExtensionTableViewPayload {
  readonly kind: "table";
  readonly title: string;
  readonly summary?: string;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly globalActions?: readonly ExtensionViewActionDef[];
}

export interface ExtensionMarkdownViewPayload {
  readonly kind: "markdown";
  readonly title: string;
  readonly summary?: string;
  readonly markdown: string;
  readonly globalActions?: readonly ExtensionViewActionDef[];
}

export interface ExtensionKvViewPayload {
  readonly kind: "kv";
  readonly title: string;
  readonly summary?: string;
  readonly entries: readonly { readonly key: string; readonly value: string }[];
  readonly globalActions?: readonly ExtensionViewActionDef[];
}

export type ExtensionViewPayload =
  | ExtensionListDetailViewPayload
  | ExtensionTableViewPayload
  | ExtensionMarkdownViewPayload
  | ExtensionKvViewPayload;

export interface ExtensionViewDescriptor {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly kind: ExtensionViewPayload["kind"];
}

export interface ExtensionCommandDescriptor {
  readonly name: string;
  readonly description: string;
  readonly usage?: string;
}

export interface ExtensionToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly supervisorOnly: boolean;
}

export interface ExtensionManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly views: readonly ExtensionViewDescriptor[];
  readonly commands: readonly ExtensionCommandDescriptor[];
  readonly tools: readonly ExtensionToolDescriptor[];
}

export interface ExtensionActionResult {
  readonly ok: boolean;
  readonly message?: string;
  readonly data?: unknown;
  /** Hint to clients to re-fetch the view immediately after this action completes. */
  readonly refresh?: boolean;
}

export interface ExtensionCommandResult {
  readonly ok: boolean;
  readonly output?: string;
  readonly data?: unknown;
  /** Optional directive asking interactive clients to open one of the extension's declarative views. */
  readonly openView?: { readonly extensionId: string; readonly viewId: string };
}

export interface ExtensionReloadResult {
  readonly loaded: readonly string[];
  readonly unloaded: readonly string[];
  readonly errors: readonly { readonly entry: string; readonly error: string }[];
}

export interface ExtensionInboxItem {
  readonly id: string;
  readonly extensionId: string;
  readonly severity: "urgent" | "warn" | "info";
  readonly category: string;
  readonly title: string;
  readonly body: string;
  readonly refId?: string;
  readonly refIds?: readonly string[];
  readonly timestamp?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly actions?: readonly ExtensionViewActionDef[];
}
