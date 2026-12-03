import { describe, it, expect, afterEach, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { createTestUser, createTestFolder, testTag, cleanupTestData } from "../helpers/db";

// Küçük 500/yetki açığı düzeltmeleri için gerileme testleri.

let userIds: string[] = [];
let groupIds: string[] = [];
let templateIds: string[] = [];
let orderIds: string[] = [];
let reactivate: string[] = [];

afterEach(async () => {
  vi.doUnmock("@/lib/auth");
  vi.resetModules();
  if (reactivate.length) await prisma.user.updateMany({ where: { id: { in: reactivate } }, data: { active: true } });
  reactivate = [];
  await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
  await prisma.permissionTemplate.deleteMany({ where: { id: { in: templateIds } } });
  await prisma.group.deleteMany({ where: { id: { in: groupIds } } });
  await cleanupTestData({ userIds });
  userIds = [];
  groupIds = [];
  templateIds = [];
  orderIds = [];
});

async function user(role: "ADMIN" | "MANAGER" | "MEMBER" = "MEMBER") {
  const u = await createTestUser({ role });
  userIds.push(u.id);
  return u;
}

/** requireUser DB'den taze okur; requireRole gerçeğindeki gibi rol kontrolü yapar. */
function asUser(u: { id: string }, sessionRole?: "ADMIN" | "MANAGER" | "MEMBER") {
  vi.resetModules();
  vi.doMock("@/lib/auth", async (orig) => {
    const actual = await orig<typeof import("@/lib/auth")>();
    const requireUser = async () => {
      const row = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
      return sessionRole ? { ...row, role: sessionRole } : row;
    };
    const requireRole = async (...roles: string[]) => {
      const me = await requireUser();
      if (!roles.includes(me.role)) throw new actual.AuthError("Yetkisiz erişim", 403);
      return me;
    };
    return { ...actual, requireUser, requireRole };
  });
}

const json = (method: string, body: unknown) =>
  new Request("http://x/api", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const ctx = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });

describe("son aktif admin korunur", () => {
  it("DB'deki tek aktif admini (bayat oturumlu istekçi) düşürme/pasifleştirme reddedilir", async () => {
    const target = await user("ADMIN");
    const stale = await user("MEMBER"); // oturumda ADMIN görünür ama DB'de artık admin değil (eşzamanlı değişiklik)
    // Test DB'sindeki diğer aktif adminleri geçici pasifleştir (yalnız test kullanıcıları kalsın).
    const others = await prisma.user.findMany({
      where: { role: "ADMIN", active: true, id: { notIn: [target.id, stale.id] } },
      select: { id: true },
    });
    reactivate = others.map((o) => o.id);
    await prisma.user.updateMany({ where: { id: { in: reactivate } }, data: { active: false } });

    asUser(stale, "ADMIN");
    const { PATCH } = await import("@/app/api/admin/users/[id]/route");
    const demote = await PATCH(json("PATCH", { role: "MEMBER" }), ctx({ id: target.id }));
    expect(demote.status).toBe(400);
    const deactivate = await PATCH(json("PATCH", { active: false }), ctx({ id: target.id }));
    expect(deactivate.status).toBe(400);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: target.id } });
    expect(after.role).toBe("ADMIN");
    expect(after.active).toBe(true);
  });

  it("başka aktif admin varsa bir admini düşürmek serbest; olmayan kullanıcı 404", async () => {
    const actor = await user("ADMIN");
    const target = await user("ADMIN");
    asUser(actor);
    const { PATCH } = await import("@/app/api/admin/users/[id]/route");
    const ok = await PATCH(json("PATCH", { role: "MEMBER" }), ctx({ id: target.id }));
    expect(ok.status).toBe(200);
    const missing = await PATCH(json("PATCH", { name: "Yok Kullanici" }), ctx({ id: "yok-boyle-id" }));
    expect(missing.status).toBe(404);
  });
});

describe("olmayan kayıtlar 500 yerine 404 döner", () => {
  it("grup silme ve gruptan üye çıkarma", async () => {
    const admin = await user("ADMIN");
    asUser(admin);
    const g = await import("@/app/api/admin/groups/[id]/route");
    const m = await import("@/app/api/admin/groups/[id]/members/[userId]/route");
    const res1 = await g.DELETE(new Request("http://x", { method: "DELETE" }), ctx({ id: "yok-grup" }));
    expect(res1.status).toBe(404);
    const group = await prisma.group.create({ data: { name: testTag() } });
    groupIds.push(group.id);
    const res2 = await m.DELETE(new Request("http://x", { method: "DELETE" }), ctx({ id: group.id, userId: admin.id }));
    expect(res2.status).toBe(404);
    // Var olan grup hâlâ silinebilir.
    const res3 = await g.DELETE(new Request("http://x", { method: "DELETE" }), ctx({ id: group.id }));
    expect(res3.status).toBe(200);
  });

  it("olmayan izni geri almak 404; pasif kullanıcıya izin vermek 404", async () => {
    const owner = await user();
    const inactive = await user();
    await prisma.user.update({ where: { id: inactive.id }, data: { active: false } });
    const folder = await createTestFolder({ ownerId: owner.id });
    asUser(owner);
    const { POST, DELETE } = await import("@/app/api/permissions/route");
    const revoke = await DELETE(
      json("DELETE", { targetType: "folder", targetId: folder.id, userId: inactive.id })
    );
    expect(revoke.status).toBe(404);
    const grant = await POST(
      json("POST", { targetType: "folder", targetId: folder.id, userEmail: inactive.email, permission: "VIEW" })
    );
    expect(grant.status).toBe(404);
    expect(await prisma.folderPermission.count({ where: { folderId: folder.id } })).toBe(0);
  });
});

describe("izin şablonu pasif kullanıcıları atlar", () => {
  it("doğrudan ve grup üyesi pasif kullanıcıya izin verilmez", async () => {
    const owner = await user();
    const active = await user();
    const inactiveDirect = await user();
    const inactiveInGroup = await user();
    await prisma.user.updateMany({ where: { id: { in: [inactiveDirect.id, inactiveInGroup.id] } }, data: { active: false } });
    const folder = await createTestFolder({ ownerId: owner.id });
    const group = await prisma.group.create({
      data: { name: testTag(), members: { create: [{ userId: inactiveInGroup.id }, { userId: active.id }] } },
    });
    groupIds.push(group.id);
    const tpl = await prisma.permissionTemplate.create({
      data: {
        name: testTag(),
        permission: "VIEW",
        members: { create: [{ userId: inactiveDirect.id }, { groupId: group.id }] },
      },
    });
    templateIds.push(tpl.id);

    asUser(owner);
    const { POST } = await import("@/app/api/permission-templates/[id]/apply/route");
    const res = await POST(json("POST", { targetType: "folder", targetId: folder.id }), ctx({ id: tpl.id }));
    expect(res.status).toBe(200);
    expect((await res.json()).applied).toBe(1);
    const grants = await prisma.folderPermission.findMany({ where: { folderId: folder.id } });
    expect(grants.map((g) => g.userId)).toEqual([active.id]);
  });
});

describe("sipariş PATCH boş gövde", () => {
  it("{} 400 döner ve updatedById yazmaz", async () => {
    const admin = await user("ADMIN");
    const order = await prisma.order.create({ data: { customerName: "Test Musteri", createdById: admin.id } });
    orderIds.push(order.id);
    asUser(admin);
    const { PATCH } = await import("@/app/api/orders/[id]/route");
    const res = await PATCH(json("PATCH", {}), ctx({ id: order.id }));
    expect(res.status).toBe(400);
    const after = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(after.updatedById).toBeNull();
  });
});
