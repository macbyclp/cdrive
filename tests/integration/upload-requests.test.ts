import { describe, it, expect, afterEach, vi } from "vitest";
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
import { deleteFile } from "@/lib/storage";
import { contentLengthHeaderLimit, UPLOAD_REQUEST_MAX_FILE_BYTES } from "@/lib/upload-request";
import { POST as createUploadRequest, GET as listUploadRequests } from "@/app/api/upload-requests/route";
import { DELETE as revokeUploadRequest } from "@/app/api/upload-requests/[id]/route";
import {
  GET as getPublicUploadRequest,
  POST as postPublicUpload,
} from "@/app/api/public/upload-requests/[token]/route";
import { createTestUser, createTestFolder, createTestFile, cleanupTestData } from "../helpers/db";

let userIds: string[] = [];
let folderIds: string[] = [];
let createdFileIds: string[] = [];
let ipCounter = 1;

function nextIp() {
  return `203.0.113.${(ipCounter++ % 250) + 1}`;
}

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

function jsonReq(url: string, body: unknown, method = "POST") {
  return new Request(url, {
    method,
    headers: { "Content-Type": "application/json", "x-forwarded-for": nextIp() },
    body: JSON.stringify(body),
  });
}

function multipartUploadReq(
  token: string,
  files: Array<{ name: string; content: string | Uint8Array; type?: string }>,
  opts: {
    password?: string;
    rawPasswordHeader?: string;
    query?: string;
    ip?: string;
    contentLength?: string | null;
  } = {}
) {
  const form = new FormData();
  let estimatedBytes = 0;
  for (const f of files) {
    const part = typeof f.content === "string" ? f.content : new Uint8Array(f.content);
    const file = new File([part], f.name, { type: f.type ?? "text/plain" });
    estimatedBytes += file.size + 256;
    form.append("file", file);
  }
  const headers: Record<string, string> = { "x-forwarded-for": opts.ip ?? nextIp() };
  if (opts.contentLength !== null) {
    headers["content-length"] = opts.contentLength ?? String(Math.max(1, estimatedBytes));
  }
  if (opts.rawPasswordHeader !== undefined) {
    headers["x-upload-password"] = opts.rawPasswordHeader;
  } else if (opts.password !== undefined) {
    headers["x-upload-password"] = encodeURIComponent(opts.password);
  }
  const qs = opts.query ? `?${opts.query}` : "";
  return new Request(`http://localhost/api/public/upload-requests/${token}${qs}`, {
    method: "POST",
    headers,
    body: form,
  });
}

afterEach(async () => {
  cookieJar.clear();
  if (folderIds.length || userIds.length) {
    // Diskteki fiziksel test dosyalarını temizle.
    const versions = await prisma.fileVersion.findMany({
      where: {
        OR: [
          ...(folderIds.length ? [{ file: { folderId: { in: folderIds } } }] : []),
          ...(userIds.length ? [{ uploadedById: { in: userIds } }] : []),
          ...(createdFileIds.length ? [{ fileId: { in: createdFileIds } }] : []),
        ],
      },
      select: { storageKey: true },
    });
    for (const v of versions) {
      await deleteFile(v.storageKey).catch(() => {});
    }
    if (userIds.length) {
      await prisma.auditLog.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
    }
    if (createdFileIds.length) {
      await prisma.auditLog.deleteMany({ where: { targetId: { in: createdFileIds } } });
    }
    if (folderIds.length) {
      await prisma.auditLog.deleteMany({ where: { targetId: { in: folderIds } } });
      await prisma.uploadRequest.deleteMany({ where: { folderId: { in: folderIds } } });
    }
  }
  await cleanupTestData({ userIds });
  userIds = [];
  folderIds = [];
  createdFileIds = [];
});

describe("dosya isteme bağlantısı — oluşturma, listeleme ve iptal yetkileri", () => {
  it("oturumsuz, yetkisiz veya yalnızca VIEW yetkili kullanıcı istek oluşturamaz", async () => {
    const owner = await createTestUser();
    const viewer = await createTestUser();
    const stranger = await createTestUser();
    userIds.push(owner.id, viewer.id, stranger.id);

    const folder = await createTestFolder({ ownerId: owner.id });
    folderIds.push(folder.id);
    await prisma.folderPermission.create({
      data: { folderId: folder.id, userId: viewer.id, permission: "VIEW" },
    });

    // Oturumsuz -> 401
    logoutClient();
    const rUnauth = await createUploadRequest(
      jsonReq("http://localhost/api/upload-requests", { folderId: folder.id, title: "Belgeler", expiresInHours: 24 })
    );
    expect(rUnauth.status).toBe(401);

    // İlgisiz kullanıcı -> 403
    await loginAs(stranger);
    const rStranger = await createUploadRequest(
      jsonReq("http://localhost/api/upload-requests", { folderId: folder.id, title: "Belgeler", expiresInHours: 24 })
    );
    expect(rStranger.status).toBe(403);

    // Yalnız VIEW yetkili -> 403
    await loginAs(viewer);
    const rViewer = await createUploadRequest(
      jsonReq("http://localhost/api/upload-requests", { folderId: folder.id, title: "Belgeler", expiresInHours: 24 })
    );
    expect(rViewer.status).toBe(403);
  });

  it("kök klasör (null/boş), sınır dışı süre ve >200 dosya reddedilir", async () => {
    const owner = await createTestUser();
    userIds.push(owner.id);
    const folder = await createTestFolder({ ownerId: owner.id });
    folderIds.push(folder.id);
    await loginAs(owner);

    const rNull = await createUploadRequest(
      jsonReq("http://localhost/api/upload-requests", { folderId: null, title: "Kök", expiresInHours: 24 })
    );
    expect(rNull.status).toBe(400);

    const rTooShort = await createUploadRequest(
      jsonReq("http://localhost/api/upload-requests", { folderId: folder.id, title: "Kısa", expiresInHours: 0.5 })
    );
    expect(rTooShort.status).toBe(400);

    const rTooLong = await createUploadRequest(
      jsonReq("http://localhost/api/upload-requests", { folderId: folder.id, title: "Uzun", expiresInHours: 24 * 31 })
    );
    expect(rTooLong.status).toBe(400);

    const rTooMany = await createUploadRequest(
      jsonReq("http://localhost/api/upload-requests", { folderId: folder.id, title: "Çok", expiresInHours: 24, maxFiles: 201 })
    );
    expect(rTooMany.status).toBe(400);
  });

  it("listede yalnız kendi oluşturduklarını (ADMIN hepsini) görür; iptali yalnız oluşturan veya ADMIN yapar", async () => {
    const userA = await createTestUser();
    const userB = await createTestUser();
    const admin = await createTestUser({ role: "ADMIN" });
    userIds.push(userA.id, userB.id, admin.id);

    const folderA = await createTestFolder({ ownerId: userA.id });
    const folderB = await createTestFolder({ ownerId: userB.id });
    folderIds.push(folderA.id, folderB.id);

    await loginAs(userA);
    const resA = await createUploadRequest(
      jsonReq("http://localhost/api/upload-requests", { folderId: folderA.id, title: "A İsteği", expiresInHours: 24 })
    );
    expect(resA.status).toBe(201);
    const reqA = await resA.json();
    expect(reqA.passwordHash).toBeUndefined();
    expect(reqA.hasPassword).toBe(false);

    await loginAs(userB);
    const resB = await createUploadRequest(
      jsonReq("http://localhost/api/upload-requests", { folderId: folderB.id, title: "B İsteği", expiresInHours: 24 })
    );
    expect(resB.status).toBe(201);
    const reqB = await resB.json();

    // userB yalnız kendi isteğini görür
    const listB = await (await listUploadRequests(new Request("http://localhost/api/upload-requests"))).json();
    expect(listB.map((x: { id: string }) => x.id)).toEqual([reqB.id]);

    // userB, userA'nın isteğini iptal edemez -> 403
    const forbidDel = await revokeUploadRequest(
      new Request(`http://localhost/api/upload-requests/${reqA.id}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: reqA.id }) }
    );
    expect(forbidDel.status).toBe(403);

    // ADMIN her iki isteği de görür ve iptal edebilir
    await loginAs(admin);
    const listAdmin = await (await listUploadRequests(new Request("http://localhost/api/upload-requests"))).json();
    const adminIds = listAdmin.map((x: { id: string }) => x.id);
    expect(adminIds).toContain(reqA.id);
    expect(adminIds).toContain(reqB.id);

    const adminDel = await revokeUploadRequest(
      new Request(`http://localhost/api/upload-requests/${reqA.id}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: reqA.id }) }
    );
    expect(adminDel.status).toBe(200);
    const afterRevoke = await prisma.uploadRequest.findUniqueOrThrow({ where: { id: reqA.id } });
    expect(afterRevoke.revoked).toBe(true);
  });
});

describe("dosya isteme bağlantısı — herkese açık güvenlik sözleşmesi", () => {
  it("herkese açık GET yanıtı yalnız izin verilen alanları döner (klasör/kullanıcı sızmaz)", async () => {
    const owner = await createTestUser();
    userIds.push(owner.id);
    const folder = await createTestFolder({ ownerId: owner.id, name: "Gizli-Musteri-Klasoru" });
    folderIds.push(folder.id);

    await loginAs(owner);
    const created = await (
      await createUploadRequest(
        jsonReq("http://localhost/api/upload-requests", {
          folderId: folder.id,
          title: "Kimlik Belgeleri",
          note: "PDF olarak yükleyin",
          expiresInHours: 48,
          maxFiles: 5,
          password: "gizli",
        })
      )
    ).json();

    logoutClient();
    const res = await getPublicUploadRequest(
      new Request(`http://localhost/api/public/upload-requests/${created.token}`, {
        headers: { "x-forwarded-for": nextIp() },
      }),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual([
      "expiresAt",
      "maxFileSizeBytes",
      "note",
      "remainingFiles",
      "requiresPassword",
      "title",
    ]);
    expect(body).toMatchObject({
      title: "Kimlik Belgeleri",
      note: "PDF olarak yükleyin",
      requiresPassword: true,
      remainingFiles: 5,
    });
    expect(JSON.stringify(body)).not.toContain("Gizli-Musteri-Klasoru");
    expect(JSON.stringify(body)).not.toContain(owner.email);
    expect(JSON.stringify(body)).not.toContain(folder.id);
  });

  it("süresi dolmuş bağlantıyı GET ve POST'ta 410 ile reddeder", async () => {
    const owner = await createTestUser();
    userIds.push(owner.id);
    const folder = await createTestFolder({ ownerId: owner.id });
    folderIds.push(folder.id);

    const expired = await prisma.uploadRequest.create({
      data: {
        token: `exp-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        folderId: folder.id,
        createdById: owner.id,
        title: "Süresi Dolmuş",
        expiresAt: new Date(Date.now() - 60_000),
      },
    });

    const g = await getPublicUploadRequest(
      new Request(`http://localhost/api/public/upload-requests/${expired.token}`, {
        headers: { "x-forwarded-for": nextIp() },
      }),
      { params: Promise.resolve({ token: expired.token }) }
    );
    expect(g.status).toBe(410);

    const p = await postPublicUpload(multipartUploadReq(expired.token, [{ name: "a.txt", content: "merhaba" }]), {
      params: Promise.resolve({ token: expired.token }),
    });
    expect(p.status).toBe(410);
    expect(await prisma.file.count({ where: { folderId: folder.id } })).toBe(0);
  });

  it("iptal edilmiş bağlantıyı GET ve POST'ta 404 ile reddeder", async () => {
    const owner = await createTestUser();
    userIds.push(owner.id);
    const folder = await createTestFolder({ ownerId: owner.id });
    folderIds.push(folder.id);

    await loginAs(owner);
    const created = await (
      await createUploadRequest(
        jsonReq("http://localhost/api/upload-requests", { folderId: folder.id, title: "İptal Edilecek", expiresInHours: 24 })
      )
    ).json();
    await revokeUploadRequest(new Request(`http://localhost/api/upload-requests/${created.id}`, { method: "DELETE" }), {
      params: Promise.resolve({ id: created.id }),
    });

    logoutClient();
    const g = await getPublicUploadRequest(
      new Request(`http://localhost/api/public/upload-requests/${created.token}`, {
        headers: { "x-forwarded-for": nextIp() },
      }),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(g.status).toBe(404);

    const p = await postPublicUpload(multipartUploadReq(created.token, [{ name: "a.txt", content: "merhaba" }]), {
      params: Promise.resolve({ token: created.token }),
    });
    expect(p.status).toBe(404);
    expect(await prisma.file.count({ where: { folderId: folder.id } })).toBe(0);
  });

  it("maxFiles limitini atomik uygular; kota hatasında ayrılan hakkı geri verir", async () => {
    const owner = await createTestUser();
    userIds.push(owner.id);
    const folder = await createTestFolder({ ownerId: owner.id });
    folderIds.push(folder.id);

    await loginAs(owner);
    const created = await (
      await createUploadRequest(
        jsonReq("http://localhost/api/upload-requests", {
          folderId: folder.id,
          title: "Limit Testi",
          expiresInHours: 24,
          maxFiles: 2,
        })
      )
    ).json();
    logoutClient();

    // Kota doluyken yükleme başarısız olmalı ve uploadCount 0'a geri dönmeli
    await prisma.user.update({ where: { id: owner.id }, data: { quotaBytes: 5n } });
    const quotaFail = await postPublicUpload(
      multipartUploadReq(created.token, [{ name: "buyuk.txt", content: "0123456789" }]),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(quotaFail.status).toBe(413);
    const quotaBody = await quotaFail.json();
    expect(quotaBody.error).not.toMatch(/\d+\s*(B|KB|MB|GB)/); // kota miktarı sızmaz
    expect((await prisma.uploadRequest.findUniqueOrThrow({ where: { id: created.id } })).uploadCount).toBe(0);

    // Kotayı geri aç, 2 yükleme geçer, 3. yükleme 410 ile reddedilir
    await prisma.user.update({ where: { id: owner.id }, data: { quotaBytes: 10_000_000n } });
    const ip = nextIp();
    const u1 = await postPublicUpload(multipartUploadReq(created.token, [{ name: "1.txt", content: "bir" }], { ip }), {
      params: Promise.resolve({ token: created.token }),
    });
    expect(u1.status).toBe(201);
    expect(await u1.json()).toEqual({ ok: true, remainingFiles: 1 });

    const u2 = await postPublicUpload(multipartUploadReq(created.token, [{ name: "2.txt", content: "iki" }], { ip }), {
      params: Promise.resolve({ token: created.token }),
    });
    expect(u2.status).toBe(201);
    expect(await u2.json()).toEqual({ ok: true, remainingFiles: 0 });

    const u3 = await postPublicUpload(multipartUploadReq(created.token, [{ name: "3.txt", content: "uc" }], { ip }), {
      params: Promise.resolve({ token: created.token }),
    });
    expect(u3.status).toBe(410);

    const files = await prisma.file.findMany({ where: { folderId: folder.id } });
    createdFileIds.push(...files.map((f) => f.id));
    expect(files).toHaveLength(2);
    expect((await prisma.uploadRequest.findUniqueOrThrow({ where: { id: created.id } })).uploadCount).toBe(2);
  });

  it("yanlış parolayı 401 ile reddeder, URL parolasını yok sayar, Türkçe parolayı başlıkta kabul eder ve kaba kuvveti 429 ile keser", async () => {
    const owner = await createTestUser();
    userIds.push(owner.id);
    const folder = await createTestFolder({ ownerId: owner.id });
    folderIds.push(folder.id);

    const turkceParola = "Şifre!ğüşıöç2026";
    await loginAs(owner);
    const created = await (
      await createUploadRequest(
        jsonReq("http://localhost/api/upload-requests", {
          folderId: folder.id,
          title: "Parolalı İstek",
          expiresInHours: 24,
          password: turkceParola,
        })
      )
    ).json();
    logoutClient();

    // URL'de parola verilse bile başlık yoksa 401
    const rQuery = await postPublicUpload(
      multipartUploadReq(created.token, [{ name: "a.txt", content: "test" }], {
        query: `password=${encodeURIComponent(turkceParola)}`,
      }),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(rQuery.status).toBe(401);

    // Yanlış parola -> 401
    const rWrong = await postPublicUpload(
      multipartUploadReq(created.token, [{ name: "a.txt", content: "test" }], { password: "yanlis-parola" }),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(rWrong.status).toBe(401);

    // Doğru Türkçe parola (encodeURIComponent ile x-upload-password başlığında) -> 201
    const rOk = await postPublicUpload(
      multipartUploadReq(created.token, [{ name: "turkce.txt", content: "icerik" }], { password: turkceParola }),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(rOk.status).toBe(201);
    const uploaded = await prisma.file.findMany({ where: { folderId: folder.id } });
    createdFileIds.push(...uploaded.map((f) => f.id));
    expect(uploaded).toHaveLength(1);

    // Aynı IP'den 10 yanlış deneme sonrası 11. deneme 429 ile engellenir
    const bruteIp = nextIp();
    for (let i = 0; i < 10; i++) {
      const r = await postPublicUpload(
        multipartUploadReq(created.token, [{ name: "x.txt", content: "x" }], { password: "kotu", ip: bruteIp }),
        { params: Promise.resolve({ token: created.token }) }
      );
      expect(r.status).toBe(401);
    }
    const rBlocked = await postPublicUpload(
      multipartUploadReq(created.token, [{ name: "x.txt", content: "x" }], { password: turkceParola, ip: bruteIp }),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(rBlocked.status).toBe(429);
  });

  it("ad çakışmasında var olan dosyanın üzerine ASLA yazmaz ve yeni sürüm oluşturmaz; 'ad (2).uzantı' ile kaydeder", async () => {
    const owner = await createTestUser();
    userIds.push(owner.id);
    const folder = await createTestFolder({ ownerId: owner.id });
    folderIds.push(folder.id);

    const existing = await createTestFile({ ownerId: owner.id, folderId: folder.id, name: "rapor.txt", size: 12n });
    createdFileIds.push(existing.id);

    await loginAs(owner);
    const created = await (
      await createUploadRequest(
        jsonReq("http://localhost/api/upload-requests", { folderId: folder.id, title: "Raporlar", expiresInHours: 24 })
      )
    ).json();
    logoutClient();

    const uploadIp = nextIp();
    const r1 = await postPublicUpload(
      multipartUploadReq(created.token, [{ name: "rapor.txt", content: "yeni icerik 1" }], { ip: uploadIp }),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(r1.status).toBe(201);
    const b1 = await r1.json();
    // Yanıtta dosya id'si veya çakışma sonrası ad sızdırılmaz
    expect(b1).toEqual({ ok: true, remainingFiles: 19 });

    const r2 = await postPublicUpload(
      multipartUploadReq(created.token, [{ name: "rapor.txt", content: "yeni icerik 2" }], { ip: uploadIp }),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(r2.status).toBe(201);

    const files = await prisma.file.findMany({ where: { folderId: folder.id }, orderBy: { name: "asc" } });
    createdFileIds.push(...files.map((f) => f.id));
    expect(files.map((f) => f.name)).toEqual(["rapor (2).txt", "rapor (3).txt", "rapor.txt"]);

    // Var olan dosyanın sürüm sayısı hâlâ 1 olmalı
    const origVersions = await prisma.fileVersion.findMany({ where: { fileId: existing.id } });
    expect(origVersions).toHaveLength(1);
    // Yeni dosyaların sahibi oluşturan kullanıcı
    for (const f of files) {
      expect(f.ownerId).toBe(owner.id);
    }

    // Denetim kaydı (IP ile) ve bildirim yazılmış olmalı
    const audits = await prisma.auditLog.findMany({
      where: { action: "UPLOAD_REQUEST_UPLOAD", targetId: { in: files.map((f) => f.id) } },
    });
    expect(audits).toHaveLength(2);
    expect(audits.every((a) => a.ip === uploadIp)).toBe(true);

    const notifs = await prisma.notification.findMany({
      where: { userId: owner.id, type: "UPLOAD_REQUEST_RECEIVED", targetId: folder.id },
    });
    expect(notifs).toHaveLength(2);
  });

  it("oluşturanın EDIT yetkisi sonradan alınırsa, kullanıcı pasifleştirilirse veya klasör silinirse yükleme reddedilir", async () => {
    const owner = await createTestUser();
    const editor = await createTestUser();
    userIds.push(owner.id, editor.id);

    const folder = await createTestFolder({ ownerId: owner.id });
    folderIds.push(folder.id);
    await prisma.folderPermission.create({
      data: { folderId: folder.id, userId: editor.id, permission: "EDIT" },
    });

    await loginAs(editor);
    const created = await (
      await createUploadRequest(
        jsonReq("http://localhost/api/upload-requests", { folderId: folder.id, title: "Ortak Klasör", expiresInHours: 24 })
      )
    ).json();
    logoutClient();

    // 1) Oluşturanın izni VIEW'a düşürülür -> 410
    await prisma.folderPermission.update({
      where: { folderId_userId: { folderId: folder.id, userId: editor.id } },
      data: { permission: "VIEW" },
    });
    const gView = await getPublicUploadRequest(
      new Request(`http://localhost/api/public/upload-requests/${created.token}`, {
        headers: { "x-forwarded-for": nextIp() },
      }),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(gView.status).toBe(410);
    const pView = await postPublicUpload(multipartUploadReq(created.token, [{ name: "a.txt", content: "a" }]), {
      params: Promise.resolve({ token: created.token }),
    });
    expect(pView.status).toBe(410);

    // İzni geri ver ama kullanıcıyı pasifleştir -> 410
    await prisma.folderPermission.update({
      where: { folderId_userId: { folderId: folder.id, userId: editor.id } },
      data: { permission: "EDIT" },
    });
    await prisma.user.update({ where: { id: editor.id }, data: { active: false } });
    const pInactive = await postPublicUpload(multipartUploadReq(created.token, [{ name: "a.txt", content: "a" }]), {
      params: Promise.resolve({ token: created.token }),
    });
    expect(pInactive.status).toBe(410);

    // Kullanıcıyı aktifleştir ama klasörü çöp kutusuna taşı -> 410
    await prisma.user.update({ where: { id: editor.id }, data: { active: true } });
    await prisma.folder.update({ where: { id: folder.id }, data: { deletedAt: new Date() } });
    const pDeleted = await postPublicUpload(multipartUploadReq(created.token, [{ name: "a.txt", content: "a" }]), {
      params: Promise.resolve({ token: created.token }),
    });
    expect(pDeleted.status).toBe(410);
    expect(await prisma.file.count({ where: { folderId: folder.id } })).toBe(0);
  });

  it("eksik/geçersiz content-length 411, tavanı aşan content-length 413, geçersiz ad ve çoklu dosya 400 döner", async () => {
    const owner = await createTestUser();
    userIds.push(owner.id);
    const folder = await createTestFolder({ ownerId: owner.id });
    folderIds.push(folder.id);

    await loginAs(owner);
    const created = await (
      await createUploadRequest(
        jsonReq("http://localhost/api/upload-requests", { folderId: folder.id, title: "Sınırlar", expiresInHours: 24 })
      )
    ).json();
    logoutClient();

    // Eksik veya geçersiz content-length: formData() hiç çağrılmadan 411
    const noLengthReq = multipartUploadReq(created.token, [{ name: "a.txt", content: "x" }], {
      contentLength: null,
    });
    const noLengthSpy = vi.spyOn(noLengthReq, "formData");
    const rNoLength = await postPublicUpload(noLengthReq, { params: Promise.resolve({ token: created.token }) });
    expect(rNoLength.status).toBe(411);
    expect(noLengthSpy).not.toHaveBeenCalled();

    const invalidLengthReq = multipartUploadReq(created.token, [{ name: "a.txt", content: "x" }], {
      contentLength: "gecersiz",
    });
    const invalidLengthSpy = vi.spyOn(invalidLengthReq, "formData");
    const rInvalidLength = await postPublicUpload(invalidLengthReq, {
      params: Promise.resolve({ token: created.token }),
    });
    expect(rInvalidLength.status).toBe(411);
    expect(invalidLengthSpy).not.toHaveBeenCalled();

    // 100 MB + 64 KB multipart payını aşan content-length: formData() hiç çağrılmadan 413
    const hugeReq = new Request(`http://localhost/api/public/upload-requests/${created.token}`, {
      method: "POST",
      headers: {
        "content-length": String(contentLengthHeaderLimit(UPLOAD_REQUEST_MAX_FILE_BYTES) + 1),
        "x-forwarded-for": nextIp(),
      },
    });
    const formDataSpy = vi.spyOn(hugeReq, "formData");
    const rHuge = await postPublicUpload(hugeReq, { params: Promise.resolve({ token: created.token }) });
    expect(rHuge.status).toBe(413);
    expect(formDataSpy).not.toHaveBeenCalled();

    // Tek istekte birden çok dosya -> 400
    const rMulti = await postPublicUpload(
      multipartUploadReq(created.token, [
        { name: "a.txt", content: "a" },
        { name: "b.txt", content: "b" },
      ]),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(rMulti.status).toBe(400);

    // Geçersiz dosya adı -> 400
    const rBadName = await postPublicUpload(
      multipartUploadReq(created.token, [{ name: "kotu*ad?.txt", content: "x" }]),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(rBadName.status).toBe(400);

    // Yönetici dosya politikası (engellenen uzantı) ve 100 MB + multipart payı sınırı -> hak harcanmaz
    const prevSettings = await prisma.systemSettings.findUnique({ where: { id: 1 } });
    await prisma.systemSettings.upsert({
      where: { id: 1 },
      create: { id: 1, blockedExtensions: ".exe,.bat", maxFileSizeBytes: null },
      update: { blockedExtensions: ".exe,.bat", maxFileSizeBytes: null },
    });
    try {
      // Tam 100 MB dosya + multipart başlık payı (<= 100 MB + 64 KB) erken kontrolde 413 ile reddedilmez
      const exactLimitReq = multipartUploadReq(created.token, [{ name: "bos.txt", content: "" }], {
        contentLength: String(UPLOAD_REQUEST_MAX_FILE_BYTES + 512),
      });
      const exactLimitSpy = vi.spyOn(exactLimitReq, "formData");
      const rExactLimit = await postPublicUpload(exactLimitReq, {
        params: Promise.resolve({ token: created.token }),
      });
      expect(exactLimitSpy).toHaveBeenCalledTimes(1);
      expect(rExactLimit.status).toBe(400);

      const rBlockedExt = await postPublicUpload(
        multipartUploadReq(created.token, [{ name: "kurulum.exe", content: "mz" }]),
        { params: Promise.resolve({ token: created.token }) }
      );
      expect(rBlockedExt.status).toBe(400);
      expect((await prisma.uploadRequest.findUniqueOrThrow({ where: { id: created.id } })).uploadCount).toBe(0);
    } finally {
      if (prevSettings) {
        await prisma.systemSettings.update({
          where: { id: 1 },
          data: {
            blockedExtensions: prevSettings.blockedExtensions,
            maxFileSizeBytes: prevSettings.maxFileSizeBytes,
          },
        });
      } else {
        await prisma.systemSettings.deleteMany({ where: { id: 1 } });
      }
    }
  });
});
