"use client";

import { use, useEffect, useRef, useState } from "react";
import { formatBytesStr, formatDate, iconForMime } from "@/lib/format";
import { withBasePath } from "@/lib/basePath";

type PublicRequestInfo = {
  title: string;
  note: string | null;
  expiresAt: string;
  requiresPassword: boolean;
  remainingFiles: number;
  maxFileSizeBytes: number;
};

type QueueItem = {
  id: number;
  file: File;
  status: "pending" | "uploading" | "processing" | "done" | "error";
  progress: number;
  error?: string;
};

type SingleUploadResult = {
  ok: boolean;
  status: number;
  data: { ok?: boolean; remainingFiles?: number; error?: string; requiresPassword?: boolean } | null;
};

function uploadSingleFile(opts: {
  url: string;
  file: File;
  password?: string;
  onProgress: (pct: number) => void;
  onSent: () => void;
}): Promise<SingleUploadResult> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", opts.url);
    if (opts.password) {
      // HTTP başlıkları ASCII dışı karakter taşıyamaz — sunucu decodeURIComponent ile açar.
      xhr.setRequestHeader("x-upload-password", encodeURIComponent(opts.password));
    }
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) {
        opts.onProgress(Math.min(100, Math.round((e.loaded / e.total) * 100)));
      }
    };
    xhr.upload.onload = () => opts.onSent();
    xhr.onload = () => {
      let data: SingleUploadResult["data"] = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* JSON olmayan yanıt */
      }
      resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, data });
    };
    xhr.onerror = () => resolve({ ok: false, status: 0, data: { error: "Ağ bağlantısı kesildi" } });
    xhr.ontimeout = () => resolve({ ok: false, status: 0, data: { error: "İstek zaman aşımına uğradı" } });
    const form = new FormData();
    form.append("file", opts.file);
    xhr.send(form);
  });
}

export default function PublicUploadRequestPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const [info, setInfo] = useState<PublicRequestInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [closedError, setClosedError] = useState<string | null>(null);

  const [password, setPassword] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);

  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const nextId = useRef(1);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(withBasePath(`/api/public/upload-requests/${encodeURIComponent(token)}`))
      .then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error ?? "Bağlantı bulunamadı");
        return d as PublicRequestInfo;
      })
      .then((d) => {
        if (!cancelled) setInfo(d);
      })
      .catch((e) => {
        if (!cancelled) setLoadError(e instanceof Error ? e.message : "Bağlantı bilgisi alınamadı");
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  // Yükleme sürerken sayfa kapatılırsa uyar.
  useEffect(() => {
    if (!uploading) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [uploading]);

  function addFiles(list: FileList | File[] | null) {
    if (!list || !info || closedError || info.remainingFiles <= 0) return;
    const files = Array.from(list);
    if (files.length === 0) return;

    const added: QueueItem[] = files.map((file) => {
      if (file.size === 0) {
        return { id: nextId.current++, file, status: "error", progress: 0, error: "Dosya boş" };
      }
      if (file.size > info.maxFileSizeBytes) {
        return {
          id: nextId.current++,
          file,
          status: "error",
          progress: 0,
          error: `Dosya en fazla ${formatBytesStr(info.maxFileSizeBytes)} olabilir`,
        };
      }
      return { id: nextId.current++, file, status: "pending", progress: 0 };
    });

    setQueue((prev) => [...prev, ...added]);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  function removeItem(id: number) {
    if (uploading) return;
    setQueue((prev) => prev.filter((item) => item.id !== id));
  }

  function retryFailed() {
    if (uploading || closedError) return;
    setPasswordError(null);
    setQueue((prev) =>
      prev.map((item) =>
        item.status === "error" && item.file.size > 0 && (!info || item.file.size <= info.maxFileSizeBytes)
          ? { ...item, status: "pending", progress: 0, error: undefined }
          : item
      )
    );
  }

  async function startUpload() {
    if (!info || uploading || closedError) return;

    if (info.requiresPassword && !password) {
      setPasswordError("Lütfen bu bağlantı için verilen şifreyi girin");
      passwordInputRef.current?.focus();
      return;
    }

    const targets = queue.filter((item) => item.status === "pending");
    if (targets.length === 0) return;

    setUploading(true);
    setPasswordError(null);

    const url = withBasePath(`/api/public/upload-requests/${encodeURIComponent(token)}`);
    const patch = (id: number, update: Partial<QueueItem>) => {
      setQueue((prev) => prev.map((item) => (item.id === id ? { ...item, ...update } : item)));
    };

    try {
      for (const item of targets) {
        patch(item.id, { status: "uploading", progress: 0, error: undefined });
        const res = await uploadSingleFile({
          url,
          file: item.file,
          password: info.requiresPassword ? password : undefined,
          onProgress: (pct) => patch(item.id, { progress: pct }),
          onSent: () => patch(item.id, { status: "processing", progress: 100 }),
        });

        if (res.ok) {
          patch(item.id, { status: "done", progress: 100, error: undefined });
          if (typeof res.data?.remainingFiles === "number") {
            const rem = res.data.remainingFiles;
            setInfo((prev) => (prev ? { ...prev, remainingFiles: rem } : prev));
            if (rem <= 0) break;
          }
          continue;
        }

        const msg = res.data?.error ?? "Dosya yüklenemedi";
        patch(item.id, { status: "error", error: msg });

        // Şifre hatalıysa kalan dosyaları aynı hatalı şifreyle denemeden dur.
        if (res.status === 401) {
          setPasswordError(msg);
          passwordInputRef.current?.focus();
          break;
        }
        // Süre dolmuş, iptal edilmiş veya dosya limiti dolmuşsa kuyruğu durdur.
        if (res.status === 404 || res.status === 410) {
          setClosedError(msg);
          if (res.status === 410) {
            setInfo((prev) => (prev ? { ...prev, remainingFiles: 0 } : prev));
          }
          break;
        }
        // Hız sınırı aşıldıysa kalanları zorlama.
        if (res.status === 429) {
          break;
        }
      }
    } finally {
      setUploading(false);
    }
  }

  const pendingCount = queue.filter((i) => i.status === "pending").length;
  const doneCount = queue.filter((i) => i.status === "done").length;
  const errorCount = queue.filter((i) => i.status === "error").length;
  const retryableCount = queue.filter(
    (i) => i.status === "error" && i.file.size > 0 && (!info || i.file.size <= info.maxFileSizeBytes)
  ).length;
  const canAddMore = !!info && !closedError && info.remainingFiles > 0 && !uploading;

  return (
    <div
      className="flex min-h-screen items-center justify-center px-4 py-6 sm:py-10"
      style={{ paddingBottom: "calc(1.5rem + var(--safe-bottom))" }}
    >
      <main
        className="card w-full max-w-lg p-5 sm:p-8"
        style={{ background: "var(--surface)", borderColor: "var(--border)", boxShadow: "var(--shadow-lg)" }}
      >
        <div className="mb-5 text-center">
          <div className="brand-mark mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-xl text-lg font-bold">
            C
          </div>
          <p className="text-xs font-medium tracking-wide uppercase" style={{ color: "var(--text-tertiary)" }}>
            Cdrive · Dosya isteği
          </p>
        </div>

        {loadError && (
          <div
            role="alert"
            className="rounded-xl border px-4 py-3 text-center text-sm"
            style={{ borderColor: "var(--danger)", color: "var(--danger)" }}
          >
            {loadError}
          </div>
        )}

        {!loadError && !info && (
          <div className="space-y-3" aria-busy="true">
            <div className="skeleton mx-auto h-6 w-48" />
            <div className="skeleton h-16 w-full" />
            <div className="skeleton h-32 w-full" />
          </div>
        )}

        {info && (
          <div className="space-y-5">
            <div className="text-center">
              <h1 className="break-words text-lg font-semibold sm:text-xl" style={{ color: "var(--text-primary)" }}>
                {info.title}
              </h1>
              {info.note && (
                <p
                  className="mt-2.5 whitespace-pre-wrap break-words rounded-xl px-3.5 py-2.5 text-left text-sm leading-relaxed"
                  style={{ background: "var(--surface-muted)", color: "var(--text-secondary)" }}
                >
                  {info.note}
                </p>
              )}
              <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5">
                <span className="badge">Kalan: {info.remainingFiles} dosya</span>
                <span className="badge">En çok {formatBytesStr(info.maxFileSizeBytes)} / dosya</span>
                <span className="badge">Son: {formatDate(info.expiresAt)}</span>
              </div>
            </div>

            {closedError && (
              <div
                role="alert"
                className="rounded-xl border px-4 py-3 text-sm"
                style={{ borderColor: "var(--danger)", color: "var(--danger)" }}
              >
                {closedError}
              </div>
            )}

            {!closedError && info.remainingFiles <= 0 && (
              <div
                role="status"
                className="rounded-xl border px-4 py-3 text-center text-sm"
                style={{ borderColor: "var(--border)", background: "var(--surface-muted)", color: "var(--text-secondary)" }}
              >
                Bu istek için dosya yükleme limitine ulaşıldı.
              </div>
            )}

            {info.requiresPassword && !closedError && info.remainingFiles > 0 && (
              <div>
                <label className="block">
                  <span className="mb-1.5 block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
                    🔒 Bu bağlantı şifreyle korunuyor
                  </span>
                  <input
                    ref={passwordInputRef}
                    type="password"
                    autoComplete="off"
                    className="input"
                    placeholder="Şifre"
                    value={password}
                    disabled={uploading}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (passwordError) setPasswordError(null);
                    }}
                  />
                </label>
                {passwordError && (
                  <p role="alert" className="mt-1.5 text-xs" style={{ color: "var(--danger)" }}>
                    {passwordError}
                  </p>
                )}
              </div>
            )}

            {!closedError && info.remainingFiles > 0 && (
              <div
                role="button"
                tabIndex={canAddMore ? 0 : -1}
                aria-disabled={!canAddMore}
                onClick={() => canAddMore && fileInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (canAddMore && (e.key === "Enter" || e.key === " ")) {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                onDragOver={(e) => {
                  if (!canAddMore) return;
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  if (canAddMore) addFiles(e.dataTransfer.files);
                }}
                className="flex min-h-36 cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed px-4 py-6 text-center transition-colors"
                style={{
                  borderColor: dragOver ? "var(--accent)" : "var(--border)",
                  background: dragOver ? "var(--accent-soft)" : "var(--surface-muted)",
                  opacity: canAddMore ? 1 : 0.6,
                }}
              >
                <span className="text-2xl" aria-hidden="true">
                  📤
                </span>
                <p className="text-sm font-medium" style={{ color: "var(--text-primary)" }}>
                  Dosyaları buraya sürükleyin veya seçin
                </p>
                <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
                  Birden çok dosya seçebilirsiniz; dosyalar sırayla yüklenir.
                </p>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => addFiles(e.target.files)}
                />
              </div>
            )}

            {queue.length > 0 && (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2 text-xs" style={{ color: "var(--text-secondary)" }}>
                  <span>
                    {queue.length} dosya
                    {doneCount > 0 ? ` · ${doneCount} yüklendi` : ""}
                    {errorCount > 0 ? ` · ${errorCount} hatalı` : ""}
                  </span>
                  {!uploading && doneCount > 0 && pendingCount === 0 && (
                    <button
                      type="button"
                      className="btn-ghost !px-2 !py-1 text-xs"
                      onClick={() => setQueue((prev) => prev.filter((i) => i.status !== "done"))}
                    >
                      Yüklenenleri temizle
                    </button>
                  )}
                </div>

                <ul className="max-h-72 space-y-2 overflow-y-auto pr-0.5">
                  {queue.map((item) => (
                    <li
                      key={item.id}
                      className="rounded-xl border px-3 py-2.5"
                      style={{ borderColor: "var(--border)", background: "var(--surface)" }}
                    >
                      <div className="flex items-center gap-2.5">
                        <span className="shrink-0 text-base" aria-hidden="true">
                          {iconForMime(item.file.type || "application/octet-stream")}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium" style={{ color: "var(--text-primary)" }} title={item.file.name}>
                            {item.file.name}
                          </div>
                          <div className="text-xs" style={{ color: "var(--text-tertiary)" }}>
                            {formatBytesStr(item.file.size)}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5 text-xs font-medium">
                          {item.status === "pending" && (
                            <>
                              <span style={{ color: "var(--text-secondary)" }}>Bekliyor</span>
                              {!uploading && (
                                <button
                                  type="button"
                                  className="btn-ghost !px-2 !py-1 text-xs"
                                  aria-label={`${item.file.name} dosyasını kaldır`}
                                  onClick={() => removeItem(item.id)}
                                >
                                  ✕
                                </button>
                              )}
                            </>
                          )}
                          {item.status === "uploading" && (
                            <span style={{ color: "var(--accent)" }}>{item.progress}%</span>
                          )}
                          {item.status === "processing" && (
                            <span style={{ color: "var(--text-secondary)" }}>İşleniyor…</span>
                          )}
                          {item.status === "done" && (
                            <span style={{ color: "var(--success)" }}>✓ Yüklendi</span>
                          )}
                          {item.status === "error" && (
                            <span style={{ color: "var(--danger)" }}>Başarısız</span>
                          )}
                        </div>
                      </div>

                      {(item.status === "uploading" || item.status === "processing") && (
                        <div
                          className="mt-2 h-1.5 w-full overflow-hidden rounded-full"
                          style={{ background: "var(--surface-muted)" }}
                          role="progressbar"
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={item.status === "processing" ? undefined : item.progress}
                        >
                          <div
                            className={`h-1.5 rounded-full transition-[width] duration-150 ${
                              item.status === "processing" ? "animate-pulse" : ""
                            }`}
                            style={{
                              width: `${item.status === "processing" ? 100 : item.progress}%`,
                              background: "var(--accent)",
                            }}
                          />
                        </div>
                      )}

                      {item.status === "error" && item.error && (
                        <p role="alert" className="mt-1.5 text-xs" style={{ color: "var(--danger)" }}>
                          {item.error}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>

                {pendingCount > info.remainingFiles && !closedError && info.remainingFiles > 0 && (
                  <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
                    Not: Bu istekte en fazla {info.remainingFiles} dosya hakkı kaldı; sıradaki ilk {info.remainingFiles} dosya yüklenecek.
                  </p>
                )}

                <div className="flex flex-col gap-2 pt-1 sm:flex-row">
                  {pendingCount > 0 && !closedError && info.remainingFiles > 0 && (
                    <button
                      type="button"
                      disabled={uploading}
                      onClick={startUpload}
                      className="btn-primary w-full flex-1"
                    >
                      {uploading
                        ? "Yükleniyor…"
                        : pendingCount === 1
                          ? "1 dosyayı yükle"
                          : `${pendingCount} dosyayı yükle`}
                    </button>
                  )}
                  {retryableCount > 0 && !uploading && !closedError && info.remainingFiles > 0 && (
                    <button type="button" onClick={retryFailed} className="btn-secondary w-full sm:w-auto">
                      Hatalıları tekrar sıraya al
                    </button>
                  )}
                </div>
              </div>
            )}

            {doneCount > 0 && pendingCount === 0 && !uploading && (
              <div
                role="status"
                className="rounded-xl border px-4 py-3 text-center text-sm font-medium"
                style={{ borderColor: "var(--success)", color: "var(--success)" }}
              >
                {errorCount === 0
                  ? `${doneCount} dosya başarıyla yüklendi.`
                  : `${doneCount} dosya yüklendi, ${errorCount} dosya yüklenemedi.`}
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
