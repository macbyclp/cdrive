import { describe, it, expect, afterEach, afterAll, vi, beforeEach } from "vitest";
import { rmSync } from "fs";
import { prisma } from "@/lib/prisma";
import { createFileFromBuffer } from "@/lib/file-versions";
import { createApiToken } from "@/lib/agent-token";
import { POST as versionRoute } from "@/app/api/agent/files/[id]/version/route";
import { GET as metaRoute } from "@/app/api/agent/files/[id]/route";
import { createTestUser, cleanupTestData } from "../helpers/db";

// Masaüstü eşitleme uçları: var olan dosyaya yeni sürüm (EDIT), VIEW → 403, erişimsiz/çöpte → 404,
// expectedVersionId uyuşmazlığı → 409 (yazılmaz), uyuşuyorsa 201; üst veri ucu VIEW ister.
vi.hoisted(() => {
  process.env.STORAGE_ROOT = "./.test-storage-agent-file-version";
});
afterAll(() => rmSync("./.test-storage-agent-file-version", { recursive: true, force: true }));

let userIds: string[] = [];
beforeEach(() => {
  process.env.SESSION_SECRET = "test-secret-test-secret-test-secret-123";
});
afterEach(async () => {
  await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.apiToken.deleteMany({ where: { userId: { in: userIds } } });
  await cleanupTestData({ userIds });
  userIds = [];
});

async function userWithToken() {
  const u = await createTestUser({ role: "MEMBER" });
  userIds.push(u.id);
  const { token } = await createApiToken(u.id, "cdrive-sync");
  return { id: u.id, token };
}

async function newFile(ownerId: string, name = "rapor.txt", content = "v1") {
  return createFileFromBuffer({ name, mimeType: "text/plain", folderId: null, ownerId, buffer: Buffer.from(content) });
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

// Content-Length'li gerçek multipart gövde (rota 411 aramasın diye).
async function versionReq(token: string | undefined, fileId: string, content: string, expectedVersionId?: string) {
  const form = new FormData();
  form.append("file", new Blob([content], { type: "text/plain" }), "rapor.txt");
  if (expectedVersionId) form.append("expectedVersionId", expectedVersionId);
  const raw = new Response(form);
  const body = Buffer.from(await raw.arrayBuffer());
  return new Request(`http://x/api/agent/files/${fileId}/version`, {
    method: "POST",
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "x-cdrive-agent": "cdrive-sync",
      "content-type": raw.headers.get("content-type")!,
      "content-length": String(body.length),
    },
    body,
  });
}
const metaReq = (token: string | undefined, fileId: string) =>
  new Request(`http://x/api/agent/files/${fileId}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });

describe("POST /api/agent/files/[id]/version", () => {
  it("anahtarsız 401", async () => {
    const owner = await userWithToken();
    const f = await newFile(owner.id);
    expect((await versionRoute(await versionReq(undefined, f.id, "x"), ctx(f.id))).status).toBe(401);
  });

  it("sahip (EDIT) yeni sürüm oluşturur: 201, güncel sürüm değişir, denetim kaydı, bildirim yok", async () => {
    const owner = await userWithToken();
    const f = await newFile(owner.id);
    const res = await versionRoute(await versionReq(owner.token, f.id, "ikinci sürüm"), ctx(f.id));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string; name: string; versionId: string; size: number; updatedAt: string };
    expect(body.id).toBe(f.id);
    expect(body.name).toBe("rapor.txt");
    expect(body.versionId).not.toBe(f.currentVersionId);
    expect(body.size).toBe(Buffer.byteLength("ikinci sürüm"));

    const after = await prisma.file.findUniqueOrThrow({ where: { id: f.id } });
    expect(after.currentVersionId).toBe(body.versionId);
    const versions = await prisma.fileVersion.findMany({ where: { fileId: f.id }, orderBy: { versionNo: "asc" } });
    expect(versions.map((v) => v.versionNo)).toEqual([1, 2]);
    const audit = await prisma.auditLog.findFirst({ where: { userId: owner.id, action: "UPLOAD", targetId: f.id }, orderBy: { createdAt: "desc" } });
    expect(audit?.detail).toContain("cdrive-sync");
    expect(audit?.detail).toContain("v2");
    expect(await prisma.notification.count({ where: { userId: owner.id, type: "AI_UPLOAD" } })).toBe(0);
  });

  it("EDIT izni verilen kullanıcı da sürüm yükleyebilir", async () => {
    const owner = await userWithToken();
    const editor = await userWithToken();
    const f = await newFile(owner.id);
    await prisma.filePermission.create({ data: { fileId: f.id, userId: editor.id, permission: "EDIT" } });
    const res = await versionRoute(await versionReq(editor.token, f.id, "editör"), ctx(f.id));
    expect(res.status).toBe(201);
  });

  it("yalnız VIEW izni olan 403 alır ve sürüm eklenmez", async () => {
    const owner = await userWithToken();
    const viewer = await userWithToken();
    const f = await newFile(owner.id);
    await prisma.filePermission.create({ data: { fileId: f.id, userId: viewer.id, permission: "VIEW" } });
    const res = await versionRoute(await versionReq(viewer.token, f.id, "yetkisiz"), ctx(f.id));
    expect(res.status).toBe(403);
    expect(await prisma.fileVersion.count({ where: { fileId: f.id } })).toBe(1);
  });

  it("erişimi olmayan kullanıcıya dosyanın varlığı sızmaz: 404", async () => {
    const owner = await userWithToken();
    const other = await userWithToken();
    const f = await newFile(owner.id);
    expect((await versionRoute(await versionReq(other.token, f.id, "x"), ctx(f.id))).status).toBe(404);
    expect((await versionRoute(await versionReq(other.token, "yok-boyle-bir-id", "x"), ctx("yok-boyle-bir-id"))).status).toBe(404);
  });

  it("çöpteki dosya 404", async () => {
    const owner = await userWithToken();
    const f = await newFile(owner.id);
    await prisma.file.update({ where: { id: f.id }, data: { deletedAt: new Date() } });
    expect((await versionRoute(await versionReq(owner.token, f.id, "x"), ctx(f.id))).status).toBe(404);
  });

  it("expectedVersionId uyuşmazsa 409 + currentVersionId; hiçbir şey yazılmaz", async () => {
    const owner = await userWithToken();
    const f = await newFile(owner.id);
    // Cdrive tarafında başka biri sürüm eklemiş gibi.
    const first = await versionRoute(await versionReq(owner.token, f.id, "web'den değişiklik"), ctx(f.id));
    const current = ((await first.json()) as { versionId: string }).versionId;

    const res = await versionRoute(await versionReq(owner.token, f.id, "eski bilgiyle", f.currentVersionId!), ctx(f.id));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { currentVersionId: string }).currentVersionId).toBe(current);
    expect(await prisma.fileVersion.count({ where: { fileId: f.id } })).toBe(2);
    expect((await prisma.file.findUniqueOrThrow({ where: { id: f.id } })).currentVersionId).toBe(current);
  });

  it("expectedVersionId güncel sürümle uyuşuyorsa 201; zincirleme eşitleme çalışır", async () => {
    const owner = await userWithToken();
    const f = await newFile(owner.id);
    const r1 = await versionRoute(await versionReq(owner.token, f.id, "bir", f.currentVersionId!), ctx(f.id));
    expect(r1.status).toBe(201);
    const v2 = ((await r1.json()) as { versionId: string }).versionId;
    const r2 = await versionRoute(await versionReq(owner.token, f.id, "iki", v2), ctx(f.id));
    expect(r2.status).toBe(201);
    expect(await prisma.fileVersion.count({ where: { fileId: f.id } })).toBe(3);
  });

  it("Content-Length yoksa 411, file alanı yoksa 400", async () => {
    const owner = await userWithToken();
    const f = await newFile(owner.id);
    const noLen = new Request(`http://x/api/agent/files/${f.id}/version`, { method: "POST", headers: { authorization: `Bearer ${owner.token}` } });
    expect((await versionRoute(noLen, ctx(f.id))).status).toBe(411);
    const form = new FormData();
    form.append("x", "y");
    const raw = new Response(form);
    const body = Buffer.from(await raw.arrayBuffer());
    const noFile = new Request(`http://x/api/agent/files/${f.id}/version`, {
      method: "POST",
      headers: { authorization: `Bearer ${owner.token}`, "content-type": raw.headers.get("content-type")!, "content-length": String(body.length) },
      body,
    });
    expect((await versionRoute(noFile, ctx(f.id))).status).toBe(400);
  });
});

describe("GET /api/agent/files/[id]", () => {
  it("VIEW yetkisi olan üst veriyi alır", async () => {
    const owner = await userWithToken();
    const viewer = await userWithToken();
    const f = await newFile(owner.id, "meta.txt", "abc");
    await prisma.filePermission.create({ data: { fileId: f.id, userId: viewer.id, permission: "VIEW" } });
    const res = await metaRoute(metaReq(viewer.token, f.id), ctx(f.id));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; name: string; folderId: string | null; size: number; currentVersionId: string; updatedAt: string };
    expect(body).toMatchObject({ id: f.id, name: "meta.txt", folderId: null, size: 3, currentVersionId: f.currentVersionId });
    expect(body.updatedAt).toBeTruthy();
  });

  it("erişimsiz, çöpteki veya anahtarsız istek: 404 / 404 / 401", async () => {
    const owner = await userWithToken();
    const other = await userWithToken();
    const f = await newFile(owner.id);
    expect((await metaRoute(metaReq(other.token, f.id), ctx(f.id))).status).toBe(404);
    expect((await metaRoute(metaReq(undefined, f.id), ctx(f.id))).status).toBe(401);
    await prisma.file.update({ where: { id: f.id }, data: { deletedAt: new Date() } });
    expect((await metaRoute(metaReq(owner.token, f.id), ctx(f.id))).status).toBe(404);
  });
});
