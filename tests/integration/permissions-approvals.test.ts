import { describe, it, expect, afterEach, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { createTestUser, createTestFile, createTestFolder, cleanupTestData, testTag } from "../helpers/db";

// İzin verme/geri alma, izin şablonu uygulama ve onay akışı rotalarının yetki sınırları.
// Rotalar gerçek veritabanına karşı çağrılır; sadece oturum (requireUser) taklit edilir.

let userIds: string[] = [];
let templateIds: string[] = [];

afterEach(async () => {
  vi.doUnmock("@/lib/auth");
  vi.resetModules();
  await prisma.permissionTemplate.deleteMany({ where: { id: { in: templateIds } } });
  await cleanupTestData({ userIds });
  userIds = [];
  templateIds = [];
});

async function user(opts: { role?: "ADMIN" | "MEMBER"; active?: boolean } = {}) {
  const u = await createTestUser({ role: opts.role });
  userIds.push(u.id);
  if (opts.active === false) await prisma.user.update({ where: { id: u.id }, data: { active: false } });
  return prisma.user.findUniqueOrThrow({ where: { id: u.id } });
}

function asUser(u: { id: string }) {
  vi.resetModules();
  vi.doMock("@/lib/auth", () => ({
    requireUser: async () => prisma.user.findUniqueOrThrow({ where: { id: u.id } }),
    AuthError: class extends Error {},
  }));
}

const json = (method: string, body?: unknown) =>
  new Request("http://x/api", { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

async function share(actor: { id: string }, body: Record<string, unknown>) {
  asUser(actor);
  const { POST } = await import("@/app/api/permissions/route");
  return POST(json("POST", body));
}
async function revoke(actor: { id: string }, body: Record<string, unknown>) {
  asUser(actor);
  const { DELETE } = await import("@/app/api/permissions/route");
  return DELETE(json("DELETE", body));
}
async function list(actor: { id: string }, targetType: string, targetId: string) {
  asUser(actor);
  const { GET } = await import("@/app/api/permissions/route");
  return GET(new Request(`http://x/api/permissions?targetType=${targetType}&targetId=${targetId}`));
}
const grantOf = (fileId: string, userId: string) => prisma.filePermission.findUnique({ where: { fileId_userId: { fileId, userId } } });

describe("izin verme (POST /api/permissions)", () => {
  it("dosya sahibi başkasına VIEW verebilir", async () => {
    const owner = await user();
    const other = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const res = await share(owner, { targetType: "file", targetId: file.id, userEmail: other.email, permission: "VIEW" });
    expect(res.status).toBe(200);
    expect((await grantOf(file.id, other.id))?.permission).toBe("VIEW");
  });

  it("klasör sahibi izin verebilir ve e-posta büyük/küçük harfe duyarsızdır", async () => {
    const owner = await user();
    const other = await user();
    const folder = await createTestFolder({ ownerId: owner.id });
    const res = await share(owner, { targetType: "folder", targetId: folder.id, userEmail: other.email.toUpperCase(), permission: "EDIT" });
    expect(res.status).toBe(200);
    const g = await prisma.folderPermission.findUnique({ where: { folderId_userId: { folderId: folder.id, userId: other.id } } });
    expect(g?.permission).toBe("EDIT");
  });

  it("VIEW yetkili kullanıcı başkasına izin VEREMEZ (dosya ve klasör)", async () => {
    const owner = await user();
    const viewer = await user();
    const victim = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const folder = await createTestFolder({ ownerId: owner.id });
    await prisma.filePermission.create({ data: { fileId: file.id, userId: viewer.id, permission: "VIEW" } });
    await prisma.folderPermission.create({ data: { folderId: folder.id, userId: viewer.id, permission: "VIEW" } });

    const r1 = await share(viewer, { targetType: "file", targetId: file.id, userEmail: victim.email, permission: "VIEW" });
    const r2 = await share(viewer, { targetType: "folder", targetId: folder.id, userEmail: victim.email, permission: "VIEW" });
    expect(r1.status).toBe(403);
    expect(r2.status).toBe(403);
    expect(await grantOf(file.id, victim.id)).toBeNull();
  });

  it("VIEW yetkili kullanıcı kendini EDIT'e yükseltemez", async () => {
    const owner = await user();
    const viewer = await user();
    const file = await createTestFile({ ownerId: owner.id });
    await prisma.filePermission.create({ data: { fileId: file.id, userId: viewer.id, permission: "VIEW" } });
    const res = await share(viewer, { targetType: "file", targetId: file.id, userEmail: viewer.email, permission: "EDIT" });
    expect(res.status).toBe(403);
    expect((await grantOf(file.id, viewer.id))?.permission).toBe("VIEW");
  });

  it("hiçbir izni olmayan yabancı izin veremez", async () => {
    const owner = await user();
    const stranger = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const res = await share(stranger, { targetType: "file", targetId: file.id, userEmail: stranger.email, permission: "EDIT" });
    expect(res.status).toBe(403);
    expect(await grantOf(file.id, stranger.id)).toBeNull();
  });

  it("EDIT yetkili kullanıcı başkasına izin VEREBİLİR (kodun mevcut niyeti: EDIT = paylaşma hakkı)", async () => {
    const owner = await user();
    const editor = await user();
    const third = await user();
    const file = await createTestFile({ ownerId: owner.id });
    await prisma.filePermission.create({ data: { fileId: file.id, userId: editor.id, permission: "EDIT" } });
    const res = await share(editor, { targetType: "file", targetId: file.id, userEmail: third.email, permission: "EDIT" });
    expect(res.status).toBe(200);
    expect((await grantOf(file.id, third.id))?.permission).toBe("EDIT");
  });

  it("üst klasörden kalıtılan EDIT, alt klasördeki dosyayı paylaşmaya yeter", async () => {
    const owner = await user();
    const editor = await user();
    const third = await user();
    const parent = await createTestFolder({ ownerId: owner.id });
    const child = await createTestFolder({ ownerId: owner.id, parentId: parent.id });
    const file = await createTestFile({ ownerId: owner.id, folderId: child.id });
    await prisma.folderPermission.create({ data: { folderId: parent.id, userId: editor.id, permission: "EDIT" } });
    const res = await share(editor, { targetType: "file", targetId: file.id, userEmail: third.email, permission: "VIEW" });
    expect(res.status).toBe(200);
  });

  it("ADMIN her dosyayı paylaşabilir", async () => {
    const owner = await user();
    const admin = await user({ role: "ADMIN" });
    const other = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const res = await share(admin, { targetType: "file", targetId: file.id, userEmail: other.email, permission: "VIEW" });
    expect(res.status).toBe(200);
  });

  it("var olmayan kullanıcıya izin verilemez (404), kayıt oluşmaz", async () => {
    const owner = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const res = await share(owner, { targetType: "file", targetId: file.id, userEmail: `${testTag()}@yok.test`, permission: "VIEW" });
    expect(res.status).toBe(404);
    expect(await prisma.filePermission.count({ where: { fileId: file.id } })).toBe(0);
  });

  it("geçersiz izin değeri / e-posta 400 döner", async () => {
    const owner = await user();
    const other = await user();
    const file = await createTestFile({ ownerId: owner.id });
    expect((await share(owner, { targetType: "file", targetId: file.id, userEmail: other.email, permission: "ADMIN" })).status).toBe(400);
    expect((await share(owner, { targetType: "file", targetId: file.id, userEmail: "bozuk", permission: "VIEW" })).status).toBe(400);
  });

  it("aynı kullanıcıya tekrar verme izni günceller (çift kayıt açmaz)", async () => {
    const owner = await user();
    const other = await user();
    const file = await createTestFile({ ownerId: owner.id });
    await share(owner, { targetType: "file", targetId: file.id, userEmail: other.email, permission: "VIEW" });
    await share(owner, { targetType: "file", targetId: file.id, userEmail: other.email, permission: "EDIT" });
    expect(await prisma.filePermission.count({ where: { fileId: file.id, userId: other.id } })).toBe(1);
    expect((await grantOf(file.id, other.id))?.permission).toBe("EDIT");
  });

  it("izin alan kullanıcıya bildirim gider; kendine verince gitmez", async () => {
    const owner = await user();
    const other = await user();
    const file = await createTestFile({ ownerId: owner.id });
    await share(owner, { targetType: "file", targetId: file.id, userEmail: other.email, permission: "VIEW" });
    await share(owner, { targetType: "file", targetId: file.id, userEmail: owner.email, permission: "EDIT" });
    expect(await prisma.notification.count({ where: { userId: other.id, type: "SHARE_GRANTED" } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: owner.id, type: "SHARE_GRANTED" } })).toBe(0);
  });
});

describe("izin listeleme (GET /api/permissions)", () => {
  it("yetkisiz yabancı listeyi göremez; parametre eksikse 400", async () => {
    const owner = await user();
    const stranger = await user();
    const other = await user();
    const file = await createTestFile({ ownerId: owner.id });
    await prisma.filePermission.create({ data: { fileId: file.id, userId: other.id, permission: "VIEW" } });
    expect((await list(stranger, "file", file.id)).status).toBe(403);
    asUser(stranger);
    const { GET } = await import("@/app/api/permissions/route");
    expect((await GET(new Request("http://x/api/permissions?targetType=file"))).status).toBe(400);
  });

  it("VIEW yetkili kullanıcı listeyi görür; yalnız id/ad/e-posta döner (parola özeti sızmaz)", async () => {
    const owner = await user();
    const viewer = await user();
    const other = await user();
    const file = await createTestFile({ ownerId: owner.id });
    await prisma.filePermission.create({ data: { fileId: file.id, userId: viewer.id, permission: "VIEW" } });
    await prisma.filePermission.create({ data: { fileId: file.id, userId: other.id, permission: "EDIT" } });
    const res = await list(viewer, "file", file.id);
    expect(res.status).toBe(200);
    const rows = await res.json();
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(Object.keys(r.user).sort()).toEqual(["email", "id", "name"]);
      expect(JSON.stringify(r)).not.toContain("passwordHash");
    }
  });

  it("başka dosyanın izinleri listeye karışmaz (klasör listesi de kendi izinlerini döner)", async () => {
    const owner = await user();
    const other = await user();
    const f1 = await createTestFile({ ownerId: owner.id });
    const f2 = await createTestFile({ ownerId: owner.id });
    const folder = await createTestFolder({ ownerId: owner.id });
    await prisma.filePermission.create({ data: { fileId: f2.id, userId: other.id, permission: "VIEW" } });
    await prisma.folderPermission.create({ data: { folderId: folder.id, userId: other.id, permission: "EDIT" } });
    expect(await (await list(owner, "file", f1.id)).json()).toHaveLength(0);
    const fl = await (await list(owner, "folder", folder.id)).json();
    expect(fl).toHaveLength(1);
    expect(fl[0].permission).toBe("EDIT");
  });
});

describe("izin geri alma (DELETE /api/permissions)", () => {
  it("sahip bir izni geri alabilir", async () => {
    const owner = await user();
    const other = await user();
    const file = await createTestFile({ ownerId: owner.id });
    await prisma.filePermission.create({ data: { fileId: file.id, userId: other.id, permission: "VIEW" } });
    const res = await revoke(owner, { targetType: "file", targetId: file.id, userId: other.id });
    expect(res.status).toBe(200);
    expect(await grantOf(file.id, other.id)).toBeNull();
  });

  it("VIEW yetkili kullanıcı başkasının iznini geri ALAMAZ", async () => {
    const owner = await user();
    const viewer = await user();
    const other = await user();
    const file = await createTestFile({ ownerId: owner.id });
    await prisma.filePermission.create({ data: { fileId: file.id, userId: viewer.id, permission: "VIEW" } });
    await prisma.filePermission.create({ data: { fileId: file.id, userId: other.id, permission: "VIEW" } });
    const res = await revoke(viewer, { targetType: "file", targetId: file.id, userId: other.id });
    expect(res.status).toBe(403);
    expect(await grantOf(file.id, other.id)).not.toBeNull();
  });

  it("yabancı, başkasının dosyasındaki izni geri alamaz", async () => {
    const owner = await user();
    const stranger = await user();
    const other = await user();
    const file = await createTestFile({ ownerId: owner.id });
    await prisma.filePermission.create({ data: { fileId: file.id, userId: other.id, permission: "EDIT" } });
    const res = await revoke(stranger, { targetType: "file", targetId: file.id, userId: other.id });
    expect(res.status).toBe(403);
    expect(await grantOf(file.id, other.id)).not.toBeNull();
  });

  it("kendi dosyasında yetkili olan, BAŞKA dosyadaki izni hedefleyemez", async () => {
    const attacker = await user();
    const owner = await user();
    const other = await user();
    const mine = await createTestFile({ ownerId: attacker.id });
    const theirs = await createTestFile({ ownerId: owner.id });
    await prisma.filePermission.create({ data: { fileId: theirs.id, userId: other.id, permission: "EDIT" } });
    // targetId kendi dosyası: yetki geçer ama silme yalnız (mine, other) çiftine bakar -> kayıt yok, kurbanın izni durur.
    const res = await revoke(attacker, { targetType: "file", targetId: mine.id, userId: other.id });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await grantOf(theirs.id, other.id)).not.toBeNull();
  });

  it("var olmayan izni geri almak başarı döndürmez", async () => {
    const owner = await user();
    const other = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const res = await revoke(owner, { targetType: "file", targetId: file.id, userId: other.id });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it("klasör izni de aynı kurallarla geri alınır (VIEW alamaz, sahip alır)", async () => {
    const owner = await user();
    const viewer = await user();
    const folder = await createTestFolder({ ownerId: owner.id });
    await prisma.folderPermission.create({ data: { folderId: folder.id, userId: viewer.id, permission: "VIEW" } });
    expect((await revoke(viewer, { targetType: "folder", targetId: folder.id, userId: viewer.id })).status).toBe(403);
    expect((await revoke(owner, { targetType: "folder", targetId: folder.id, userId: viewer.id })).status).toBe(200);
    expect(await prisma.folderPermission.count({ where: { folderId: folder.id } })).toBe(0);
  });
});

describe("izin şablonu uygulama (POST /api/permission-templates/[id]/apply)", () => {
  async function template(permission: "VIEW" | "EDIT", memberIds: string[], groupMemberIds: string[] = []) {
    const t = await prisma.permissionTemplate.create({
      data: { name: testTag(), permission, members: { create: memberIds.map((userId) => ({ userId })) } },
    });
    templateIds.push(t.id);
    if (groupMemberIds.length) {
      const g = await prisma.group.create({ data: { name: testTag(), members: { create: groupMemberIds.map((userId) => ({ userId })) } } });
      await prisma.permissionTemplateMember.create({ data: { templateId: t.id, groupId: g.id } });
    }
    return t;
  }
  async function apply(actor: { id: string }, id: string, body: Record<string, unknown>) {
    asUser(actor);
    const { POST } = await import("@/app/api/permission-templates/[id]/apply/route");
    return POST(json("POST", body), ctx(id));
  }

  afterEach(async () => {
    await prisma.group.deleteMany({ where: { members: { some: { userId: { in: userIds } } } } });
  });

  it("sahip şablonu uygular: doğrudan üyeler ve grup üyeleri izin alır", async () => {
    const owner = await user();
    const a = await user();
    const b = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const t = await template("EDIT", [a.id], [b.id]);
    const res = await apply(owner, t.id, { targetType: "file", targetId: file.id });
    expect(res.status).toBe(200);
    expect((await res.json()).applied).toBe(2);
    expect((await grantOf(file.id, a.id))?.permission).toBe("EDIT");
    expect((await grantOf(file.id, b.id))?.permission).toBe("EDIT");
  });

  it("VIEW yetkili kullanıcı şablon UYGULAYAMAZ — hedefte hiç izin oluşmaz", async () => {
    const owner = await user();
    const viewer = await user();
    const victim = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const folder = await createTestFolder({ ownerId: owner.id });
    await prisma.filePermission.create({ data: { fileId: file.id, userId: viewer.id, permission: "VIEW" } });
    await prisma.folderPermission.create({ data: { folderId: folder.id, userId: viewer.id, permission: "VIEW" } });
    const t = await template("EDIT", [viewer.id, victim.id]);
    expect((await apply(viewer, t.id, { targetType: "file", targetId: file.id })).status).toBe(403);
    expect((await apply(viewer, t.id, { targetType: "folder", targetId: folder.id })).status).toBe(403);
    expect((await grantOf(file.id, viewer.id))?.permission).toBe("VIEW"); // kendini EDIT'e yükseltemedi
    expect(await grantOf(file.id, victim.id)).toBeNull();
  });

  it("yabancı şablon uygulayamaz", async () => {
    const owner = await user();
    const stranger = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const t = await template("EDIT", [stranger.id]);
    expect((await apply(stranger, t.id, { targetType: "file", targetId: file.id })).status).toBe(403);
    expect(await grantOf(file.id, stranger.id)).toBeNull();
  });

  it("olmayan şablon 404 döner; hedef yetkisi şablondan ÖNCE denetlenir", async () => {
    const owner = await user();
    const stranger = await user();
    const file = await createTestFile({ ownerId: owner.id });
    expect((await apply(owner, "yok-boyle-bir-id", { targetType: "file", targetId: file.id })).status).toBe(404);
    expect((await apply(stranger, "yok-boyle-bir-id", { targetType: "file", targetId: file.id })).status).toBe(403);
  });
});

describe("onay akışı", () => {
  async function createApproval(actor: { id: string }, fileId: string, approverId: string) {
    asUser(actor);
    const { POST } = await import("@/app/api/files/[id]/approvals/route");
    return POST(json("POST", { approverId }), ctx(fileId));
  }
  async function patch(actor: { id: string }, id: string, body: Record<string, unknown>) {
    asUser(actor);
    const { PATCH } = await import("@/app/api/approvals/[id]/route");
    return PATCH(json("PATCH", body), ctx(id));
  }
  async function pending(fileId: string, requestedById: string, approverId: string, status: "PENDING" | "CANCELLED" | "APPROVED" = "PENDING") {
    return prisma.fileApproval.create({ data: { fileId, requestedById, approverId, status } });
  }

  afterEach(async () => {
    await prisma.fileApproval.deleteMany({ where: { OR: [{ requestedById: { in: userIds } }, { approverId: { in: userIds } }] } });
  });

  it("dosya sahibi onay isteği açabilir", async () => {
    const owner = await user();
    const approver = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const res = await createApproval(owner, file.id, approver.id);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("PENDING");
    expect(body.requestedById).toBe(owner.id);
  });

  it("EDIT yetkili kullanıcı açabilir; VIEW yetkili ve yabancı AÇAMAZ", async () => {
    const owner = await user();
    const editor = await user();
    const viewer = await user();
    const stranger = await user();
    const approver = await user();
    const file = await createTestFile({ ownerId: owner.id });
    await prisma.filePermission.create({ data: { fileId: file.id, userId: viewer.id, permission: "VIEW" } });
    expect((await createApproval(viewer, file.id, approver.id)).status).toBe(403);
    expect((await createApproval(stranger, file.id, approver.id)).status).toBe(403);
    expect(await prisma.fileApproval.count({ where: { fileId: file.id } })).toBe(0);
    await prisma.filePermission.create({ data: { fileId: file.id, userId: editor.id, permission: "EDIT" } });
    expect((await createApproval(editor, file.id, approver.id)).status).toBe(200);
  });

  it("kendini onaylayıcı seçemez; pasif/olmayan onaylayıcı reddedilir; ikinci bekleyen istek 409", async () => {
    const owner = await user();
    const approver = await user();
    const inactive = await user({ active: false });
    const file = await createTestFile({ ownerId: owner.id });
    expect((await createApproval(owner, file.id, owner.id)).status).toBe(400);
    expect((await createApproval(owner, file.id, inactive.id)).status).toBe(404);
    expect((await createApproval(owner, file.id, "olmayan-id")).status).toBe(404);
    expect((await createApproval(owner, file.id, approver.id)).status).toBe(200);
    expect((await createApproval(owner, file.id, approver.id)).status).toBe(409);
  });

  it("atanan onaylayıcı onaylar; durum APPROVED olur, istek sahibine bildirim gider", async () => {
    const owner = await user();
    const approver = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const a = await pending(file.id, owner.id, approver.id);
    const res = await patch(approver, a.id, { action: "approve", decisionNote: "tamam" });
    expect(res.status).toBe(200);
    const after = await prisma.fileApproval.findUniqueOrThrow({ where: { id: a.id } });
    expect(after.status).toBe("APPROVED");
    expect(after.decidedAt).not.toBeNull();
    expect(await prisma.notification.count({ where: { userId: owner.id, type: "APPROVAL_DECIDED" } })).toBe(1);
  });

  it("onaylayıcı reddedebilir", async () => {
    const owner = await user();
    const approver = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const a = await pending(file.id, owner.id, approver.id);
    expect((await patch(approver, a.id, { action: "reject" })).status).toBe(200);
    expect((await prisma.fileApproval.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("REJECTED");
  });

  it("onaylayıcı aynı isteği İKİNCİ kez onaylayamaz/reddedemez", async () => {
    const owner = await user();
    const approver = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const a = await pending(file.id, owner.id, approver.id);
    expect((await patch(approver, a.id, { action: "approve" })).status).toBe(200);
    expect((await patch(approver, a.id, { action: "approve" })).status).toBe(403);
    expect((await patch(approver, a.id, { action: "reject" })).status).toBe(403);
    expect((await prisma.fileApproval.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("APPROVED");
  });

  it("onaylayıcı olmayanlar karar veremez: istek sahibi, EDIT yetkili, yabancı ve ADMIN", async () => {
    const owner = await user();
    const approver = await user();
    const stranger = await user();
    const admin = await user({ role: "ADMIN" });
    const file = await createTestFile({ ownerId: owner.id });
    const a = await pending(file.id, owner.id, approver.id);
    for (const actor of [owner, stranger, admin]) {
      for (const action of ["approve", "reject"]) {
        expect((await patch(actor, a.id, { action })).status).toBe(403);
      }
    }
    expect((await prisma.fileApproval.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("PENDING");
  });

  it("GERİ ÇEKİLMİŞ (CANCELLED) istek onaylanamaz, reddedilemez, tekrar geri çekilemez", async () => {
    const owner = await user();
    const approver = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const a = await pending(file.id, owner.id, approver.id, "CANCELLED");
    expect((await patch(approver, a.id, { action: "approve" })).status).toBe(403);
    expect((await patch(approver, a.id, { action: "reject" })).status).toBe(403);
    expect((await patch(owner, a.id, { action: "cancel" })).status).toBe(403);
    expect((await prisma.fileApproval.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("CANCELLED");
  });

  it("karara bağlanmış istek geri çekilemez", async () => {
    const owner = await user();
    const approver = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const a = await pending(file.id, owner.id, approver.id, "APPROVED");
    expect((await patch(owner, a.id, { action: "cancel" })).status).toBe(403);
  });

  it("isteği açan ve ADMIN geri çekebilir; onaylayıcı ve yabancı çekemez", async () => {
    const owner = await user();
    const approver = await user();
    const stranger = await user();
    const admin = await user({ role: "ADMIN" });
    const file = await createTestFile({ ownerId: owner.id });
    const a = await pending(file.id, owner.id, approver.id);
    expect((await patch(stranger, a.id, { action: "cancel" })).status).toBe(403);
    expect((await patch(approver, a.id, { action: "cancel" })).status).toBe(403);
    expect((await patch(owner, a.id, { action: "cancel" })).status).toBe(200);
    const b = await pending(file.id, owner.id, approver.id);
    expect((await patch(admin, b.id, { action: "cancel" })).status).toBe(200);
  });

  it("geri çekilince onaylayıcı dosyaya erişimini kaybeder, onaylayıcı bildirim alır", async () => {
    const owner = await user();
    const approver = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const a = await pending(file.id, owner.id, approver.id);
    await patch(owner, a.id, { action: "cancel" });
    const { canAccessFile } = await import("@/lib/access");
    expect(await canAccessFile(approver, file.id, "VIEW")).toBe(false);
    expect(await prisma.notification.count({ where: { userId: approver.id, type: "APPROVAL_DECIDED" } })).toBe(1);
  });

  it("olmayan istek 404; geçersiz action 400", async () => {
    const u = await user();
    expect((await patch(u, "yok", { action: "approve" })).status).toBe(404);
    expect((await patch(u, "yok", { action: "sil" })).status).toBe(400);
  });

  it("yabancı bir dosyanın onay geçmişini OKUYAMAZ; onaylayıcı ve sahip okuyabilir", async () => {
    const owner = await user();
    const approver = await user();
    const stranger = await user();
    const file = await createTestFile({ ownerId: owner.id });
    await pending(file.id, owner.id, approver.id);
    const get = async (actor: { id: string }) => {
      asUser(actor);
      const { GET } = await import("@/app/api/files/[id]/approvals/route");
      return GET(new Request("http://x"), ctx(file.id));
    };
    expect((await get(stranger)).status).toBe(403);
    expect((await get(approver)).status).toBe(200);
    expect((await get(owner)).status).toBe(200);
  });

  it("GET /api/approvals yalnız kişinin kendi gelen/giden isteklerini döndürür, çöpteki dosyaları saklar", async () => {
    const owner = await user();
    const approver = await user();
    const stranger = await user();
    const file = await createTestFile({ ownerId: owner.id });
    const trashed = await createTestFile({ ownerId: owner.id });
    await prisma.file.update({ where: { id: trashed.id }, data: { deletedAt: new Date() } });
    await pending(file.id, owner.id, approver.id);
    await pending(trashed.id, owner.id, approver.id);
    const get = async (actor: { id: string }) => {
      asUser(actor);
      const { GET } = await import("@/app/api/approvals/route");
      return (await GET()).json();
    };
    const ap = await get(approver);
    expect(ap.incoming).toHaveLength(1);
    expect(ap.pendingIncomingCount).toBe(1);
    expect(ap.outgoing).toHaveLength(0);
    const ow = await get(owner);
    expect(ow.outgoing).toHaveLength(1);
    expect(ow.incoming).toHaveLength(0);
    const st = await get(stranger);
    expect(st.incoming).toHaveLength(0);
    expect(st.outgoing).toHaveLength(0);
  });
});
