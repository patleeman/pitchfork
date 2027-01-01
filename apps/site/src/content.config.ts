import { glob } from "astro/loaders";
import { defineCollection } from "astro:content";
import { humanize, slugForEntry, titleFromH1 } from "./lib/docs.mjs";
import { z } from "zod";

/*
 * Load ../../docs/*.md directly (single source of truth, no copies) with the
 * file-based glob loader, then inject a title for files without frontmatter:
 * derived from the first `# H1` heading, falling back to a humanized
 * filename. An explicit `title:` in frontmatter always wins. This keeps
 * GitHub Markdown clean while Starlight always gets a title.
 */
const baseLoader = glob({
  pattern: "**/*.md",
  base: new URL("../../../docs/", import.meta.url),
  // Prefix ids with docs/ so Starlight renders pages at /docs/<slug>.
  // README.md maps to the docs index itself (id "docs" -> /docs/).
  generateId: ({ entry }) => slugForEntry(entry),
});

const docsLoader = {
  name: "pitchfork-docs",
  load: async (context) => {
    await baseLoader.load(context);
    for (const [id, entry] of context.store.entries()) {
      const data = entry.data as Record<string, unknown>;
      if (typeof data.title === "string" && data.title) continue;
      const { digest: _digest, ...rest } = entry;
      const sourceFile = entry.filePath?.split("/").pop() ?? "README.md";
      context.store.set({
        ...rest,
        id,
        data: {
          ...data,
          title: titleFromH1(entry.body, humanize(id)),
          editUrl: `https://github.com/patleeman/pitchfork/edit/main/docs/${sourceFile}`,
        },
      });
    }
  },
};

const docs = defineCollection({
  loader: docsLoader,
  // Starlight reads several frontmatter fields directly, so give every one a
  // default even though the source docs/*.md files carry no frontmatter.
  schema: z.object({
    title: z.string().optional(),
    description: z.string().optional(),
    draft: z.boolean().default(false),
    editUrl: z.union([z.string(), z.boolean()]).optional().default(true),
    head: z.array(z.record(z.string(), z.unknown())).default([]),
    tableOfContents: z
      .object({ minHeadingLevel: z.number().default(1), maxHeadingLevel: z.number().default(3) })
      .default({ minHeadingLevel: 1, maxHeadingLevel: 3 }),
    template: z.enum(["doc", "splash"]).default("doc"),
    hero: z.record(z.string(), z.unknown()).optional(),
    lastUpdated: z.union([z.date(), z.boolean()]).optional(),
    prev: z.boolean().default(true),
    next: z.boolean().default(true),
    sidebar: z
      .object({
        order: z.number().optional(),
        label: z.string().optional(),
        hidden: z.boolean().default(false),
        badge: z.string().optional(),
        attrs: z.record(z.string(), z.string()).default({}),
      })
      .default({ hidden: false, attrs: {} }),
    banner: z.object({ content: z.string() }).optional(),
    pagefind: z.boolean().default(true),
  }),
});

export const collections = { docs };
