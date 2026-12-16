/**
 * Sunucu tarafı görsel küçük resim üretimi ve sürüm kimliğine göre disk önbelleği.
 *
 * Yalnız JPEG, PNG, WebP ve GIF işlenir; SVG hem MIME hem sihirli bayt düzeyinde reddedilir.
 * Önbellek dosyaları `STORAGE_ROOT/.thumbnails/<versionId>.webp` altında atomik rename ile saklanır.
 */

import { promises as fs } from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { readFile, statFile, thumbnailsDir } from "@/lib/storage";
import {
  detectSupportedRasterFormat,
  isSafeCacheKey,
  isThumbnailImageMime,
  THUMBNAIL_MAX_DIMENSION,
  THUMBNAIL_MAX_INPUT_PIXELS,
  THUMBNAIL_MAX_SOURCE_BYTES,
} from "@/lib/thumbnail-meta";

export function thumbnailCachePath(versionId: string, cacheDir: string): string {
  if (!isSafeCacheKey(versionId)) {
    throw new Error("Geçersiz sürüm kimliği");
  }
  const base = path.resolve(cacheDir);
  const full = path.resolve(base, `${versionId}.webp`);
  if (!full.startsWith(base + path.sep)) {
    throw new Error("Geçersiz önbellek yolu");
  }
  return full;
}

/**
 * Verilen raster görsel tamponundan WebP küçük resim üretir.
 * Boyut/piksel sınırı aşılırsa, biçim desteklenmiyorsa (SVG dahil) veya dosya bozuksa null döner.
 */
export async function generateThumbnailBuffer(
  input: Buffer,
  opts?: { size?: number; limitInputPixels?: number }
): Promise<Buffer | null> {
  if (input.byteLength === 0 || input.byteLength > THUMBNAIL_MAX_SOURCE_BYTES) {
    return null;
  }
  if (!detectSupportedRasterFormat(input)) {
    return null;
  }

  const size = opts?.size ?? THUMBNAIL_MAX_DIMENSION;
  const limitInputPixels = opts?.limitInputPixels ?? THUMBNAIL_MAX_INPUT_PIXELS;

  try {
    const sharp = (await import("sharp")).default;
    // pages: 1 -> hareketli GIF/WebP dosyalarında yalnızca ilk kare işlenir (CPU/bellek koruması).
    return await sharp(input, { limitInputPixels, pages: 1 })
      .rotate()
      .resize(size, size, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
  } catch {
    return null;
  }
}

/**
 * Sürüm kimliğine göre disk önbelleğinden küçük resmi okur; yoksa üretip önbelleğe yazar.
 * Desteklenmeyen tür, boyut/piksel aşımı, eksik veya bozuk dosyada null döner.
 */
export async function getOrCreateThumbnail(opts: {
  versionId: string;
  storageKey: string;
  mimeType: string;
  cacheDir?: string;
}): Promise<Buffer | null> {
  if (!isThumbnailImageMime(opts.mimeType) || !isSafeCacheKey(opts.versionId)) {
    return null;
  }

  const dir = opts.cacheDir ? path.resolve(opts.cacheDir) : await thumbnailsDir();
  if (opts.cacheDir) {
    await fs.mkdir(dir, { recursive: true });
  }
  const cachePath = thumbnailCachePath(opts.versionId, dir);

  try {
    const cached = await fs.readFile(cachePath);
    if (cached.byteLength > 0) return cached;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }

  let sourceSize: number;
  try {
    sourceSize = (await statFile(opts.storageKey)).size;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  if (sourceSize <= 0 || sourceSize > THUMBNAIL_MAX_SOURCE_BYTES) {
    return null;
  }

  let sourceBuf: Buffer;
  try {
    sourceBuf = await readFile(opts.storageKey);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }

  const thumb = await generateThumbnailBuffer(sourceBuf);
  if (!thumb) return null;

  // Eşzamanlı isteklerde yarım yazılmış dosya okunmasın diye geçici dosyadan atomik rename.
  const tmpPath = path.join(dir, `${opts.versionId}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(tmpPath, thumb);
    await fs.rename(tmpPath, cachePath);
  } catch {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
  }

  return thumb;
}

/** Belirli bir sürümün önbellekteki küçük resmini siler (yoksa sessizce geçer). */
export async function deleteThumbnail(versionId: string, cacheDir?: string): Promise<void> {
  if (!isSafeCacheKey(versionId)) return;
  const dir = cacheDir ? path.resolve(cacheDir) : await thumbnailsDir();
  const cachePath = thumbnailCachePath(versionId, dir);
  await fs.rm(cachePath, { force: true });
}
