import { describe, it, expect, afterEach, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { createTestUser, createTestFolder, createTestFile, cleanupTestData } from "../helpers/db";

// Taşıma yetkisi: EDIT yetkili ama sahibi olmayan kullanıcı, öğeyi köke ya da kendi klasörüne taşıyamaz.

let userIds: string[] = [];

afterEach(async () => {
  vi.doUnmock("@/lib/auth");
  vi.resetModules();
  await cleanupTestData({ userIds });
  userIds = [];
});

async function user(role?: "ADMIN") {
  const u = await createTestUser({ role });
  userIds.push(u.id);
  return prisma.user.findUniqueOrThrow({ where: { id: u.id } });
}

function asUser(u: { id: string }) {
  vi.resetModules();
  vi.doMock("@/lib/auth", () => ({
    requireUser: async () => prisma.user.findUniqueOrThrow({ where: { id: u.id } }),
    AuthError: class extends Error {},
  }));
}

const patch = (body: unknown) =>
  new Request("http://x/api/x", { method: "PATCH", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

async function setup() {
  const owner = await user();
  const grantee = await user();
  const shared = await createTestFolder({ ownerId: owner.id });
  await prisma.folderPermission.create({ data: { folderId: shared.id, userId: grantee.id, permission: "EDIT" } });
  const sub = await createTestFolder({ ownerId: owner.id, parentId: shared.id });
  const file = await createTestFile({ ownerId: owner.id, folderId: shared.id });
  return { owner, grantee, shared, sub, file };
}

async function moveFolder(u: { id: string }, id: string, parentId: string | null) {
  asUser(u);
  const { PATCH } = await import("@/app/api/folders/[id]/route");
  return PATCH(patch({ parentId }), { params: Promise.resolve({ id }) });
}

async function moveFile(u: { id: string }, id: string, folderId: string | null) {
  asUser(u);
  const { PATCH } = await import("@/app/api/files/[id]/route");
  return PATCH(patch({ folderId }), { params: Promise.resolve({ id }) });
}

describe("taşıma yetkisi", () => {
  it("EDIT yetkili alıcı paylaşılan alt klasörü köke taşıyamaz (403)", async () => {
    const { grantee, sub } = await setup();
    const res = await moveFolder(grantee, sub.id, null);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("Bu öğeyi oraya taşıma yetkiniz yok");
    expect((await prisma.folder.findUniqueOrThrow({ where: { id: sub.id } })).parentId).not.toBeNull();
  });

  it("EDIT yetkili alıcı dosyayı köke taşıyamaz (403)", async () => {
    const { grantee, file, shared } = await setup();
    const res = await moveFile(grantee, file.id, null);
    expect(res.status).toBe(403);
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).folderId).toBe(shared.id);
  });

  it("alıcı öğeleri kendi klasörüne taşıyamaz (403)", async () => {
    const { grantee, sub, file } = await setup();
    const mine = await createTestFolder({ ownerId: grantee.id });
    expect((await moveFolder(grantee, sub.id, mine.id)).status).toBe(403);
    expect((await moveFile(grantee, file.id, mine.id)).status).toBe(403);
  });

  it("alıcı, sahibin ağacı içinde EDIT yetkisi olan hedefe taşıyabilir (200)", async () => {
    const { owner, grantee, shared, sub, file } = await setup();
    const dest = await createTestFolder({ ownerId: owner.id, parentId: shared.id });
    expect((await moveFile(grantee, file.id, dest.id)).status).toBe(200);
    expect((await moveFolder(grantee, sub.id, dest.id)).status).toBe(200);
  });

  it("sahip köke taşıyabilir (200)", async () => {
    const { owner, sub, file } = await setup();
    expect((await moveFolder(owner, sub.id, null)).status).toBe(200);
    expect((await moveFile(owner, file.id, null)).status).toBe(200);
  });

  it("sahip kendi öğesini EDIT yetkisi olduğu başkasının klasörüne taşıyabilir (200)", async () => {
    const { owner, sub, file } = await setup();
    const other = await user();
    const theirs = await createTestFolder({ ownerId: other.id });
    await prisma.folderPermission.create({ data: { folderId: theirs.id, userId: owner.id, permission: "EDIT" } });
    expect((await moveFolder(owner, sub.id, theirs.id)).status).toBe(200);
    expect((await moveFile(owner, file.id, theirs.id)).status).toBe(200);
  });

  it("admin taşıyabilir (200)", async () => {
    const { sub, file } = await setup();
    const admin = await user("ADMIN");
    expect((await moveFolder(admin, sub.id, null)).status).toBe(200);
    expect((await moveFile(admin, file.id, null)).status).toBe(200);
  });
});
