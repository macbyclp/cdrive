"use client";

import { use, useEffect, useState } from "react";
import { badgeColorForMime, formatBytesStr, formatDate, iconForMime } from "@/lib/format";
import { withBasePath } from "@/lib/basePath";
import { fileNameFromDisposition } from "@/lib/download-names";

type Crumb = { id: string; name: string };
type SharedFolderItem = { id: string; name: string; updatedAt: string };
type SharedFileItem = { id: string; name: string; mimeType: string; size: string; updatedAt: string };

type LockedResponse = {
  locked: true;
  requiresPassword: true;
  expiresAt: string;
};

type UnlockedResponse = {
  locked: false;
  requiresPassword: boolean;
  expiresAt: string;
  rootFolder: Crumb;
  currentFolder: Crumb;
  breadcrumb: Crumb[];
  folders: SharedFolderItem[];
  files: SharedFileItem[];
  zipLimits: { maxFiles: number; maxBytes: number };
};

type FolderShareResponse = LockedResponse | UnlockedResponse;

const DIRECT_DOWNLOAD_THRESHOLD_BYTES = 100 * 1024 * 1024; // 100 MB üstü doğrudan tarayıcı akışı

function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function triggerDirectDownload(url: string, filename: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export default function PublicFolderSharePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const [data, setData] = useState<FolderShareResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [navigating, setNavigating] = useState(false);

  const [password, setPassword] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);

  const [downloadingFileId, setDownloadingFileId] = useState<string | null>(null);
  const [downloadingZip, setDownloadingZip] = useState<"all" | "current" | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(withBasePath(`/api/public/folder-shares/${encodeURIComponent(token)}`))
      .then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error ?? "Bağlantı bulunamadı");
        return d as FolderShareResponse;
      })
      .then((d) => {
        if (!cancelled) setData(d);
      })
      .catch((e) => {
        if (!cancelled) setLoadError(e instanceof Error ? e.message : "Bağlantı bilgisi alınamadı");
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  async function fetchFolder(folderId?: string) {
    setNavigating(true);
    setActionError(null);
    try {
      const qs = folderId ? `?folderId=${encodeURIComponent(folderId)}` : "";
      const res = await fetch(withBasePath(`/api/public/folder-shares/${encodeURIComponent(token)}${qs}`));
      const d = await res.json().catch(() => ({}));
      if (res.status === 401) {
        setData((prev) =>
          prev
            ? { locked: true, requiresPassword: true, expiresAt: prev.expiresAt }
            : null
        );
        setPasswordError(d.error ?? "Şifre gerekli veya hatalı");
        return;
      }
      if (res.status === 404 || res.status === 410) {
        if (!folderId) {
          setLoadError(d.error ?? "Bağlantı artık kullanılamıyor");
          setData(null);
        } else {
          setActionError(d.error ?? "Klasör bulunamadı");
        }
        return;
      }
      if (!res.ok) {
        setActionError(d.error ?? "Klasör içeriği yüklenemedi");
        return;
      }
      setData(d as FolderShareResponse);
    } catch {
      setActionError("Ağ bağlantısı kesildi, lütfen tekrar deneyin");
    } finally {
      setNavigating(false);
    }
  }

  async function submitPassword(e: React.FormEvent) {
    e.preventDefault();
    setUnlocking(true);
    setPasswordError(null);
    try {
      const res = await fetch(withBasePath(`/api/public/folder-shares/${encodeURIComponent(token)}/verify`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 404 || res.status === 410) {
          setLoadError(d.error ?? "Bağlantı artık kullanılamıyor");
          setData(null);
        } else {
          setPasswordError(d.error ?? "Şifre hatalı");
        }
        return;
      }
      setPassword("");
      await fetchFolder();
    } catch {
      setPasswordError("Doğrulama yapılamadı, lütfen tekrar deneyin");
    } finally {
      setUnlocking(false);
    }
  }

  async function downloadFile(file: SharedFileItem) {
    const url = withBasePath(
      `/api/public/folder-shares/${encodeURIComponent(token)}/files/${encodeURIComponent(file.id)}`
    );
    // Çok büyük dosyalarda belleğe almadan doğrudan tarayıcı indirmesi başlat (parola HttpOnly çerezde).
    if (Number(file.size) > DIRECT_DOWNLOAD_THRESHOLD_BYTES) {
      triggerDirectDownload(url, file.name);
      return;
    }
    setDownloadingFileId(file.id);
    setActionError(null);
    try {
      const res = await fetch(url);
      if (res.status === 401) {
        setData((prev) =>
          prev ? { locked: true, requiresPassword: true, expiresAt: prev.expiresAt } : null
        );
        setPasswordError("Oturum süresi doldu, lütfen şifreyi tekrar girin");
        return;
      }
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        setActionError(d.error ?? "Dosya indirilemedi");
        return;
      }
      const filename = fileNameFromDisposition(res.headers.get("Content-Disposition")) ?? file.name;
      triggerBlobDownload(await res.blob(), filename);
    } catch {
      setActionError("Dosya indirilirken bağlantı kesildi");
    } finally {
      setDownloadingFileId(null);
    }
  }

  async function downloadZip(scope: "all" | "current") {
    if (!data || data.locked) return;
    setDownloadingZip(scope);
    setActionError(null);
    try {
      const qs =
        scope === "current" && data.currentFolder.id !== data.rootFolder.id
          ? `?folderId=${encodeURIComponent(data.currentFolder.id)}`
          : "";
      const res = await fetch(
        withBasePath(`/api/public/folder-shares/${encodeURIComponent(token)}/zip${qs}`)
      );
      if (res.status === 401) {
        setData({ locked: true, requiresPassword: true, expiresAt: data.expiresAt });
        setPasswordError("Oturum süresi doldu, lütfen şifreyi tekrar girin");
        return;
      }
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        setActionError(d.error ?? "ZIP arşivi indirilemedi");
        return;
      }
      const fallbackName =
        scope === "current" ? `${data.currentFolder.name}.zip` : `${data.rootFolder.name}.zip`;
      const filename = fileNameFromDisposition(res.headers.get("Content-Disposition")) ?? fallbackName;
      triggerBlobDownload(await res.blob(), filename);
    } catch {
      setActionError("ZIP arşivi indirilirken bağlantı kesildi");
    } finally {
      setDownloadingZip(null);
    }
  }

  // Yükleme / hata / kilitli durum: ortalanmış kompakt kart
  if (loadError || !data || data.locked) {
    return (
      <div
        className="flex min-h-screen items-center justify-center px-4 py-6 sm:py-10"
        style={{ paddingBottom: "calc(1.5rem + var(--safe-bottom))" }}
      >
        <main
          className="card w-full max-w-sm p-6 text-center sm:p-8"
          style={{ background: "var(--surface)", borderColor: "var(--border)", boxShadow: "var(--shadow-lg)" }}
        >
          <div className="mb-5">
            <div className="brand-mark mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-xl text-lg font-bold">
              C
            </div>
            <p className="text-xs font-medium tracking-wide uppercase" style={{ color: "var(--text-tertiary)" }}>
              Cdrive · Paylaşılan klasör
            </p>
          </div>

          {loadError && (
            <div
              role="alert"
              className="rounded-xl border px-4 py-3 text-sm"
              style={{ borderColor: "var(--danger)", color: "var(--danger)" }}
            >
              {loadError}
            </div>
          )}

          {!loadError && !data && (
            <div className="space-y-3" aria-busy="true">
              <div className="skeleton mx-auto h-6 w-40" />
              <div className="skeleton h-10 w-full" />
              <div className="skeleton h-10 w-full" />
            </div>
          )}

          {data?.locked && (
            <form onSubmit={submitPassword} className="space-y-4 text-left">
              <div className="text-center">
                <span
                  className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-xl text-2xl"
                  style={{ background: "var(--accent-soft)" }}
                  aria-hidden="true"
                >
                  🔒
                </span>
                <h1 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
                  Bu klasör şifreyle korunuyor
                </h1>
                <p className="mt-1 text-xs" style={{ color: "var(--text-secondary)" }}>
                  Geçerlilik sonu: {formatDate(data.expiresAt)}
                </p>
              </div>

              <label className="block">
                <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
                  Şifre
                </span>
                <input
                  autoFocus
                  type="password"
                  required
                  autoComplete="off"
                  className="input"
                  placeholder="Şifreyi girin"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (passwordError) setPasswordError(null);
                  }}
                />
              </label>

              {passwordError && (
                <p role="alert" className="text-xs" style={{ color: "var(--danger)" }}>
                  {passwordError}
                </p>
              )}

              <button type="submit" disabled={unlocking} className="btn-primary w-full">
                {unlocking ? "Kontrol ediliyor…" : "Kilidi aç"}
              </button>
            </form>
          )}
        </main>
      </div>
    );
  }

  const inSubfolder = data.currentFolder.id !== data.rootFolder.id;

  return (
    <div
      className="min-h-screen px-4 py-6 sm:px-6 sm:py-10"
      style={{ paddingBottom: "calc(2rem + var(--safe-bottom))" }}
    >
      <main className="mx-auto max-w-4xl space-y-4">
        <header
          className="card flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6"
          style={{ background: "var(--surface)", borderColor: "var(--border)", boxShadow: "var(--shadow-md)" }}
        >
          <div className="flex min-w-0 items-center gap-3.5">
            <div className="brand-mark flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-lg font-bold">
              C
            </div>
            <div className="min-w-0">
              <p className="text-xs font-medium tracking-wide uppercase" style={{ color: "var(--text-tertiary)" }}>
                Cdrive · Paylaşılan klasör
              </p>
              <h1 className="truncate text-lg font-semibold sm:text-xl" style={{ color: "var(--text-primary)" }}>
                {data.rootFolder.name}
              </h1>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <span className="badge">Son: {formatDate(data.expiresAt)}</span>
                {data.requiresPassword && <span className="badge">🔒 Şifreli</span>}
                <span className="badge">
                  ZIP sınırı: en çok {data.zipLimits.maxFiles} dosya · {formatBytesStr(data.zipLimits.maxBytes)}
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
            {inSubfolder && (
              <button
                type="button"
                disabled={downloadingZip !== null}
                onClick={() => downloadZip("current")}
                className="btn-secondary text-sm"
              >
                {downloadingZip === "current" ? "ZIP hazırlanıyor…" : "📦 Bu klasörü ZIP indir"}
              </button>
            )}
            <button
              type="button"
              disabled={downloadingZip !== null}
              onClick={() => downloadZip("all")}
              className="btn-primary text-sm"
            >
              {downloadingZip === "all" ? "ZIP hazırlanıyor…" : "⬇ Tümünü ZIP indir"}
            </button>
          </div>
        </header>

        <nav
          aria-label="Klasör yolu"
          className="flex flex-wrap items-center gap-1 text-sm"
          style={{ color: "var(--text-secondary)" }}
        >
          {data.breadcrumb.map((crumb, idx) => {
            const isLast = idx === data.breadcrumb.length - 1;
            return (
              <span key={crumb.id} className="flex items-center gap-1">
                {idx > 0 && <span aria-hidden="true">/</span>}
                <button
                  type="button"
                  disabled={isLast || navigating}
                  aria-current={isLast ? "page" : undefined}
                  onClick={() => fetchFolder(crumb.id === data.rootFolder.id ? undefined : crumb.id)}
                  className={`rounded px-1.5 py-0.5 transition-colors ${isLast ? "font-semibold" : "hover:underline"}`}
                  style={{ color: isLast ? "var(--text-primary)" : "var(--text-secondary)" }}
                >
                  {crumb.name}
                </button>
              </span>
            );
          })}
        </nav>

        {actionError && (
          <div
            role="alert"
            className="rounded-xl border px-4 py-3 text-sm"
            style={{ borderColor: "var(--danger)", background: "var(--surface)", color: "var(--danger)" }}
          >
            {actionError}
          </div>
        )}

        <section
          className="card overflow-hidden"
          style={{ background: "var(--surface)", borderColor: "var(--border)", boxShadow: "var(--shadow-sm)" }}
          aria-busy={navigating}
        >
          {navigating ? (
            <div className="divide-y" style={{ borderColor: "var(--border)" }}>
              {[0, 1, 2].map((i) => (
                <div key={i} className="flex items-center gap-3 px-4 py-3.5">
                  <div className="skeleton h-9 w-9 rounded-lg" />
                  <div className="skeleton h-4 flex-1" style={{ maxWidth: `${14 - i * 2}rem` }} />
                </div>
              ))}
            </div>
          ) : data.folders.length === 0 && data.files.length === 0 ? (
            <div className="px-6 py-14 text-center">
              <span
                className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-xl text-2xl"
                style={{ background: "var(--accent-soft)" }}
                aria-hidden="true"
              >
                📂
              </span>
              <p className="text-sm font-medium" style={{ color: "var(--text-primary)" }}>
                Bu klasör boş
              </p>
              <p className="mt-1 text-xs" style={{ color: "var(--text-secondary)" }}>
                Görüntülenecek klasör veya dosya bulunmuyor.
              </p>
            </div>
          ) : (
            <div>
              {data.folders.map((folder) => (
                <div
                  key={folder.id}
                  className="flex items-center gap-3 border-b px-4 py-3 transition-colors last:border-0"
                  style={{ borderColor: "var(--border)" }}
                >
                  <button
                    type="button"
                    onClick={() => fetchFolder(folder.id)}
                    className="flex min-w-0 flex-1 items-center gap-3 text-left"
                  >
                    <span
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-lg"
                      style={{ background: "var(--accent-soft)" }}
                      aria-hidden="true"
                    >
                      📁
                    </span>
                    <span className="truncate text-sm font-medium" style={{ color: "var(--text-primary)" }}>
                      {folder.name}
                    </span>
                  </button>
                  <span className="hidden text-xs sm:inline" style={{ color: "var(--text-tertiary)" }}>
                    {formatDate(folder.updatedAt)}
                  </span>
                  <button
                    type="button"
                    onClick={() => fetchFolder(folder.id)}
                    className="btn-ghost shrink-0 text-xs"
                  >
                    Aç
                  </button>
                </div>
              ))}

              {data.files.map((file) => {
                const isBusy = downloadingFileId === file.id;
                return (
                  <div
                    key={file.id}
                    className="flex items-center gap-3 border-b px-4 py-3 transition-colors last:border-0"
                    style={{ borderColor: "var(--border)" }}
                  >
                    <span
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-lg"
                      style={{ background: `${badgeColorForMime(file.mimeType)}1f` }}
                      aria-hidden="true"
                    >
                      {iconForMime(file.mimeType)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium" style={{ color: "var(--text-primary)" }} title={file.name}>
                        {file.name}
                      </div>
                      <div className="text-xs sm:hidden" style={{ color: "var(--text-tertiary)" }}>
                        {formatBytesStr(file.size)}
                      </div>
                    </div>
                    <span className="hidden text-xs sm:inline" style={{ color: "var(--text-tertiary)" }}>
                      {formatBytesStr(file.size)}
                    </span>
                    <span className="hidden text-xs md:inline" style={{ color: "var(--text-tertiary)" }}>
                      {formatDate(file.updatedAt)}
                    </span>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => downloadFile(file)}
                      className="btn-secondary shrink-0 text-xs"
                    >
                      {isBusy ? "İndiriliyor…" : "⬇ İndir"}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
