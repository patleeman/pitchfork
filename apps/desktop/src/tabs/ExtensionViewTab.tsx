import { Loader2, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, attempt, data, notify, type TabProps } from "../lib/app";
import { renderMarkdown } from "../lib/markdown";
import { useStore } from "../lib/store";
import type {
  ExtensionActionFieldDef,
  ExtensionViewActionDef,
  ExtensionViewItem,
  ExtensionViewPayload,
} from "../lib/types";
import { ActionButton, ListRow, Row, Stack, Surface, Text } from "../ui";

function parseExtRef(ref?: string): { extId: string; viewId: string } | null {
  if (!ref) return null;
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash >= ref.length - 1) return null;
  return {
    extId: ref.slice(0, slash),
    viewId: ref.slice(slash + 1),
  };
}

function initialFormValues(fields: readonly ExtensionActionFieldDef[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.defaultValue !== undefined) out[field.name] = field.defaultValue;
    else if (field.kind === "boolean") out[field.name] = false;
    else if (field.kind === "number") out[field.name] = "";
    else out[field.name] = "";
  }
  return out;
}

function ActionButtonRow({
  actions,
  onRun,
  busyActionId,
}: {
  actions: readonly ExtensionViewActionDef[];
  onRun: (action: ExtensionViewActionDef) => void;
  busyActionId: string | null;
}) {
  if (actions.length === 0) return null;
  return (
    <Row gap="xs" wrap>
      {actions.map((action) => (
        <ActionButton
          key={action.id}
          variant={
            action.style === "primary"
              ? "primary"
              : action.style === "danger"
                ? "danger"
                : "secondary"
          }
          size="xs"
          disabled={busyActionId === action.id}
          onClick={() => onRun(action)}
        >
          <span>{busyActionId === action.id ? "Running…" : action.label}</span>
        </ActionButton>
      ))}
    </Row>
  );
}

function SafeMarkdownBlock({ markdown }: { markdown: string }) {
  // renderMarkdown sanitizes HTML strictly via DOMPurify.
  const html = useMemo(() => renderMarkdown(markdown), [markdown]);
  return (
    <div
      className="pf-md text-[13px] leading-relaxed text-foreground"
      // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized by renderMarkdown (DOMPurify)
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

const CUSTOM_SELECT_VALUE = "__pf_custom__";

export function ExtensionViewTab({ tab }: TabProps) {
  const parsed = useMemo(() => parseExtRef(tab.ref), [tab.ref]);
  const manifest = useStore(data, (s) =>
    parsed ? s.extensions.find((e) => e.id === parsed.extId) : undefined,
  );
  const lastExtUpdate = useStore(data, (s) => s.lastExtensionUpdate);

  const [payload, setPayload] = useState<ExtensionViewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<{
    action: ExtensionViewActionDef;
    itemId?: string;
    formValues?: Record<string, unknown>;
  } | null>(null);
  const [customFields, setCustomFields] = useState<Record<string, boolean>>({});
  const [activeForm, setActiveForm] = useState<{
    action: ExtensionViewActionDef;
    itemId?: string;
    values: Record<string, unknown>;
  } | null>(null);
  const reqGenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const lastHandledSeqRef = useRef<number>(lastExtUpdate?.seq ?? 0);

  const loadView = useCallback(async () => {
    const reqGen = ++reqGenRef.current;
    abortRef.current?.abort();
    if (!parsed) {
      setError("Invalid extension view reference.");
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError("");
    try {
      const next = await api().extensionView(parsed.extId, parsed.viewId, {
        signal: controller.signal,
      });
      if (controller.signal.aborted || reqGen !== reqGenRef.current) return;
      setPayload(next);
      if (next.kind === "list_detail") {
        setSelectedItemId((prev) =>
          prev && next.items.some((i) => i.id === prev) ? prev : (next.items[0]?.id ?? null),
        );
      }
    } catch (err) {
      if (controller.signal.aborted || reqGen !== reqGenRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (!controller.signal.aborted && reqGen === reqGenRef.current) {
        setLoading(false);
      }
    }
  }, [parsed]);

  useEffect(() => {
    void loadView();
    return () => {
      reqGenRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [loadView]);

  // Live refresh when daemon emits `extension_updated` for this extension/view.
  useEffect(() => {
    if (!parsed || !lastExtUpdate) return;
    if (lastExtUpdate.seq <= lastHandledSeqRef.current) return;
    const matchesExt =
      lastExtUpdate.extensionId === "*" || lastExtUpdate.extensionId === parsed.extId;
    const matchesView = !lastExtUpdate.viewId || lastExtUpdate.viewId === parsed.viewId;
    if (matchesExt && matchesView) {
      lastHandledSeqRef.current = lastExtUpdate.seq;
      void loadView();
    }
  }, [lastExtUpdate, parsed, loadView]);

  // Close Orbit confirm dialog cleanly on Escape.
  useEffect(() => {
    if (!pendingConfirm) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setPendingConfirm(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pendingConfirm]);

  const executeAction = async (
    action: ExtensionViewActionDef,
    itemId?: string,
    formValues?: Record<string, unknown>,
    confirmed = false,
  ) => {
    if (!parsed) return;
    if (action.confirm && !confirmed) {
      setActiveForm(null);
      setCustomFields({});
      setPendingConfirm({
        action,
        ...(itemId ? { itemId } : {}),
        ...(formValues ? { formValues } : {}),
      });
      return;
    }
    setPendingConfirm(null);
    setBusyActionId(action.id);
    try {
      const body: Record<string, unknown> = {
        ...(action.payload ?? {}),
        ...(itemId ? { itemId } : {}),
        ...(formValues ?? {}),
      };
      const res = await attempt(`Action "${action.label}" failed`, () =>
        api().extensionAction(parsed.extId, action.id, body),
      );
      if (res) {
        if (res.message) notify(res.message, res.ok ? "info" : "error");
        setActiveForm(null);
        setCustomFields({});
        if (res.refresh !== false) await loadView();
      }
    } finally {
      setBusyActionId(null);
    }
  };

  const triggerAction = (action: ExtensionViewActionDef, itemId?: string) => {
    if (action.fields && action.fields.length > 0) {
      setPendingConfirm(null);
      setCustomFields({});
      setActiveForm({
        action,
        ...(itemId ? { itemId } : {}),
        values: initialFormValues(action.fields),
      });
      return;
    }
    void executeAction(action, itemId);
  };

  const selectedItem: ExtensionViewItem | undefined =
    payload?.kind === "list_detail"
      ? (payload.items.find((i) => i.id === selectedItemId) ?? payload.items[0])
      : undefined;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-ext-view-tab={tab.ref ?? ""}>
      <Surface level="canvas" bordered="bottom" padding="md" className="shrink-0">
        <Row justify="between" align="center" gap="sm" wrap>
          <Stack gap="none" className="min-w-[180px] flex-1">
            <Row gap="xs" align="center">
              <Text variant="heading" tone="heading" truncate className="text-[15px]">
                {payload?.title ?? tab.title}
              </Text>
              {(manifest?.name ?? parsed?.extId) && (
                <>
                  <Text variant="micro" tone="subtle" aria-hidden="true">
                    ·
                  </Text>
                  <Text variant="micro" tone="subtle" className="font-mono">
                    {manifest?.name ?? parsed?.extId}
                  </Text>
                </>
              )}
            </Row>
            {payload?.summary && (
              <Text variant="muted" tone="subtle" className="mt-0.5">
                {payload.summary}
              </Text>
            )}
          </Stack>

          <Row gap="xs" className="shrink-0">
            {payload?.globalActions && (
              <ActionButtonRow
                actions={payload.globalActions}
                onRun={(a) => triggerAction(a)}
                busyActionId={busyActionId}
              />
            )}
            <ActionButton
              variant="secondary"
              size="xs"
              disabled={loading}
              onClick={() => void loadView()}
            >
              <RefreshCw className={loading ? "size-3 animate-spin" : "size-3"} />
              <span>Refresh</span>
            </ActionButton>
          </Row>
        </Row>
      </Surface>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {pendingConfirm && (
          <Surface
            level="raised"
            bordered="all"
            radius="md"
            padding="md"
            className="mb-4"
            role="alertdialog"
            aria-modal="false"
            aria-labelledby="ext-confirm-title"
            data-ext-confirm-dialog={pendingConfirm.action.id}
          >
            <Stack gap="sm">
              <Text
                id="ext-confirm-title"
                variant="secondary"
                tone="heading"
                className="font-medium"
              >
                Confirm {pendingConfirm.action.label}
              </Text>
              <Text variant="muted" tone="subtle">
                {pendingConfirm.action.confirm}
              </Text>
              <Row gap="xs">
                <ActionButton
                  variant={pendingConfirm.action.style === "danger" ? "danger" : "primary"}
                  size="xs"
                  data-ext-confirm-submit=""
                  disabled={busyActionId === pendingConfirm.action.id}
                  onClick={() =>
                    void executeAction(
                      pendingConfirm.action,
                      pendingConfirm.itemId,
                      pendingConfirm.formValues,
                      true,
                    )
                  }
                >
                  <span>Confirm</span>
                </ActionButton>
                <ActionButton variant="ghost" size="xs" onClick={() => setPendingConfirm(null)}>
                  <span>Cancel</span>
                </ActionButton>
              </Row>
            </Stack>
          </Surface>
        )}

        {activeForm && (
          <Surface
            level="recessed"
            bordered="all"
            radius="md"
            padding="md"
            className="mb-4"
            data-ext-action-form={activeForm.action.id}
          >
            <Stack gap="sm">
              <Text variant="secondary" tone="heading" className="font-medium">
                {activeForm.action.label}
              </Text>
              {activeForm.action.fields?.map((field) => {
                const fieldId = `ext-field-${activeForm.action.id}-${field.name}`;
                const val = activeForm.values[field.name];
                const update = (next: unknown) =>
                  setActiveForm((prev) =>
                    prev ? { ...prev, values: { ...prev.values, [field.name]: next } } : prev,
                  );
                return (
                  <div key={field.name} className="flex flex-col gap-1 text-xs">
                    <label htmlFor={fieldId} className="text-muted-foreground">
                      {field.label}
                      {field.required ? " *" : ""}
                    </label>
                    {field.kind === "textarea" ? (
                      <textarea
                        id={fieldId}
                        rows={3}
                        value={String(val ?? "")}
                        placeholder={field.placeholder}
                        onChange={(e) => update(e.target.value)}
                        className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus:border-input focus:outline-none"
                      />
                    ) : field.kind === "boolean" ? (
                      <input
                        id={fieldId}
                        type="checkbox"
                        checked={Boolean(val)}
                        onChange={(e) => update(e.target.checked)}
                        className="size-4 accent-primary"
                      />
                    ) : field.kind === "select" ? (
                      (() => {
                        const choices =
                          field.choices ??
                          (field.options ?? []).map((o) => ({ value: o, label: o }));
                        const strVal = String(val ?? "");
                        const knownValues = new Set(choices.map((c) => c.value));
                        const usingCustom =
                          field.allowCustom === true &&
                          (customFields[field.name] === true ||
                            (strVal !== "" && !knownValues.has(strVal)));
                        return (
                          <Stack gap="xs">
                            <select
                              id={fieldId}
                              value={usingCustom ? CUSTOM_SELECT_VALUE : strVal}
                              onChange={(e) => {
                                if (e.target.value === CUSTOM_SELECT_VALUE) {
                                  setCustomFields((prev) => ({ ...prev, [field.name]: true }));
                                  if (knownValues.has(strVal)) update("");
                                } else {
                                  setCustomFields((prev) => ({ ...prev, [field.name]: false }));
                                  update(e.target.value);
                                }
                              }}
                              className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus:border-input focus:outline-none"
                            >
                              {choices.map((choice) => (
                                <option key={choice.value} value={choice.value}>
                                  {choice.label}
                                </option>
                              ))}
                              {field.allowCustom && (
                                <option value={CUSTOM_SELECT_VALUE}>Custom value…</option>
                              )}
                            </select>
                            {usingCustom && (
                              <input
                                type="text"
                                aria-label={`${field.label} custom value`}
                                data-ext-custom-input={field.name}
                                value={strVal}
                                placeholder={field.placeholder ?? "Enter custom value"}
                                onChange={(e) => update(e.target.value)}
                                className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus:border-input focus:outline-none"
                              />
                            )}
                          </Stack>
                        );
                      })()
                    ) : (
                      <input
                        id={fieldId}
                        type={
                          field.kind === "secret"
                            ? "password"
                            : field.kind === "number"
                              ? "number"
                              : "text"
                        }
                        value={String(val ?? "")}
                        placeholder={field.placeholder}
                        onChange={(e) =>
                          update(
                            field.kind === "number" && e.target.value !== ""
                              ? Number(e.target.value)
                              : e.target.value,
                          )
                        }
                        className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus:border-input focus:outline-none"
                      />
                    )}
                  </div>
                );
              })}
              <Row gap="xs">
                <ActionButton
                  variant="primary"
                  size="xs"
                  disabled={busyActionId === activeForm.action.id}
                  onClick={() =>
                    void executeAction(activeForm.action, activeForm.itemId, activeForm.values)
                  }
                >
                  <span>Submit</span>
                </ActionButton>
                <ActionButton variant="ghost" size="xs" onClick={() => setActiveForm(null)}>
                  <span>Cancel</span>
                </ActionButton>
              </Row>
            </Stack>
          </Surface>
        )}

        {loading && !payload ? (
          <Row gap="xs" align="center" className="py-10 text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            <Text variant="muted" tone="subtle">
              Loading extension view…
            </Text>
          </Row>
        ) : error ? (
          <Surface level="recessed" bordered="all" radius="md" padding="md">
            <Text variant="muted" tone="danger">
              {error}
            </Text>
          </Surface>
        ) : !payload ? null : payload.kind === "kv" ? (
          <Surface level="raised" bordered="all" radius="md" padding="none" data-ext-view-kind="kv">
            <dl className="divide-y divide-border-hairline">
              {payload.entries.map((entry) => (
                <div
                  key={entry.key}
                  className="grid grid-cols-1 gap-1 px-4 py-2.5 sm:grid-cols-[180px_1fr]"
                >
                  <dt className="text-xs font-medium text-muted-foreground">{entry.key}</dt>
                  <dd className="break-words font-mono text-xs text-foreground tabular-nums">
                    {entry.value}
                  </dd>
                </div>
              ))}
            </dl>
          </Surface>
        ) : payload.kind === "table" ? (
          <Surface
            level="raised"
            bordered="all"
            radius="md"
            padding="none"
            className="overflow-x-auto"
            data-ext-view-kind="table"
          >
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-border-seam bg-surface-recessed">
                  {payload.columns.map((col) => (
                    <th key={col} className="px-3 py-2 font-medium text-muted-foreground">
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border-hairline">
                {payload.rows.map((row, rowIdx) => (
                  <tr key={`${row[0] ?? "row"}-${String(rowIdx)}`} className="hover:bg-state-hover">
                    {row.map((cell, cellIdx) => (
                      <td
                        key={`${payload.columns[cellIdx] ?? String(cellIdx)}-${String(rowIdx)}`}
                        className="px-3 py-2 text-foreground tabular-nums"
                      >
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </Surface>
        ) : payload.kind === "markdown" ? (
          <Surface
            level="raised"
            bordered="all"
            radius="md"
            padding="md"
            data-ext-view-kind="markdown"
          >
            <SafeMarkdownBlock markdown={payload.markdown} />
          </Surface>
        ) : payload.kind === "list_detail" ? (
          payload.items.length === 0 ? (
            <Text variant="muted" tone="subtle" className="block py-10 text-center">
              {payload.emptyMessage ?? "No items to show."}
            </Text>
          ) : (
            <div
              className="grid grid-cols-1 gap-4 md:grid-cols-[minmax(200px,36%)_1fr]"
              data-ext-view-kind="list_detail"
            >
              <Surface level="raised" bordered="all" radius="md" padding="none">
                {payload.items.map((item) => {
                  const selected = item.id === selectedItem?.id;
                  return (
                    <ListRow
                      key={item.id}
                      role="button"
                      tabIndex={0}
                      active={selected}
                      onClick={() => setSelectedItemId(item.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedItemId(item.id);
                        }
                      }}
                    >
                      <Stack gap="none" className="min-w-0 flex-1">
                        <Row justify="between" gap="xs">
                          <Text variant="secondary" tone="heading" truncate className="font-medium">
                            {item.label}
                          </Text>
                          {item.badge && (
                            <Text variant="micro" tone="subtle" className="shrink-0">
                              {item.badge}
                            </Text>
                          )}
                        </Row>
                        {item.description && (
                          <Text variant="micro" tone="subtle" truncate>
                            {item.description}
                          </Text>
                        )}
                      </Stack>
                    </ListRow>
                  );
                })}
              </Surface>

              {selectedItem && (
                <Surface level="raised" bordered="all" radius="md" padding="md">
                  <Stack gap="sm">
                    <Row justify="between" align="center" gap="sm" wrap>
                      <Text variant="heading" tone="heading" className="text-[14px]">
                        {selectedItem.label}
                      </Text>
                      {selectedItem.actions && (
                        <ActionButtonRow
                          actions={selectedItem.actions}
                          onRun={(a) => triggerAction(a, selectedItem.id)}
                          busyActionId={busyActionId}
                        />
                      )}
                    </Row>
                    {selectedItem.description && (
                      <Text variant="muted" tone="subtle">
                        {selectedItem.description}
                      </Text>
                    )}
                    {selectedItem.detailMarkdown && (
                      <SafeMarkdownBlock markdown={selectedItem.detailMarkdown} />
                    )}
                  </Stack>
                </Surface>
              )}
            </div>
          )
        ) : null}
      </div>
    </div>
  );
}

export default ExtensionViewTab;
