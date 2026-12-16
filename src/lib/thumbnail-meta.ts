/**
 * Küçük resim (thumbnail) ortak kuralları — saf, istemci ve sunucuda güvenle kullanılabilir.
 *
 * Sunucu yalnız raster görsel türlerini (JPEG, PNG, WebP, GIF) sharp ile işler;
 * SVG güvenlik nedeniyle ASLA işlenmez. PDF ilk sayfası ise istemcide pdfjs-dist ile çizilir.
 */

export const THUMBNAIL_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
]);

/** Sunucunun küçük resim üretmek için okuyacağı en büyük kaynak dosya boyutu (25 MB). */
export const THUMBNAIL_MAX_SOURCE_BYTES = 25 * 1024 * 1024;

/** Piksel bombası koruması: sharp `limitInputPixels` sınırı (40 megapiksel). */
export const THUMBNAIL_MAX_INPUT_PIXELS = 40_000_000;

/** Üretilen küçük resmin en uzun kenar sınırı (piksel). */
export const THUMBNAIL_MAX_DIMENSION = 256;

/** Yetkili kullanıcıya özel tarayıcı önbelleği — ara önbellekler/CDN'ler saklayamaz. */
export const THUMBNAIL_CACHE_CONTROL = "private, max-age=86400";

export type SupportedRasterFormat = "jpeg" | "png" | "webp" | "gif";
export type ThumbnailKind = "image" | "pdf" | "none";

export function normalizeMimeType(mimeType: string | null | undefined): string {
  if (!mimeType) return "";
  return mimeType.split(";")[0].trim().toLowerCase();
}

/** Sunucuda küçük resmi üretilebilecek görsel MIME türü mü? (SVG dahil diğerleri false.) */
export function isThumbnailImageMime(mimeType: string | null | undefined): boolean {
  return THUMBNAIL_IMAGE_MIMES.has(normalizeMimeType(mimeType));
}

export function isPdfMime(mimeType: string | null | undefined): boolean {
  return normalizeMimeType(mimeType) === "application/pdf";
}

export function thumbnailKindForMime(mimeType: string | null | undefined): ThumbnailKind {
  if (isThumbnailImageMime(mimeType)) return "image";
  if (isPdfMime(mimeType)) return "pdf";
  return "none";
}

/**
 * Dosya başlığındaki sihirli baytlardan desteklenen raster biçimini doğrular.
 * Sahte `image/png` MIME türüyle yüklenmiş SVG/HTML veya bozuk içeriklerin sharp'a
 * ulaşmadan reddedilmesini sağlar.
 */
export function detectSupportedRasterFormat(buf: Uint8Array): SupportedRasterFormat | null {
  if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "jpeg";
  }
  if (
    buf.byteLength >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "png";
  }
  if (
    buf.byteLength >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return "gif";
  }
  if (
    buf.byteLength >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "webp";
  }
  return null;
}

/** Önbellek dosya adı olarak kullanılacak sürüm kimliğinde yol geçişi (../) olmasın. */
export function isSafeCacheKey(versionId: string): boolean {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(versionId);
}

/** Göreli küçük resim API yolu (istemcide `withBasePath` ile sarılmalıdır). */
export function thumbnailPath(fileId: string, versionKey?: string | null): string {
  const base = `/api/files/${encodeURIComponent(fileId)}/thumbnail`;
  return versionKey ? `${base}?v=${encodeURIComponent(versionKey)}` : base;
}
