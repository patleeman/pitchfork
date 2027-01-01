import type { CommentReply, CommentState, PageProvenance } from "./pages.js";

export type DesignStatus = "active" | "archived";
export type DesignProvenance = PageProvenance;
export type DesignViewportPreset = "desktop" | "wide" | "mobile" | "slide" | "custom";

export interface DesignViewport {
  width: number;
  height: number;
  preset?: DesignViewportPreset;
}

export interface DesignScreenVerveMeta {
  lintPassed?: boolean;
  warnings?: number;
  tokensRef?: string;
  snapshotBlob?: string;
}

export interface DesignScreen {
  id: string;
  round: number;
  title: string;
  caption?: string;
  viewport: DesignViewport;
  htmlRev: string;
  version: number;
  position?: { x: number; y: number };
  verve?: DesignScreenVerveMeta;
  createdAt: string;
  updatedAt: string;
}

export interface DesignRound {
  round: number;
  title?: string;
  createdAt: string;
}

export type WhiteboardElement =
  | {
      id: string;
      kind: "image";
      x: number;
      y: number;
      w: number;
      h: number;
      blobHash?: string;
      src?: string;
      caption?: string;
      z?: number;
    }
  | {
      id: string;
      kind: "draw";
      points: [number, number][];
      color: string;
      width: number;
      z?: number;
    }
  | {
      id: string;
      kind: "text";
      x: number;
      y: number;
      w: number;
      h?: number;
      text: string;
      color?: string;
      bg?: string;
      fontSize?: number;
      z?: number;
    }
  | {
      id: string;
      kind: "shape";
      shape: "rect" | "round" | "ellipse" | "diamond" | "sticky";
      x: number;
      y: number;
      w: number;
      h: number;
      label?: string;
      color?: string;
      fill?: string;
      z?: number;
    }
  | {
      id: string;
      kind: "arrow";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      fromId?: string;
      toId?: string;
      label?: string;
      color?: string;
      z?: number;
    };

export interface DesignBoard {
  version: 1;
  updatedAt: string;
  updatedBy?: string;
  elements: WhiteboardElement[];
}

export type DesignBoardUpdateMode = "replace" | "merge" | "remove";

export interface DesignBoardUpdate {
  designId: string;
  mode?: DesignBoardUpdateMode;
  elements?: WhiteboardElement[];
  removeIds?: string[];
  expectedRev?: string;
}

export interface DesignSummary extends DesignProvenance {
  id: string;
  slug: string;
  title: string;
  status: DesignStatus;
  pinned: boolean;
  rev: string;
  createdAt: string;
  updatedAt: string;
  rounds: DesignRound[];
  screens: DesignScreen[];
  elementCount: number;
  openCommentCount: number;
  draftCommentCount: number;
  thumbnailUrl?: string;
  thumbnailRev?: string;
  thumbnailScreenId?: string;
}

export interface DesignDetail extends DesignSummary {
  board: DesignBoard;
  comments: DesignComment[];
  absolutePath: string;
}

export interface DesignPinAnchor {
  x: number;
  y: number;
  elementX?: number;
  elementY?: number;
}

export interface DesignRegion {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface DesignMark {
  kind: "rect" | "arrow" | "pen" | "text";
  color?: string;
  points?: Array<{ x: number; y: number }>;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  text?: string;
}

export interface DesignCommentAdd {
  designId: string;
  screenId: string;
  body: string;
  step?: number;
  state?: "draft" | "open";
  selector?: string;
  elementRole?: string;
  elementName?: string;
  elementText?: string;
  elementHtml?: string;
  anchor?: DesignPinAnchor;
  region?: DesignRegion;
  marks?: DesignMark[];
  cropBlob?: string;
}

export interface DesignComment extends Omit<DesignCommentAdd, "state"> {
  id: string;
  pin: number;
  author: string;
  state: CommentState;
  status: CommentState;
  createdRev?: string;
  sentAt?: string;
  reviewBatchId?: string;
  replies: CommentReply[];
  resolutionNote?: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
}

export interface DesignCommentUpdate {
  designId: string;
  commentId: string;
  body?: string;
  state?: CommentState;
  selector?: string;
  elementRole?: string;
  elementName?: string;
  elementText?: string;
  elementHtml?: string;
  anchor?: DesignPinAnchor;
  region?: DesignRegion;
  marks?: DesignMark[];
  cropBlob?: string;
}

export interface DesignRevision {
  sha: string;
  message: string;
  createdAt: string;
  designId: string;
  screenId?: string;
}

export interface DesignFilter {
  query?: string;
  threadId?: string;
  rootThreadId?: string;
  status?: DesignStatus;
  pinned?: boolean;
  limit?: number;
}

export interface DesignCreate {
  title: string;
  slug?: string;
  pinned?: boolean;
}

export interface DesignWriteScreen {
  designId: string;
  screenId: string;
  html: string;
  title?: string;
  caption?: string;
  round?: number;
  roundTitle?: string;
  viewport?: DesignViewport;
  position?: { x: number; y: number };
  verve?: DesignScreenVerveMeta;
}

export interface DesignMoveScreen {
  designId: string;
  screenId: string;
  position?: { x: number; y: number };
  round?: number;
}

export function isDesignId(value: unknown): boolean {
  return typeof value === "string" && /^dsn_[A-Za-z0-9_-]+$/.test(value);
}
