// Scroll backstack for random-access Main timeline jumps (quotes, Status rows,
// Topic anchors, date picker, and Cmd+F search matches). Pure helper, unit tested.

export interface JumpBackEntry {
  scrollTop: number;
  label: string;
  at: number;
}

const DEFAULT_MAX_DEPTH = 12;

export function pushBackstack(
  stack: readonly JumpBackEntry[],
  entry: JumpBackEntry,
  maxDepth = DEFAULT_MAX_DEPTH,
): JumpBackEntry[] {
  const top = stack[stack.length - 1];
  // Avoid pushing duplicate entries when jumping twice from the same scroll spot.
  if (top && Math.abs(top.scrollTop - entry.scrollTop) < 24 && top.label === entry.label) {
    return [...stack.slice(0, -1), entry];
  }
  const next = [...stack, entry];
  return next.length > maxDepth ? next.slice(next.length - maxDepth) : next;
}

export function popBackstack(stack: readonly JumpBackEntry[]): {
  entry: JumpBackEntry | null;
  rest: JumpBackEntry[];
} {
  if (stack.length === 0) return { entry: null, rest: [] };
  const entry = stack[stack.length - 1] ?? null;
  return { entry, rest: stack.slice(0, -1) };
}
