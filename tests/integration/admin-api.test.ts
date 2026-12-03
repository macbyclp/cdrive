import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { createTestUser, cleanupTestData, testTag } from "../helpers/db";

// src/app/api/admin/** yetki matrisi. Kod gerçekte şunu yapıyor (okunarak doğrulandı):
//  - audit GET            : ADMIN + MANAGER (MANAGER yalnız kendi departmanının kayıtlarını görür)
//  - departments GET, permission-templates GET : giriş yapmış HERKES (bilinçli, salt okunur liste)
//  - geri kalan her şey   : yalnız ADMIN (requireRole("ADMIN"))
// Gerçek requireRole mantığını (rol listesi -> 403) yansıtan bir mock kullanılır; yalnız oturum çözümü
// (çerez/JWT) test kullanıcısına sabitlenir. AuthError ve diğer dışa aktarımlar gerçek modülden gelir.

let userIds: string[] = [];
let departmentIds: string[] = [];
let groupIds: string[] = [];
let templateIds: string[] = [];
const startImpersonation = vi.fn(async () => {});

beforeEach(() => {
  process.env.SESSION_SECRET = "test-secret-test-secret-test-secret-123";
  delete process.env.CRON_SECRET;
  delete process.env.BACKUP_DIR;
  delete process.env.UPDATER_URL;
  delete process.env.UPDATER_TOKEN;
  startImpersonation.mockClear();
});

afterEach(async () => {
  vi.doUnmock("@/lib/auth");
  vi.resetModules();
  // AuditLog.userId FK'sinde cascade yok: kullanıcıdan ÖNCE denetim kayıtları silinmeli.
  await prisma.auditLog.deleteMany({
    where: { OR: [{ userId: { in: userIds } }, { targetId: { in: [...userIds, ...departmentIds] } }] },
  });
  await prisma.permissionTemplate.deleteMany({ where: { id: { in: templateIds } } });
  await prisma.group.deleteMany({ where: { id: { in: groupIds } } });
  await cleanupTestData({ userIds, departmentIds });
  userIds = [];
  departmentIds = [];
  groupIds = [];
  templateIds = [];
});

type Role = "ADMIN" | "MANAGER" | "MEMBER";
async function user(role: Role = "MEMBER", departmentId: string | null = null) {
  const u = await createTestUser({ role, departmentId });
  userIds.push(u.id);
  return prisma.user.findUniqueOrThrow({ where: { id: u.id } });
}
async function department() {
  const d = await prisma.department.create({ data: { name: testTag() } });
  departmentIds.push(d.id);
  return d;
}

function as(u: { id: string }) {
  vi.resetModules();
  vi.doMock("@/lib/auth", async (orig) => {
    const real = await orig<typeof import("@/lib/auth")>();
    const requireUser = async () => {
      const me = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
      if (!me.active) throw new real.AuthError("Kullanıcı bulunamadı veya pasif");
      return me;
    };
    return {
      ...real,
      requireUser,
      requireRole: async (...roles: Role[]) => {
        const me = await requireUser();
        if (!roles.includes(me.role)) throw new real.AuthError("Yetkisiz erişim", 403);
        return me;
      },
      startImpersonation,
    };
  });
}

const json = (method: string, body?: unknown, url = "http://x/api") =>
  new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });

// --- Yalnız-ADMIN uç noktaları: her biri geçerli bir gövdeyle çağrılır ki 403 zod'dan değil yetkiden gelsin.
type Case = { name: string; call: () => Promise<Response> };
function adminOnlyCases(targetId: string, otherId: string): Case[] {
  const routes = {
    users: () => import("@/app/api/admin/users/route"),
    userId: () => import("@/app/api/admin/users/[id]/route"),
    imp: () => import("@/app/api/admin/users/[id]/impersonate/route"),
    deptId: () => import("@/app/api/admin/departments/[id]/route"),
    depts: () => import("@/app/api/admin/departments/route"),
    groups: () => import("@/app/api/admin/groups/route"),
    groupId: () => import("@/app/api/admin/groups/[id]/route"),
    members: () => import("@/app/api/admin/groups/[id]/members/route"),
    member: () => import("@/app/api/admin/groups/[id]/members/[userId]/route"),
    tpls: () => import("@/app/api/admin/permission-templates/route"),
    tplId: () => import("@/app/api/admin/permission-templates/[id]/route"),
    settings: () => import("@/app/api/admin/settings/route"),
    testEmail: () => import("@/app/api/admin/settings/test-email/route"),
    audit: () => import("@/app/api/admin/audit/route"),
    backups: () => import("@/app/api/admin/backups/route"),
    cleanup: () => import("@/app/api/admin/cleanup/route"),
    update: () => import("@/app/api/admin/update/route"),
  };
  return [
    { name: "GET users", call: async () => (await routes.users()).GET(json("GET")) },
    {
      name: "POST users",
      call: async () =>
        (await routes.users()).POST(json("POST", { name: "Yeni Kisi", email: `${testTag()}@example.test`, password: "12345678", role: "MEMBER" })),
    },
    {
      name: "PATCH users/[id]",
      call: async () => (await routes.userId()).PATCH(json("PATCH", { name: "Degisti Adi" }), params({ id: targetId })),
    },
    { name: "POST users/[id]/impersonate", call: async () => (await routes.imp()).POST(json("POST"), params({ id: targetId })) },
    { name: "POST departments", call: async () => (await routes.depts()).POST(json("POST", { name: testTag() })) },
    { name: "PATCH departments/[id]", call: async () => (await routes.deptId()).PATCH(json("PATCH", { name: testTag() }), params({ id: "x" })) },
    { name: "GET groups", call: async () => (await routes.groups()).GET() },
    { name: "POST groups", call: async () => (await routes.groups()).POST(json("POST", { name: testTag() })) },
    { name: "DELETE groups/[id]", call: async () => (await routes.groupId()).DELETE(json("DELETE"), params({ id: "x" })) },
    {
      name: "POST groups/[id]/members",
      call: async () => (await routes.members()).POST(json("POST", { userEmail: "a@example.test" }), params({ id: "x" })),
    },
    {
      name: "DELETE groups/[id]/members/[userId]",
      call: async () => (await routes.member()).DELETE(json("DELETE"), params({ id: "x", userId: otherId })),
    },
    {
      name: "POST permission-templates",
      call: async () => (await routes.tpls()).POST(json("POST", { name: testTag(), permission: "VIEW", userEmails: [], groupIds: [] })),
    },
    { name: "DELETE permission-templates/[id]", call: async () => (await routes.tplId()).DELETE(json("DELETE"), params({ id: "x" })) },
    { name: "GET settings", call: async () => (await routes.settings()).GET() },
    { name: "PATCH settings", call: async () => (await routes.settings()).PATCH(json("PATCH", { orgName: "Ele Gecirildi" })) },
    {
      name: "POST settings/test-email",
      call: async () => (await routes.testEmail()).POST(json("POST", { to: "a@example.test" })),
    },
    { name: "GET backups", call: async () => (await routes.backups()).GET() },
    { name: "POST cleanup", call: async () => (await routes.cleanup()).POST(json("POST")) },
    { name: "GET update", call: async () => (await routes.update()).GET(json("GET", undefined, "http://x/api/admin/update")) },
    { name: "POST update", call: async () => (await routes.update()).POST(json("POST")) },
    // audit ayrıca MANAGER'a açık olduğu için burada değil (aşağıda ayrı test edilir).
  ];
}

describe("MEMBER: admin API'lerinin hiçbirine erişemez", () => {
  it("yalnız-ADMIN uç noktaların tümü 403 döner ve audit da 403", async () => {
    const member = await user("MEMBER");
    const victim = await user("MEMBER");
    as(member);
    for (const c of adminOnlyCases(victim.id, victim.id)) {
      const res = await c.call();
      expect(res.status, c.name).toBe(403);
    }
    const { GET } = await import("@/app/api/admin/audit/route");
    expect((await GET(json("GET", undefined, "http://x/api/admin/audit"))).status).toBe(403);
  });

  it("403'ler yan etki bırakmaz (kullanıcı/departman/grup oluşmaz, ayar değişmez, hedef değişmez)", async () => {
    const member = await user("MEMBER");
    const victim = await user("MEMBER");
    const before = await prisma.systemSettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
    as(member);
    for (const c of adminOnlyCases(victim.id, victim.id)) await c.call();
    const after = await prisma.systemSettings.findUniqueOrThrow({ where: { id: 1 } });
    expect(after.orgName).toBe(before.orgName);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: victim.id } })).name).toBe(victim.name);
    expect(await prisma.user.count({ where: { name: "Yeni Kisi" } })).toBe(0);
    expect(startImpersonation).not.toHaveBeenCalled();
  });

  it("departman ve izin şablonu LİSTELERİ giriş yapmış herkese açıktır (bilinçli, salt okunur)", async () => {
    const member = await user("MEMBER");
    as(member);
    const depts = await import("@/app/api/admin/departments/route");
    const tpls = await import("@/app/api/admin/permission-templates/route");
    expect((await depts.GET()).status).toBe(200);
    expect((await tpls.GET()).status).toBe(200);
  });
});

describe("MANAGER: yetki yükseltemez, başkasını yönetemez", () => {
  it("yalnız-ADMIN uç noktaların tümü 403 döner", async () => {
    const dept = await department();
    const manager = await user("MANAGER", dept.id);
    const victim = await user("MEMBER", dept.id);
    as(manager);
    for (const c of adminOnlyCases(victim.id, victim.id)) {
      const res = await c.call();
      expect(res.status, c.name).toBe(403);
    }
  });

  it("kendi departmanındaki üyeyi ADMIN'e yükseltemez / şifresini sıfırlayamaz / pasifleştiremez", async () => {
    const dept = await department();
    const manager = await user("MANAGER", dept.id);
    const sameDept = await user("MEMBER", dept.id);
    as(manager);
    const { PATCH } = await import("@/app/api/admin/users/[id]/route");
    for (const body of [{ role: "ADMIN" }, { password: "yeni-sifre-123" }, { active: false }, { departmentId: null }]) {
      const res = await PATCH(json("PATCH", body), params({ id: sameDept.id }));
      expect(res.status, JSON.stringify(body)).toBe(403);
    }
    const after = await prisma.user.findUniqueOrThrow({ where: { id: sameDept.id } });
    expect(after.role).toBe("MEMBER");
    expect(after.active).toBe(true);
    expect(after.passwordHash).toBe(sameDept.passwordHash);
    expect(after.departmentId).toBe(dept.id);
  });

  it("başka departmandaki kullanıcıyı değiştiremez", async () => {
    const a = await department();
    const b = await department();
    const manager = await user("MANAGER", a.id);
    const other = await user("MEMBER", b.id);
    as(manager);
    const { PATCH } = await import("@/app/api/admin/users/[id]/route");
    const res = await PATCH(json("PATCH", { name: "Ele Gecirildi", role: "MANAGER" }), params({ id: other.id }));
    expect(res.status).toBe(403);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: other.id } });
    expect(after.name).toBe(other.name);
    expect(after.role).toBe("MEMBER");
  });

  it("kendi rolünü yükseltemez (MANAGER -> ADMIN)", async () => {
    const dept = await department();
    const manager = await user("MANAGER", dept.id);
    as(manager);
    const { PATCH } = await import("@/app/api/admin/users/[id]/route");
    const res = await PATCH(json("PATCH", { role: "ADMIN" }), params({ id: manager.id }));
    expect(res.status).toBe(403);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: manager.id } })).role).toBe("MANAGER");
  });

  it("ADMIN rolünde kullanıcı oluşturamaz", async () => {
    const manager = await user("MANAGER");
    as(manager);
    const { POST } = await import("@/app/api/admin/users/route");
    const email = `${testTag()}@example.test`;
    const res = await POST(json("POST", { name: "Sahte Admin", email, password: "12345678", role: "ADMIN" }));
    expect(res.status).toBe(403);
    expect(await prisma.user.count({ where: { email } })).toBe(0);
  });

  it("hiçbir kullanıcıyı (ADMIN dahil) taklit edemez", async () => {
    const manager = await user("MANAGER");
    const admin = await user("ADMIN");
    const member = await user("MEMBER");
    as(manager);
    const { POST } = await import("@/app/api/admin/users/[id]/impersonate/route");
    for (const t of [admin, member]) {
      expect((await POST(json("POST"), params({ id: t.id }))).status).toBe(403);
    }
    expect(startImpersonation).not.toHaveBeenCalled();
  });

  it("audit: yalnız kendi departmanındaki kullanıcıların kayıtlarını görür (userId filtresiyle başka departmana sızamaz)", async () => {
    const a = await department();
    const b = await department();
    const manager = await user("MANAGER", a.id);
    const inA = await user("MEMBER", a.id);
    const inB = await user("MEMBER", b.id);
    await prisma.auditLog.createMany({
      data: [
        { userId: inA.id, action: "LOGIN", detail: "A-kaydi" },
        { userId: inB.id, action: "LOGIN", detail: "B-kaydi" },
      ],
    });
    as(manager);
    const { GET } = await import("@/app/api/admin/audit/route");

    const all = await (await GET(json("GET", undefined, "http://x/api/admin/audit?take=300"))).json();
    const details = all.map((l: { detail: string | null }) => l.detail);
    expect(details).toContain("A-kaydi");
    expect(details).not.toContain("B-kaydi");

    const filtered = await GET(json("GET", undefined, `http://x/api/admin/audit?userId=${inB.id}`));
    expect(filtered.status).toBe(200);
    expect(await filtered.json()).toEqual([]);

    const csv = await GET(json("GET", undefined, "http://x/api/admin/audit?format=csv"));
    expect(csv.status).toBe(200);
    const text = await csv.text();
    expect(text).toContain("A-kaydi");
    expect(text).not.toContain("B-kaydi");
  });

  it("audit: departmanı olmayan MANAGER yalnız kendi kayıtlarını görür", async () => {
    const dept = await department();
    const manager = await user("MANAGER", null);
    const other = await user("MEMBER", dept.id);
    await prisma.auditLog.createMany({
      data: [
        { userId: manager.id, action: "LOGIN", detail: "kendi-kaydi" },
        { userId: other.id, action: "LOGIN", detail: "baskasinin-kaydi" },
      ],
    });
    as(manager);
    const { GET } = await import("@/app/api/admin/audit/route");
    const logs = await (await GET(json("GET", undefined, "http://x/api/admin/audit?take=300"))).json();
    const details = logs.map((l: { detail: string | null }) => l.detail);
    expect(details).toContain("kendi-kaydi");
    expect(details).not.toContain("baskasinin-kaydi");
  });
});

describe("ADMIN: kullanıcı yönetimi", () => {
  it("liste ve oluşturma yanıtlarında passwordHash / twoFactorSecret ASLA yoktur", async () => {
    const admin = await user("ADMIN");
    const target = await user("MEMBER");
    await prisma.user.update({
      where: { id: target.id },
      data: { twoFactorSecret: "GIZLI-2FA-ANAHTARI", twoFactorEnabled: true },
    });
    as(admin);
    const { GET, POST } = await import("@/app/api/admin/users/route");

    const listRes = await GET(json("GET", undefined, "http://x/api/admin/users"));
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).toContain(target.id); // kullanıcı listede var
    expect(listText).not.toContain("GIZLI-2FA-ANAHTARI");
    expect(listText).not.toContain("not-used-in-tests");
    expect(listText).not.toContain("passwordHash");
    expect(listText).not.toContain("twoFactorSecret");

    const email = `${testTag()}@Example.Test`;
    const createRes = await POST(json("POST", { name: "Yeni Kisi", email, password: "gecici-sifre-1", role: "MEMBER" }));
    expect(createRes.status).toBe(200);
    const created = await createRes.json();
    userIds.push(created.id);
    expect(created.passwordHash).toBeUndefined();
    expect(created.twoFactorSecret).toBeUndefined();
    expect(created.email).toBe(email.toLowerCase());
    expect(created.mustChangePassword).toBe(true);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.passwordHash).not.toBe("gecici-sifre-1"); // düz metin saklanmaz
  });

  it("sayfalama: limit + X-Total-Count; geçersiz gövde 400", async () => {
    const admin = await user("ADMIN");
    await user("MEMBER");
    as(admin);
    const { GET, POST } = await import("@/app/api/admin/users/route");
    const res = await GET(json("GET", undefined, "http://x/api/admin/users?limit=1"));
    expect((await res.json()).length).toBe(1);
    expect(Number(res.headers.get("X-Total-Count"))).toBeGreaterThanOrEqual(2);
    expect((await POST(json("POST", { name: "x", email: "gecersiz", password: "1" }))).status).toBe(400);
  });

  it("başka bir kullanıcının rolünü değiştirebilir; yanıtta gizli alan yoktur", async () => {
    const admin = await user("ADMIN");
    const target = await user("MEMBER");
    await prisma.user.update({ where: { id: target.id }, data: { twoFactorSecret: "GIZLI-2FA-ANAHTARI" } });
    as(admin);
    const { PATCH } = await import("@/app/api/admin/users/[id]/route");
    const res = await PATCH(json("PATCH", { role: "MANAGER" }), params({ id: target.id }));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("GIZLI-2FA-ANAHTARI");
    expect(text).not.toContain("passwordHash");
    expect(JSON.parse(text).role).toBe("MANAGER");
    expect((await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).role).toBe("MANAGER");
  });

  it("şifre sıfırlama: hash değişir, hedefin açık oturumları iptal edilir, admin'inki kalır, düz şifre saklanmaz", async () => {
    const admin = await user("ADMIN");
    const target = await user("MEMBER");
    const targetSession = await prisma.session.create({ data: { userId: target.id } });
    const adminSession = await prisma.session.create({ data: { userId: admin.id } });
    as(admin);
    const { PATCH } = await import("@/app/api/admin/users/[id]/route");
    const res = await PATCH(json("PATCH", { password: "yepyeni-sifre-1", mustChangePassword: true }), params({ id: target.id }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.passwordHash).toBeUndefined();
    expect(body.password).toBeUndefined();
    const row = await prisma.user.findUniqueOrThrow({ where: { id: target.id } });
    expect(row.passwordHash).not.toBe(target.passwordHash);
    expect(row.passwordHash).not.toBe("yepyeni-sifre-1");
    expect(row.mustChangePassword).toBe(true);
    expect((await prisma.session.findUniqueOrThrow({ where: { id: targetSession.id } })).revokedAt).not.toBeNull();
    expect((await prisma.session.findUniqueOrThrow({ where: { id: adminSession.id } })).revokedAt).toBeNull();
    const audit = await prisma.auditLog.findFirst({ where: { userId: admin.id, targetId: target.id, action: "PASSWORD_CHANGE" } });
    expect(audit).not.toBeNull();
    expect(audit?.detail ?? "").not.toContain("yepyeni-sifre-1");
  });

  it("kendini düşüremez / pasifleştiremez (400) ve hesabı değişmez", async () => {
    const admin = await user("ADMIN");
    as(admin);
    const { PATCH } = await import("@/app/api/admin/users/[id]/route");
    for (const body of [{ role: "MEMBER" }, { role: "MANAGER" }, { active: false }]) {
      const res = await PATCH(json("PATCH", body), params({ id: admin.id }));
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const after = await prisma.user.findUniqueOrThrow({ where: { id: admin.id } });
    expect(after.role).toBe("ADMIN");
    expect(after.active).toBe(true);
  });

  it("başka bir kullanıcıyı pasifleştirince USER_DEACTIVATE denetim kaydı düşer", async () => {
    const admin = await user("ADMIN");
    const target = await user("MEMBER");
    as(admin);
    const { PATCH } = await import("@/app/api/admin/users/[id]/route");
    expect((await PATCH(json("PATCH", { active: false }), params({ id: target.id }))).status).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).active).toBe(false);
    expect(await prisma.auditLog.count({ where: { userId: admin.id, targetId: target.id, action: "USER_DEACTIVATE" } })).toBe(1);
  });

  it("pasif admin'in oturumu admin API'sine erişemez", async () => {
    const admin = await user("ADMIN");
    await prisma.user.update({ where: { id: admin.id }, data: { active: false } });
    as(admin);
    const { GET } = await import("@/app/api/admin/users/route");
    expect((await GET(json("GET"))).status).toBe(401);
  });
});

describe("ADMIN: taklit (impersonate)", () => {
  async function call(adminU: { id: string }, targetId: string) {
    as(adminU);
    const { POST } = await import("@/app/api/admin/users/[id]/impersonate/route");
    return POST(json("POST"), params({ id: targetId }));
  }

  it("başka bir ADMIN hesabını taklit edemez (403)", async () => {
    const admin = await user("ADMIN");
    const otherAdmin = await user("ADMIN");
    expect((await call(admin, otherAdmin.id)).status).toBe(403);
    expect(startImpersonation).not.toHaveBeenCalled();
  });

  it("kendini, pasif kullanıcıyı, olmayan kullanıcıyı ve ilk girişini yapmamış hesabı taklit edemez", async () => {
    const admin = await user("ADMIN");
    const inactive = await user("MEMBER");
    await prisma.user.update({ where: { id: inactive.id }, data: { active: false } });
    const fresh = await user("MEMBER");
    await prisma.user.update({ where: { id: fresh.id }, data: { mustChangePassword: true } });
    expect((await call(admin, admin.id)).status).toBe(400);
    expect((await call(admin, inactive.id)).status).toBe(404);
    expect((await call(admin, "yok-boyle-bir-id")).status).toBe(404);
    expect((await call(admin, fresh.id)).status).toBe(400);
    expect(startImpersonation).not.toHaveBeenCalled();
  });

  it("MEMBER/MANAGER hedefi taklit edebilir: startImpersonation çağrılır ve IMPERSONATE_START kaydı düşer", async () => {
    const admin = await user("ADMIN");
    const manager = await user("MANAGER");
    const res = await call(admin, manager.id);
    expect(res.status).toBe(200);
    expect(startImpersonation).toHaveBeenCalledTimes(1);
    const args = startImpersonation.mock.calls[0] as unknown as [{ id: string }, { id: string }];
    expect(args[0].id).toBe(admin.id);
    expect(args[1].id).toBe(manager.id);
    expect(await prisma.auditLog.count({ where: { userId: admin.id, targetId: manager.id, action: "IMPERSONATE_START" } })).toBe(1);
  });
});

describe("ADMIN: departman / grup / izin şablonu / ayarlar", () => {
  it("departman oluşturur ve günceller", async () => {
    const admin = await user("ADMIN");
    as(admin);
    const route = await import("@/app/api/admin/departments/route");
    const byId = await import("@/app/api/admin/departments/[id]/route");
    const name = testTag();
    const created = await (await route.POST(json("POST", { name }))).json();
    departmentIds.push(created.id);
    expect(created.name).toBe(name);
    const res = await byId.PATCH(json("PATCH", { quotaBytes: 1048576 }), params({ id: created.id }));
    expect(res.status).toBe(200);
    expect((await res.json()).quotaBytes).toBe("1048576");
    const list = await (await route.GET()).json();
    expect(list.some((d: { id: string }) => d.id === created.id)).toBe(true);
  });

  it("grup oluşturur, üye ekler/çıkarır, siler; izin şablonu oluşturur/siler", async () => {
    const admin = await user("ADMIN");
    const member = await user("MEMBER");
    as(admin);
    const groups = await import("@/app/api/admin/groups/route");
    const groupById = await import("@/app/api/admin/groups/[id]/route");
    const members = await import("@/app/api/admin/groups/[id]/members/route");
    const memberById = await import("@/app/api/admin/groups/[id]/members/[userId]/route");
    const tpls = await import("@/app/api/admin/permission-templates/route");
    const tplById = await import("@/app/api/admin/permission-templates/[id]/route");

    const group = await (await groups.POST(json("POST", { name: testTag() }))).json();
    groupIds.push(group.id);
    expect((await members.POST(json("POST", { userEmail: member.email.toUpperCase() }), params({ id: group.id }))).status).toBe(200);
    const listed = await (await groups.GET()).json();
    const g = listed.find((x: { id: string }) => x.id === group.id);
    expect(g.members.map((m: { id: string }) => m.id)).toEqual([member.id]);
    // grup listesi üyelerin yalnız id/ad/e-postasını döner
    expect(JSON.stringify(g)).not.toContain("passwordHash");

    const tpl = await (await tpls.POST(json("POST", { name: testTag(), permission: "EDIT", userEmails: [member.email], groupIds: [group.id] }))).json();
    templateIds.push(tpl.id);
    expect(tpl.members).toHaveLength(2);
    expect(JSON.stringify(tpl)).not.toContain("passwordHash");

    expect((await memberById.DELETE(json("DELETE"), params({ id: group.id, userId: member.id }))).status).toBe(200);
    expect(await prisma.groupMember.count({ where: { groupId: group.id } })).toBe(0);
    expect((await tplById.DELETE(json("DELETE"), params({ id: tpl.id }))).status).toBe(200);
    expect((await groupById.DELETE(json("DELETE"), params({ id: group.id }))).status).toBe(200);
  });

  it("ayarlar: smtpPass ve claudeApiKeyEnc yanıtta asla dönmez; güncelleme çalışır", async () => {
    const admin = await user("ADMIN");
    const before = await prisma.systemSettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
    try {
      await prisma.systemSettings.update({ where: { id: 1 }, data: { claudeApiKeyEnc: "sifreli-anahtar-degeri" } });
      as(admin);
      const { GET, PATCH } = await import("@/app/api/admin/settings/route");
      const patchRes = await PATCH(json("PATCH", { orgName: "Test Kurumu", smtpPass: "smtp-gizli-sifre" }));
      expect(patchRes.status).toBe(200);
      const patchText = await patchRes.text();
      expect(JSON.parse(patchText).orgName).toBe("Test Kurumu");
      expect(JSON.parse(patchText).smtpPasswordSet).toBe(true);
      const getText = await (await GET()).text();
      for (const text of [patchText, getText]) {
        expect(text).not.toContain("smtp-gizli-sifre");
        expect(text).not.toContain("sifreli-anahtar-degeri");
        expect(text).not.toContain("claudeApiKeyEnc");
        expect(text).not.toContain('"smtpPass"');
      }
    } finally {
      await prisma.systemSettings.update({
        where: { id: 1 },
        data: { orgName: before.orgName, smtpPass: before.smtpPass, claudeApiKeyEnc: before.claudeApiKeyEnc },
      });
    }
  });

  it("backups (BACKUP_DIR yokken) yapılandırılmamış döner; cleanup CRON_SECRET yokken 'Bearer undefined' ile yetki aşamaz", async () => {
    const member = await user("MEMBER");
    as(member);
    const cleanup = await import("@/app/api/admin/cleanup/route");
    const spoof = new Request("http://x/api/admin/cleanup", { method: "POST", headers: { authorization: "Bearer undefined" } });
    expect((await cleanup.POST(spoof)).status).toBe(403);
    const empty = new Request("http://x/api/admin/cleanup", { method: "POST", headers: { authorization: "Bearer " } });
    expect((await cleanup.POST(empty)).status).toBe(403);

    const admin = await user("ADMIN");
    as(admin);
    const backups = await import("@/app/api/admin/backups/route");
    const res = await backups.GET();
    expect(res.status).toBe(200);
    expect((await res.json()).configured).toBe(false);
  });
});
