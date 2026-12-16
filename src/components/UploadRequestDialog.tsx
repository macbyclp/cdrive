"use client";

import { useEffect, useState } from "react";
import { useToast } from "@/components/ToastProvider";
import { formatDate } from "@/lib/format";
import { withBasePath } from "@/lib/basePath";

type UploadRequestItem = {
  id: string;
  token: string;
  title: string;
  note: string | null;
  expiresAt: string;
  maxFiles: number;
  uploadCount: number;
  revoked: boolean;
  hasPassword: boolean;
  createdAt: string;
};

const EXPIRY_OPTIONS = [
  { label: "1 saat", hours: 1 },
  { label: "24 saat", hours: 24 },
  { label: "3 gün", hours: 24 * 3 },
  { label: "7 gün", hours: 24 * 7 },
  { label: "14 gün", hours: 24 * 14 },
  { label: "30 gün", hours: 24 * 30 },
] as const;

const DEFAULT_EXPIRY_IDX = 3; // 7 gün

export default function UploadRequestDialog({
  folderId,
  folderName,
  onClose,
}: {
  folderId: string;
  folderName: string;
  onClose: () => void;
}) {
  const toast = useToast();
  const [items, setItems] = useState<UploadRequestItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [expiryIdx, setExpiryIdx] = useState(DEFAULT_EXPIRY_IDX);
  const [maxFiles, setMaxFiles] = useState(20);
  const [passwordEnabled, setPasswordEnabled] = useState(false);
  const [password, setPassword] = useState("");
  const [copiedToken, setCopiedToken] = useState<string | null>(null);
  const [loadedAt, setLoadedAt] = useState(0);

  async function fetchList() {
    const res = await fetch(withBasePath(`/api/upload-requests?folderId=${encodeURIComponent(folderId)}`));
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      throw new Error(d.error ?? "İstekler yüklenemedi");
    }
    return (await res.json()) as UploadRequestItem[];
  }

  async function reload() {
    setLoading(true);
    setError(null);
    try {
      const list = await fetchList();
      setItems(list);
      setLoadedAt(Date.now());
      if (list.filter((x) => !x.revoked).length === 0) {
        setCreating(true);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "İstekler yüklenemedi");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    fetch(withBasePath(`/api/upload-requests?folderId=${encodeURIComponent(folderId)}`))
      .then(async (res) => {
        if (!res.ok) {
          const d = await res.json().catch(() => ({}));
          throw new Error(d.error ?? "İstekler yüklenemedi");
        }
        return (await res.json()) as UploadRequestItem[];
      })
      .then((list) => {
        if (cancelled) return;
        setItems(list);
        setLoadedAt(Date.now());
        if (list.filter((x) => !x.revoked).length === 0) {
          setCreating(true);
        }
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "İstekler yüklenemedi");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [folderId]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function createRequest(e: React.FormEvent) {
    e.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      toast("Başlık gerekli", "error");
      return;
    }
    if (passwordEnabled && password.length < 4) {
      toast("Şifre en az 4 karakter olmalı", "error");
      return;
    }
    const clampedMaxFiles = Math.min(200, Math.max(1, Math.floor(Number(maxFiles) || 20)));
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(withBasePath("/api/upload-requests"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          folderId,
          title: trimmedTitle,
          note: note.trim() || undefined,
          expiresInHours: EXPIRY_OPTIONS[expiryIdx].hours,
          maxFiles: clampedMaxFiles,
          ...(passwordEnabled ? { password } : {}),
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toast(d.error ?? "Dosya isteği oluşturulamadı", "error");
        return;
      }
      setCreating(false);
      setTitle("");
      setNote("");
      setExpiryIdx(DEFAULT_EXPIRY_IDX);
      setMaxFiles(20);
      setPasswordEnabled(false);
      setPassword("");
      toast("Dosya isteği oluşturuldu", "success");
      await reload();
    } finally {
      setBusy(false);
    }
  }

  async function revokeRequest(id: string) {
    const res = await fetch(withBasePath(`/api/upload-requests/${id}`), { method: "DELETE" });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast(d.error ?? "İstek iptal edilemedi", "error");
      return;
    }
    toast("Dosya isteği iptal edildi");
    await reload();
  }

  function copyLink(token: string) {
    const url = `${window.location.origin}${withBasePath(`/r/${token}`)}`;
    navigator.clipboard
      .writeText(url)
      .then(() => {
        setCopiedToken(token);
        toast("Bağlantı kopyalandı", "success");
        setTimeout(() => setCopiedToken((t) => (t === token ? null : t)), 2000);
      })
      .catch(() => toast("Kopyalanamadı", "error"));
  }

  const activeItems = items.filter((item) => !item.revoked);

  return (
    <div
      className="dialog-overlay fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 px-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="dialog-panel max-h-[88vh] w-full max-w-lg overflow-y-auto rounded-2xl border p-6"
        style={{ background: "var(--surface)", borderColor: "var(--border)", boxShadow: "var(--shadow-lg)" }}
      >
        <div className="mb-5 flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-3">
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-lg"
              style={{ background: "var(--accent-soft)" }}
              aria-hidden="true"
            >
              📥
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
                Dosya iste
              </h2>
              <p className="truncate text-sm" style={{ color: "var(--text-secondary)" }}>
                {folderName}
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="btn-ghost shrink-0">
            Kapat
          </button>
        </div>

        <p className="mb-4 text-xs leading-relaxed" style={{ color: "var(--text-secondary)" }}>
          Hesabı olmayan kişiler bu bağlantıyla doğrudan bu klasöre dosya yükleyebilir. Klasördeki mevcut dosyaları göremezler.
        </p>

        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
            Dosya istekleri
          </h3>
          {!creating && (
            <button type="button" className="btn-secondary text-xs" onClick={() => setCreating(true)}>
              + Yeni istek
            </button>
          )}
        </div>

        {creating && (
          <form
            onSubmit={createRequest}
            className="mb-4 space-y-3 rounded-xl border p-4"
            style={{ borderColor: "var(--accent)", background: "var(--accent-soft)" }}
          >
            <label className="block">
              <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
                Başlık
              </span>
              <input
                type="text"
                required
                maxLength={191}
                placeholder="Örn. Sözleşme ve kimlik belgeleri"
                className="input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>

            <label className="block">
              <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
                Not (isteğe bağlı)
              </span>
              <textarea
                rows={2}
                maxLength={2000}
                placeholder="Gönderen kişi için kısa açıklama veya talimat…"
                className="input resize-y"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </label>

            <div>
              <span className="mb-1.5 block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
                Geçerlilik süresi
              </span>
              <div className="flex flex-wrap gap-1.5">
                {EXPIRY_OPTIONS.map((opt, i) => (
                  <button
                    key={opt.label}
                    type="button"
                    onClick={() => setExpiryIdx(i)}
                    className="rounded-full border px-3 py-1 text-xs font-medium transition-colors"
                    style={
                      expiryIdx === i
                        ? { background: "var(--accent)", color: "var(--accent-foreground)", borderColor: "var(--accent)" }
                        : { background: "var(--surface)", color: "var(--text-secondary)", borderColor: "var(--border)" }
                    }
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1">
              <span className="block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
                En fazla dosya sayısı
              </span>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={1}
                  max={200}
                  step={1}
                  value={maxFiles}
                  onChange={(e) => setMaxFiles(Math.min(200, Math.max(1, Math.floor(Number(e.target.value) || 1))))}
                  className="input py-1.5 text-sm"
                  style={{ width: "6rem" }}
                  aria-label="En fazla dosya sayısı"
                />
                <span className="text-xs" style={{ color: "var(--text-secondary)" }}>
                  dosya (en çok 200, dosya başı en çok 100 MB)
                </span>
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="flex items-center gap-2 text-xs font-medium" style={{ color: "var(--text-primary)" }}>
                <input
                  type="checkbox"
                  checked={passwordEnabled}
                  onChange={(e) => setPasswordEnabled(e.target.checked)}
                  className="h-3.5 w-3.5 shrink-0"
                />
                Şifreyle koru
              </label>
              {passwordEnabled && (
                <div className="pl-5.5">
                  <input
                    type="text"
                    minLength={4}
                    maxLength={100}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="En az 4 karakter"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="input py-1.5 text-sm"
                    aria-label="İstek şifresi"
                  />
                  <p className="mt-1 text-xs" style={{ color: "var(--text-tertiary)" }}>
                    Şifreyi bağlantıdan ayrı bir kanaldan ilet.
                  </p>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-1">
              {activeItems.length > 0 && (
                <button type="button" className="btn-ghost text-xs" onClick={() => setCreating(false)}>
                  Vazgeç
                </button>
              )}
              <button type="submit" disabled={busy} className="btn-primary text-xs">
                {busy ? "Oluşturuluyor…" : "Bağlantı oluştur"}
              </button>
            </div>
          </form>
        )}

        {error && <p className="mb-3 text-sm text-red-600 dark:text-red-400">{error}</p>}

        {loading ? (
          <div className="space-y-2">
            <div className="skeleton h-16 w-full" />
            <div className="skeleton h-16 w-full" />
          </div>
        ) : (
          <div className="space-y-2">
            {activeItems.length === 0 && !creating && (
              <p className="text-sm" style={{ color: "var(--text-tertiary)" }}>
                Bu klasör için aktif dosya isteği yok.
              </p>
            )}
            {activeItems.map((item) => {
              const url = `${typeof window !== "undefined" ? window.location.origin : ""}${withBasePath(`/r/${item.token}`)}`;
              const copied = copiedToken === item.token;
              const isExpired = loadedAt > 0 && new Date(item.expiresAt).getTime() < loadedAt;
              const isFull = item.uploadCount >= item.maxFiles;
              return (
                <div
                  key={item.id}
                  className="link-card overflow-hidden rounded-xl border"
                  style={{ borderColor: "var(--border)" }}
                >
                  <div className="px-3 pt-3">
                    <div className="truncate text-sm font-medium" style={{ color: "var(--text-primary)" }}>
                      {item.title}
                    </div>
                    {item.note && (
                      <p className="mt-0.5 line-clamp-2 text-xs" style={{ color: "var(--text-secondary)" }}>
                        {item.note}
                      </p>
                    )}
                    <div className="mt-1.5 flex items-center gap-1.5">
                      <span className="text-xs" aria-hidden="true">
                        🔗
                      </span>
                      <code
                        className="min-w-0 flex-1 truncate text-xs"
                        style={{ color: "var(--text-secondary)" }}
                        title={url}
                      >
                        {url.replace(/^https?:\/\//, "")}
                      </code>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 px-3 pb-2.5 pt-2">
                    <span className="badge">
                      {item.uploadCount}/{item.maxFiles} dosya
                    </span>
                    {item.hasPassword && <span className="badge">🔒 şifreli</span>}
                    <span className="badge">↳ {formatDate(item.expiresAt)}</span>
                    {isExpired && (
                      <span className="badge" style={{ color: "var(--danger)" }}>
                        süresi doldu
                      </span>
                    )}
                    {!isExpired && isFull && (
                      <span className="badge" style={{ color: "var(--danger)" }}>
                        limit doldu
                      </span>
                    )}
                  </div>
                  <div className="flex border-t" style={{ borderColor: "var(--border)" }}>
                    <button
                      type="button"
                      onClick={() => copyLink(item.token)}
                      className="flex-1 border-r px-3 py-2 text-xs font-medium transition-colors"
                      style={{
                        borderColor: "var(--border)",
                        color: copied ? "var(--success)" : "var(--accent)",
                      }}
                    >
                      {copied ? "✓ Kopyalandı" : "Bağlantıyı kopyala"}
                    </button>
                    <button
                      type="button"
                      onClick={() => revokeRequest(item.id)}
                      className="px-3 py-2 text-xs font-medium text-red-600 dark:text-red-400"
                    >
                      İptal et
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
