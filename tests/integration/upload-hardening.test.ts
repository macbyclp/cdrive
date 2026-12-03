import { describe, it, expect, afterEach, afterAll, vi, beforeEach } from "vitest";
import { promises as fs } from "fs";
import path from "path";
import { prisma } from "@/lib/prisma";
import { createFileFromBuffer } from "@/lib/file-versions";
import * as storage from "@/lib/storage";
import { UploadError, completeSession, createSession, finishExtract, getSession, writeChunk } from "@/lib/upload-sessions";
import { createTestUser, cleanupTestData } from "../helpers/db";

// Parçalı yükleme sertleştirmesi: disk rezervasyonu, kullanıcı başına bekleyen bayt sınırı, çifte tamamlama kilidi,
// tamamlanan oturuma parça reddi ve denetim kaydında ajan etiketi.
const STORAGE_DIR = vi.hoisted(() => {
  const dir = "./.test-storage-upload-hardening";
  process.env.STORAGE_ROOT = dir;
  return dir;
});
const freeMock = vi.hoisted(() => ({ value: null as number | null }));
vi.mock("@/lib/storage", async (orig) => {
  const actual = await orig<typeof import("@/lib/storage")>();
  return { ...actual, freeDiskBytes: async () => (freeMock.value === null ? actual.freeDiskBytes() : freeMock.value) };
});
afterAll(async () => {
  await fs.rm(STORAGE_DIR, { recursive: true, force: true });
});

const MB = 1024 * 1024;
let userIds: string[] = [];
beforeEach(() => {
  process.env.SESSION_SECRET = "test-secret-test-secret-test-secret-123";
  freeMock.value = null;
});
afterEach(async () => {
  delete process.env.MAX_PENDING_UPLOAD_GB;
  await prisma.systemSettings.updateMany({ where: { id: 1 }, data: { blockedExtensions: null } });
  await cleanupTestData({ userIds });
  userIds = [];
  const dir = await storage.uploadsDir();
  for (const f of await fs.readdir(dir)) await fs.rm(path.join(dir, f), { force: true });
});

async function user() {
  const u = await createTestUser({ role: "MEMBER" });
  userIds.push(u.id);
  return prisma.user.findUniqueOrThrow({ where: { id: u.id } });
}
const body = (buf: Buffer) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(buf)); c.close(); } });
const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 0;
  } catch (e) {
    return e instanceof UploadError ? e.status : -1;
  }
};

/** Tek parçalık küçük oturum açıp parçasını yükler. */
async function readySession(u: Awaited<ReturnType<typeof user>>, name: string, data: Buffer, extract = false) {
  const s = await createSession(u, { name, size: data.length, extract });
  await writeChunk(u, s.id, 0, body(data));
  return s;
}

describe("disk rezervasyonu", () => {
  it("diğer açık oturumların kalan baytları boş diskten düşülür", async () => {
    const a = await user();
    const b = await user();
    const headroom = 512 * MB;
    // Disk tek bir 100 MB'lık oturuma yetecek kadar; ikincisi birlikte aşar.
    freeMock.value = headroom + 150 * MB;
    await createSession(a, { name: "a.bin", size: 100 * MB });
    expect(await status(createSession(b, { name: "b.bin", size: 100 * MB }))).toBe(507);
    // Küçük bir oturum hâlâ sığar.
    await expect(createSession(b, { name: "c.bin", size: 40 * MB })).resolves.toBeTruthy();
  });

  it("gelen parçalar rezervasyondan düşer", async () => {
    const a = await user();
    const s = await createSession(a, { name: "a.bin", size: 100 * MB });
    // Rezervasyon 100 MB iken 100 MB'lık ikinci oturum sığmaz; yalnızca ilk parça (8 MB) gelince 8 MB boşalır.
    freeMock.value = 512 * MB + 150 * MB;
    expect(await status(createSession(a, { name: "b.bin", size: 100 * MB }))).toBe(507);
    await writeChunk(a, s.id, 0, body(Buffer.alloc(8 * MB)));
    freeMock.value = 512 * MB + 100 * MB + 92 * MB;
    await expect(createSession(a, { name: "b.bin", size: 100 * MB })).resolves.toBeTruthy();
  });
});

describe("kullanıcı başına bekleyen bayt sınırı", () => {
  it("MAX_PENDING_UPLOAD_GB aşılınca 429 döner; başka kullanıcı etkilenmez", async () => {
    process.env.MAX_PENDING_UPLOAD_GB = "0.001"; // ~1 MB
    const a = await user();
    const b = await user();
    await createSession(a, { name: "a1.bin", size: 600 * 1024 });
    expect(await status(createSession(a, { name: "a2.bin", size: 600 * 1024 }))).toBe(429);
    await expect(createSession(b, { name: "b1.bin", size: 600 * 1024 })).resolves.toBeTruthy();
  });
});

describe("çifte tamamlama kilidi", () => {
  it("eşzamanlı iki complete: biri başarılı, diğeri 409; tek dosya oluşur", async () => {
    const u = await user();
    const s = await readySession(u, "race.txt", Buffer.from("merhaba dunya"));
    const r = await Promise.allSettled([completeSession(u, s.id), completeSession(u, s.id)]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const rej = r.find((x) => x.status === "rejected") as PromiseRejectedResult;
    expect((rej.reason as UploadError).status).toBe(409);
    expect(await prisma.file.count({ where: { ownerId: u.id, name: "race.txt" } })).toBe(1);
  });

  it("extract oturumunda kilit finishExtract'a kadar sürer; sonra oturum yoktur", async () => {
    const u = await user();
    const s = await readySession(u, "a.zip", Buffer.from("PK-sahte"), true);
    const first = await completeSession(u, s.id);
    expect(first.kind).toBe("zip");
    expect(await status(completeSession(u, s.id))).toBe(409);
    await finishExtract(s.id);
    expect(await status(completeSession(u, s.id))).toBe(404);
  });

  it("tamamlama hata verirse (politika) kilit kalkar ve oturum yeniden denenebilir", async () => {
    const u = await user();
    const s = await readySession(u, "x.exe", Buffer.from("MZ"));
    await prisma.systemSettings.upsert({ where: { id: 1 }, create: { id: 1, blockedExtensions: ".exe" }, update: { blockedExtensions: ".exe" } });
    expect(await status(completeSession(u, s.id))).not.toBe(0);
    expect((await getSession(u, s.id)).completing).toBeFalsy();
  });
});

describe("tamamlanan oturuma parça", () => {
  it("completing iken writeChunk 409 döner ve meta'yı bozmaz", async () => {
    const u = await user();
    const s = await readySession(u, "late.zip", Buffer.from("PK-sahte"), true);
    await completeSession(u, s.id); // extract: bayrak finishExtract'a kadar kalır
    expect(await status(writeChunk(u, s.id, 0, body(Buffer.from("PK-sahte"))))).toBe(409);
    expect((await getSession(u, s.id)).received).toEqual([0]);
  });
});

describe("mevcut dosyayı sürümleme denetimi", () => {
  it("ajan etiketi denetim ayrıntısına yazılır", async () => {
    const u = await user();
    const existing = await createFileFromBuffer({ name: "v.txt", mimeType: "text/plain", folderId: null, ownerId: u.id, buffer: Buffer.from("eski"), searchText: null });
    const s = await readySession(u, "v.txt", Buffer.from("yeni icerik"));
    const r = await completeSession(u, s.id, "Claude");
    expect(r).toMatchObject({ kind: "file", id: existing.id, versioned: true });
    const audit = await prisma.auditLog.findFirst({ where: { userId: u.id, action: "UPLOAD", targetId: existing.id }, orderBy: { createdAt: "desc" } });
    expect(audit?.detail).toContain("Claude");
    expect(audit?.detail).toContain("v.txt");
  });
});
