"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useToast } from "@/components/ToastProvider";
import { withBasePath } from "@/lib/basePath";
import { formatBytesStr, formatDate } from "@/lib/format";
import type { MeUser } from "@/lib/types";

type SignatureMeta = {
  hasSignature: boolean;
  width?: number;
  height?: number;
  size?: number;
  sensitivity?: number;
  updatedAt?: string;
};

type InputMode = "upload" | "draw";
type InkColor = "#111827" | "#1e3a8a";
type StrokePoint = { x: number; y: number };
type Stroke = { color: InkColor; points: StrokePoint[] };

const MAX_BYTES = 10 * 1024 * 1024;
const ALLOWED_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const INK_OPTIONS: Array<{ value: InkColor; key: "inkBlack" | "inkNavy" }> = [
  { value: "#111827", key: "inkBlack" },
  { value: "#1e3a8a", key: "inkNavy" },
];

const CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundImage:
    "linear-gradient(45deg, rgb(128 128 128 / 0.16) 25%, transparent 25%), " +
    "linear-gradient(-45deg, rgb(128 128 128 / 0.16) 25%, transparent 25%), " +
    "linear-gradient(45deg, transparent 75%, rgb(128 128 128 / 0.16) 75%), " +
    "linear-gradient(-45deg, transparent 75%, rgb(128 128 128 / 0.16) 75%)",
  backgroundSize: "16px 16px",
  backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
  backgroundColor: "var(--surface-solid)",
};

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function drawStroke(ctx: CanvasRenderingContext2D, stroke: Stroke, width: number, height: number) {
  const pts = stroke.points;
  if (pts.length === 0) return;
  ctx.save();
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const lineWidth = Math.max(2.2, Math.min(3.5, Math.min(width, height) * 0.016));
  ctx.lineWidth = lineWidth;

  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc(pts[0].x * width, pts[0].y * height, lineWidth / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  ctx.beginPath();
  ctx.moveTo(pts[0].x * width, pts[0].y * height);
  for (let i = 1; i < pts.length - 1; i++) {
    const cx = pts[i].x * width;
    const cy = pts[i].y * height;
    const nx = pts[i + 1].x * width;
    const ny = pts[i + 1].y * height;
    ctx.quadraticCurveTo(cx, cy, (cx + nx) / 2, (cy + ny) / 2);
  }
  const last = pts[pts.length - 1];
  ctx.lineTo(last.x * width, last.y * height);
  ctx.stroke();
  ctx.restore();
}

function renderStrokesToCanvas(canvas: HTMLCanvasElement, strokeList: Stroke[]) {
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(1, Math.round(rect.width || canvas.clientWidth || 480));
  const cssH = Math.max(1, Math.round(rect.height || canvas.clientHeight || 180));
  const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 3);
  const targetW = Math.max(1, Math.round(cssW * dpr));
  const targetH = Math.max(1, Math.round(cssH * dpr));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  for (const s of strokeList) {
    drawStroke(ctx, s, cssW, cssH);
  }
}

/** Hesap ayarları: kullanıcının kişisel görsel imzasını yükleme, çizme, hassasiyet ayarı, önizleme, değiştirme ve silme kartı. */
export default function SignatureCard({ user }: { user: MeUser }) {
  const t = useTranslations("signature.account");
  const toast = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [loading, setLoading] = useState(!user.impersonatedBy);
  const [meta, setMeta] = useState<SignatureMeta | null>(null);
  const [blocked, setBlocked] = useState<string | null>(
    user.impersonatedBy ? t("impersonationBlocked") : null
  );

  // Yükleme veya çizim modu
  const [mode, setMode] = useState<InputMode>("upload");
  const [drawOpen, setDrawOpen] = useState(false);
  const [inkColor, setInkColor] = useState<InkColor>("#111827");
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [isDrawing, setIsDrawing] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const activeStrokeRef = useRef<{ pointerId: number; stroke: Stroke } | null>(null);

  // Yeni veya değiştirilecek imza taslağı (kaydetmeden önce hassasiyet ayarıyla canlı önizleme)
  const [draftFile, setDraftFile] = useState<File | null>(null);
  const [sensitivity, setSensitivity] = useState(50);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewDims, setPreviewDims] = useState<{ width: number; height: number } | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const previewUrlRef = useRef<string | null>(null);

  const replacePreviewUrl = useCallback((next: string | null) => {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
    }
    previewUrlRef.current = next;
    setPreviewUrl(next);
  }, []);

  useEffect(() => {
    return () => {
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (user.impersonatedBy) return;
    let cancelled = false;
    fetch(withBasePath("/api/account/signature"), { cache: "no-store" })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (res.status === 403) {
          setBlocked(data.error ?? t("impersonationBlocked"));
          setMeta(null);
        } else if (!res.ok) {
          setError(data.error ?? t("loadFailed"));
        } else {
          setBlocked(null);
          setMeta(data as SignatureMeta);
          if (typeof data.sensitivity === "number") {
            setSensitivity(data.sensitivity);
          }
        }
      })
      .catch(() => {
        if (!cancelled) setError(t("loadFailed"));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [user.impersonatedBy, t]);

  // Taslak görsel veya hassasiyet değiştikçe sunucudan canlı saydam PNG önizlemesi al.
  useEffect(() => {
    if (!draftFile) return;
    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      setPreviewBusy(true);
      setError(null);
      try {
        const fd = new FormData();
        fd.append("file", draftFile);
        fd.append("sensitivity", String(sensitivity));
        const res = await fetch(withBasePath("/api/account/signature?preview=1"), {
          method: "POST",
          body: fd,
          signal: ctrl.signal,
        });
        if (!res.ok) {
          const d = await res.json().catch(() => ({}));
          setError(d.error ?? t("previewFailed"));
          replacePreviewUrl(null);
          setPreviewDims(null);
          return;
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        replacePreviewUrl(url);
        const pw = Number(res.headers.get("X-Signature-Width") ?? 0);
        const ph = Number(res.headers.get("X-Signature-Height") ?? 0);
        setPreviewDims(pw > 0 && ph > 0 ? { width: pw, height: ph } : null);
      } catch (e) {
        if ((e as { name?: string })?.name !== "AbortError") {
          setError(t("previewFailed"));
        }
      } finally {
        if (!ctrl.signal.aborted) {
          setPreviewBusy(false);
        }
      }
    }, 220);

    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [draftFile, sensitivity, replacePreviewUrl, t]);

  const effectiveBlocked = user.impersonatedBy ? t("impersonationBlocked") : blocked;
  const effectiveLoading = user.impersonatedBy ? false : loading;
  const showDrawPad =
    !effectiveBlocked &&
    !effectiveLoading &&
    !draftFile &&
    (drawOpen || (!meta?.hasSignature && mode === "draw"));

  // Çizim tuvali açıkken DPR'a göre yeniden ölçekle ve mevcut çizgileri çiz.
  useEffect(() => {
    if (!showDrawPad) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const current = activeStrokeRef.current ? [...strokes, activeStrokeRef.current.stroke] : strokes;
    renderStrokesToCanvas(canvas, current);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const next = activeStrokeRef.current ? [...strokes, activeStrokeRef.current.stroke] : strokes;
      renderStrokesToCanvas(canvas, next);
    });
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [showDrawPad, strokes]);

  function onFilePicked(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError(null);
    setConfirmDelete(false);
    setDrawOpen(false);
    setMode("upload");
    if (file.type && !ALLOWED_TYPES.has(file.type)) {
      setError(t("invalidType"));
      return;
    }
    if (file.size > MAX_BYTES) {
      setError(t("tooLarge"));
      return;
    }
    setDraftFile(file);
  }

  function cancelDraft() {
    setDraftFile(null);
    replacePreviewUrl(null);
    setPreviewDims(null);
    setError(null);
    if (typeof meta?.sensitivity === "number") {
      setSensitivity(meta.sensitivity);
    }
  }

  function openDrawMode() {
    setError(null);
    setConfirmDelete(false);
    setDraftFile(null);
    replacePreviewUrl(null);
    setPreviewDims(null);
    activeStrokeRef.current = null;
    setIsDrawing(false);
    setStrokes([]);
    setMode("draw");
    setDrawOpen(true);
  }

  function cancelDraw() {
    activeStrokeRef.current = null;
    setIsDrawing(false);
    setStrokes([]);
    setDrawOpen(false);
    setMode("upload");
    setError(null);
  }

  function handleCanvasPointerDown(e: React.PointerEvent<HTMLCanvasElement>) {
    if (saving) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (activeStrokeRef.current) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    const pt: StrokePoint = {
      x: clamp01((e.clientX - rect.left) / rect.width),
      y: clamp01((e.clientY - rect.top) / rect.height),
    };
    const nextStroke: Stroke = { color: inkColor, points: [pt] };
    activeStrokeRef.current = { pointerId: e.pointerId, stroke: nextStroke };
    setIsDrawing(true);
    setError(null);
    renderStrokesToCanvas(canvas, [...strokes, nextStroke]);
  }

  function handleCanvasPointerMove(e: React.PointerEvent<HTMLCanvasElement>) {
    const active = activeStrokeRef.current;
    if (!active || active.pointerId !== e.pointerId) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    e.preventDefault();
    const x = clamp01((e.clientX - rect.left) / rect.width);
    const y = clamp01((e.clientY - rect.top) / rect.height);
    const pts = active.stroke.points;
    const prev = pts[pts.length - 1];
    if (prev) {
      const dx = (x - prev.x) * rect.width;
      const dy = (y - prev.y) * rect.height;
      if (dx * dx + dy * dy < 0.25) return;
    }
    pts.push({ x, y });
    renderStrokesToCanvas(canvas, [...strokes, active.stroke]);
  }

  function handleCanvasPointerEnd(e: React.PointerEvent<HTMLCanvasElement>) {
    const active = activeStrokeRef.current;
    if (!active || active.pointerId !== e.pointerId) return;
    activeStrokeRef.current = null;
    setIsDrawing(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const finished = active.stroke;
    setStrokes((prev) => [...prev, finished]);
  }

  function undoStroke() {
    if (saving || strokes.length === 0) return;
    setError(null);
    setStrokes((prev) => prev.slice(0, -1));
  }

  function clearCanvas() {
    if (saving) return;
    activeStrokeRef.current = null;
    setIsDrawing(false);
    setError(null);
    setStrokes([]);
  }

  async function saveDrawing() {
    if (saving) return;
    if (strokes.length === 0) {
      setError(t("drawEmptyError"));
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;

    setSaving(true);
    setError(null);
    try {
      renderStrokesToCanvas(canvas, strokes);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!blob || blob.size === 0) {
        setError(t("drawEmptyError"));
        return;
      }

      const fd = new FormData();
      fd.append("file", new File([blob], "imza.png", { type: "image/png" }));
      fd.append("sensitivity", "50");
      const res = await fetch(withBasePath("/api/account/signature"), {
        method: "POST",
        body: fd,
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(d.error ?? t("saveFailed"));
        return;
      }
      setMeta(d as SignatureMeta);
      setStrokes([]);
      setDrawOpen(false);
      setMode("upload");
      toast(t("savedToast"), "success");
    } catch {
      setError(t("saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function saveDraft() {
    if (!draftFile || saving) return;
    setSaving(true);
    setError(null);
    try {
      const fd = new FormData();
      fd.append("file", draftFile);
      fd.append("sensitivity", String(sensitivity));
      const res = await fetch(withBasePath("/api/account/signature"), {
        method: "POST",
        body: fd,
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(d.error ?? t("saveFailed"));
        return;
      }
      setMeta(d as SignatureMeta);
      setDraftFile(null);
      replacePreviewUrl(null);
      setPreviewDims(null);
      toast(t("savedToast"), "success");
    } catch {
      setError(t("saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function removeSignature() {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(withBasePath("/api/account/signature"), { method: "DELETE" });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        setError(d.error ?? t("deleteFailed"));
        return;
      }
      setMeta({ hasSignature: false });
      setConfirmDelete(false);
      toast(t("deletedToast"), "success");
    } catch {
      setError(t("deleteFailed"));
    } finally {
      setSaving(false);
    }
  }

  const savedImageSrc =
    meta?.hasSignature && meta.updatedAt
      ? withBasePath(`/api/account/signature/image?v=${encodeURIComponent(meta.updatedAt)}`)
      : null;

  const hasStrokes = strokes.length > 0;

  return (
    <div className="card space-y-4 p-5">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
            {t("title")}
          </h2>
          <p className="mt-1 text-sm" style={{ color: "var(--text-secondary)" }}>
            {t("description")}
          </p>
        </div>
        {!effectiveBlocked && !effectiveLoading && (
          <span className="badge shrink-0">
            {meta?.hasSignature ? t("statusReady") : t("statusEmpty")}
          </span>
        )}
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={onFilePicked}
      />

      {effectiveBlocked ? (
        <div
          className="rounded-xl border px-4 py-3 text-sm"
          style={{ borderColor: "var(--border)", background: "var(--surface-muted)", color: "var(--text-secondary)" }}
        >
          {effectiveBlocked}
        </div>
      ) : effectiveLoading ? (
        <div className="skeleton h-28 w-full" />
      ) : draftFile ? (
        <div className="space-y-4">
          <div
            className="relative flex min-h-[9rem] items-center justify-center overflow-hidden rounded-xl border p-4"
            style={{ ...CHECKERBOARD_STYLE, borderColor: "var(--border)" }}
          >
            {previewBusy && (
              <span
                className="badge absolute right-2.5 top-2.5"
                style={{ background: "var(--surface-solid)" }}
              >
                {t("processing")}
              </span>
            )}
            {previewUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={previewUrl}
                alt={t("previewAlt")}
                className="max-h-36 max-w-full object-contain"
              />
            ) : (
              <span className="text-sm" style={{ color: "var(--text-tertiary)" }}>
                {previewBusy ? t("processing") : t("previewUnavailable")}
              </span>
            )}
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs" style={{ color: "var(--text-secondary)" }}>
              <label htmlFor="signature-sensitivity" className="font-medium" style={{ color: "var(--text-primary)" }}>
                {t("sensitivityLabel")}
              </label>
              <span>{sensitivity}</span>
            </div>
            <input
              id="signature-sensitivity"
              type="range"
              min={0}
              max={100}
              step={1}
              value={sensitivity}
              onChange={(e) => setSensitivity(Number(e.target.value))}
              className="w-full accent-[var(--accent)]"
            />
            <div className="flex justify-between text-[11px]" style={{ color: "var(--text-tertiary)" }}>
              <span>{t("sensitivityLow")}</span>
              <span>{t("sensitivityHigh")}</span>
            </div>
            {previewDims && (
              <p className="text-xs" style={{ color: "var(--text-tertiary)" }}>
                {t("dimensions", { width: previewDims.width, height: previewDims.height })}
              </p>
            )}
          </div>

          {error && (
            <p className="text-sm" style={{ color: "var(--danger)" }}>
              {error}
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="btn-primary"
              disabled={saving || previewBusy || !previewUrl}
              onClick={saveDraft}
            >
              {saving ? t("saving") : t("save")}
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={saving}
              onClick={() => fileInputRef.current?.click()}
            >
              {t("pickAnother")}
            </button>
            <button type="button" className="btn-ghost" disabled={saving} onClick={cancelDraft}>
              {t("cancel")}
            </button>
          </div>
        </div>
      ) : showDrawPad ? (
        <div className="space-y-3">
          {!meta?.hasSignature && (
            <div
              className="inline-flex rounded-xl border p-0.5 text-xs"
              style={{ borderColor: "var(--border)", background: "var(--surface-muted)" }}
              role="tablist"
            >
              <button
                type="button"
                role="tab"
                aria-selected={false}
                className="rounded-lg px-3 py-1.5 font-medium transition-colors"
                style={{ color: "var(--text-secondary)" }}
                onClick={cancelDraw}
              >
                {t("tabUpload")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={true}
                className="rounded-lg px-3 py-1.5 font-medium shadow-sm transition-colors"
                style={{ background: "var(--surface-solid)", color: "var(--text-primary)" }}
              >
                {t("tabDraw")}
              </button>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-1.5">
              <span className="font-medium" style={{ color: "var(--text-secondary)" }}>
                {t("inkColor")}:
              </span>
              {INK_OPTIONS.map((opt) => {
                const active = inkColor === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={active}
                    disabled={saving}
                    onClick={() => setInkColor(opt.value)}
                    className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors"
                    style={{
                      borderColor: active ? "var(--accent)" : "var(--border)",
                      background: active ? "var(--accent-soft)" : "var(--surface-solid)",
                      color: active ? "var(--accent-soft-foreground)" : "var(--text-primary)",
                    }}
                  >
                    <span
                      className="h-2.5 w-2.5 rounded-full"
                      style={{ background: opt.value }}
                      aria-hidden="true"
                    />
                    {t(opt.key)}
                  </button>
                );
              })}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className="btn-ghost !px-2.5 !py-1 text-xs"
                disabled={saving || !hasStrokes}
                onClick={undoStroke}
              >
                {t("undo")}
              </button>
              <button
                type="button"
                className="btn-ghost !px-2.5 !py-1 text-xs"
                disabled={saving || !hasStrokes}
                onClick={clearCanvas}
              >
                {t("clear")}
              </button>
            </div>
          </div>

          <div
            className="relative h-44 w-full overflow-hidden rounded-xl border bg-white sm:h-48"
            style={{ borderColor: "var(--border)" }}
          >
            <div
              className="pointer-events-none absolute inset-x-6 bottom-9 border-b border-dashed border-slate-300"
              aria-hidden="true"
            />
            {!hasStrokes && !isDrawing && (
              <span className="pointer-events-none absolute inset-0 flex items-center justify-center px-4 text-center text-xs text-slate-400">
                {t("drawHint")}
              </span>
            )}
            <canvas
              ref={canvasRef}
              aria-label={t("canvasAria")}
              onPointerDown={handleCanvasPointerDown}
              onPointerMove={handleCanvasPointerMove}
              onPointerUp={handleCanvasPointerEnd}
              onPointerCancel={handleCanvasPointerEnd}
              className="block h-full w-full cursor-crosshair select-none"
              style={{ touchAction: "none" }}
            />
          </div>

          {error && (
            <p className="text-sm" style={{ color: "var(--danger)" }}>
              {error}
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="btn-primary"
              disabled={saving || !hasStrokes}
              onClick={saveDrawing}
            >
              {saving ? t("saving") : t("save")}
            </button>
            {meta?.hasSignature && (
              <button type="button" className="btn-ghost" disabled={saving} onClick={cancelDraw}>
                {t("cancel")}
              </button>
            )}
          </div>
        </div>
      ) : meta?.hasSignature && savedImageSrc ? (
        <div className="space-y-3">
          <div
            className="flex min-h-[8rem] items-center justify-center overflow-hidden rounded-xl border p-4"
            style={{ ...CHECKERBOARD_STYLE, borderColor: "var(--border)" }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={savedImageSrc}
              alt={t("savedAlt")}
              className="max-h-32 max-w-full object-contain"
            />
          </div>
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            {meta.width && meta.height ? `${meta.width}×${meta.height} px` : ""}
            {meta.size ? ` · ${formatBytesStr(meta.size)}` : ""}
            {meta.updatedAt ? ` · ${formatDate(meta.updatedAt)}` : ""}
          </p>
          {error && (
            <p className="text-sm" style={{ color: "var(--danger)" }}>
              {error}
            </p>
          )}
          {confirmDelete ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-sm"
              style={{ borderColor: "var(--border)", background: "var(--surface-muted)" }}
            >
              <span style={{ color: "var(--text-primary)" }}>{t("deleteConfirm")}</span>
              <div className="flex gap-2">
                <button
                  type="button"
                  className="btn-ghost text-xs"
                  disabled={saving}
                  onClick={() => setConfirmDelete(false)}
                >
                  {t("cancel")}
                </button>
                <button
                  type="button"
                  className="rounded-full px-3.5 py-1.5 text-xs font-medium text-white"
                  style={{ background: "var(--danger)" }}
                  disabled={saving}
                  onClick={removeSignature}
                >
                  {saving ? t("deleting") : t("deleteConfirmAction")}
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="btn-secondary"
                disabled={saving}
                onClick={() => fileInputRef.current?.click()}
              >
                {t("replace")}
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={saving}
                onClick={openDrawMode}
              >
                {t("draw")}
              </button>
              <button
                type="button"
                className="btn-ghost"
                style={{ color: "var(--danger)" }}
                disabled={saving}
                onClick={() => setConfirmDelete(true)}
              >
                {t("delete")}
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          <div
            className="inline-flex rounded-xl border p-0.5 text-xs"
            style={{ borderColor: "var(--border)", background: "var(--surface-muted)" }}
            role="tablist"
          >
            <button
              type="button"
              role="tab"
              aria-selected={true}
              className="rounded-lg px-3 py-1.5 font-medium shadow-sm transition-colors"
              style={{ background: "var(--surface-solid)", color: "var(--text-primary)" }}
            >
              {t("tabUpload")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={false}
              className="rounded-lg px-3 py-1.5 font-medium transition-colors"
              style={{ color: "var(--text-secondary)" }}
              onClick={openDrawMode}
            >
              {t("tabDraw")}
            </button>
          </div>

          <div
            className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed px-4 py-6 text-center"
            style={{ borderColor: "var(--border)" }}
          >
            <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
              {t("emptyHint")}
            </p>
            <p className="text-xs" style={{ color: "var(--text-tertiary)" }}>
              {t("formatsHint")}
            </p>
            <div className="mt-1 flex flex-wrap justify-center gap-2">
              <button
                type="button"
                className="btn-primary"
                onClick={() => fileInputRef.current?.click()}
              >
                {t("upload")}
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={openDrawMode}
              >
                {t("draw")}
              </button>
            </div>
          </div>
          {error && (
            <p className="text-sm" style={{ color: "var(--danger)" }}>
              {error}
            </p>
          )}
        </div>
      )}

      <p className="text-xs" style={{ color: "var(--text-tertiary)" }}>
        {t("privacyNote")}
      </p>
    </div>
  );
}
