/**
 * Klasör paylaşım bağlantısı (FolderShareLink) — ortak kurallar, canlı geçerlilik kapısı,
 * parola/çerez doğrulaması, alt ağaç (IDOR) koruması ve sınırlı ZIP toplama.
 *
 * Oturum gerektirmeyen herkese açık klasör paylaşım yüzeyinin tek doğruluk kaynağıdır:
 * listeleme, parola doğrulama, tek dosya indirme ve ZIP indirme uç noktaları aynı kapıyı kullanır
 * (bkz. src/lib/share.ts ve src/lib/upload-request.ts desenleri).
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import type { Folder, FolderShareLink, User } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { canAccessFolder } from "@/lib/access";
import { verifyPassword } from "@/lib/auth";
import { resolveSecret } from "@/lib/session-secret";
import { readCookie } from "@/lib/share";
import { decodePasswordHeader, isFolderActive } from "@/lib/upload-request";
import { dedupeZipPath, safeZipSegment } from "@/lib/download-names";
import { formatBytesStr } from "@/lib/format";
import { PackError, type ZipEntry } from "@/lib/zip-pack";

export const FOLDER_SHARE_MIN_HOURS = 1;
export const FOLDER_SHARE_MAX_HOURS = 24 * 30; // 30 gün

/** Herkese açık ZIP indirme tavanları (DoS/bant genişliği koruması). */
export const FOLDER_SHARE_ZIP_MAX_FILES = 500;
export const FOLDER_SHARE_ZIP_MAX_BYTES = 500 * 1024 * 1024; // 500 MB
export const FOLDER_SHARE_ZIP_MAX_DEPTH = 32;
export const FOLDER_SHARE_ZIP_MAX_NODES = 2000;

/** Parolalı klasör kilidi açıldıktan sonra verilen imzalı HttpOnly çerezin ömrü (saniye). */
export const FOLDER_SHARE_UNLOCK_TTL_S = 3600;

export type FolderShareZipLimits = {
  maxFiles: number;
  maxBytes: number;
  maxDepth: number;
  maxNodes: number;
};

/**
 * Herkese açık ZIP indirme sınırlarını döner. Ortam değişkeni ile yalnızca
 * varsayılan güvenli tavanların ALTINA çekilebilir (test/özel kurulum için).
 */
export function folderShareZipLimits(): FolderShareZipLimits {
  const envFiles = Number(process.env.FOLDER_SHARE_ZIP_MAX_FILES);
  const envBytes = Number(process.env.FOLDER_SHARE_ZIP_MAX_BYTES);
  return {
    maxFiles:
      Number.isInteger(envFiles) && envFiles > 0
        ? Math.min(envFiles, FOLDER_SHARE_ZIP_MAX_FILES)
        : FOLDER_SHARE_ZIP_MAX_FILES,
    maxBytes:
      Number.isSafeInteger(envBytes) && envBytes > 0
        ? Math.min(envBytes, FOLDER_SHARE_ZIP_MAX_BYTES)
        : FOLDER_SHARE_ZIP_MAX_BYTES,
    maxDepth: FOLDER_SHARE_ZIP_MAX_DEPTH,
    maxNodes: FOLDER_SHARE_ZIP_MAX_NODES,
  };
}

// --- Parola başarısızlık hız sınırlayıcı (bkz. src/lib/upload-request.ts) ---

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

export const FOLDER_SHARE_PW_LIMIT_IP_TOKEN = 10;
export const FOLDER_SHARE_PW_WINDOW_IP_TOKEN_MS = 60_000;
export const FOLDER_SHARE_PW_LIMIT_TOKEN = 40;
export const FOLDER_SHARE_PW_WINDOW_TOKEN_MS = 600_000;

export function isFolderSharePasswordRateLimited(
  token: string,
  ipKey: string,
  now: number = Date.now()
): boolean {
  sweepPwBuckets(now);
  return (
    getBucketCount(`fs-pw:${token}:${ipKey}`, now) >= FOLDER_SHARE_PW_LIMIT_IP_TOKEN ||
    getBucketCount(`fs-pw-t:${token}`, now) >= FOLDER_SHARE_PW_LIMIT_TOKEN
  );
}

export function recordFolderSharePasswordFailure(
  token: string,
  ipKey: string,
  now: number = Date.now()
): void {
  sweepPwBuckets(now);
  bumpBucket(`fs-pw:${token}:${ipKey}`, FOLDER_SHARE_PW_WINDOW_IP_TOKEN_MS, now);
  bumpBucket(`fs-pw-t:${token}`, FOLDER_SHARE_PW_WINDOW_TOKEN_MS, now);
}

// --- İmzalı kilit-açma çerezi (parola URL'de asla taşınmaz) ---

function unlockSig(linkId: string, passwordHash: string, exp: number): string {
  return createHmac("sha256", resolveSecret())
    .update(`folder-share-unlock:${linkId}:${passwordHash}:${exp}`)
    .digest("hex");
}

export function folderShareCookieName(linkId: string): string {
  return `fsh_${linkId.slice(-12)}`;
}

export function makeFolderShareUnlock(
  linkId: string,
  passwordHash: string,
  nowMs: number = Date.now()
): string {
  const exp = Math.floor(nowMs / 1000) + FOLDER_SHARE_UNLOCK_TTL_S;
  return `${exp}.${unlockSig(linkId, passwordHash, exp)}`;
}

export function verifyFolderShareUnlock(
  linkId: string,
  passwordHash: string,
  value: string | null | undefined,
  nowMs: number = Date.now()
): boolean {
  if (!value) return false;
  const parts = value.split(".");
  if (parts.length !== 2) return false;
  const [expRaw, sig] = parts;
  const exp = Number(expRaw);
  if (!Number.isInteger(exp) || !sig || exp * 1000 < nowMs) return false;
  const want = Buffer.from(unlockSig(linkId, passwordHash, exp));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

export function makeFolderShareSetCookie(linkId: string, passwordHash: string): string {
  const value = makeFolderShareUnlock(linkId, passwordHash);
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${folderShareCookieName(linkId)}=${value}; Path=/; Max-Age=${FOLDER_SHARE_UNLOCK_TTL_S}; HttpOnly; SameSite=Lax${secure}`;
}

// --- Salt durum kapısı ---

export type FolderShareLinkGate = {
  revoked: boolean;
  expiresAt: Date;
};

export type FolderShareLinkStatus =
  | { ok: true }
  | { ok: false; reason: "revoked" | "expired"; error: string; status: 404 | 410 };

/**
 * Bağlantının salt durum kontrolü (iptal / süre).
 * `now` testler için dışarıdan verilebilir; üretimde varsayılan şu andır.
 */
export function folderShareLinkStatus(
  link: FolderShareLinkGate | null | undefined,
  now: Date = new Date()
): FolderShareLinkStatus {
  if (!link || link.revoked) {
    return { ok: false, reason: "revoked", error: "Bağlantı geçersiz veya iptal edilmiş", status: 404 };
  }
  if (link.expiresAt < now) {
    return { ok: false, reason: "expired", error: "Bağlantının süresi dolmuş", status: 410 };
  }
  return { ok: true };
}

// --- Her istekte canlı doğrulama ---

export type LiveFolderShareResult =
  | { ok: true; link: FolderShareLink; creator: User; folder: Folder }
  | { ok: false; reason: "revoked" | "expired" | "unavailable"; error: string; status: 404 | 410 };

/**
 * Her herkese açık istekte canlı doğrulama:
 * 1. İptal / süre
 * 2. Klasör ve tüm üst ataları silinmemiş
 * 3. Oluşturan kullanıcı aktif
 * 4. Oluşturan kullanıcının klasörde hâlâ EDIT yetkisi var
 *
 * Herkese açık yanıtta kullanıcı/yetki ayrıntısı sızdırılmaz.
 */
export async function validateFolderShareLive(
  token: string,
  now: Date = new Date()
): Promise<LiveFolderShareResult> {
  const record = await prisma.folderShareLink.findUnique({
    where: { token },
    include: { folder: true, createdBy: true },
  });

  const gate = folderShareLinkStatus(record, now);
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

  const { folder, createdBy, ...link } = record;
  return { ok: true, link, creator: createdBy, folder };
}

// --- Parola / kilit çerezi kontrolü (URL query parametresi ASLA okunmaz) ---

export type FolderShareAuthResult =
  | { ok: true; method: "none" | "cookie" | "password" }
  | { ok: false; status: 401 | 429; error: string; missing?: boolean };

export async function authorizeFolderShareRequest(
  req: Request,
  link: Pick<FolderShareLink, "id" | "token" | "passwordHash">,
  ipKey: string,
  opts: { bodyPassword?: string; allowMissing?: boolean } = {}
): Promise<FolderShareAuthResult> {
  if (!link.passwordHash) {
    return { ok: true, method: "none" };
  }

  const cookieVal = readCookie(req.headers.get("cookie"), folderShareCookieName(link.id));
  if (verifyFolderShareUnlock(link.id, link.passwordHash, cookieVal)) {
    return { ok: true, method: "cookie" };
  }

  const rawHeader = req.headers.get("x-folder-share-password");
  const hasExplicitAttempt = opts.bodyPassword !== undefined || rawHeader !== null;

  if (!hasExplicitAttempt) {
    if (!opts.allowMissing && isFolderSharePasswordRateLimited(link.token, ipKey)) {
      return { ok: false, status: 429, error: "Çok fazla deneme. Lütfen biraz bekleyin." };
    }
    return { ok: false, status: 401, error: "Şifre gerekli veya hatalı", missing: true };
  }

  if (isFolderSharePasswordRateLimited(link.token, ipKey)) {
    return { ok: false, status: 429, error: "Çok fazla deneme. Lütfen biraz bekleyin." };
  }

  let password: string;
  if (opts.bodyPassword !== undefined) {
    password = opts.bodyPassword;
  } else {
    const decoded = decodePasswordHeader(rawHeader);
    if (!decoded.ok) {
      recordFolderSharePasswordFailure(link.token, ipKey);
      return { ok: false, status: 401, error: "Şifre gerekli veya hatalı" };
    }
    password = decoded.password;
  }

  if (!password || !(await verifyPassword(password, link.passwordHash))) {
    recordFolderSharePasswordFailure(link.token, ipKey);
    return { ok: false, status: 401, error: "Şifre gerekli veya hatalı" };
  }

  return { ok: true, method: "password" };
}

// --- Alt ağaç kapsamı kontrolü (IDOR ve silinmiş ara klasör koruması) ---

export type SubtreeBreadcrumb = Array<{ id: string; name: string }>;

/**
 * `targetFolderId` gerçekten `rootFolderId` alt ağacında mı (kendisi dahil) ve bu zincirdeki
 * TÜM klasörler mevcut ve silinmemiş (`deletedAt === null`) mi?
 *
 * Geçerliyse yalnızca paylaşılan kökten hedefe kadar olan göreceli breadcrumb'ı döner
 * (paylaşılan kökün ÜSTÜNDEKİ hiçbir klasör adı/id'si asla görünmez).
 */
export async function resolveFolderInSubtree(
  rootFolderId: string,
  targetFolderId: string
): Promise<{ ok: true; trail: SubtreeBreadcrumb } | { ok: false }> {
  const seen = new Set<string>();
  const trail: SubtreeBreadcrumb = [];
  let currentId: string | null = targetFolderId;

  while (currentId) {
    if (seen.has(currentId)) return { ok: false };
    seen.add(currentId);
    const folder: { id: string; name: string; parentId: string | null; deletedAt: Date | null } | null =
      await prisma.folder.findUnique({
        where: { id: currentId },
        select: { id: true, name: true, parentId: true, deletedAt: true },
      });
    if (!folder || folder.deletedAt) return { ok: false };
    trail.unshift({ id: folder.id, name: folder.name });
    if (folder.id === rootFolderId) {
      return { ok: true, trail };
    }
    currentId = folder.parentId;
  }
  return { ok: false };
}

// --- Herkese açık ZIP için sınırlı ağaç toplama ---

/**
 * Paylaşılan klasör ağacındaki silinmemiş dosyaları akışlı ZIP için toplar.
 * Döngü, derinlik, düğüm sayısı, dosya sayısı ve toplam bayt sınırlarını katı biçimde uygular;
 * silinmiş klasörlere ve silinmiş dosyalara asla girmez.
 */
export async function collectPublicFolderTree(
  folderId: string,
  limits: FolderShareZipLimits = folderShareZipLimits()
): Promise<{ entries: ZipEntry[]; totalBytes: number }> {
  const visited = new Set<string>();
  const usedPaths = new Set<string>();
  const entries: ZipEntry[] = [];
  let totalBytes = 0;
  let nodes = 0;

  const stack: Array<{ id: string; path: string; depth: number }> = [{ id: folderId, path: "", depth: 0 }];

  while (stack.length > 0) {
    const { id, path, depth } = stack.pop()!;
    if (visited.has(id)) {
      throw new PackError("Klasör yapısında döngü tespit edildi", 400);
    }
    visited.add(id);

    if (depth > limits.maxDepth) {
      throw new PackError(`Klasörler en fazla ${limits.maxDepth} seviye derinlikte olabilir`, 400);
    }
    if (++nodes > limits.maxNodes) {
      throw new PackError("Bu klasör ZIP indirme öğe sınırını aşıyor", 413);
    }

    const [files, subfolders] = await Promise.all([
      prisma.file.findMany({
        where: { folderId: id, deletedAt: null },
        orderBy: { name: "asc" },
        select: {
          name: true,
          currentVersion: { select: { storageKey: true, size: true } },
        },
      }),
      prisma.folder.findMany({
        where: { parentId: id, deletedAt: null },
        orderBy: { name: "asc" },
        select: { id: true, name: true },
      }),
    ]);

    for (const f of files) {
      if (!f.currentVersion) continue;
      if (entries.length + 1 > limits.maxFiles) {
        throw new PackError(
          `Bu klasör ZIP indirme dosya sayısı sınırını aşıyor (en çok ${limits.maxFiles} dosya)`,
          413
        );
      }
      const size = Number(f.currentVersion.size);
      if (totalBytes + size > limits.maxBytes) {
        throw new PackError(
          `Bu klasör ZIP indirme boyut sınırını aşıyor (en çok ${formatBytesStr(limits.maxBytes)})`,
          413
        );
      }
      totalBytes += size;
      entries.push({
        path: dedupeZipPath(`${path}${safeZipSegment(f.name)}`, usedPaths),
        storageKey: f.currentVersion.storageKey,
        size,
      });
    }

    nodes += files.length;
    if (nodes > limits.maxNodes) {
      throw new PackError("Bu klasör ZIP indirme öğe sınırını aşıyor", 413);
    }

    for (let i = subfolders.length - 1; i >= 0; i--) {
      stack.push({
        id: subfolders[i].id,
        path: `${path}${safeZipSegment(subfolders[i].name)}/`,
        depth: depth + 1,
      });
    }
  }

  return { entries, totalBytes };
}

/** Herkese açık klasör paylaşım uç noktaları için sızıntısız 500 yanıtı. */
export function publicFolderShareErrorResponse(err: unknown, fallback = "İşlem tamamlanamadı") {
  if (err instanceof PackError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  console.error(err);
  return NextResponse.json({ error: fallback }, { status: 500 });
}
