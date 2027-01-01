import { LayoutGrid } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../lib/app";
import { cn } from "./ui/utils";

export interface DesignThumbnailProps {
  designId: string;
  title: string;
  thumbnailUrl?: string;
  thumbnailRev?: string;
  viewport?: { width: number; height: number };
  variant: "list" | "grid";
  className?: string;
}

interface LoadedThumb {
  readonly key: string;
  readonly url: string;
}

export function isPortraitViewport(viewport?: { width: number; height: number }): boolean {
  if (!viewport) return false;
  return (
    Number.isFinite(viewport.width) &&
    Number.isFinite(viewport.height) &&
    viewport.width > 0 &&
    viewport.height > viewport.width
  );
}

/**
 * Renders a Design board's server-captured cover screenshot via authenticated
 * Bearer fetch + LRU object URL cache. Keeps the previous revision visible
 * while a newer capture loads to prevent flicker on live `designs_updated`.
 */
export function DesignThumbnail({
  designId,
  title,
  thumbnailUrl,
  thumbnailRev,
  viewport,
  variant,
  className,
}: DesignThumbnailProps) {
  const hasThumbnail = Boolean(thumbnailUrl);
  const requestKey = hasThumbnail
    ? `${designId}\0${thumbnailRev ?? ""}\0${thumbnailUrl ?? ""}`
    : "";
  const [loaded, setLoaded] = useState<LoadedThumb | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!hasThumbnail) {
      setLoaded(null);
      setFailedKey(null);
      return;
    }
    let cancelled = false;
    void api()
      .fetchDesignThumbnailObjectUrl(designId, thumbnailUrl, thumbnailRev)
      .then((res) => {
        if (cancelled) return;
        setFailedKey(null);
        setLoaded({ key: requestKey, url: res.url });
      })
      .catch(() => {
        if (cancelled) return;
        setFailedKey(requestKey);
      });
    return () => {
      cancelled = true;
    };
  }, [designId, hasThumbnail, requestKey, thumbnailRev, thumbnailUrl]);

  const portrait = isPortraitViewport(viewport);
  const showImage =
    hasThumbnail && loaded !== null && (failedKey !== requestKey || loaded.key !== requestKey);
  const isList = variant === "list";

  return (
    <div
      data-design-thumbnail={variant}
      data-design-thumbnail-state={showImage ? "ready" : "placeholder"}
      data-design-thumbnail-orient={portrait ? "portrait" : "landscape"}
      className={cn(
        "relative flex shrink-0 items-center justify-center overflow-hidden bg-surface-recessed",
        isList
          ? "h-10 w-14 rounded-[5px] border border-border-seam"
          : "aspect-[16/10] w-full border-b border-border-seam/70",
        portrait && showImage && (isList ? "p-0.5" : "p-2"),
        className,
      )}
    >
      {showImage ? (
        <img
          src={loaded.url}
          alt={`${title} preview`}
          loading="lazy"
          decoding="async"
          onError={() => setFailedKey(requestKey)}
          className={cn(
            portrait
              ? "h-full w-auto max-w-full rounded-[3px] border border-border-seam/80 object-contain object-top"
              : "h-full w-full object-cover object-top",
          )}
        />
      ) : (
        <LayoutGrid
          className={cn("text-subtle-foreground", isList ? "size-4" : "size-7")}
          strokeWidth={isList ? 1.6 : 1.3}
          aria-hidden="true"
        />
      )}
    </div>
  );
}
