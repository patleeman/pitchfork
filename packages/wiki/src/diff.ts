/**
 * Produces a clean unified diff between `oldText` and `newText` without touching disk.
 * Uses a simple Myers/LCS line table suitable for short linted wiki files (<= 80 lines).
 */
export function buildUnifiedDiff(
  filePath: string,
  oldText: string | null,
  newText: string | null,
): string {
  const fromHeader = oldText === null ? "/dev/null" : `a${filePath}`;
  const toHeader = newText === null ? "/dev/null" : `b${filePath}`;
  const a = oldText === null ? [] : oldText.replace(/\r\n/g, "\n").split("\n");
  const b = newText === null ? [] : newText.replace(/\r\n/g, "\n").split("\n");

  // Drop trailing empty sentinel produced by trailing newline split so line counts stay exact.
  if (a.length > 0 && a[a.length - 1] === "") a.pop();
  if (b.length > 0 && b[b.length - 1] === "") b.pop();

  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i]![j] = dp[i + 1]![j + 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
  }

  const ops: { kind: " " | "-" | "+"; line: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ kind: " ", line: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ kind: "-", line: a[i]! });
      i++;
    } else {
      ops.push({ kind: "+", line: b[j]! });
      j++;
    }
  }
  while (i < m) {
    ops.push({ kind: "-", line: a[i]! });
    i++;
  }
  while (j < n) {
    ops.push({ kind: "+", line: b[j]! });
    j++;
  }

  const hasChanges = ops.some((op) => op.kind !== " ");
  if (!hasChanges) {
    return "";
  }

  const header = [
    `--- ${fromHeader}`,
    `+++ ${toHeader}`,
    `@@ -${m === 0 ? 0 : 1},${m} +${n === 0 ? 0 : 1},${n} @@`,
  ];
  const body = ops.map((op) => `${op.kind}${op.line}`);
  return `${[...header, ...body].join("\n")}\n`;
}
