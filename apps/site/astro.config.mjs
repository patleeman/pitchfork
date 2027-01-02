import path from "node:path";
import { fileURLToPath } from "node:url";
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import { SIDEBAR_GROUPS, listDocs, sidebarLabel, slugForEntry } from "./src/lib/docs.mjs";
import { remarkDocsLinks } from "./src/plugins/remark-docs-links.mjs";

const rootDir = fileURLToPath(new URL(".", import.meta.url));
const docsDir = path.join(rootDir, "../../docs");

// Sidebar follows docs/README.md: Overview first, then grouped sections in
// README order. Future docs/*.md files auto-append after the groups.
const docsFiles = listDocs(docsDir);

const itemFor = (file) => ({ label: sidebarLabel(docsDir, file), link: `/${slugForEntry(file)}/` });
const known = new Set(SIDEBAR_GROUPS.flatMap((group) => group.files));
const sidebar = [
  ...(docsFiles.some((file) => slugForEntry(file) === "docs")
    ? [{ label: "Overview", link: "/docs/" }]
    : []),
  ...SIDEBAR_GROUPS.map((group) => ({
    label: group.label,
    collapsed: Boolean(group.collapsed),
    items: group.files.filter((file) => docsFiles.includes(file)).map(itemFor),
  })),
  ...docsFiles.filter((file) => !known.has(file) && slugForEntry(file) !== "docs").map(itemFor),
];

export default defineConfig({
  site: "https://pitchfork.work",
  integrations: [
    starlight({
      title: "Pitchfork",
      description:
        "One Agent. The only one you need. Documentation for Pitchfork's meta-harness, background workers, self-managed Wiki, providers, clients, and operations.",
      head: [
        {
          tag: "meta",
          attrs: { name: "color-scheme", content: "light" },
        },
        {
          tag: "meta",
          attrs: { name: "theme-color", content: "#F8F9FA" },
        },
      ],
      components: {
        SiteTitle: "./src/components/SiteTitle.astro",
        SkipLink: "./src/components/SkipLink.astro",
        ThemeProvider: "./src/components/DaylightThemeProvider.astro",
        ThemeSelect: "./src/components/EmptyThemeSelect.astro",
      },
      social: [{ icon: "github", label: "GitHub", href: "https://github.com/patleeman/pitchfork" }],
      editLink: {
        baseUrl: "https://github.com/patleeman/pitchfork/edit/main/",
      },
      sidebar,
      customCss: ["./src/styles/orbit.css"],
    }),
  ],
  markdown: {
    remarkPlugins: [
      [
        remarkDocsLinks,
        {
          docsSlugs: new Set(docsFiles.map((file) => slugForEntry(file))),
          docsDir,
        },
      ],
    ],
  },
});
