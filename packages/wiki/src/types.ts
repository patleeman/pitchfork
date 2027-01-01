import type { InvolvementLevel } from "@pitchfork/core";

export type ApprovalPolicy = "human-approve" | "supervisor-auto";

export const ALLOWED_WIKI_SECTIONS = [
  "Context",
  "Rules",
  "Procedure",
  "Verification",
  "Sensors",
  "Delegation",
  "References",
] as const;

export const MONOLOGUE_EXTRA_SECTIONS = [
  "Priorities",
  "Queue",
  "Todo",
  "Notes",
  "Cooldowns",
] as const;

export const ALLOWED_MONOLOGUE_SECTIONS = [
  ...ALLOWED_WIKI_SECTIONS,
  ...MONOLOGUE_EXTRA_SECTIONS,
] as const;

export type WikiSectionName = (typeof ALLOWED_MONOLOGUE_SECTIONS)[number];

/** Minimal canonical YAML frontmatter for a wiki node. */
export interface WikiFrontmatter {
  readonly title: string;
  readonly summary: string;
  readonly involvement?: InvolvementLevel;
  readonly mounts?: readonly string[];
}

export interface WikiSection {
  readonly name: WikiSectionName;
  readonly headingLine: number;
  readonly body: string;
}

export interface ParsedWikiNode {
  readonly path: string;
  readonly raw: string;
  readonly frontmatter: WikiFrontmatter;
  readonly sections: readonly WikiSection[];
  readonly lineCount: number;
  readonly charCount: number;
}

export interface ResolvedWikiNode extends ParsedWikiNode {
  readonly effectiveApprovalPolicy: ApprovalPolicy;
  readonly effectiveInvolvement: InvolvementLevel;
}

export interface WikiTreeEntry {
  readonly path: string;
  readonly title: string;
  readonly summary: string;
  readonly involvement: InvolvementLevel;
}

export type LintSeverity = "error" | "warning";

export interface LintDiagnostic {
  readonly severity: LintSeverity;
  readonly code: string;
  readonly message: string;
  readonly line?: number;
}

export interface LintResult {
  readonly ok: boolean;
  readonly errors: readonly LintDiagnostic[];
  readonly warnings: readonly LintDiagnostic[];
}

export interface ProvenanceResolver {
  hasEntryId(id: string): boolean;
  hasThreadId(id: string): boolean;
}

export interface WikiLintOptions {
  readonly existingPaths?: ReadonlySet<string>;
  readonly provenance?: ProvenanceResolver;
  readonly nowDate?: string;
}

export interface ComposedWikiBundle {
  readonly wikiCommit: string;
  readonly nodes: readonly ResolvedWikiNode[];
  readonly effectiveInvolvement: InvolvementLevel;
  readonly requiresVerification: boolean;
  readonly formattedPrompt: string;
}

export interface ProposalPreview {
  readonly ok: boolean;
  readonly path: string;
  readonly action: "upsert" | "delete";
  readonly lint: LintResult;
  readonly diffText: string;
  readonly effectiveApprovalPolicy: ApprovalPolicy;
}
