import { describe, it, expect, afterEach, vi } from "vitest";
import { promises as fs } from "fs";
import sharp from "sharp";
import type { User } from "@prisma/client";

const cookieJar = vi.hoisted(() => new Map<string, string>());

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieJar.get(name);
      return value !== undefined ? { name, value } : undefined;
    },
    set: (name: string, value: string) => {
      cookieJar.set(name, value);
    },
    delete: (name: string) => {
      cookieJar.delete(name);
    },
  }),
}));

import { prisma } from "@/lib/prisma";
import { createSession } from "@/lib/auth";
import { deleteFile, thumbnailsDir, writeFile } from "@/lib/storage";
import { deleteThumbnail, thumbnailCachePath } from "@/lib/thumbnail";
import { THUMBNAIL_MAX_DIMENSION, THUMBNAIL_MAX_SOURCE_BYTES } from "@/lib/thumbnail-meta";
import { GET as getThumbnail } from "@/app/api/files/[id]/thumbnail/route";
import { createTestUser, createTestFolder, cleanupTestData } from "../helpers/db";

let userIds: string[] = [];
let storageKeys: string[] = [];
let versionIds: string[] = [];

async function loginAs(user: User) {
  cookieJar.clear();
  await createSession({
    userId: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    mustChangePassword: false,
    twoFactorRequired: false,
  });
}

function logoutClient() {
  cookieJar.clear();
}

async function makeRaster(
  format: "jpeg" | "png" | "webp" | "gif",
  opts: { width?: number; height?: number; r?: number; g?: number; b?: number } = {}
) {
  const base = sharp({
    create: {
      width: opts.width ?? 400,
      height: opts.height ?? 300,
      channels: 4,
      background: { r: opts.r ?? 20, g: opts.g ?? 80, b: opts.b ?? 200, alpha: 1 },
    },
  });
  if (format === "jpeg") return base.jpeg().toBuffer();
  if (format === "png") return base.png().toBuffer();
  if (format === "webp") return base.webp().toBuffer();
  return base.gif().toBuffer();
}

async function createStoredFile(opts: {
  ownerId: string;
  folderId?: string | null;
  name: string;
  mimeType: string;
  buffer?: Buffer;
  sizeOverride?: bigint;
  deletedAt?: Date | null;
  missingOnDisk?: boolean;
}) {
  const buf = opts.buffer ?? Buffer.from("test");
  const storageKey = opts.missingOnDisk ? `missing-${Date.now()}-${Math.random().toString(36).slice(2)}` : await writeFile(buf);
  if (!opts.missingOnDisk) storageKeys.push(storageKey);

  const size = opts.sizeOverride ?? BigInt(buf.byteLength);
  const file = await prisma.file.create({
    data: {
      name: opts.name,
      mimeType: opts.mimeType,
      size,
      ownerId: opts.ownerId,
      folderId: opts.folderId ?? null,
      deletedAt: opts.deletedAt ?? null,
    },
  });
  const version = await prisma.fileVersion.create({
    data: {
      fileId: file.id,
      versionNo: 1,
      storageKey,
      size,
      uploadedById: opts.ownerId,
    },
  });
  versionIds.push(version.id);
  const updated = await prisma.file.update({
    where: { id: file.id },
    data: { currentVersionId: version.id },
  });
  return { file: updated, version };
}

function thumbReq(fileId: string, headers?: Record<string, string>) {
  return getThumbnail(new Request(`http://localhost/api/files/${fileId}/thumbnail`, { headers }), {
    params: Promise.resolve({ id: fileId }),
  });
}

afterEach(async () => {
  cookieJar.clear();
  for (const key of storageKeys) {
    await deleteFile(key).catch(() => {});
  }
  for (const vid of versionIds) {
    await deleteThumbnail(vid).catch(() => {});
  }
  await cleanupTestData({ userIds });
  userIds = [];
  storageKeys = [];
  versionIds = [];
});

describe("GET /api/files/[id]/thumbnail — oturum ve VIEW yetkisi", () => {
  it("oturumsuz isteği 401, yetkisiz kullanıcıyı 403 ile reddeder; VIEW/sahip/ADMIN erişebilir", async () => {
    const owner = await createTestUser();
    const viewer = await createTestUser();
    const folderViewer = await createTestUser();
    const stranger = await createTestUser();
    const admin = await createTestUser({ role: "ADMIN" });
    userIds.push(owner.id, viewer.id, folderViewer.id, stranger.id, admin.id);

    const folder = await createTestFolder({ ownerId: owner.id });
    const png = await makeRaster("png");
    const { file } = await createStoredFile({
      ownerId: owner.id,
      folderId: folder.id,
      name: "foto.png",
      mimeType: "image/png",
      buffer: png,
    });

    await prisma.filePermission.create({
      data: { fileId: file.id, userId: viewer.id, permission: "VIEW" },
    });
    await prisma.folderPermission.create({
      data: { folderId: folder.id, userId: folderViewer.id, permission: "VIEW" },
    });

    // Oturumsuz -> 401
    logoutClient();
    expect((await thumbReq(file.id)).status).toBe(401);

    // İlgisiz kullanıcı -> 403
    await loginAs(stranger);
    expect((await thumbReq(file.id)).status).toBe(403);

    // Doğrudan VIEW yetkili -> 200 + private Cache-Control
    await loginAs(viewer);
    const rViewer = await thumbReq(file.id);
    expect(rViewer.status).toBe(200);
    expect(rViewer.headers.get("content-type")).toBe("image/webp");
    expect(rViewer.headers.get("cache-control")).toMatch(/\bprivate\b/);
    expect(rViewer.headers.get("x-content-type-options")).toBe("nosniff");

    // Klasörden miras VIEW yetkili -> 200
    await loginAs(folderViewer);
    expect((await thumbReq(file.id)).status).toBe(200);

    // Sahip ve ADMIN -> 200
    await loginAs(owner);
    expect((await thumbReq(file.id)).status).toBe(200);
    await loginAs(admin);
    expect((await thumbReq(file.id)).status).toBe(200);
  });
});

describe("GET /api/files/[id]/thumbnail — biçimler, sürüm önbelleği ve sınırlar", () => {
  it("JPEG, PNG, WebP ve GIF dosyalarını küçültülmüş WebP olarak döner", async () => {
    const owner = await createTestUser();
    userIds.push(owner.id);
    await loginAs(owner);

    const cases = [
      { fmt: "jpeg" as const, ext: "jpg", mime: "image/jpeg" },
      { fmt: "png" as const, ext: "png", mime: "image/png" },
      { fmt: "webp" as const, ext: "webp", mime: "image/webp" },
      { fmt: "gif" as const, ext: "gif", mime: "image/gif" },
    ];

    for (const c of cases) {
      const buf = await makeRaster(c.fmt, { width: 400, height: 300 });
      const { file } = await createStoredFile({
        ownerId: owner.id,
        name: `ornek.${c.ext}`,
        mimeType: c.mime,
        buffer: buf,
      });
      const res = await thumbReq(file.id);
      expect(res.status, c.mime).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/webp");
      expect(res.headers.get("cache-control")).toMatch(/\bprivate\b/);

      const out = Buffer.from(await res.arrayBuffer());
      const meta = await sharp(out).metadata();
      expect(meta.format).toBe("webp");
      expect(meta.width).toBeLessThanOrEqual(THUMBNAIL_MAX_DIMENSION);
      expect(meta.height).toBeLessThanOrEqual(THUMBNAIL_MAX_DIMENSION);
    }
  });

  it("sürüm kimliğine göre STORAGE_ROOT altında önbellekler ve yeni sürümde yeniler", async () => {
    const owner = await createTestUser();
    userIds.push(owner.id);
    await loginAs(owner);

    const v1Buf = await makeRaster("png", { width: 320, height: 200, r: 220, g: 30, b: 30 });
    const { file, version: v1 } = await createStoredFile({
      ownerId: owner.id,
      name: "surumlu.png",
      mimeType: "image/png",
      buffer: v1Buf,
    });

    const r1 = await thumbReq(file.id);
    expect(r1.status).toBe(200);
    expect(r1.headers.get("x-cdrive-version-id")).toBe(v1.id);
    const bytes1 = Buffer.from(await r1.arrayBuffer());
    const etag1 = r1.headers.get("etag");
    expect(etag1).toBeTruthy();

    // Önbellek dosyası STORAGE_ROOT/.thumbnails/<versionId>.webp altında oluşmuş olmalı
    const dir = await thumbnailsDir();
    const cachePathV1 = thumbnailCachePath(v1.id, dir);
    const statV1 = await fs.stat(cachePathV1);
    expect(statV1.size).toBe(bytes1.byteLength);

    // Kaynak dosya silinse bile önbellekten servis edilmeli
    await deleteFile(v1.storageKey);
    const rCached = await thumbReq(file.id);
    expect(rCached.status).toBe(200);
    expect(Buffer.from(await rCached.arrayBuffer()).equals(bytes1)).toBe(true);

    // Aynı ETag ile 304 + private Cache-Control
    const r304 = await thumbReq(file.id, { "if-none-match": etag1! });
    expect(r304.status).toBe(304);
    expect(r304.headers.get("cache-control")).toMatch(/\bprivate\b/);

    // Yeni sürüm v2 eklendiğinde yeni önbellek girdisi üretilmeli
    const v2Buf = await makeRaster("png", { width: 200, height: 320, r: 20, g: 60, b: 220 });
    const v2Key = await writeFile(v2Buf);
    storageKeys.push(v2Key);
    const v2 = await prisma.fileVersion.create({
      data: {
        fileId: file.id,
        versionNo: 2,
        storageKey: v2Key,
        size: BigInt(v2Buf.byteLength),
        uploadedById: owner.id,
      },
    });
    versionIds.push(v2.id);
    await prisma.file.update({
      where: { id: file.id },
      data: { currentVersionId: v2.id, size: BigInt(v2Buf.byteLength) },
    });

    const r2 = await thumbReq(file.id);
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-cdrive-version-id")).toBe(v2.id);
    const bytes2 = Buffer.from(await r2.arrayBuffer());
    expect(bytes2.equals(bytes1)).toBe(false);
    expect((await fs.stat(thumbnailCachePath(v2.id, dir))).size).toBe(bytes2.byteLength);
  });

  it("SVG dosyalarını (gerçek veya sahte MIME ile), PDF'leri ve metin dosyalarını 404 ile reddeder", async () => {
    const owner = await createTestUser();
    userIds.push(owner.id);
    await loginAs(owner);

    const svgPayload = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><script>alert(1)</script></svg>'
    );

    const svgReal = await createStoredFile({
      ownerId: owner.id,
      name: "logo.svg",
      mimeType: "image/svg+xml",
      buffer: svgPayload,
    });
    const svgSpoofed = await createStoredFile({
      ownerId: owner.id,
      name: "sahte.png",
      mimeType: "image/png",
      buffer: svgPayload,
    });
    const pdfFile = await createStoredFile({
      ownerId: owner.id,
      name: "belge.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.4\n%%EOF"),
    });
    const txtFile = await createStoredFile({
      ownerId: owner.id,
      name: "not.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("merhaba"),
    });

    for (const item of [svgReal, svgSpoofed, pdfFile, txtFile]) {
      const res = await thumbReq(item.file.id);
      expect(res.status, item.file.name).toBe(404);
      const cacheFile = thumbnailCachePath(item.version.id, await thumbnailsDir());
      await expect(fs.stat(cacheFile)).rejects.toThrow();
    }
  });

  it("bozuk, eksik, silinmiş, boyut sınırını aşan ve piksel bombası dosyalarda 404 döner", async () => {
    const owner = await createTestUser();
    userIds.push(owner.id);
    await loginAs(owner);

    // 1) Bozuk PNG (geçerli başlık + bozuk gövde)
    const corruptPng = await createStoredFile({
      ownerId: owner.id,
      name: "bozuk.png",
      mimeType: "image/png",
      buffer: Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from("gecersiz-chunk-verisi"),
      ]),
    });
    expect((await thumbReq(corruptPng.file.id)).status).toBe(404);

    // 2) Diskte eksik dosya
    const missing = await createStoredFile({
      ownerId: owner.id,
      name: "eksik.jpg",
      mimeType: "image/jpeg",
      missingOnDisk: true,
    });
    expect((await thumbReq(missing.file.id)).status).toBe(404);

    // 3) Çöp kutusunda (deletedAt dolu) geçerli görsel
    const deleted = await createStoredFile({
      ownerId: owner.id,
      name: "silinmis.png",
      mimeType: "image/png",
      buffer: await makeRaster("png"),
      deletedAt: new Date(),
    });
    expect((await thumbReq(deleted.file.id)).status).toBe(404);

    // 4) Boyut sınırını aşan kayıt
    const tooLarge = await createStoredFile({
      ownerId: owner.id,
      name: "dev.png",
      mimeType: "image/png",
      buffer: await makeRaster("png"),
      sizeOverride: BigInt(THUMBNAIL_MAX_SOURCE_BYTES + 1),
    });
    expect((await thumbReq(tooLarge.file.id)).status).toBe(404);

    // 5) Piksel bombası PNG başlığı (50000x40000 = 2 milyar piksel > limitInputPixels)
    const bomb = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bomb);
    bomb.writeUInt32BE(13, 8);
    bomb.write("IHDR", 12);
    bomb.writeUInt32BE(50_000, 16);
    bomb.writeUInt32BE(40_000, 20);
    bomb[24] = 8; // bit depth
    bomb[25] = 2; // RGB
    const pixelBomb = await createStoredFile({
      ownerId: owner.id,
      name: "bomba.png",
      mimeType: "image/png",
      buffer: bomb,
    });
    expect((await thumbReq(pixelBomb.file.id)).status).toBe(404);
  });
});
