import { randomUUID } from "crypto";
import { prisma } from "@/lib/prisma";
import { NAME_MAX_LEN } from "@/lib/name-limits";

/** "rapor.pdf" → ["rapor", ".pdf"]; uzantısız veya nokta ile başlayan adlarda uzantı boş. */
function splitExt(name: string): [string, string] {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? [name, ""] : [name.slice(0, dot), name.slice(dot)];
}

/** "stem" + "mid" + "ext" birleştirir; toplam NAME_MAX_LEN'i aşarsa önce kökü (gerekirse uzantıyı) kısaltır. */
function fitName(stem: string, mid: string, ext: string): string {
  if (stem.length + mid.length + ext.length <= NAME_MAX_LEN) return `${stem}${mid}${ext}`;
  if (mid.length + ext.length >= NAME_MAX_LEN) ext = ext.slice(0, Math.max(0, NAME_MAX_LEN - mid.length - 1));
  let s = stem.slice(0, Math.max(1, NAME_MAX_LEN - mid.length - ext.length));
  if (/[\ud800-\udbff]$/.test(s)) s = s.slice(0, -1); // vekil çiftini ortadan bölme
  return `${s}${mid}${ext}`;
}

/** Kopya için önerilen ad: "rapor.pdf" → "rapor (kopya).pdf". */
export function copyNameFor(name: string): string {
  const [stem, ext] = splitExt(name);
  return fitName(stem, " (kopya)", ext);
}

/** Sıralı " (n)" denemesi için üst sınır; aşılırsa kısa rastgele sonek eklenir (sonsuz döngü / DB'yi yormama). */
export const FREE_NAME_MAX_TRIES = 1000;

/**
 * `exists` doğru döndükçe "ad (2).ext", "ad (3).ext" ... dener ve ilk boş adı döner.
 * En çok FREE_NAME_MAX_TRIES denemeden sonra "ad (xxxxxxxx).ext" biçiminde rastgele sonek kullanır.
 * `withExt: false` ise (klasör adları) son noktadan sonrası uzantı sayılmaz.
 * Saf fonksiyon — veritabanı kontrolü çağırandan gelir (bkz. uniqueFileName).
 */
export async function firstFreeName(baseName: string, exists: (name: string) => Promise<boolean>, opts: { withExt?: boolean } = {}): Promise<string> {
  const [stem, ext] = opts.withExt === false ? [baseName, ""] : splitExt(baseName);
  let name = baseName;
  for (let n = 2; await exists(name); n++) {
    if (n > FREE_NAME_MAX_TRIES) {
      name = fitName(stem, ` (${randomUUID().slice(0, 8)})`, ext);
      break;
    }
    name = fitName(stem, ` (${n})`, ext);
  }
  return name;
}

/** Klasörde (çöpte olmayan) aynı adlı dosya varsa adı benzersizleştirir. */
export function uniqueFileName(folderId: string | null, baseName: string): Promise<string> {
  return firstFreeName(baseName, async (name) => !!(await prisma.file.findFirst({ where: { folderId, name, deletedAt: null } })));
}
