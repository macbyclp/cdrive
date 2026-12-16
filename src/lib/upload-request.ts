/**
 * Dosya isteme bağlantısı (UploadRequest) — ortak kurallar, geçerlilik kapısı ve atomik sayaç.
 *
 * Oturum gerektirmeyen herkese açık yükleme yüzeyinin tek doğruluk kaynağıdır:
 * GET ve POST uç noktaları aynı kapıyı kullanır (bkz. src/lib/share.ts deseni).
 */

import { NextResponse } from "next/server";
import type { Folder, UploadRequest, User } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { canAccessFolder } from "@/lib/access";
import { NAME_MAX_LEN } from "@/lib/name-limits";

export const UPLOAD_REQUEST_MIN_HOURS = 1;
export const UPLOAD_REQUEST_MAX_HOURS = 24 * 30; // 30 gün
export const UPLOAD_REQUEST_DEFAULT_MAX_FILES = 20;
export const UPLOAD_REQUEST_MAX_FILES_LIMIT = 200;
export const UPLOAD_REQUEST_MAX_FILE_BYTES = 100 * 1024 * 1024; // 100 MB
export const UPLOAD_REQUEST_TITLE_MAX_LEN = NAME_MAX_LEN;
export const UPLOAD_REQUEST_NOTE_MAX_LEN = 2000;
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

// Parola başarısızlık sayacı: doğru parolayla çoklu (ör. 20+) dosya yükleyen gerçek kullanıcıyı
// kilitlemeden, yanlış parola tahmin saldırılarını IP+token (10/dk) ve token (40/10dk) bazında durdurur.
const pwFailBuckets = new Map<string, { count: number; resetAt: number }>();
let lastPwSweep = Date.now();

function sweepPwBuckets(now: number) {
  if (now - lastPwSweep < 60_000) return;
  lastPwSweep = now;
  for (const [k, b] of pwFailBuckets) {
    if (b.resetAt < now) pwFailBuckets.delete(k);
  }
}

function getBucketCount(key: string, now: number): number {
  const b = pwFailBuckets.get(key);
  if (!b || b.resetAt < now) return 0;
  return b.count;
}

function bumpBucket(key: string, windowMs: number, now: number) {
  const b = pwFailBuckets.get(key);
  if (!b || b.resetAt < now) {
    pwFailBuckets.set(key, { count: 1, resetAt: now + windowMs });
  } else {
    b.count++;
  }
}

export const PW_LIMIT_IP_TOKEN = 10;
export const PW_WINDOW_IP_TOKEN_MS = 60_000;
export const PW_LIMIT_TOKEN = 40;
export const PW_WINDOW_TOKEN_MS = 600_000;

/** Bu IP+token veya token için yanlış parola deneme sınırı doldu mu? */
export function isUploadPasswordRateLimited(token: string, ipKey: string, now: number = Date.now()): boolean {
  sweepPwBuckets(now);
  return (
    getBucketCount(`ur-pw:${token}:${ipKey}`, now) >= PW_LIMIT_IP_TOKEN ||
    getBucketCount(`ur-pw-t:${token}`, now) >= PW_LIMIT_TOKEN
  );
}

/** Yanlış/eksik parola denemesini hem IP+token hem token kovasına işler. */
export function recordUploadPasswordFailure(token: string, ipKey: string, now: number = Date.now()): void {
  sweepPwBuckets(now);
  bumpBucket(`ur-pw:${token}:${ipKey}`, PW_WINDOW_IP_TOKEN_MS, now);
  bumpBucket(`ur-pw-t:${token}`, PW_WINDOW_TOKEN_MS, now);
}

export type UploadRequestGate = {
  revoked: boolean;
  expiresAt: Date;
  maxFiles: number;
  uploadCount: number;
};

export type UploadRequestStatus =
  | { ok: true }
  | { ok: false; reason: "revoked" | "expired" | "limit"; error: string; status: 404 | 410 };

/**
 * Bağlantının salt durum kontrolü (iptal / süre / dosya sayısı).
 * `now` testler için dışarıdan verilebilir; üretimde varsayılan şu andır.
 */
export function uploadRequestStatus(
  req: UploadRequestGate | null | undefined,
  now: Date = new Date()
): UploadRequestStatus {
  if (!req || req.revoked) {
    return { ok: false, reason: "revoked", error: "Bağlantı geçersiz veya iptal edilmiş", status: 404 };
  }
  if (req.expiresAt < now) {
    return { ok: false, reason: "expired", error: "Bağlantının süresi dolmuş", status: 410 };
  }
  if (req.uploadCount >= req.maxFiles) {
    return { ok: false, reason: "limit", error: "Dosya yükleme limitine ulaşıldı", status: 410 };
  }
  return { ok: true };
}

/**
 * `x-upload-password` başlığını çözer. HTTP başlıkları ASCII dışı karakter taşıyamadığı için
 * istemci parolayı `encodeURIComponent` ile gönderir, sunucu `decodeURIComponent` ile açar.
 */
export function decodePasswordHeader(raw: string | null): { ok: true; password: string } | { ok: false } {
  if (!raw) return { ok: true, password: "" };
  try {
    return { ok: true, password: decodeURIComponent(raw) };
  } catch {
    return { ok: false };
  }
}

/**
 * Dosya isteme bağlantısında tek dosya için etkin boyut üst sınırı:
 * en çok 100 MB; yönetici sistem ayarlarında daha düşük bir sınır belirlediyse o geçerlidir.
 */
export function effectiveMaxFileBytes(systemMaxBytes: bigint | null | undefined): number {
  if (systemMaxBytes && systemMaxBytes > 0n && systemMaxBytes < BigInt(UPLOAD_REQUEST_MAX_FILE_BYTES)) {
    return Number(systemMaxBytes);
  }
  return UPLOAD_REQUEST_MAX_FILE_BYTES;
}

/** `content-length` başlığını negatif olmayan tam sayı olarak çözümler; geçersiz/yoksa null. */
export function parseContentLength(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/**
 * Gövde okunmadan önce `content-length` için uygulanacak tavan:
 * etkin dosya boyut sınırına (en çok 100 MB) multipart başlık payı (+64 KB) ekler.
 * Dosyanın kendi sınırı ayrıca `file.size` ile kesin kontrol edilir.
 */
export function contentLengthHeaderLimit(maxFileBytes: number): number {
  return Math.min(UPLOAD_REQUEST_MAX_FILE_BYTES, maxFileBytes) + MULTIPART_OVERHEAD_BYTES;
}

export function remainingUploadSlots(req: { maxFiles: number; uploadCount: number }): number {
  return Math.max(0, req.maxFiles - req.uploadCount);
}

/**
 * Hedef klasörün kendisi ve tüm üst ataları mevcut ve çöp kutusunda değil mi?
 * (Bir üst klasör yumuşak silindiyse alt klasöre de yükleme yapılmamalı.)
 */
export async function isFolderActive(folderId: string): Promise<boolean> {
  const seen = new Set<string>();
  let currentId: string | null = folderId;
  while (currentId) {
    if (seen.has(currentId)) return false;
    seen.add(currentId);
    const folder: { id: string; parentId: string | null; deletedAt: Date | null } | null =
      await prisma.folder.findUnique({
        where: { id: currentId },
        select: { id: true, parentId: true, deletedAt: true },
      });
    if (!folder || folder.deletedAt) return false;
    currentId = folder.parentId;
  }
  return true;
}

export type LiveUploadRequestResult =
  | { ok: true; request: UploadRequest; creator: User; folder: Folder }
  | { ok: false; reason: "revoked" | "expired" | "limit" | "unavailable"; error: string; status: 404 | 410 };

/**
 * Her istekte canlı doğrulama:
 * 1. İptal / süre / dosya sayısı
 * 2. Klasör silinmemiş (üst ataları dahil)
 * 3. Oluşturan kullanıcı aktif
 * 4. Oluşturan kullanıcının klasörde hâlâ EDIT yetkisi var
 *
 * Herkese açık yanıtta klasör/kullanıcı/yetki ayrıntısı sızdırılmaz.
 */
export async function validateUploadRequestLive(
  token: string,
  now: Date = new Date()
): Promise<LiveUploadRequestResult> {
  const record = await prisma.uploadRequest.findUnique({
    where: { token },
    include: { folder: true, createdBy: true },
  });

  const gate = uploadRequestStatus(record, now);
  if (!record || !gate.ok) {
    return gate.ok
      ? { ok: false, reason: "revoked", error: "Bağlantı geçersiz veya iptal edilmiş", status: 404 }
      : gate;
  }

  if (!record.folder || record.folder.deletedAt || !(await isFolderActive(record.folderId))) {
    return { ok: false, reason: "unavailable", error: "Bu bağlantı artık kullanılamıyor", status: 410 };
  }

  if (!record.createdBy || !record.createdBy.active) {
    return { ok: false, reason: "unavailable", error: "Bu bağlantı artık kullanılamıyor", status: 410 };
  }

  const stillCanEdit = await canAccessFolder(record.createdBy, record.folderId, "EDIT");
  if (!stillCanEdit) {
    return { ok: false, reason: "unavailable", error: "Bu bağlantı artık kullanılamıyor", status: 410 };
  }

  const { folder, createdBy, ...request } = record;
  return { ok: true, request, creator: createdBy, folder };
}

/**
 * `maxFiles` kotasından TEK SQL UPDATE ile atomik bir yer ayırır (eşzamanlı isteklerde limit aşılmasın).
 * Başarılıysa true; limit dolmuş, süresi geçmiş veya iptal edilmişse false döner.
 */
export async function claimUploadSlot(requestId: string, now: Date = new Date()): Promise<boolean> {
  const affected = await prisma.$executeRaw`
    UPDATE upload_requests SET uploadCount = uploadCount + 1
    WHERE id = ${requestId} AND revoked = 0 AND expiresAt >= ${now} AND uploadCount < maxFiles`;
  return affected > 0;
}

/** Yükleme kaydedilemeden hata verirse ayrılan yer geri verilir (0'ın altına düşmez). */
export async function releaseUploadSlot(requestId: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE upload_requests SET uploadCount = CASE WHEN uploadCount > 0 THEN uploadCount - 1 ELSE 0 END
    WHERE id = ${requestId}`;
}

/**
 * Herkese açık uç noktalar için sızıntısız hata yanıtı:
 * - Kota (413) hatalarında kullanıcının/departmanın kota rakamları ve departman adı sızdırılmaz.
 * - Politika (400) hataları (engellenen uzantı, ad uzunluğu) güvenli kullanıcı mesajıyla döner.
 * - Zararlı yazılım (422) ve tarayıcı erişilemezliği (503) iç ayrıntı/imza sızdırmadan döner.
 * - Beklenmeyen (5xx) hatalarda hiçbir iç ayrıntı verilmez.
 */
export function publicUploadErrorResponse(err: unknown) {
  const status = (err as { status?: number })?.status ?? 500;
  if (status === 413) {
    return NextResponse.json({ error: "Depolama sınırı nedeniyle dosya yüklenemedi" }, { status: 413 });
  }
  if (status === 422) {
    return NextResponse.json(
      { error: "Dosyada zararlı yazılım tespit edildiği için yükleme reddedildi" },
      { status: 422 }
    );
  }
  if (status === 503) {
    return NextResponse.json(
      { error: "Güvenlik taraması şu an kullanılamıyor, lütfen daha sonra tekrar deneyin" },
      { status: 503 }
    );
  }
  if (status === 400) {
    const message = err instanceof Error ? err.message : "Geçersiz istek";
    return NextResponse.json({ error: message }, { status: 400 });
  }
  console.error(err);
  return NextResponse.json({ error: "Dosya yüklenemedi, lütfen tekrar deneyin" }, { status: 500 });
}
