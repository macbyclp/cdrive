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

const MAX_BYTES = 10 * 1024 * 1024;
const ALLOWED_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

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

/** Hesap ayarları: kullanıcının kişisel görsel imzasını yükleme, hassasiyet ayarı, önizleme, değiştirme ve silme kartı. */
export default function SignatureCard({ user }: { user: MeUser }) {
  const t = useTranslations("signature.account");
  const toast = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [loading, setLoading] = useState(true);
  const [meta, setMeta] = useState<SignatureMeta | null>(null);
  const [blocked, setBlocked] = useState<string | null>(
    user.impersonatedBy ? t("impersonationBlocked") : null
  );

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

  const loadMeta = useCallback(async () => {
    if (user.impersonatedBy) {
      setBlocked(t("impersonationBlocked"));
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(withBasePath("/api/account/signature"), { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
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
    } catch {
      setError(t("loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [user.impersonatedBy, t]);

  useEffect(() => {
    void loadMeta();
  }, [loadMeta]);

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

  function onFilePicked(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError(null);
    setConfirmDelete(false);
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
        {!blocked && !loading && (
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

      {blocked ? (
        <div
          className="rounded-xl border px-4 py-3 text-sm"
          style={{ borderColor: "var(--border)", background: "var(--surface-muted)", color: "var(--text-secondary)" }}
        >
          {blocked}
        </div>
      ) : loading ? (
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
            className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed px-4 py-6 text-center"
            style={{ borderColor: "var(--border)" }}
          >
            <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
              {t("emptyHint")}
            </p>
            <p className="text-xs" style={{ color: "var(--text-tertiary)" }}>
              {t("formatsHint")}
            </p>
            <button
              type="button"
              className="btn-primary mt-1"
              onClick={() => fileInputRef.current?.click()}
            >
              {t("upload")}
            </button>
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
