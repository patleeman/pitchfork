export const PAGE_KINDS = ["plan", "research", "audit", "spec", "note"] as const;
export type PageKind = (typeof PAGE_KINDS)[number];
export type PageStatus = "active" | "archived";
export type CommentState = "draft" | "open" | "resolved";
export type PageCommentStatus = CommentState;

export interface CommentReply {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  sentAt?: string;
}

export interface ReviewBatch {
  id: string;
  artifactKind: "page" | "design" | "mixed";
  artifactIds: string[];
  targetThreadId: string;
  commentIds: string[];
  summary?: string;
  sentAt: string;
}

export interface PageProvenance {
  threadId: string;
  rootThreadId: string;
  wikiPaths: string[];
  gitBranch?: string;
}

export interface PageSummary extends PageProvenance {
  id: string;
  relPath: string;
  title: string;
  kind: PageKind;
  status: PageStatus;
  pinned: boolean;
  rev: string;
  createdAt: string;
  updatedAt: string;
  bodyPreview: string;
  openCommentCount: number;
  draftCommentCount?: number;
}

export interface PageDetail extends PageSummary {
  body: string;
  comments: PageComment[];
  absolutePath: string;
}

export interface PageFilter {
  query?: string;
  kind?: PageKind;
  folder?: string;
  threadId?: string;
  rootThreadId?: string;
  status?: PageStatus;
  pinned?: boolean;
  limit?: number;
}

export interface PageCreate {
  title: string;
  body: string;
  kind?: PageKind;
  folder?: string;
  slug?: string;
  pinned?: boolean;
  topicId?: string;
}

export interface PageEdit {
  id: string;
  expectedRev: string;
  body?: string;
  edits?: { target: string; replacement: string }[];
  title?: string;
  kind?: PageKind;
  pinned?: boolean;
  moveToFolder?: string;
}

export interface PageCommentAdd {
  pageId: string;
  body: string;
  sectionHeading?: string;
  quote?: string;
  quotePrefix?: string;
  quoteSuffix?: string;
  lineHint?: number;
  state?: "draft" | "open";
}

export interface PageCommentUpdate {
  pageId: string;
  commentId: string;
  body?: string;
  state?: CommentState;
  sectionHeading?: string;
  quote?: string;
  quotePrefix?: string;
  quoteSuffix?: string;
  lineHint?: number;
}

export interface PageCommentReplyInput {
  pageId: string;
  commentId: string;
  body: string;
}

export interface PageComment extends Omit<PageCommentAdd, "state"> {
  id: string;
  author: string;
  status: PageCommentStatus;
  state: CommentState;
  replies: CommentReply[];
  createdRev?: string;
  sentAt?: string;
  reviewBatchId?: string;
  anchored?: boolean;
  resolutionNote?: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
  /** One-based Markdown body line after resolving the anchor. */
  line?: number;
}

export interface PageRevision {
  sha: string;
  message: string;
  createdAt: string;
}

export interface PagesClient {
  pagesList(filter?: PageFilter): Promise<PageSummary[]>;
  pagesRead(input: { id?: string; path?: string }): Promise<PageDetail>;
  pagesCreate(input: PageCreate): Promise<PageDetail>;
  pagesEdit(input: PageEdit): Promise<PageDetail>;
  pagesArchive(input: { id: string; archived: boolean }): Promise<PageDetail>;
  pagesPin(input: { id: string; pinned: boolean }): Promise<PageDetail>;
  pagesRestore(input: { id: string; sha: string }): Promise<PageDetail>;
  pagesSync(input: { id: string }): Promise<PageDetail>;
  pagesComments(input: {
    pageId: string;
    status?: PageCommentStatus;
    state?: CommentState;
  }): Promise<PageComment[]>;
  pagesCommentAdd(input: PageCommentAdd): Promise<PageComment>;
  pagesCommentUpdate(input: PageCommentUpdate): Promise<PageComment>;
  pagesCommentDelete(input: {
    pageId: string;
    commentId: string;
  }): Promise<{ deleted: true; commentId: string }>;
  pagesCommentReply(input: PageCommentReplyInput): Promise<PageComment>;
  pagesCommentResolve(input: {
    pageId: string;
    commentId: string;
    resolutionNote?: string;
  }): Promise<PageComment>;
  pagesSendToAgent(input: { pageId: string }): Promise<{ threadId: string; count: number }>;
  pagesRevisions(input: { id: string }): Promise<PageRevision[]>;
  pagesDiff(input: { id: string; fromSha?: string; toSha?: string }): Promise<{ diff: string }>;
}

export function isPageId(value: unknown): boolean {
  return typeof value === "string" && /^pg_[A-Za-z0-9_-]+$/.test(value);
}
