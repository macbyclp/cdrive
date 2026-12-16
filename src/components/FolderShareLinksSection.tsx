"use client";

import { useEffect, useState } from "react";
import { useToast } from "@/components/ToastProvider";
import { formatDate } from "@/lib/format";
import { withBasePath } from "@/lib/basePath";

type FolderShareLinkItem = {
  id: string;
  token: string;
  revoked: boolean;
  expiresAt: string;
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

export default function FolderShareLinksSection({
  folderId,
  canEdit,
}: {
  folderId: string;
  canEdit: boolean;
}) {
  const toast = useToast();
  const [links, setLinks] = useState<FolderShareLinkItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [expiryIdx, setExpiryIdx] = useState(DEFAULT_EXPIRY_IDX);
  const [passwordEnabled, setPasswordEnabled] = useState(false);
  const [password, setPassword] = useState("");
  const [copiedToken, setCopiedToken] = useState<string | null>(null);
  const [loadedAt, setLoadedAt] = useState(0);

  async function reload() {
    setLoading(true);
    try {
      const res = await fetch(withBasePath(`/api/folder-shares?folderId=${encodeURIComponent(folderId)}`));
      if (res.ok) {
        const list = (await res.json()) as FolderShareLinkItem[];
        setLinks(list);
        setLoadedAt(Date.now());
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    fetch(withBasePath(`/api/folder-shares?folderId=${encodeURIComponent(folderId)}`))
      .then(async (res) => (res.ok ? ((await res.json()) as FolderShareLinkItem[]) : []))
      .then((list) => {
        if (cancelled) return;
        setLinks(list);
        setLoadedAt(Date.now());
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [folderId]);

  async function createLink() {
    if (passwordEnabled && password.length < 4) {
      toast("Şifre en az 4 karakter olmalı", "error");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(withBasePath("/api/folder-shares"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          folderId,
          expiresInHours: EXPIRY_OPTIONS[expiryIdx].hours,
          ...(passwordEnabled ? { password } : {}),
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toast(d.error ?? "Bağlantı oluşturulamadı", "error");
        return;
      }
      setCreating(false);
      setExpiryIdx(DEFAULT_EXPIRY_IDX);
      setPasswordEnabled(false);
      setPassword("");
      toast("Klasör paylaşım bağlantısı oluşturuldu", "success");
      await reload();
    } finally {
      setBusy(false);
    }
  }

  async function revokeLink(id: string) {
    const res = await fetch(withBasePath(`/api/folder-shares/${id}`), { method: "DELETE" });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast(d.error ?? "Bağlantı iptal edilemedi", "error");
      return;
    }
    toast("Bağlantı iptal edildi");
    await reload();
  }

  function copyLink(token: string) {
    const url = `${window.location.origin}${withBasePath(`/f/${token}`)}`;
    navigator.clipboard
      .writeText(url)
      .then(() => {
        setCopiedToken(token);
        toast("Bağlantı kopyalandı", "success");
        setTimeout(() => setCopiedToken((t) => (t === token ? null : t)), 2000);
      })
      .catch(() => toast("Kopyalanamadı", "error"));
  }

  const activeLinks = links.filter((l) => !l.revoked);

  return (
    <div className="border-t pt-4" style={{ borderColor: "var(--border)" }}>
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
          Genel klasör bağlantıları
        </h3>
        {canEdit && !creating && (
          <button type="button" className="btn-secondary text-xs" onClick={() => setCreating(true)}>
            + Yeni bağlantı
          </button>
        )}
      </div>

      <p className="mb-3 text-xs leading-relaxed" style={{ color: "var(--text-secondary)" }}>
        Bağlantıya sahip kişiler oturum açmadan bu klasör ve alt klasörlerinde gezinebilir, dosyaları tek tek veya ZIP olarak indirebilir.
      </p>

      {canEdit && creating && (
        <div
          className="mb-4 space-y-3 rounded-xl border p-4"
          style={{ borderColor: "var(--accent)", background: "var(--accent-soft)" }}
        >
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
                  aria-label="Bağlantı şifresi"
                />
                <p className="mt-1 text-xs" style={{ color: "var(--text-tertiary)" }}>
                  Şifreyi bağlantıdan ayrı bir kanaldan ilet.
                </p>
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <button type="button" className="btn-ghost text-xs" onClick={() => setCreating(false)}>
              Vazgeç
            </button>
            <button type="button" disabled={busy} className="btn-primary text-xs" onClick={createLink}>
              {busy ? "Oluşturuluyor…" : "Bağlantı oluştur"}
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <div className="space-y-2">
          <div className="skeleton h-14 w-full" />
        </div>
      ) : (
        <div className="space-y-2">
          {activeLinks.length === 0 && !creating && (
            <p className="text-sm" style={{ color: "var(--text-tertiary)" }}>
              Aktif klasör bağlantısı yok.
            </p>
          )}
          {activeLinks.map((l) => {
            const url = `${typeof window !== "undefined" ? window.location.origin : ""}${withBasePath(`/f/${l.token}`)}`;
            const copied = copiedToken === l.token;
            const isExpired = loadedAt > 0 && new Date(l.expiresAt).getTime() < loadedAt;
            return (
              <div
                key={l.id}
                className="link-card overflow-hidden rounded-xl border"
                style={{ borderColor: "var(--border)" }}
              >
                <div className="flex items-center gap-2 px-3 pt-3">
                  <span className="text-base" aria-hidden="true">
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
                <div className="flex flex-wrap items-center gap-1.5 px-3 pb-2 pt-2">
                  {l.hasPassword && <span className="badge">🔒 şifreli</span>}
                  <span className="badge">↳ {formatDate(l.expiresAt)}</span>
                  {isExpired && (
                    <span className="badge" style={{ color: "var(--danger)" }}>
                      süresi doldu
                    </span>
                  )}
                </div>
                <div className="flex border-t" style={{ borderColor: "var(--border)" }}>
                  <button
                    type="button"
                    onClick={() => copyLink(l.token)}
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
                    onClick={() => revokeLink(l.id)}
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
  );
}
