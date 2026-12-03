import { describe, it, expect, afterEach, afterAll, vi, beforeEach } from "vitest";
import { promises as fs } from "fs";
import path from "path";
import { prisma } from "@/lib/prisma";
import * as storage from "@/lib/storage";
import { createApiToken } from "@/lib/agent-token";
import { POST as createRoute } from "@/app/api/agent/uploads/route";
import { PUT as chunkRoute } from "@/app/api/agent/uploads/[id]/chunks/[index]/route";
import { POST as completeRoute } from "@/app/api/agent/uploads/[id]/complete/route";
import { DELETE as abortRoute } from "@/app/api/agent/uploads/[id]/route";
import { createTestUser, cleanupTestData } from "../helpers/db";

// Ajanların parçalı yüklemesi: erişim anahtarıyla oturum aç → parçalar → tamamla; denetim kaydında ajan etiketi ve AI_UPLOAD bildirimi.
const STORAGE_DIR = vi.hoisted(() => {
  const dir = "./.test-storage-agent-chunked";
  process.env.STORAGE_ROOT = dir;
  return dir;
});
afterAll(async () => {
  await fs.rm(STORAGE_DIR, { recursive: true, force: true });
});

let userIds: string[] = [];
beforeEach(() => {
  process.env.SESSION_SECRET = "test-secret-test-secret-test-secret-123";
});
afterEach(async () => {
  await prisma.notification.deleteMany({ where: { userId: { in: userIds }, type: "AI_UPLOAD" } });
  await prisma.apiToken.deleteMany({ where: { userId: { in: userIds } } });
  await cleanupTestData({ userIds });
  userIds = [];
  const dir = await storage.uploadsDir();
  for (const f of await fs.readdir(dir)) await fs.rm(path.join(dir, f), { force: true });
});

async function userWithToken() {
  const u = await createTestUser({ role: "MEMBER" });
  userIds.push(u.id);
  const { token } = await createApiToken(u.id, "Claude Code");
  return { id: u.id, token };
}

const authHeaders = (token?: string) => ({ ...(token ? { authorization: `Bearer ${token}` } : {}), "x-cdrive-agent": "claude-code" });
const createReq = (token: string | undefined, payload: unknown) =>
  new Request("http://x/api/agent/uploads", { method: "POST", headers: { ...authHeaders(token), "content-type": "application/json" }, body: JSON.stringify(payload) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const chunkCtx = (id: string, index: number) => ({ params: Promise.resolve({ id, index: String(index) }) });
const chunkReq = (token: string | undefined, data: Buffer) =>
  new Request("http://x/chunk", { method: "PUT", headers: authHeaders(token), body: new Uint8Array(data) });
const plainReq = (token: string | undefined, method: string) => new Request("http://x/x", { method, headers: authHeaders(token) });

describe("ajan parçalı yükleme", () => {
  it("erişim anahtarı olmadan 401 döner", async () => {
    const res = await createRoute(createReq(undefined, { name: "a.bin", size: 10 }));
    expect(res.status).toBe(401);
    expect((await chunkRoute(chunkReq(undefined, Buffer.from("x")), chunkCtx("yok", 0))).status).toBe(401);
    expect((await completeRoute(plainReq(undefined, "POST"), ctx("yok"))).status).toBe(401);
    expect((await abortRoute(plainReq(undefined, "DELETE"), ctx("yok"))).status).toBe(401);
  });

  it("oluştur → parça → tamamla: dosya, denetim etiketi ve AI_UPLOAD bildirimi", async () => {
    const u = await userWithToken();
    const data = Buffer.from(`parcali-ajan-${u.id}`);
    const name = `buyuk-${u.id.slice(-6)}.bin`;
    const created = await createRoute(createReq(u.token, { name, size: data.length }));
    expect(created.status).toBe(201);
    const { id, chunkCount } = (await created.json()) as { id: string; chunkSize: number; chunkCount: number };
    expect(chunkCount).toBe(1);

    const put = await chunkRoute(chunkReq(u.token, data), chunkCtx(id, 0));
    expect(put.status).toBe(200);
    const done = await completeRoute(plainReq(u.token, "POST"), ctx(id));
    expect(done.status).toBe(200);
    const result = (await done.json()) as { id: string; name: string; size: number; versioned: boolean };
    expect(result.versioned).toBe(false);
    expect(result.size).toBe(data.length);

    const file = await prisma.file.findUniqueOrThrow({ where: { id: result.id } });
    expect(file.ownerId).toBe(u.id);
    expect(file.name).toBe(name);
    const audit = await prisma.auditLog.findFirst({ where: { userId: u.id, action: "UPLOAD", targetId: result.id } });
    expect(audit?.detail).toContain("Claude Code");
    const n = await prisma.notification.findFirstOrThrow({ where: { userId: u.id, type: "AI_UPLOAD" } });
    expect(n.message).toContain("Claude Code");
    expect(n.message).toContain(name);
    expect(n.targetType).toBe("drive_root");
  });

  it("AGENT_MAX_UPLOAD_MB üstü dosya parçalı yolda da 413 ile reddedilir; oturum açılmaz", async () => {
    const u = await userWithToken();
    const { MAX_AGENT_UPLOAD_BYTES } = await import("@/lib/agent-upload");
    const res = await createRoute(createReq(u.token, { name: "dev.bin", size: MAX_AGENT_UPLOAD_BYTES + 1 }));
    expect(res.status).toBe(413);
  });

  it("extract=true 400 ile reddedilir", async () => {
    const u = await userWithToken();
    const res = await createRoute(createReq(u.token, { name: "arsiv.zip", size: 10, extract: true }));
    expect(res.status).toBe(400);
  });

  it("başkasının oturum kimliği 404 döner", async () => {
    const a = await userWithToken();
    const b = await userWithToken();
    const created = await createRoute(createReq(a.token, { name: "gizli.bin", size: 4 }));
    const { id } = (await created.json()) as { id: string };
    expect((await chunkRoute(chunkReq(b.token, Buffer.from("abcd")), chunkCtx(id, 0))).status).toBe(404);
    expect((await completeRoute(plainReq(b.token, "POST"), ctx(id))).status).toBe(404);
    expect((await abortRoute(plainReq(b.token, "DELETE"), ctx(id))).status).toBe(404);
    // Sahibi hâlâ iptal edebilir.
    expect((await abortRoute(plainReq(a.token, "DELETE"), ctx(id))).status).toBe(200);
  });
});
