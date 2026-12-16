"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { withBasePath } from "@/lib/basePath";

type PdfPageProxyLike = {
  getViewport: (params: { scale: number }) => { width: number; height: number };
  render: (params: {
    canvas: HTMLCanvasElement;
    canvasContext: CanvasRenderingContext2D;
    viewport: { width: number; height: number };
  }) => { promise: Promise<void>; cancel: () => void };
};

type PdfDocLike = {
  numPages: number;
  getPage: (pageNumber: number) => Promise<PdfPageProxyLike>;
  destroy: () => Promise<void>;
};

type PageMetric = {
  pageNumber: number;
  width: number;
  height: number;
};

type SignatureInfo = {
  width: number;
  height: number;
  updatedAt: string;
};

type Placement = {
  id: string;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  showDate: boolean;
  dateText: string;
};

type Corner = "nw" | "ne" | "sw" | "se";

function todayTr(): string {
  const d = new Date();
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  return `${dd}.${mm}.${d.getFullYear()}`;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function makePlacement(
  pageMetric: PageMetric,
  sig: SignatureInfo,
  centerX: number,
  centerY: number,
  showDate: boolean,
  dateText: string
): Placement {
  const pageAspect = pageMetric.width / Math.max(1, pageMetric.height);
  const sigAspect = sig.width / Math.max(1, sig.height);
  let width = 0.24;
  let height = (width * pageAspect) / sigAspect;
  if (height > 0.3) {
    height = 0.3;
    width = (height * sigAspect) / pageAspect;
  }
  width = clamp(width, 0.08, 0.6);
  height = clamp((width * pageAspect) / sigAspect, 0.03, 0.6);
  const x = clamp(centerX - width / 2, 0, Math.max(0, 1 - width));
  const y = clamp(centerY - height / 2, 0, Math.max(0, 1 - height));
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    page: pageMetric.pageNumber,
    x,
    y,
    width,
    height,
    showDate,
    dateText,
  };
}

/** Sürücüde PDF imzalama penceresi: pdfjs-dist ile çok sayfalı görünüm, fare/dokunmatik sürükle-bırak ve boyutlandırma. */
export default function PdfSignDialog({
  fileId,
  fileName,
  impersonatedBy,
  onClose,
  onSaved,
}: {
  fileId: string;
  fileName: string;
  impersonatedBy: string | null;
  onClose: () => void;
  onSaved: (versionNo: number) => void;
}) {
  const t = useTranslations("signature.dialog");

  const [loading, setLoading] = useState(true);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);

  const [sigInfo, setSigInfo] = useState<SignatureInfo | null>(null);
  const [sigBlocked, setSigBlocked] = useState<string | null>(
    impersonatedBy ? t("impersonationBlocked") : null
  );
  const [noSignature, setNoSignature] = useState(false);

  const [pages, setPages] = useState<PageMetric[]>([]);
  const [expectedVersionId, setExpectedVersionId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [placeOnTap, setPlaceOnTap] = useState(true);
  const [defaultShowDate, setDefaultShowDate] = useState(false);
  const [defaultDateText, setDefaultDateText] = useState(todayTr);
  const [placements, setPlacements] = useState<Placement[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [pdfDoc, setPdfDoc] = useState<PdfDocLike | null>(null);
  const [docEpoch, setDocEpoch] = useState(0);
  const [reloadKey, setReloadKey] = useState(0);

  const effectiveSigBlocked = impersonatedBy ? t("impersonationBlocked") : sigBlocked;
  const effectiveSigInfo = impersonatedBy ? null : sigInfo;
  const effectiveNoSignature = impersonatedBy ? false : noSignature;

  const sigSrc = effectiveSigInfo
    ? withBasePath(`/api/account/signature/image?v=${encodeURIComponent(effectiveSigInfo.updatedAt)}`)
    : null;

  const handleReloadLatest = useCallback(() => {
    setLoading(true);
    setPdfError(null);
    setSaveError(null);
    setConflict(false);
    setPlacements([]);
    setSelectedId(null);
    setPdfDoc(null);
    setPages([]);
    setReloadKey((k) => k + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let loadedDoc: PdfDocLike | null = null;

    Promise.resolve()
      .then(async () => {
        // 1) Kullanıcının kayıtlı imza durumunu kontrol et (taklit oturumunda 403).
        if (!impersonatedBy) {
          const sigRes = await fetch(withBasePath("/api/account/signature"), { cache: "no-store" });
          const sigData = await sigRes.json().catch(() => ({}));
          if (cancelled) return;
          if (sigRes.status === 403) {
            setSigBlocked(sigData.error ?? t("impersonationBlocked"));
            setSigInfo(null);
            setNoSignature(false);
          } else if (sigRes.ok && sigData.hasSignature) {
            setSigBlocked(null);
            setNoSignature(false);
            setSigInfo({
              width: Number(sigData.width) || 300,
              height: Number(sigData.height) || 100,
              updatedAt: String(sigData.updatedAt ?? ""),
            });
          } else {
            setSigBlocked(null);
            setSigInfo(null);
            setNoSignature(true);
          }
        }

        // 2) PDF baytlarını ve güncel sürüm kimliğini (X-Cdrive-Version-Id) indir.
        const pdfRes = await fetch(withBasePath(`/api/files/${fileId}?inline=1`), { cache: "no-store" });
        if (cancelled) return;
        if (!pdfRes.ok) {
          const errBody = await pdfRes.json().catch(() => ({}));
          if (!cancelled) setPdfError(errBody.error ?? t("pdfLoadFailed"));
          return;
        }
        const verId = pdfRes.headers.get("X-Cdrive-Version-Id");
        const buf = await pdfRes.arrayBuffer();
        if (cancelled) return;
        setExpectedVersionId(verId);

        const pdfjs = await import("pdfjs-dist");
        if (cancelled) return;
        pdfjs.GlobalWorkerOptions.workerSrc = new URL(
          "pdfjs-dist/build/pdf.worker.min.mjs",
          import.meta.url
        ).toString();

        const task = pdfjs.getDocument({
          data: new Uint8Array(buf),
        });

        let doc: PdfDocLike;
        try {
          doc = (await task.promise) as unknown as PdfDocLike;
        } catch (err) {
          if (cancelled) return;
          const name = (err as { name?: string })?.name ?? "";
          const msg = String((err as { message?: string })?.message ?? "");
          if (name === "PasswordException" || /password|encrypt/i.test(msg)) {
            setPdfError(t("pdfEncrypted"));
          } else {
            setPdfError(t("pdfCorrupt"));
          }
          return;
        }

        if (cancelled) {
          void doc.destroy().catch(() => {});
          return;
        }
        loadedDoc = doc;

        const metrics: PageMetric[] = [];
        for (let i = 1; i <= doc.numPages; i++) {
          const p = await doc.getPage(i);
          if (cancelled) return;
          const vp = p.getViewport({ scale: 1 });
          metrics.push({ pageNumber: i, width: vp.width, height: vp.height });
        }

        setPdfDoc(doc);
        setPages(metrics);
        setDocEpoch((e) => e + 1);
      })
      .catch(() => {
        if (!cancelled) setPdfError(t("pdfLoadFailed"));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      if (loadedDoc) {
        void loadedDoc.destroy().catch(() => {});
        loadedDoc = null;
      }
    };
  }, [fileId, impersonatedBy, reloadKey, t]);

  // Klavye kısayolları: Esc kapat, Delete/Backspace seçili imzayı sil.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const tag = (e.target as HTMLElement | null)?.tagName;
      const inInput = tag === "INPUT" || tag === "TEXTAREA";
      if (e.key === "Escape" && !saving) {
        onClose();
      } else if ((e.key === "Delete" || e.key === "Backspace") && selectedId && !inInput) {
        e.preventDefault();
        setPlacements((prev) => prev.filter((p) => p.id !== selectedId));
        setSelectedId(null);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, saving, selectedId]);

  const canPlace = !!effectiveSigInfo && !effectiveSigBlocked && !effectiveNoSignature && !pdfError;
  const selectedPlacement = placements.find((p) => p.id === selectedId) ?? null;

  const addPlacement = useCallback(
    (pageMetric: PageMetric, cx: number, cy: number) => {
      if (!effectiveSigInfo || effectiveSigBlocked) return;
      const next = makePlacement(pageMetric, effectiveSigInfo, cx, cy, defaultShowDate, defaultDateText);
      setPlacements((prev) => [...prev, next]);
      setSelectedId(next.id);
    },
    [effectiveSigInfo, effectiveSigBlocked, defaultShowDate, defaultDateText]
  );

  const updatePlacement = useCallback((id: string, patch: Partial<Placement>) => {
    setPlacements((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  }, []);

  const deletePlacement = useCallback((id: string) => {
    setPlacements((prev) => prev.filter((p) => p.id !== id));
    setSelectedId((cur) => (cur === id ? null : cur));
  }, []);

  function handleDateToggle(checked: boolean) {
    setDefaultShowDate(checked);
    if (selectedId) {
      updatePlacement(selectedId, { showDate: checked, dateText: selectedPlacement?.dateText || defaultDateText });
    }
  }

  function handleDateTextChange(val: string) {
    setDefaultDateText(val);
    if (selectedId) {
      updatePlacement(selectedId, { dateText: val });
    }
  }

  async function saveSignedPdf() {
    if (!canPlace || placements.length === 0 || saving) return;
    setSaving(true);
    setSaveError(null);
    setConflict(false);
    try {
      const payload = {
        expectedVersionId: expectedVersionId ?? undefined,
        placements: placements.map((p) => ({
          page: p.page,
          x: Number(p.x.toFixed(6)),
          y: Number(p.y.toFixed(6)),
          width: Number(p.width.toFixed(6)),
          height: Number(p.height.toFixed(6)),
          ...(p.showDate && p.dateText.trim() ? { dateText: p.dateText.trim() } : {}),
        })),
      };
      const res = await fetch(withBasePath(`/api/files/${fileId}/sign`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409) {
        setConflict(true);
        setSaveError(data.error ?? t("conflictError"));
        return;
      }
      if (!res.ok) {
        setSaveError(data.error ?? t("saveFailed"));
        return;
      }
      onSaved(Number(data.version?.versionNo ?? 2));
    } catch {
      setSaveError(t("saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  const distinctPages = new Set(placements.map((p) => p.page)).size;
  const activeShowDate = selectedPlacement ? selectedPlacement.showDate : defaultShowDate;
  const activeDateText = selectedPlacement ? selectedPlacement.dateText : defaultDateText;

  return (
    <div className="dialog-overlay fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-2 sm:p-4">
      <div
        className="dialog-panel flex h-full max-h-[94vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border"
        style={{ background: "var(--surface)", borderColor: "var(--border)", boxShadow: "var(--shadow-lg)" }}
      >
        {/* Üst başlık */}
        <div
          className="flex items-center justify-between gap-3 border-b px-4 py-3 sm:px-5"
          style={{ borderColor: "var(--border)" }}
        >
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold sm:text-base" style={{ color: "var(--text-primary)" }}>
              {t("title")} · {fileName}
            </h2>
            {pages.length > 0 && (
              <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
                {t("pageCount", { count: pages.length })}
                {placements.length > 0
                  ? ` · ${t("placementSummary", { count: placements.length, pages: distinctPages })}`
                  : ` · ${t("hintPlace")}`}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" className="btn-ghost" disabled={saving} onClick={onClose}>
              {t("close")}
            </button>
          </div>
        </div>

        {/* Araç çubuğu */}
        {!loading && !pdfError && (
          <div
            className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5 text-xs sm:px-5"
            style={{ borderColor: "var(--border)", background: "var(--surface-muted)" }}
          >
            {canPlace && sigSrc && (
              <>
                {/* Masaüstü sürükle-bırak imza çipi */}
                <div
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = "copy";
                    e.dataTransfer.setData("application/x-cdrive-signature", "1");
                  }}
                  title={t("dragChipHint")}
                  className="flex cursor-grab items-center gap-2 rounded-xl border px-2.5 py-1 active:cursor-grabbing"
                  style={{ borderColor: "var(--border)", background: "var(--surface-solid)" }}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={sigSrc} alt={t("signatureAlt")} className="h-6 max-w-[5rem] object-contain" />
                  <span className="hidden font-medium sm:inline" style={{ color: "var(--text-secondary)" }}>
                    {t("dragChip")}
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => setPlaceOnTap((v) => !v)}
                  className={placeOnTap ? "btn-primary !px-3 !py-1.5 text-xs" : "btn-secondary !px-3 !py-1.5 text-xs"}
                  aria-pressed={placeOnTap}
                >
                  {placeOnTap ? t("tapModeOn") : t("tapModeOff")}
                </button>

                <label className="flex items-center gap-1.5 font-medium" style={{ color: "var(--text-primary)" }}>
                  <input
                    type="checkbox"
                    checked={activeShowDate}
                    onChange={(e) => handleDateToggle(e.target.checked)}
                  />
                  {t("dateLabel")}
                </label>

                {activeShowDate && (
                  <input
                    type="text"
                    maxLength={40}
                    value={activeDateText}
                    onChange={(e) => handleDateTextChange(e.target.value)}
                    placeholder={todayTr()}
                    aria-label={t("dateInputAria")}
                    className="input !w-32 !px-2.5 !py-1 text-xs"
                  />
                )}
              </>
            )}

            <div className="ml-auto flex items-center gap-1">
              <button
                type="button"
                className="btn-secondary !px-2.5 !py-1 text-xs"
                aria-label={t("zoomOut")}
                onClick={() => setZoom((z) => clamp(Number((z - 0.2).toFixed(2)), 0.6, 2.2))}
              >
                −
              </button>
              <span className="min-w-[3rem] text-center font-medium" style={{ color: "var(--text-secondary)" }}>
                {Math.round(zoom * 100)}%
              </span>
              <button
                type="button"
                className="btn-secondary !px-2.5 !py-1 text-xs"
                aria-label={t("zoomIn")}
                onClick={() => setZoom((z) => clamp(Number((z + 0.2).toFixed(2)), 0.6, 2.2))}
              >
                +
              </button>
            </div>
          </div>
        )}

        {/* Uyarı şeritleri (imza yok / taklit oturumu / kaydetme hatası / 409 çakışma) */}
        {effectiveSigBlocked && (
          <div
            className="border-b px-4 py-3 text-sm sm:px-5"
            style={{ borderColor: "var(--border)", background: "var(--surface-muted)", color: "var(--danger)" }}
          >
            {effectiveSigBlocked}
          </div>
        )}
        {!effectiveSigBlocked && effectiveNoSignature && !loading && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3 text-sm sm:px-5"
            style={{ borderColor: "var(--border)", background: "var(--accent-soft)", color: "var(--accent-soft-foreground)" }}
          >
            <span>{t("noSignature")}</span>
            <Link href="/account" className="btn-primary !py-1.5 text-xs">
              {t("goAccount")}
            </Link>
          </div>
        )}
        {saveError && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5 text-sm sm:px-5"
            style={{ borderColor: "var(--border)", background: "var(--surface-muted)", color: "var(--danger)" }}
          >
            <span>{saveError}</span>
            {conflict && (
              <button type="button" className="btn-secondary !py-1 text-xs" onClick={handleReloadLatest}>
                {t("reloadLatest")}
              </button>
            )}
          </div>
        )}

        {/* Sayfa alanı */}
        <div
          className="min-h-0 flex-1 overflow-auto p-3 sm:p-5"
          style={{ background: "var(--surface-muted)" }}
          onClick={() => setSelectedId(null)}
        >
          {loading ? (
            <div className="mx-auto max-w-2xl space-y-4">
              <div className="skeleton h-[28rem] w-full" />
              <div className="skeleton h-[28rem] w-full" />
            </div>
          ) : pdfError ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <p className="max-w-md text-sm font-medium" style={{ color: "var(--danger)" }}>
                {pdfError}
              </p>
              <button type="button" className="btn-secondary text-sm" onClick={onClose}>
                {t("close")}
              </button>
            </div>
          ) : (
            <div className="mx-auto flex flex-col items-center gap-6">
              {pages.map((metric) => (
                <PdfSignPage
                  key={`${docEpoch}-${metric.pageNumber}`}
                  metric={metric}
                  pdfDoc={pdfDoc}
                  zoom={zoom}
                  canPlace={canPlace}
                  placeOnTap={placeOnTap}
                  sigInfo={effectiveSigInfo}
                  sigSrc={sigSrc}
                  placements={placements.filter((p) => p.page === metric.pageNumber)}
                  selectedId={selectedId}
                  onSelect={setSelectedId}
                  onAdd={(cx, cy) => addPlacement(metric, cx, cy)}
                  onUpdate={updatePlacement}
                  onDelete={deletePlacement}
                  pageLabel={t("pageN", { n: metric.pageNumber })}
                  addButtonLabel={t("addToPage")}
                  deleteAriaLabel={t("deletePlacement")}
                  resizeAriaLabel={t("resizePlacement")}
                  signatureAlt={t("signatureAlt")}
                />
              ))}
            </div>
          )}
        </div>

        {/* Alt eylem çubuğu */}
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3 sm:px-5"
          style={{ borderColor: "var(--border)" }}
        >
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            {t("newVersionNote")}
          </p>
          <div className="flex items-center gap-2">
            {placements.length > 0 && (
              <button
                type="button"
                className="btn-ghost text-xs"
                disabled={saving}
                onClick={() => {
                  setPlacements([]);
                  setSelectedId(null);
                }}
              >
                {t("clearAll")}
              </button>
            )}
            <button
              type="button"
              className="btn-primary"
              disabled={!canPlace || placements.length === 0 || saving}
              onClick={saveSignedPdf}
            >
              {saving ? t("saving") : t("save", { count: placements.length })}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function PdfSignPage({
  metric,
  pdfDoc,
  zoom,
  canPlace,
  placeOnTap,
  sigInfo,
  sigSrc,
  placements,
  selectedId,
  onSelect,
  onAdd,
  onUpdate,
  onDelete,
  pageLabel,
  addButtonLabel,
  deleteAriaLabel,
  resizeAriaLabel,
  signatureAlt,
}: {
  metric: PageMetric;
  pdfDoc: PdfDocLike | null;
  zoom: number;
  canPlace: boolean;
  placeOnTap: boolean;
  sigInfo: SignatureInfo | null;
  sigSrc: string | null;
  placements: Placement[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onAdd: (cx: number, cy: number) => void;
  onUpdate: (id: string, patch: Partial<Placement>) => void;
  onDelete: (id: string) => void;
  pageLabel: string;
  addButtonLabel: string;
  deleteAriaLabel: string;
  resizeAriaLabel: string;
  signatureAlt: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(metric.pageNumber <= 2);
  const [pageWidthPx, setPageWidthPx] = useState(Math.round(720 * zoom));
  const [dropActive, setDropActive] = useState(false);

  const baseWidth = Math.min(760, Math.max(300, metric.width * 1.15));
  const targetWidth = Math.round(baseWidth * zoom);

  // Görünürlük izleyici: çok sayfalı PDF'lerde yalnızca ekrana yaklaşan sayfaları çiz.
  useEffect(() => {
    if (visible) return;
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          obs.disconnect();
        }
      },
      { rootMargin: "400px" }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [visible]);

  // Gerçek render edilen kapsayıcı genişliğini izle (tarih yazı tipi boyutunu eşitlemek için).
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    setPageWidthPx(el.clientWidth || targetWidth);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 0) setPageWidthPx(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [targetWidth]);

  // PDF sayfasını tuvale çiz.
  useEffect(() => {
    if (!visible || !pdfDoc || !canvasRef.current) return;
    let cancelled = false;
    let renderTask: { promise: Promise<void>; cancel: () => void } | null = null;

    async function draw() {
      if (!pdfDoc || !canvasRef.current) return;
      const page = await pdfDoc.getPage(metric.pageNumber);
      if (cancelled || !canvasRef.current) return;
      const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2);
      const scale = (targetWidth / Math.max(1, metric.width)) * dpr;
      const viewport = page.getViewport({ scale });
      const canvas = canvasRef.current;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      renderTask = page.render({ canvas, canvasContext: ctx, viewport });
      try {
        await renderTask.promise;
      } catch {
        // Yakınlaştırma veya kapanma sırasında iptal edilen çizim yok sayılır.
      }
    }

    void draw();
    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [visible, pdfDoc, metric.pageNumber, metric.width, targetWidth]);

  function handleSurfaceClick(e: React.MouseEvent<HTMLDivElement>) {
    e.stopPropagation();
    if (e.target !== containerRef.current && e.target !== canvasRef.current) return;
    if (!canPlace || !placeOnTap || !containerRef.current) {
      onSelect(null);
      return;
    }
    const rect = containerRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const cx = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    const cy = clamp((e.clientY - rect.top) / rect.height, 0, 1);
    onAdd(cx, cy);
  }

  function handleDragOver(e: React.DragEvent<HTMLDivElement>) {
    if (!canPlace) return;
    if (e.dataTransfer.types.includes("application/x-cdrive-signature")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setDropActive(true);
    }
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    setDropActive(false);
    if (!canPlace || !containerRef.current) return;
    if (!e.dataTransfer.types.includes("application/x-cdrive-signature")) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = containerRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const cx = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    const cy = clamp((e.clientY - rect.top) / rect.height, 0, 1);
    onAdd(cx, cy);
  }

  const pageHeightPx = (pageWidthPx * metric.height) / Math.max(1, metric.width);

  return (
    <div className="flex max-w-full flex-col items-center gap-1.5">
      <div className="flex w-full items-center justify-between gap-2 px-1 text-xs" style={{ color: "var(--text-secondary)" }}>
        <span className="font-medium">{pageLabel}</span>
        {canPlace && (
          <button
            type="button"
            className="btn-ghost !px-2.5 !py-1 text-xs"
            onClick={(e) => {
              e.stopPropagation();
              onAdd(0.5, 0.72);
            }}
          >
            {addButtonLabel}
          </button>
        )}
      </div>

      <div
        ref={containerRef}
        onClick={handleSurfaceClick}
        onDragOver={handleDragOver}
        onDragLeave={() => setDropActive(false)}
        onDrop={handleDrop}
        className="relative max-w-full select-none rounded-lg border bg-white"
        style={{
          width: targetWidth,
          aspectRatio: `${metric.width} / ${metric.height}`,
          borderColor: dropActive ? "var(--accent)" : "var(--border)",
          boxShadow: "var(--shadow-md)",
          cursor: canPlace && placeOnTap ? "crosshair" : "default",
        }}
      >
        <canvas ref={canvasRef} className="block h-full w-full rounded-lg" />

        {sigInfo &&
          sigSrc &&
          placements.map((p) => (
            <SignatureOverlay
              key={p.id}
              placement={p}
              sigAspect={sigInfo.width / Math.max(1, sigInfo.height)}
              sigSrc={sigSrc}
              selected={p.id === selectedId}
              pageContainerRef={containerRef}
              pageHeightPx={pageHeightPx}
              onSelect={() => onSelect(p.id)}
              onUpdate={(patch) => onUpdate(p.id, patch)}
              onDelete={() => onDelete(p.id)}
              deleteAriaLabel={deleteAriaLabel}
              resizeAriaLabel={resizeAriaLabel}
              signatureAlt={signatureAlt}
            />
          ))}
      </div>
    </div>
  );
}

function SignatureOverlay({
  placement,
  sigAspect,
  sigSrc,
  selected,
  pageContainerRef,
  pageHeightPx,
  onSelect,
  onUpdate,
  onDelete,
  deleteAriaLabel,
  resizeAriaLabel,
  signatureAlt,
}: {
  placement: Placement;
  sigAspect: number;
  sigSrc: string;
  selected: boolean;
  pageContainerRef: React.RefObject<HTMLDivElement | null>;
  pageHeightPx: number;
  onSelect: () => void;
  onUpdate: (patch: Partial<Placement>) => void;
  onDelete: () => void;
  deleteAriaLabel: string;
  resizeAriaLabel: string;
  signatureAlt: string;
}) {
  const dragState = useRef<{
    mode: "move" | Corner;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    origW: number;
    origH: number;
    rectW: number;
    rectH: number;
  } | null>(null);

  function startPointer(mode: "move" | Corner, e: React.PointerEvent<HTMLElement>) {
    e.stopPropagation();
    e.preventDefault();
    onSelect();
    const container = pageContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    e.currentTarget.setPointerCapture(e.pointerId);
    dragState.current = {
      mode,
      startX: e.clientX,
      startY: e.clientY,
      origX: placement.x,
      origY: placement.y,
      origW: placement.width,
      origH: placement.height,
      rectW: rect.width,
      rectH: rect.height,
    };
  }

  function movePointer(e: React.PointerEvent<HTMLElement>) {
    const st = dragState.current;
    if (!st) return;
    e.stopPropagation();
    e.preventDefault();

    const dxPx = e.clientX - st.startX;
    const dyPx = e.clientY - st.startY;

    if (st.mode === "move") {
      const nextX = clamp(st.origX + dxPx / st.rectW, 0, Math.max(0, 1 - st.origW));
      const nextY = clamp(st.origY + dyPx / st.rectH, 0, Math.max(0, 1 - st.origH));
      onUpdate({ x: nextX, y: nextY });
      return;
    }

    const origLeft = st.origX * st.rectW;
    const origTop = st.origY * st.rectH;
    const origW = st.origW * st.rectW;
    const origH = st.origH * st.rectH;
    const minW = Math.max(32, st.rectW * 0.05);

    let newLeft = origLeft;
    let newTop = origTop;
    let newW = origW;

    if (st.mode === "se") {
      const deltaW = Math.abs(dxPx) >= Math.abs(dyPx * sigAspect) ? dxPx : dyPx * sigAspect;
      const maxW = Math.min(st.rectW - origLeft, (st.rectH - origTop) * sigAspect);
      newW = clamp(origW + deltaW, minW, Math.max(minW, maxW));
    } else if (st.mode === "sw") {
      const deltaW = Math.abs(dxPx) >= Math.abs(dyPx * sigAspect) ? -dxPx : dyPx * sigAspect;
      const maxW = Math.min(origLeft + origW, (st.rectH - origTop) * sigAspect);
      newW = clamp(origW + deltaW, minW, Math.max(minW, maxW));
      newLeft = origLeft + origW - newW;
    } else if (st.mode === "ne") {
      const deltaW = Math.abs(dxPx) >= Math.abs(dyPx * sigAspect) ? dxPx : -dyPx * sigAspect;
      const maxW = Math.min(st.rectW - origLeft, (origTop + origH) * sigAspect);
      newW = clamp(origW + deltaW, minW, Math.max(minW, maxW));
      newTop = origTop + origH - newW / sigAspect;
    } else {
      // nw
      const deltaW = Math.abs(dxPx) >= Math.abs(dyPx * sigAspect) ? -dxPx : -dyPx * sigAspect;
      const maxW = Math.min(origLeft + origW, (origTop + origH) * sigAspect);
      newW = clamp(origW + deltaW, minW, Math.max(minW, maxW));
      newLeft = origLeft + origW - newW;
      newTop = origTop + origH - newW / sigAspect;
    }

    const newH = newW / sigAspect;
    onUpdate({
      x: clamp(newLeft / st.rectW, 0, 1),
      y: clamp(newTop / st.rectH, 0, 1),
      width: clamp(newW / st.rectW, 0.01, 1),
      height: clamp(newH / st.rectH, 0.01, 1),
    });
  }

  function endPointer(e: React.PointerEvent<HTMLElement>) {
    if (!dragState.current) return;
    e.stopPropagation();
    dragState.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }

  const sigHeightPx = placement.height * pageHeightPx;
  const dateFontPx = clamp(sigHeightPx * 0.22, 7, 14);
  const dateAbove = placement.y + placement.height > 0.94;

  const corners: Array<{ corner: Corner; posClass: string; cursor: string }> = [
    { corner: "nw", posClass: "-left-3 -top-3", cursor: "nwse-resize" },
    { corner: "ne", posClass: "-right-3 -top-3", cursor: "nesw-resize" },
    { corner: "sw", posClass: "-bottom-3 -left-3", cursor: "nesw-resize" },
    { corner: "se", posClass: "-bottom-3 -right-3", cursor: "nwse-resize" },
  ];

  return (
    <div
      onClick={(e) => {
        e.stopPropagation();
        onSelect();
      }}
      onPointerDown={(e) => startPointer("move", e)}
      onPointerMove={movePointer}
      onPointerUp={endPointer}
      onPointerCancel={endPointer}
      className="absolute"
      style={{
        left: `${placement.x * 100}%`,
        top: `${placement.y * 100}%`,
        width: `${placement.width * 100}%`,
        height: `${placement.height * 100}%`,
        touchAction: "none",
        cursor: "move",
        outline: selected ? "2px solid var(--accent)" : "1px dashed rgb(15 23 42 / 0.45)",
        outlineOffset: 1,
        borderRadius: 4,
      }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={sigSrc}
        alt={signatureAlt}
        draggable={false}
        className="pointer-events-none h-full w-full object-fill"
      />

      {placement.showDate && placement.dateText.trim() && (
        <span
          className="pointer-events-none absolute left-0 whitespace-nowrap"
          style={{
            ...(dateAbove ? { bottom: "100%", marginBottom: 2 } : { top: "100%", marginTop: 2 }),
            fontSize: `${dateFontPx}px`,
            lineHeight: 1.15,
            fontFamily: "Helvetica, Arial, sans-serif",
            color: "#262b38",
          }}
        >
          {placement.dateText.trim()}
        </span>
      )}

      {/* Silme düğmesi */}
      <button
        type="button"
        aria-label={deleteAriaLabel}
        title={deleteAriaLabel}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onDelete();
        }}
        className="absolute -right-3 -top-3 z-20 flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold text-white shadow"
        style={{ background: "var(--danger)", touchAction: "none" }}
      >
        ×
      </button>

      {/* Köşe boyutlandırma tutamaçları (sağ-üst hariç silme düğmesiyle çakışmasın; seçiliyken 3 köşe + her zaman sağ-alt) */}
      {corners
        .filter((c) => c.corner !== "ne" && (selected || c.corner === "se"))
        .map(({ corner, posClass, cursor }) => (
          <div
            key={corner}
            role="slider"
            aria-label={resizeAriaLabel}
            aria-valuenow={Math.round(placement.width * 100)}
            tabIndex={-1}
            onPointerDown={(e) => startPointer(corner, e)}
            onPointerMove={movePointer}
            onPointerUp={endPointer}
            onPointerCancel={endPointer}
            className={`absolute ${posClass} z-10 flex h-6 w-6 items-center justify-center`}
            style={{ cursor, touchAction: "none" }}
          >
            <span
              className="h-3 w-3 rounded-full border-2 border-white shadow"
              style={{ background: "var(--accent)" }}
            />
          </div>
        ))}
    </div>
  );
}
