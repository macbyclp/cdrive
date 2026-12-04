import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import { rmSync } from "fs";
import { prisma } from "@/lib/prisma";
import { createFileFromBuffer } from "@/lib/file-versions";
import { createTestUser, cleanupTestData } from "../helpers/db";

// Masaüstü uygulaması (oturum çerezi) eşitleme uçları: GET/POST /api/files/[id]/sync.
// Oturum, security-hardening.test.ts'deki gibi @/lib/auth.requireUser sahtelenerek verilir.
const STORAGE_DIR = vi.hoisted(() => {
  const dir = "./.test-storage-file-sync-session";
  process.env.STORAGE_ROOT = dir;
  return dir;
});
afterAll(() => rmSync(STORAGE_DIR, { recursive: true, force: true }));

let userIds: string[] = [];
afterEach(async () => {
  vi.doUnmock("@/lib/auth");
  vi.resetModules();
  await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
  await cleanupTestData({ userIds });
  userIds = [];
});

async function user() {
  const u = await createTestUser({ role: "MEMBER" });
  userIds.push(u.id);
  return u;
}

function asUser(u: { id: string }) {
  vi.resetModules();
  vi.doMock("@/lib/auth", () => ({
    requireUser: async () => prisma.user.findUniqueOrThrow({ where: { id: u.id } }),
    AuthError: class extends Error {
      status = 401;
    },
  }));
}

async function routes() {
  return import("@/app/api/files/[id]/sync/route");
}

const newFile = (ownerId: string, name = "rapor.txt", content = "v1") =>
  createFileFromBuffer({ name, mimeType: "text/plain", folderId: null, ownerId, buffer: Buffer.from(content) });

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

// Content-Length'li gerçek multipart gövde (rota 411 aramasın diye).
async function postReq(fileId: string, content: string, expectedVersionId?: string) {
  const form = new FormData();
  form.append("file", new Blob([content], { type: "text/plain" }), "rapor.txt");
  if (expectedVersionId) form.append("expectedVersionId", expectedVersionId);
  const raw = new Response(form);
  const body = Buffer.from(await raw.arrayBuffer());
  return new Request(`http://x/api/files/${fileId}/sync`, {
    method: "POST",
    headers: { "content-type": raw.headers.get("content-type")!, "content-length": String(body.length) },
    body,
  });
}

describe("POST /api/files/[id]/sync", () => {
  it("sahip (EDIT) yeni sürüm oluşturur: 201, güncel sürüm değişir, denetim öneki, bildirim yok", async () => {
    const owner = await user();
    const f = await newFile(owner.id);
    asUser(owner);
    const { POST } = await routes();
    const res = await POST(await postReq(f.id, "ikinci sürüm"), ctx(f.id));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string; name: string; versionId: string; size: number; updatedAt: string };
    expect(body.id).toBe(f.id);
    expect(body.name).toBe("rapor.txt");
    expect(body.versionId).not.toBe(f.currentVersionId);
    expect(body.size).toBe(Buffer.byteLength("ikinci sürüm"));
    expect(body.updatedAt).toBeTruthy();

    expect((await prisma.file.findUniqueOrThrow({ where: { id: f.id } })).currentVersionId).toBe(body.versionId);
    const audit = await prisma.auditLog.findFirst({ where: { userId: owner.id, action: "UPLOAD", targetId: f.id }, orderBy: { createdAt: "desc" } });
    expect(audit?.detail).toContain("Masaüstü eşitleme — ");
    expect(await prisma.notification.count({ where: { userId: owner.id, type: "AI_UPLOAD" } })).toBe(0);
  });

  it("EDIT izni verilen kullanıcı 201 alır", async () => {
    const owner = await user();
    const editor = await user();
    const f = await newFile(owner.id);
    await prisma.filePermission.create({ data: { fileId: f.id, userId: editor.id, permission: "EDIT" } });
    asUser(editor);
    const { POST } = await routes();
    expect((await POST(await postReq(f.id, "editör"), ctx(f.id))).status).toBe(201);
  });

  it("yalnız VIEW izni olan 403 alır ve sürüm eklenmez", async () => {
    const owner = await user();
    const viewer = await user();
    const f = await newFile(owner.id);
    await prisma.filePermission.create({ data: { fileId: f.id, userId: viewer.id, permission: "VIEW" } });
    asUser(viewer);
    const { POST } = await routes();
    const res = await POST(await postReq(f.id, "yetkisiz"), ctx(f.id));
    expect(res.status).toBe(403);
    expect(await prisma.fileVersion.count({ where: { fileId: f.id } })).toBe(1);
  });

  it("erişimi olmayan kullanıcıya 404; çöpteki dosya 404", async () => {
    const owner = await user();
    const stranger = await user();
    const f = await newFile(owner.id);
    asUser(stranger);
    let { POST } = await routes();
    expect((await POST(await postReq(f.id, "x"), ctx(f.id))).status).toBe(404);
    expect((await POST(await postReq("yok-boyle-bir-id", "x"), ctx("yok-boyle-bir-id"))).status).toBe(404);

    await prisma.file.update({ where: { id: f.id }, data: { deletedAt: new Date() } });
    asUser(owner);
    ({ POST } = await routes());
    expect((await POST(await postReq(f.id, "x"), ctx(f.id))).status).toBe(404);
  });

  it("expectedVersionId uyuşmazsa 409 + currentVersionId; hiçbir şey yazılmaz", async () => {
    const owner = await user();
    const f = await newFile(owner.id);
    asUser(owner);
    const { POST } = await routes();
    // Cdrive tarafında başka biri sürüm eklemiş gibi.
    const first = await POST(await postReq(f.id, "web'den değişiklik"), ctx(f.id));
    const current = ((await first.json()) as { versionId: string }).versionId;

    const res = await POST(await postReq(f.id, "eski bilgiyle", f.currentVersionId!), ctx(f.id));
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; currentVersionId: string };
    expect(body.error).toBeTruthy();
    expect(body.currentVersionId).toBe(current);
    expect(await prisma.fileVersion.count({ where: { fileId: f.id } })).toBe(2);
    expect((await prisma.file.findUniqueOrThrow({ where: { id: f.id } })).currentVersionId).toBe(current);
  });

  it("expectedVersionId güncel sürümle uyuşuyorsa 201; zincirleme eşitleme çalışır", async () => {
    const owner = await user();
    const f = await newFile(owner.id);
    asUser(owner);
    const { POST } = await routes();
    const r1 = await POST(await postReq(f.id, "bir", f.currentVersionId!), ctx(f.id));
    expect(r1.status).toBe(201);
    const v2 = ((await r1.json()) as { versionId: string }).versionId;
    expect((await POST(await postReq(f.id, "iki", v2), ctx(f.id))).status).toBe(201);
    expect(await prisma.fileVersion.count({ where: { fileId: f.id } })).toBe(3);
  });

  it("Content-Length yoksa 411, file alanı yoksa 400, boş dosya 400", async () => {
    const owner = await user();
    const f = await newFile(owner.id);
    asUser(owner);
    const { POST } = await routes();
    const noLen = new Request(`http://x/api/files/${f.id}/sync`, { method: "POST" });
    expect((await POST(noLen, ctx(f.id))).status).toBe(411);

    const form = new FormData();
    form.append("x", "y");
    const raw = new Response(form);
    const body = Buffer.from(await raw.arrayBuffer());
    const noFile = new Request(`http://x/api/files/${f.id}/sync`, {
      method: "POST",
      headers: { "content-type": raw.headers.get("content-type")!, "content-length": String(body.length) },
      body,
    });
    expect((await POST(noFile, ctx(f.id))).status).toBe(400);
    expect((await POST(await postReq(f.id, ""), ctx(f.id))).status).toBe(400);
  });
});

describe("GET /api/files/[id]/sync", () => {
  it("VIEW yetkisi olan üst veriyi alır (size sayı)", async () => {
    const owner = await user();
    const viewer = await user();
    const f = await newFile(owner.id, "meta.txt", "abc");
    await prisma.filePermission.create({ data: { fileId: f.id, userId: viewer.id, permission: "VIEW" } });
    asUser(viewer);
    const { GET } = await routes();
    const res = await GET(new Request(`http://x/api/files/${f.id}/sync`), ctx(f.id));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; name: string; folderId: string | null; size: number; currentVersionId: string; updatedAt: string };
    expect(body).toMatchObject({ id: f.id, name: "meta.txt", folderId: null, size: 3, currentVersionId: f.currentVersionId });
    expect(body.updatedAt).toBeTruthy();
  });

  it("erişimsiz veya çöpteki dosya 404", async () => {
    const owner = await user();
    const stranger = await user();
    const f = await newFile(owner.id);
    asUser(stranger);
    let { GET } = await routes();
    expect((await GET(new Request(`http://x/api/files/${f.id}/sync`), ctx(f.id))).status).toBe(404);
    await prisma.file.update({ where: { id: f.id }, data: { deletedAt: new Date() } });
    asUser(owner);
    ({ GET } = await routes());
    expect((await GET(new Request(`http://x/api/files/${f.id}/sync`), ctx(f.id))).status).toBe(404);
  });
});

describe("GET /api/files/[id] (masaüstü indirme)", () => {
  it("indirilen içeriğin sürüm kimliğini X-Cdrive-Version-Id başlığıyla verir", async () => {
    const owner = await user();
    const f = await newFile(owner.id, "rapor.txt", "ilk");
    asUser(owner);
    const { POST } = await routes();
    const up = await POST(await postReq(f.id, "bulutta değişti"), ctx(f.id));
    const { versionId } = (await up.json()) as { versionId: string };
    const { GET } = await import("@/app/api/files/[id]/route");
    const res = await GET(new Request(`http://x/api/files/${f.id}`), ctx(f.id));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-cdrive-version-id")).toBe(versionId);
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("bulutta değişti");
  });
});
