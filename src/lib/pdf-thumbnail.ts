"use client";

/**
 * PDF dosyalarının ilk sayfasını tarayıcıda (pdfjs-dist ile, ek paket olmadan) küçük resme çevirir.
 *
 * - Dinamik import: sunucu tarafı SSR sırasında pdfjs-dist yüklenmez.
 * - Eşzamanlılık sınırı (en çok 2): çok PDF'li klasörlerde tarayıcıyı kilitlemez.
 * - Bellek içi sınırlı önbellek: liste/ızgara geçişlerinde aynı PDF yeniden indirilmez.
 * - Boyut sınırı: çok büyük PDF'ler küçük resim için indirilmez, ikona düşer.
 */

export const PDF_THUMBNAIL_MAX_BYTES = 15 * 1024 * 1024;
export const PDF_THUMBNAIL_TARGET_WIDTH = 220;

const MAX_CACHE_ENTRIES = 120;
const MAX_CONCURRENT_RENDERS = 2;
const MAX_CANVAS_SIDE = 512;

const memoryCache = new Map<string, string>();
let activeCount = 0;
const waitQueue: Array<() => void> = [];
let pdfjsPromise: Promise<typeof import("pdfjs-dist")> | null = null;

function pumpQueue() {
  while (activeCount < MAX_CONCURRENT_RENDERS && waitQueue.length > 0) {
    const next = waitQueue.shift()!;
    next();
  }
}

function acquireSlot(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("İptal edildi", "AbortError"));
  }
  if (activeCount < MAX_CONCURRENT_RENDERS) {
    activeCount++;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      const idx = waitQueue.indexOf(grant);
      if (idx !== -1) waitQueue.splice(idx, 1);
      reject(new DOMException("İptal edildi", "AbortError"));
    };
    const grant = () => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        reject(new DOMException("İptal edildi", "AbortError"));
        return;
      }
      activeCount++;
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    waitQueue.push(grant);
  });
}

function releaseSlot() {
  activeCount = Math.max(0, activeCount - 1);
  pumpQueue();
}

async function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import("pdfjs-dist")
      .then((mod) => {
        if (mod.GlobalWorkerOptions && !mod.GlobalWorkerOptions.workerSrc) {
          mod.GlobalWorkerOptions.workerSrc = new URL(
            "pdfjs-dist/build/pdf.worker.min.mjs",
            import.meta.url
          ).toString();
        }
        return mod;
      })
      .catch((err) => {
        pdfjsPromise = null;
        throw err;
      });
  }
  return pdfjsPromise;
}

export function getCachedPdfThumbnail(cacheKey: string): string | undefined {
  return memoryCache.get(cacheKey);
}

function rememberPdfThumbnail(cacheKey: string, dataUrl: string) {
  if (memoryCache.has(cacheKey)) memoryCache.delete(cacheKey);
  memoryCache.set(cacheKey, dataUrl);
  if (memoryCache.size > MAX_CACHE_ENTRIES) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
}

/**
 * Verilen URL'deki PDF'in 1. sayfasını JPEG data-URL olarak üretir.
 * Önbellekte varsa doğrudan döner; hata veya iptalde reddeder.
 */
export async function getPdfThumbnail(
  cacheKey: string,
  url: string,
  opts?: { signal?: AbortSignal; targetWidth?: number }
): Promise<string> {
  const cached = memoryCache.get(cacheKey);
  if (cached) return cached;

  await acquireSlot(opts?.signal);
  try {
    const again = memoryCache.get(cacheKey);
    if (again) return again;

    const res = await fetch(url, { credentials: "same-origin", signal: opts?.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > PDF_THUMBNAIL_MAX_BYTES) {
      throw new Error("PDF boyutu küçük resim sınırını aşıyor");
    }

    const buf = await res.arrayBuffer();
    if (buf.byteLength === 0 || buf.byteLength > PDF_THUMBNAIL_MAX_BYTES) {
      throw new Error("Geçersiz PDF boyutu");
    }
    if (opts?.signal?.aborted) {
      throw new DOMException("İptal edildi", "AbortError");
    }

    const pdfjs = await loadPdfJs();
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buf),
      isEvalSupported: false,
      useSystemFonts: true,
    });

    try {
      const doc = await loadingTask.promise;
      if (opts?.signal?.aborted) {
        throw new DOMException("İptal edildi", "AbortError");
      }
      const page = await doc.getPage(1);
      try {
        const baseViewport = page.getViewport({ scale: 1 });
        if (baseViewport.width <= 0 || baseViewport.height <= 0) {
          throw new Error("Geçersiz PDF sayfa boyutu");
        }
        const targetWidth = opts?.targetWidth ?? PDF_THUMBNAIL_TARGET_WIDTH;
        const scale = Math.min(2, targetWidth / baseViewport.width);
        const viewport = page.getViewport({ scale });

        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.min(MAX_CANVAS_SIDE, Math.round(viewport.width)));
        canvas.height = Math.max(1, Math.min(MAX_CANVAS_SIDE, Math.round(viewport.height)));
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Canvas bağlamı oluşturulamadı");

        // PDF sayfaları şeffaf çizilir; beyaz kâğıt zemini koyu temada da okunaklı görünüm verir.
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        const renderTask = page.render({
          canvas,
          canvasContext: ctx,
          viewport,
        });
        await renderTask.promise;

        const dataUrl = canvas.toDataURL("image/jpeg", 0.78);
        rememberPdfThumbnail(cacheKey, dataUrl);
        return dataUrl;
      } finally {
        page.cleanup();
      }
    } finally {
      await loadingTask.destroy();
    }
  } finally {
    releaseSlot();
  }
}
