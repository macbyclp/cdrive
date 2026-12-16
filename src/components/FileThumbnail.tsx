"use client";

import { useEffect, useRef, useState } from "react";
import { withBasePath } from "@/lib/basePath";
import { badgeColorForMime, iconForMime } from "@/lib/format";
import { thumbnailKindForMime, thumbnailPath } from "@/lib/thumbnail-meta";
import { getCachedPdfThumbnail, getPdfThumbnail, PDF_THUMBNAIL_MAX_BYTES } from "@/lib/pdf-thumbnail";
import type { FileItem } from "@/lib/types";

type FileThumbnailProps = {
  file: Pick<FileItem, "id" | "name" | "mimeType" | "size" | "currentVersionId" | "updatedAt">;
  variant: "list" | "grid";
  /** Çöp kutusu gibi durumlarda sunucuya küçük resim isteği göndermeden doğrudan ikon gösterir. */
  disabled?: boolean;
};

/**
 * Sürücü liste ve ızgara görünümlerinde dosya simgesinin yerine küçük resim gösterir:
 * - Görseller (JPEG, PNG, WebP, GIF): `/api/files/[id]/thumbnail`, `loading="lazy"`.
 * - PDF: tarayıcıda `pdfjs-dist` ile 1. sayfa (görünüm alanına yaklaşınca tembel yüklenir).
 * - SVG ve diğer türlerde veya herhangi bir hatada mevcut MIME ikonuna düşer.
 */
export default function FileThumbnail({ file, variant, disabled = false }: FileThumbnailProps) {
  const versionKey = file.currentVersionId || file.updatedAt;
  const thumbKey = `${file.id}:${versionKey}`;
  const kind = disabled ? "none" : thumbnailKindForMime(file.mimeType);

  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [pdfResult, setPdfResult] = useState<{ key: string; url: string } | null>(null);
  const containerRef = useRef<HTMLSpanElement>(null);

  const failed = failedKey === thumbKey;
  const cachedPdfUrl = kind === "pdf" ? getCachedPdfThumbnail(thumbKey) : undefined;
  const pdfUrl = cachedPdfUrl ?? (pdfResult?.key === thumbKey ? pdfResult.url : null);

  const fileSizeBytes = Number(file.size);
  const pdfWithinLimit = Number.isFinite(fileSizeBytes) && fileSizeBytes > 0 && fileSizeBytes <= PDF_THUMBNAIL_MAX_BYTES;

  useEffect(() => {
    if (kind !== "pdf" || pdfUrl || failed || !pdfWithinLimit) return;

    const el = containerRef.current;
    const controller = new AbortController();
    let cancelled = false;
    let started = false;

    const startRender = () => {
      if (started || cancelled) return;
      started = true;
      const pdfSrc = withBasePath(`/api/files/${encodeURIComponent(file.id)}?inline=1`);
      void getPdfThumbnail(thumbKey, pdfSrc, { signal: controller.signal })
        .then((url) => {
          if (!cancelled) setPdfResult({ key: thumbKey, url });
        })
        .catch((err: unknown) => {
          const name = (err as { name?: string } | null)?.name;
          if (!cancelled && name !== "AbortError") setFailedKey(thumbKey);
        });
    };

    if (typeof IntersectionObserver !== "undefined" && el) {
      const observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            observer.disconnect();
            startRender();
          }
        },
        { rootMargin: "120px" }
      );
      observer.observe(el);
      return () => {
        cancelled = true;
        observer.disconnect();
        controller.abort();
      };
    }

    startRender();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [kind, pdfUrl, failed, pdfWithinLimit, file.id, thumbKey]);

  const boxClass =
    variant === "list"
      ? "h-9 w-9 shrink-0 rounded-lg text-lg"
      : "h-14 w-14 shrink-0 rounded-xl text-2xl";

  if (kind === "image" && !failed) {
    const src = withBasePath(thumbnailPath(file.id, versionKey));
    return (
      <span
        className={`${boxClass} relative flex items-center justify-center overflow-hidden border`}
        style={{
          background: `${badgeColorForMime(file.mimeType)}1f`,
          borderColor: "var(--border)",
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          className="h-full w-full object-cover"
          onError={() => setFailedKey(thumbKey)}
        />
      </span>
    );
  }

  if (kind === "pdf" && pdfUrl && !failed) {
    return (
      <span
        ref={containerRef}
        className={`${boxClass} relative flex items-center justify-center overflow-hidden border`}
        style={{
          background: "#ffffff",
          borderColor: "var(--border)",
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={pdfUrl}
          alt=""
          loading="lazy"
          decoding="async"
          className="h-full w-full object-cover object-top"
          onError={() => setFailedKey(thumbKey)}
        />
      </span>
    );
  }

  return (
    <span
      ref={kind === "pdf" ? containerRef : undefined}
      className={`${boxClass} flex items-center justify-center`}
      style={{ background: `${badgeColorForMime(file.mimeType)}1f` }}
    >
      {iconForMime(file.mimeType)}
    </span>
  );
}
