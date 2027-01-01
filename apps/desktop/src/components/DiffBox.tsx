import { useMemo } from "react";
import { cn } from "./ui/utils";

export function DiffBox({ text }: { text: string }) {
  const rows = useMemo(() => {
    const counts = new Map<string, number>();
    return text.split("\n").map((line) => {
      const seen = (counts.get(line) ?? 0) + 1;
      counts.set(line, seen);
      return { id: `${seen}:${line}`, line };
    });
  }, [text]);

  return (
    <div className="mt-2 overflow-x-auto rounded-lg border border-border-hairline bg-surface-recessed py-1.5 font-mono text-[11.5px] leading-relaxed">
      {rows.map((row) => {
        const isAdd = row.line.startsWith("+") && !row.line.startsWith("+++");
        const isDel = row.line.startsWith("-") && !row.line.startsWith("---");
        const isHunk = row.line.startsWith("@@");
        return (
          <div
            key={row.id}
            className={cn(
              "whitespace-pre-wrap break-words px-3",
              isAdd && "bg-diff-added/12 text-diff-added",
              isDel && "bg-diff-removed/12 text-diff-removed",
              isHunk && "bg-muted/50 text-subtle-foreground",
              !isAdd && !isDel && !isHunk && "text-muted-foreground",
            )}
          >
            {row.line || " "}
          </div>
        );
      })}
    </div>
  );
}
