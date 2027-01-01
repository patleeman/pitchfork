import { FileText, Globe, LayoutGrid, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { api, attempt, openArtifact, replaceTab, type TabProps } from "../lib/app";
import { relativeTime } from "../lib/format";
import type { DesignSummary, PageSummary } from "../lib/types";
import { ListRow, Row, SectionHeader, Stack, Text } from "../ui";

function looksLikeUrl(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^localhost(?::\d+)?(?:\/|$)/i.test(trimmed)) return true;
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/|$)/i.test(trimmed);
}

export function NewTabPage({ tab }: TabProps) {
  const [query, setQuery] = useState("");
  const [creatingPage, setCreatingPage] = useState(false);
  const [creatingDesign, setCreatingDesign] = useState(false);
  const [recent, setRecent] = useState<
    { id: string; kind: "page" | "design"; title: string; updatedAt: string }[]
  >([]);

  useEffect(() => {
    let cancelled = false;
    void api()
      .library()
      .then((res) => {
        if (cancelled) return;
        const merged = [
          ...(res.pages ?? []).map((p: PageSummary) => ({
            id: p.id,
            kind: "page" as const,
            title: p.title || "Untitled page",
            updatedAt: p.updatedAt || p.createdAt,
          })),
          ...(res.designs ?? []).map((d: DesignSummary) => ({
            id: d.id,
            kind: "design" as const,
            title: d.title || "Untitled design",
            updatedAt: d.updatedAt,
          })),
        ]
          .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
          .slice(0, 6);
        setRecent(merged);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    if (looksLikeUrl(trimmed)) {
      const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
      replaceTab(tab.id, "browser", normalized, trimmed);
      return;
    }
    replaceTab(tab.id, "library", trimmed, "Library");
  };

  const handleCreatePage = async () => {
    if (creatingPage) return;
    setCreatingPage(true);
    try {
      const created = await attempt("Create page failed", () =>
        api().createPage("Untitled page", "Untitled page\n\n"),
      );
      if (created) {
        replaceTab(tab.id, "page", created.id, created.title);
      }
    } finally {
      setCreatingPage(false);
    }
  };

  const handleCreateDesign = async () => {
    if (creatingDesign) return;
    setCreatingDesign(true);
    try {
      const created = await attempt("Create design failed", () =>
        api().createDesign("Untitled design"),
      );
      if (created?.id) {
        replaceTab(tab.id, "design", created.id, created.title);
      }
    } finally {
      setCreatingDesign(false);
    }
  };

  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-y-auto bg-background px-6 py-12"
      data-new-tab-page=""
    >
      <div className="mx-auto my-auto w-full max-w-[480px]">
        <Stack gap="md">
          <Text as="h1" variant="title" tone="heading">
            New Tab
          </Text>

          <form onSubmit={handleSubmit}>
            <div className="relative flex items-center">
              <Search
                className="pointer-events-none absolute left-3 size-4 text-subtle-foreground"
                strokeWidth={1.7}
              />
              <input
                type="text"
                aria-label="Search Pages, Designs, or enter a URL"
                placeholder="Search Pages, Designs, or enter a URL…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="h-10 w-full rounded-[8px] border border-border bg-surface-raised pr-3 pl-9 text-[13px] text-foreground placeholder:text-subtle-foreground focus:border-input focus:bg-background focus:outline-none"
              />
            </div>
            <Text variant="micro" tone="info" className="mt-1.5 block">
              Press Enter to search or open in Browser
            </Text>
          </form>

          <div className="border-t border-border-seam/70">
            <ListRow
              role="button"
              tabIndex={0}
              onClick={() => void handleCreatePage()}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  void handleCreatePage();
                }
              }}
            >
              <FileText className="size-4 shrink-0 text-subtle-foreground" strokeWidth={1.6} />
              <Text variant="body" tone="heading" className="flex-1 font-medium">
                {creatingPage ? "Creating page…" : "New Page"}
              </Text>
              <Text variant="micro" tone="subtle">
                Blank doc
              </Text>
            </ListRow>

            <ListRow
              role="button"
              tabIndex={0}
              onClick={() => void handleCreateDesign()}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  void handleCreateDesign();
                }
              }}
            >
              <LayoutGrid className="size-4 shrink-0 text-subtle-foreground" strokeWidth={1.6} />
              <Text variant="body" tone="heading" className="flex-1 font-medium">
                {creatingDesign ? "Creating design…" : "New Design"}
              </Text>
              <Text variant="micro" tone="subtle">
                Canvas
              </Text>
            </ListRow>

            <ListRow
              role="button"
              tabIndex={0}
              onClick={() => replaceTab(tab.id, "browser", undefined, "Browser")}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  replaceTab(tab.id, "browser", undefined, "Browser");
                }
              }}
            >
              <Globe className="size-4 shrink-0 text-subtle-foreground" strokeWidth={1.6} />
              <Text variant="body" tone="heading" className="flex-1 font-medium">
                Open URL in Browser
              </Text>
              <Text variant="micro" tone="subtle">
                Local or web
              </Text>
            </ListRow>
          </div>

          {recent.length > 0 && (
            <div className="pt-2">
              <SectionHeader title="Recent" />
              <div className="border-t border-border-seam/70">
                {recent.map((item) => (
                  <ListRow
                    key={`${item.kind}:${item.id}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => openArtifact(item.kind, item.id, item.title)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openArtifact(item.kind, item.id, item.title);
                      }
                    }}
                  >
                    <Row gap="sm" className="min-w-0 flex-1">
                      {item.kind === "page" ? (
                        <FileText
                          className="size-3.5 shrink-0 text-subtle-foreground"
                          strokeWidth={1.6}
                        />
                      ) : (
                        <LayoutGrid
                          className="size-3.5 shrink-0 text-subtle-foreground"
                          strokeWidth={1.6}
                        />
                      )}
                      <Text variant="body" truncate>
                        {item.title}
                      </Text>
                    </Row>
                    <Text variant="micro" tone="subtle" tabular>
                      {relativeTime(item.updatedAt)}
                    </Text>
                  </ListRow>
                ))}
              </div>
            </div>
          )}
        </Stack>
      </div>
    </div>
  );
}

export default NewTabPage;
