import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import { rmSync } from "fs";
import { prisma } from "@/lib/prisma";
import AdmZip from "adm-zip";
import { createFileFromBuffer } from "@/lib/file-versions";
import { createTestUser, createTestFolder, createTestFile, cleanupTestData, testTag } from "../helpers/db";

// Ayrı depolama dizini (bkz. security-hardening.test.ts): paralel dosyalar aynı klasörü paylaşmasın.
const STORAGE_DIR = vi.hoisted(() => {
  const dir = "./.test-storage-folders-api";
  process.env.STORAGE_ROOT = dir;
  return dir;
});

afterAll(() => {
  rmSync(STORAGE_DIR, { recursive: true, force: true });
});

// /api/folders* rotalarının yetki sınırları: yabancı / VIEW / EDIT / sahip / MANAGER (aynı ve farklı departman) / ADMIN.
// Rotalar doğrudan import edilir; oturum, @/lib/auth mock'u ile belirlenir.

let userIds: string[] = [];
let departmentIds: string[] = [];

afterEach(async () => {
  vi.doUnmock("@/lib/auth");
  vi.resetModules();
  // Tag'ler kullanıcıya bağlı olmadığı için etiketlenmiş testlerde ayrıca silinir (FolderTag cascade ile gider).
  await prisma.tag.deleteMany({ where: { name: { startsWith: "ftest-" } } });
  await cleanupTestData({ userIds, departmentIds });
  userIds = [];
  departmentIds = [];
});

async function user(opts: Parameters<typeof createTestUser>[0] = {}) {
  const u = await createTestUser(opts);
  userIds.push(u.id);
  return u;
}

async function dept() {
  const d = await prisma.department.create({ data: { name: `dept-${testTag()}` } });
  departmentIds.push(d.id);
  return d;
}

function asUser(u: { id: string }) {
  vi.resetModules();
  vi.doMock("@/lib/auth", () => ({
    requireUser: async () => prisma.user.findUniqueOrThrow({ where: { id: u.id } }),
    AuthError: class extends Error {},
  }));
}

const grant = (folderId: string, userId: string, permission: "VIEW" | "EDIT") =>
  prisma.folderPermission.create({ data: { folderId, userId, permission } });

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const json = (method: string, body: unknown) =>
  new Request("http://x/api/folders", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

async function post(u: { id: string }, body: unknown) {
  asUser(u);
  const { POST } = await import("@/app/api/folders/route");
  return POST(json("POST", body));
}

async function list(u: { id: string }, query = "") {
  asUser(u);
  const { GET } = await import("@/app/api/folders/route");
  return GET(new Request(`http://x/api/folders${query}`));
}

async function patch(u: { id: string }, id: string, body: unknown) {
  asUser(u);
  const { PATCH } = await import("@/app/api/folders/[id]/route");
  return PATCH(json("PATCH", body), ctx(id));
}

async function del(u: { id: string }, id: string) {
  asUser(u);
  const { DELETE } = await import("@/app/api/folders/[id]/route");
  return DELETE(new Request("http://x/api/folders/" + id, { method: "DELETE" }), ctx(id));
}

async function download(u: { id: string }, id: string) {
  asUser(u);
  const { GET } = await import("@/app/api/folders/[id]/download/route");
  return GET(new Request("http://x/api/folders/" + id + "/download"), ctx(id));
}

const trash = (id: string) => prisma.folder.update({ where: { id }, data: { deletedAt: new Date() } });
const nameOf = async (id: string) => (await prisma.folder.findUniqueOrThrow({ where: { id } })).name;
const parentOf = async (id: string) => (await prisma.folder.findUniqueOrThrow({ where: { id } })).parentId;

describe("POST /api/folders — oluşturma yetkisi", () => {
  it("kök seviyesinde herkes kendi klasörünü açabilir ve sahibi olur", async () => {
    const a = await user();
    const res = await post(a, { name: "kök" });
    expect(res.status).toBe(200);
    const created = await res.json();
    expect(created.ownerId).toBe(a.id);
    expect(created.parentId).toBeNull();
  });

  it("yabancı, başkasının klasörünün içine klasör açamaz (403, kayıt oluşmaz)", async () => {
    const owner = await user();
    const stranger = await user();
    const parent = await createTestFolder({ ownerId: owner.id });
    const res = await post(stranger, { name: "sızma", parentId: parent.id });
    expect(res.status).toBe(403);
    expect(await prisma.folder.count({ where: { parentId: parent.id } })).toBe(0);
  });

  it("VIEW yetkisi klasör oluşturmaya yetmez (403)", async () => {
    const owner = await user();
    const viewer = await user();
    const parent = await createTestFolder({ ownerId: owner.id });
    await grant(parent.id, viewer.id, "VIEW");
    expect((await post(viewer, { name: "x", parentId: parent.id })).status).toBe(403);
    expect(await prisma.folder.count({ where: { parentId: parent.id } })).toBe(0);
  });

  it("EDIT yetkisi olan oluşturabilir; yeni klasörün sahibi çağıran kullanıcıdır", async () => {
    const owner = await user();
    const editor = await user();
    const parent = await createTestFolder({ ownerId: owner.id });
    await grant(parent.id, editor.id, "EDIT");
    const res = await post(editor, { name: "alt", parentId: parent.id });
    expect(res.status).toBe(200);
    const created = await res.json();
    expect(created.parentId).toBe(parent.id);
    expect(created.ownerId).toBe(editor.id);
  });

  it("EDIT yetkisi alt klasörlere de miras kalır (derin ata izni)", async () => {
    const owner = await user();
    const editor = await user();
    const top = await createTestFolder({ ownerId: owner.id });
    const mid = await createTestFolder({ ownerId: owner.id, parentId: top.id });
    const leaf = await createTestFolder({ ownerId: owner.id, parentId: mid.id });
    await grant(top.id, editor.id, "EDIT");
    expect((await post(editor, { name: "derin", parentId: leaf.id })).status).toBe(200);
  });

  it("alt klasördeki EDIT izni üst klasöre EDIT kazandırmaz (yukarı yönde miras yok)", async () => {
    const owner = await user();
    const user2 = await user();
    const top = await createTestFolder({ ownerId: owner.id });
    const child = await createTestFolder({ ownerId: owner.id, parentId: top.id });
    await grant(child.id, user2.id, "EDIT");
    expect((await post(user2, { name: "x", parentId: top.id })).status).toBe(403);
  });

  it("MANAGER: aynı departmandaki klasörde oluşturabilir, farklı departmandakinde oluşturamaz", async () => {
    const dA = await dept();
    const dB = await dept();
    const owner = await user();
    const mgr = await user({ role: "MANAGER", departmentId: dA.id });
    const inA = await createTestFolder({ ownerId: owner.id, departmentId: dA.id });
    const inB = await createTestFolder({ ownerId: owner.id, departmentId: dB.id });

    const ok = await post(mgr, { name: "dept-içi", parentId: inA.id });
    expect(ok.status).toBe(200);
    expect((await ok.json()).departmentId).toBe(dA.id); // departman üstten miras alınır
    expect((await post(mgr, { name: "dış", parentId: inB.id })).status).toBe(403);
  });

  it("MEMBER aynı departmanda olsa bile departman klasörüne erişemez (yalnız MANAGER'a açık)", async () => {
    const dA = await dept();
    const owner = await user();
    const member = await user({ role: "MEMBER", departmentId: dA.id });
    const inA = await createTestFolder({ ownerId: owner.id, departmentId: dA.id });
    expect((await post(member, { name: "x", parentId: inA.id })).status).toBe(403);
  });

  it("ADMIN her klasörde oluşturabilir", async () => {
    const owner = await user();
    const admin = await user({ role: "ADMIN" });
    const parent = await createTestFolder({ ownerId: owner.id });
    expect((await post(admin, { name: "admin", parentId: parent.id })).status).toBe(200);
  });

  it("geçersiz ad reddedilir: boş ve 191 karakterden uzun (400; VARCHAR(191) sınırı)", async () => {
    const a = await user();
    expect((await post(a, { name: "" })).status).toBe(400);
    expect((await post(a, { name: "x".repeat(256) })).status).toBe(400);
    expect((await post(a, { name: "x".repeat(192) })).status).toBe(400);
    expect((await post(a, { name: "x".repeat(191) })).status).toBe(200);
    expect((await post(a, {})).status).toBe(400);
  });

  it("yalnız boşluk, / ve \\ içeren, '.', '..' ve kontrol karakterli adlar reddedilir (400, kayıt oluşmaz)", async () => {
    const a = await user();
    for (const name of ["   ", "\t\n", "a/b", "a\\b", ".", "..", " .. ", "a\u0000b", "a\u001fb", "a\nb"]) {
      expect((await post(a, { name })).status, JSON.stringify(name)).toBe(400);
    }
    expect(await prisma.folder.count({ where: { ownerId: a.id } })).toBe(0);
  });

  it("ad kırpılarak saklanır", async () => {
    const a = await user();
    const res = await post(a, { name: "  rapor  " });
    expect(res.status).toBe(200);
    expect((await res.json()).name).toBe("rapor");
    expect(await prisma.folder.count({ where: { ownerId: a.id, name: "rapor" } })).toBe(1);
  });

  it("çöp kutusundaki klasörün içine klasör açılamaz (404, kayıt oluşmaz) — regresyon", async () => {
    const owner = await user();
    const parent = await createTestFolder({ ownerId: owner.id });
    await trash(parent.id);
    const res = await post(owner, { name: "yetim", parentId: parent.id });
    expect(res.status).toBe(404);
    expect(await prisma.folder.count({ where: { parentId: parent.id } })).toBe(0);
  });

  it("ADMIN için var olmayan üst klasör 500 değil 404 döner — regresyon", async () => {
    const admin = await user({ role: "ADMIN" });
    expect((await post(admin, { name: "x", parentId: "yok-boyle-bir-id" })).status).toBe(404);
  });
});

describe("GET /api/folders — listeleme", () => {
  it("kök listede yabancı klasör görünmez; sahip, paylaşım alan ve ADMIN görür", async () => {
    const owner = await user();
    const stranger = await user();
    const viewer = await user();
    const admin = await user({ role: "ADMIN" });
    const f = await createTestFolder({ ownerId: owner.id });
    await grant(f.id, viewer.id, "VIEW");

    const ids = async (u: { id: string }) =>
      ((await (await list(u)).json()).folders as { id: string }[]).map((x) => x.id);

    expect(await ids(owner)).toContain(f.id);
    expect(await ids(viewer)).toContain(f.id);
    expect(await ids(admin)).toContain(f.id);
    expect(await ids(stranger)).not.toContain(f.id);
  });

  it("kök listede MANAGER yalnız kendi departmanının klasörlerini görür", async () => {
    const dA = await dept();
    const dB = await dept();
    const owner = await user();
    const mgr = await user({ role: "MANAGER", departmentId: dA.id });
    const inA = await createTestFolder({ ownerId: owner.id, departmentId: dA.id });
    const inB = await createTestFolder({ ownerId: owner.id, departmentId: dB.id });
    const ids = ((await (await list(mgr)).json()).folders as { id: string }[]).map((x) => x.id);
    expect(ids).toContain(inA.id);
    expect(ids).not.toContain(inB.id);
  });

  it("kök listede çöpteki klasör görünmez", async () => {
    const owner = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    await trash(f.id);
    const ids = ((await (await list(owner)).json()).folders as { id: string }[]).map((x) => x.id);
    expect(ids).not.toContain(f.id);
  });

  it("?parentId= ile yabancı klasörün içeriği listelenemez (403)", async () => {
    const owner = await user();
    const stranger = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    await createTestFolder({ ownerId: owner.id, parentId: f.id });
    expect((await list(stranger, `?parentId=${f.id}`)).status).toBe(403);
  });

  it("?parentId= ile VIEW yetkili alt klasörleri ve dosyaları görür, çöptekiler hariç", async () => {
    const owner = await user();
    const viewer = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    const live = await createTestFolder({ ownerId: owner.id, parentId: f.id });
    const dead = await createTestFolder({ ownerId: owner.id, parentId: f.id });
    await trash(dead.id);
    const file = await createTestFile({ ownerId: owner.id, folderId: f.id });
    await grant(f.id, viewer.id, "VIEW");

    const res = await list(viewer, `?parentId=${f.id}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect((body.folders as { id: string }[]).map((x) => x.id)).toEqual([live.id]);
    expect((body.files as { id: string }[]).map((x) => x.id)).toEqual([file.id]);
    expect(body.breadcrumb).toEqual([{ id: f.id, name: f.name }]);
  });

  it("?parentId= çöpteki klasör için 404 döner (sahibi için bile) — regresyon", async () => {
    const owner = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    await trash(f.id);
    expect((await list(owner, `?parentId=${f.id}`)).status).toBe(404);
  });

  it("sayfalama: limit=1 yalnız bir klasör döner ve hasMoreFolders işaretlenir", async () => {
    const owner = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    await createTestFolder({ ownerId: owner.id, parentId: f.id, name: "a" });
    await createTestFolder({ ownerId: owner.id, parentId: f.id, name: "b" });
    const body = await (await list(owner, `?parentId=${f.id}&limit=1`)).json();
    expect(body.folders).toHaveLength(1);
    expect(body.page.hasMoreFolders).toBe(true);
  });
});

describe("PATCH /api/folders/[id] — yeniden adlandırma", () => {
  it("yabancı yeniden adlandıramaz (403, ad değişmez)", async () => {
    const owner = await user();
    const stranger = await user();
    const f = await createTestFolder({ ownerId: owner.id, name: "orijinal" });
    expect((await patch(stranger, f.id, { name: "ele-gecirildi" })).status).toBe(403);
    expect(await nameOf(f.id)).toBe("orijinal");
  });

  it("VIEW yetkili yeniden adlandıramaz (403)", async () => {
    const owner = await user();
    const viewer = await user();
    const f = await createTestFolder({ ownerId: owner.id, name: "orijinal" });
    await grant(f.id, viewer.id, "VIEW");
    expect((await patch(viewer, f.id, { name: "x" })).status).toBe(403);
    expect(await nameOf(f.id)).toBe("orijinal");
  });

  it("EDIT yetkili, sahip, aynı departmanın MANAGER'ı ve ADMIN yeniden adlandırabilir", async () => {
    const dA = await dept();
    const owner = await user();
    const editor = await user();
    const mgr = await user({ role: "MANAGER", departmentId: dA.id });
    const admin = await user({ role: "ADMIN" });
    const f = await createTestFolder({ ownerId: owner.id, departmentId: dA.id });
    await grant(f.id, editor.id, "EDIT");

    for (const [who, name] of [[editor, "editor"], [owner, "sahip"], [mgr, "yonetici"], [admin, "admin"]] as const) {
      const res = await patch(who, f.id, { name });
      expect(res.status).toBe(200);
      expect(await nameOf(f.id)).toBe(name);
    }
  });

  it("farklı departmanın MANAGER'ı yeniden adlandıramaz (403)", async () => {
    const dA = await dept();
    const dB = await dept();
    const owner = await user();
    const mgrB = await user({ role: "MANAGER", departmentId: dB.id });
    const f = await createTestFolder({ ownerId: owner.id, departmentId: dA.id, name: "a-dept" });
    expect((await patch(mgrB, f.id, { name: "x" })).status).toBe(403);
    expect(await nameOf(f.id)).toBe("a-dept");
  });

  it("geçersiz ad reddedilir: boş ve 191 karakterden uzun (400; VARCHAR(191) sınırı), ad değişmez", async () => {
    const owner = await user();
    const f = await createTestFolder({ ownerId: owner.id, name: "orijinal" });
    expect((await patch(owner, f.id, { name: "" })).status).toBe(400);
    expect((await patch(owner, f.id, { name: "y".repeat(192) })).status).toBe(400);
    expect(await nameOf(f.id)).toBe("orijinal");
    expect((await patch(owner, f.id, { name: "y".repeat(191) })).status).toBe(200);
    expect(await nameOf(f.id)).toBe("y".repeat(191));
    await patch(owner, f.id, { name: "orijinal" });
    expect((await patch(owner, f.id, { name: 123 })).status).toBe(400);
    expect(await nameOf(f.id)).toBe("orijinal");
  });

  it("geçersiz ad (yalnız boşluk, '/', '..', kontrol karakteri) reddedilir (400), ad değişmez; geçerli ad kırpılarak saklanır", async () => {
    const owner = await user();
    const f = await createTestFolder({ ownerId: owner.id, name: "orijinal" });
    for (const name of ["   ", "a/b", "a\\b", ".", "..", "a\u0000b", "a\tb"]) {
      expect((await patch(owner, f.id, { name })).status, JSON.stringify(name)).toBe(400);
      expect(await nameOf(f.id)).toBe("orijinal");
    }
    expect((await patch(owner, f.id, { name: "  yeni  " })).status).toBe(200);
    expect(await nameOf(f.id)).toBe("yeni");
  });

  it("aynı üst klasörde mevcut kardeşle aynı ada yeniden adlandırma şu an serbesttir (benzersizlik kuralı yok)", async () => {
    // Belgeleyici test: şemada (parentId, name) benzersizliği yok; davranış değişirse bu test bilerek güncellenmeli.
    const owner = await user();
    const parent = await createTestFolder({ ownerId: owner.id });
    await createTestFolder({ ownerId: owner.id, parentId: parent.id, name: "ayni" });
    const other = await createTestFolder({ ownerId: owner.id, parentId: parent.id, name: "farkli" });
    expect((await patch(owner, other.id, { name: "ayni" })).status).toBe(200);
    expect(await prisma.folder.count({ where: { parentId: parent.id, name: "ayni" } })).toBe(2);
  });

  it("çöpteki klasör yeniden adlandırılamaz (404) — regresyon", async () => {
    const owner = await user();
    const f = await createTestFolder({ ownerId: owner.id, name: "ölü" });
    await trash(f.id);
    expect((await patch(owner, f.id, { name: "diri" })).status).toBe(404);
    expect(await nameOf(f.id)).toBe("ölü");
  });

  it("ADMIN için var olmayan klasör 500 değil 404 döner — regresyon", async () => {
    const admin = await user({ role: "ADMIN" });
    expect((await patch(admin, "yok-boyle-bir-id", { name: "x" })).status).toBe(404);
  });

  it("yabancı için var olmayan klasör 403 döner (varlık bilgisi sızmaz)", async () => {
    const a = await user();
    expect((await patch(a, "yok-boyle-bir-id", { name: "x" })).status).toBe(403);
  });
});

describe("PATCH /api/folders/[id] — taşıma", () => {
  it("sahip, kendi klasörünü kendi başka klasörüne taşıyabilir", async () => {
    const owner = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    const dest = await createTestFolder({ ownerId: owner.id });
    expect((await patch(owner, f.id, { parentId: dest.id })).status).toBe(200);
    expect(await parentOf(f.id)).toBe(dest.id);
  });

  it("EDIT yetkisi olmayan hedef klasöre taşıma reddedilir (403): yabancı hedef", async () => {
    const a = await user();
    const b = await user();
    const mine = await createTestFolder({ ownerId: a.id });
    const theirs = await createTestFolder({ ownerId: b.id });
    expect((await patch(a, mine.id, { parentId: theirs.id })).status).toBe(403);
    expect(await parentOf(mine.id)).toBeNull();
  });

  it("hedefte yalnız VIEW varsa taşıma reddedilir (403)", async () => {
    const a = await user();
    const b = await user();
    const mine = await createTestFolder({ ownerId: a.id });
    const theirs = await createTestFolder({ ownerId: b.id });
    await grant(theirs.id, a.id, "VIEW");
    expect((await patch(a, mine.id, { parentId: theirs.id })).status).toBe(403);
    expect(await parentOf(mine.id)).toBeNull();
  });

  it("hedefte EDIT varsa taşıma başarılı olur", async () => {
    const a = await user();
    const b = await user();
    const mine = await createTestFolder({ ownerId: a.id });
    const theirs = await createTestFolder({ ownerId: b.id });
    await grant(theirs.id, a.id, "EDIT");
    expect((await patch(a, mine.id, { parentId: theirs.id })).status).toBe(200);
    expect(await parentOf(mine.id)).toBe(theirs.id);
  });

  it("kaynakta yalnız VIEW olan, klasörü kendi (yetkili olduğu) hedefine bile taşıyamaz (403)", async () => {
    const owner = await user();
    const viewer = await user();
    const shared = await createTestFolder({ ownerId: owner.id });
    const viewerOwn = await createTestFolder({ ownerId: viewer.id });
    await grant(shared.id, viewer.id, "VIEW");
    expect((await patch(viewer, shared.id, { parentId: viewerOwn.id })).status).toBe(403);
    expect(await parentOf(shared.id)).toBeNull();
  });

  it("yabancı, başkasının klasörünü kendi klasörüne taşıyamaz (403)", async () => {
    const owner = await user();
    const stranger = await user();
    const victim = await createTestFolder({ ownerId: owner.id });
    const strangerOwn = await createTestFolder({ ownerId: stranger.id });
    expect((await patch(stranger, victim.id, { parentId: strangerOwn.id })).status).toBe(403);
    expect(await parentOf(victim.id)).toBeNull();
  });

  it("MANAGER, farklı departmanın klasörüne taşıyamaz (403)", async () => {
    const dA = await dept();
    const dB = await dept();
    const owner = await user();
    const mgr = await user({ role: "MANAGER", departmentId: dA.id });
    const mine = await createTestFolder({ ownerId: mgr.id, departmentId: dA.id });
    const other = await createTestFolder({ ownerId: owner.id, departmentId: dB.id });
    expect((await patch(mgr, mine.id, { parentId: other.id })).status).toBe(403);
  });

  it("ADMIN, herhangi bir klasörü herhangi bir klasörün altına taşıyabilir", async () => {
    const a = await user();
    const b = await user();
    const admin = await user({ role: "ADMIN" });
    const f = await createTestFolder({ ownerId: a.id });
    const dest = await createTestFolder({ ownerId: b.id });
    expect((await patch(admin, f.id, { parentId: dest.id })).status).toBe(200);
    expect(await parentOf(f.id)).toBe(dest.id);
  });

  it("parentId: null ile köke taşıma (EDIT sahibi için) çalışır", async () => {
    const owner = await user();
    const parent = await createTestFolder({ ownerId: owner.id });
    const f = await createTestFolder({ ownerId: owner.id, parentId: parent.id });
    expect((await patch(owner, f.id, { parentId: null })).status).toBe(200);
    expect(await parentOf(f.id)).toBeNull();
  });

  it("klasör kendi içine taşınamaz (400)", async () => {
    const owner = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    expect((await patch(owner, f.id, { parentId: f.id })).status).toBe(400);
    expect(await parentOf(f.id)).toBeNull();
  });

  it("döngü: klasör kendi alt klasörüne (çocuk ve torun) taşınamaz (400)", async () => {
    const owner = await user();
    const a = await createTestFolder({ ownerId: owner.id });
    const b = await createTestFolder({ ownerId: owner.id, parentId: a.id });
    const c = await createTestFolder({ ownerId: owner.id, parentId: b.id });
    expect((await patch(owner, a.id, { parentId: b.id })).status).toBe(400);
    expect((await patch(owner, a.id, { parentId: c.id })).status).toBe(400);
    expect(await parentOf(a.id)).toBeNull();
    expect(await parentOf(b.id)).toBe(a.id);
  });

  it("döngü koruması ADMIN için de geçerlidir (400)", async () => {
    const owner = await user();
    const admin = await user({ role: "ADMIN" });
    const a = await createTestFolder({ ownerId: owner.id });
    const b = await createTestFolder({ ownerId: owner.id, parentId: a.id });
    expect((await patch(admin, a.id, { parentId: b.id })).status).toBe(400);
    expect(await parentOf(a.id)).toBeNull();
  });

  it("kardeş klasöre taşıma (döngü olmayan) serbesttir", async () => {
    const owner = await user();
    const root = await createTestFolder({ ownerId: owner.id });
    const a = await createTestFolder({ ownerId: owner.id, parentId: root.id });
    const b = await createTestFolder({ ownerId: owner.id, parentId: root.id });
    expect((await patch(owner, a.id, { parentId: b.id })).status).toBe(200);
    expect(await parentOf(a.id)).toBe(b.id);
  });

  it("çöpteki klasörün içine taşıma reddedilir (404) — regresyon", async () => {
    const owner = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    const dead = await createTestFolder({ ownerId: owner.id });
    await trash(dead.id);
    expect((await patch(owner, f.id, { parentId: dead.id })).status).toBe(404);
    expect(await parentOf(f.id)).toBeNull();
  });

  it("çöpteki klasör taşınamaz (404) — regresyon", async () => {
    const owner = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    const dest = await createTestFolder({ ownerId: owner.id });
    await trash(f.id);
    expect((await patch(owner, f.id, { parentId: dest.id })).status).toBe(404);
    expect(await parentOf(f.id)).toBeNull();
  });

  it("var olmayan hedefe taşıma 404 döner (ADMIN dahil)", async () => {
    const admin = await user({ role: "ADMIN" });
    const f = await createTestFolder({ ownerId: admin.id });
    expect((await patch(admin, f.id, { parentId: "yok-boyle-bir-id" })).status).toBe(404);
  });
});

describe("DELETE /api/folders/[id]", () => {
  it("yabancı ve VIEW yetkili silemez (403, klasör yerinde kalır)", async () => {
    const owner = await user();
    const stranger = await user();
    const viewer = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    await grant(f.id, viewer.id, "VIEW");
    expect((await del(stranger, f.id)).status).toBe(403);
    expect((await del(viewer, f.id)).status).toBe(403);
    expect((await prisma.folder.findUniqueOrThrow({ where: { id: f.id } })).deletedAt).toBeNull();
  });

  it("EDIT yetkili siler: klasör ve alt içerik çöpe taşınır (kalıcı silinmez)", async () => {
    const owner = await user();
    const editor = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    const child = await createTestFolder({ ownerId: owner.id, parentId: f.id });
    const file = await createTestFile({ ownerId: owner.id, folderId: child.id });
    await grant(f.id, editor.id, "EDIT");
    const res = await del(editor, f.id);
    expect(res.status).toBe(200);
    expect((await prisma.folder.findUniqueOrThrow({ where: { id: f.id } })).deletedAt).not.toBeNull();
    expect((await prisma.folder.findUniqueOrThrow({ where: { id: child.id } })).deletedAt).not.toBeNull();
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).deletedAt).not.toBeNull();
  });

  it("MANAGER: farklı departmanın klasörünü silemez, kendi departmanınkini silebilir; ADMIN siler", async () => {
    const dA = await dept();
    const dB = await dept();
    const owner = await user();
    const mgrB = await user({ role: "MANAGER", departmentId: dB.id });
    const mgrA = await user({ role: "MANAGER", departmentId: dA.id });
    const admin = await user({ role: "ADMIN" });
    const f = await createTestFolder({ ownerId: owner.id, departmentId: dA.id });
    const g = await createTestFolder({ ownerId: owner.id });
    expect((await del(mgrB, f.id)).status).toBe(403);
    expect((await del(mgrA, f.id)).status).toBe(200);
    expect((await del(admin, g.id)).status).toBe(200);
  });

  it("silinmiş klasörü tekrar silmek hata vermez (idempotent)", async () => {
    const owner = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    expect((await del(owner, f.id)).status).toBe(200);
    expect((await del(owner, f.id)).status).toBe(200);
    expect((await prisma.folder.findUniqueOrThrow({ where: { id: f.id } })).deletedAt).not.toBeNull();
  });
});

describe("GET /api/folders/[id]/download", () => {
  it("yabancı indiremez (403)", async () => {
    const owner = await user();
    const stranger = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    expect((await download(stranger, f.id)).status).toBe(403);
  });

  it("VIEW yetkili, sahip, aynı departman MANAGER'ı ve ADMIN indirebilir (zip)", async () => {
    const dA = await dept();
    const owner = await user();
    const viewer = await user();
    const mgr = await user({ role: "MANAGER", departmentId: dA.id });
    const admin = await user({ role: "ADMIN" });
    const f = await createTestFolder({ ownerId: owner.id, departmentId: dA.id });
    await grant(f.id, viewer.id, "VIEW");
    for (const who of [viewer, owner, mgr, admin]) {
      const res = await download(who, f.id);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/zip");
      await res.arrayBuffer(); // akışı tüket
    }
  });

  it("farklı departmanın MANAGER'ı indiremez (403)", async () => {
    const dA = await dept();
    const dB = await dept();
    const owner = await user();
    const mgrB = await user({ role: "MANAGER", departmentId: dB.id });
    const f = await createTestFolder({ ownerId: owner.id, departmentId: dA.id });
    expect((await download(mgrB, f.id)).status).toBe(403);
  });

  it("çöpteki klasör indirilemez (404, sahibi için bile)", async () => {
    const owner = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    await trash(f.id);
    expect((await download(owner, f.id)).status).toBe(404);
  });

  it("zip'e yalnız canlı içerik girer: çöpteki alt klasör ve dosya hariç", async () => {
    const owner = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    const dead = await createTestFolder({ ownerId: owner.id, parentId: f.id, name: "olu-klasor" });
    const mk = (name: string, folderId: string) =>
      createFileFromBuffer({ name, mimeType: "text/plain", folderId, ownerId: owner.id, buffer: Buffer.from(name) });
    await mk("diri.txt", f.id);
    const deadFile = await mk("olu-dosya.txt", f.id);
    await mk("icerdeki.txt", dead.id);
    await prisma.file.update({ where: { id: deadFile.id }, data: { deletedAt: new Date() } });
    await trash(dead.id);

    const res = await download(owner, f.id);
    expect(res.status).toBe(200);
    const names = new AdmZip(Buffer.from(await res.arrayBuffer())).getEntries().map((e) => e.entryName);
    expect(names).toEqual(["diri.txt"]);
  });
});

describe("/api/folders/[id]/tags", () => {
  async function tag() {
    return prisma.tag.create({ data: { name: `ftest-${testTag()}` } });
  }
  async function addTag(u: { id: string }, id: string, body: unknown) {
    asUser(u);
    const { POST } = await import("@/app/api/folders/[id]/tags/route");
    return POST(json("POST", body), ctx(id));
  }
  async function removeTag(u: { id: string }, id: string, tagId: string) {
    asUser(u);
    const { DELETE } = await import("@/app/api/folders/[id]/tags/[tagId]/route");
    return DELETE(new Request("http://x", { method: "DELETE" }), { params: Promise.resolve({ id, tagId }) });
  }
  const count = (folderId: string) => prisma.folderTag.count({ where: { folderId } });

  it("yabancı ve VIEW yetkili etiket ekleyemez (403)", async () => {
    const owner = await user();
    const stranger = await user();
    const viewer = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    await grant(f.id, viewer.id, "VIEW");
    const t = await tag();
    expect((await addTag(stranger, f.id, { tagId: t.id })).status).toBe(403);
    expect((await addTag(viewer, f.id, { tagId: t.id })).status).toBe(403);
    expect(await count(f.id)).toBe(0);
  });

  it("EDIT yetkili ekler (tekrar eklemek idempotent), siler", async () => {
    const owner = await user();
    const editor = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    await grant(f.id, editor.id, "EDIT");
    const t = await tag();
    expect((await addTag(editor, f.id, { tagId: t.id })).status).toBe(200);
    expect((await addTag(editor, f.id, { tagId: t.id })).status).toBe(200);
    expect(await count(f.id)).toBe(1);
    expect((await removeTag(editor, f.id, t.id)).status).toBe(200);
    expect(await count(f.id)).toBe(0);
  });

  it("yabancı ve VIEW yetkili etiketi kaldıramaz (403, etiket yerinde kalır)", async () => {
    const owner = await user();
    const stranger = await user();
    const viewer = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    await grant(f.id, viewer.id, "VIEW");
    const t = await tag();
    await prisma.folderTag.create({ data: { tagId: t.id, folderId: f.id } });
    expect((await removeTag(stranger, f.id, t.id)).status).toBe(403);
    expect((await removeTag(viewer, f.id, t.id)).status).toBe(403);
    expect(await count(f.id)).toBe(1);
  });

  it("MANAGER: aynı departman ekleyebilir, farklı departman ekleyemez; ADMIN ekleyebilir", async () => {
    const dA = await dept();
    const dB = await dept();
    const owner = await user();
    const mgrA = await user({ role: "MANAGER", departmentId: dA.id });
    const mgrB = await user({ role: "MANAGER", departmentId: dB.id });
    const admin = await user({ role: "ADMIN" });
    const f = await createTestFolder({ ownerId: owner.id, departmentId: dA.id });
    const t = await tag();
    expect((await addTag(mgrB, f.id, { tagId: t.id })).status).toBe(403);
    expect((await addTag(mgrA, f.id, { tagId: t.id })).status).toBe(200);
    expect((await addTag(admin, f.id, { tagId: t.id })).status).toBe(200);
    expect(await count(f.id)).toBe(1);
  });

  it("var olmayan etiket 500 değil 404 döner, bağ oluşmaz", async () => {
    const owner = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    expect((await addTag(owner, f.id, { tagId: "yok-boyle-bir-etiket" })).status).toBe(404);
    expect(await count(f.id)).toBe(0);
  });

  it("çöpteki klasöre etiket eklenemez/kaldırılamaz (404) — ADMIN dahil; var olmayan klasör de 404", async () => {
    const owner = await user();
    const admin = await user({ role: "ADMIN" });
    const f = await createTestFolder({ ownerId: owner.id });
    const t = await tag();
    await prisma.folderTag.create({ data: { tagId: t.id, folderId: f.id } });
    await prisma.folder.update({ where: { id: f.id }, data: { deletedAt: new Date() } });
    expect((await addTag(owner, f.id, { tagId: t.id })).status).toBe(404);
    expect((await removeTag(owner, f.id, t.id)).status).toBe(404);
    expect((await removeTag(admin, f.id, t.id)).status).toBe(404);
    expect(await count(f.id)).toBe(1);
    expect((await addTag(admin, "yok-boyle-bir-id", { tagId: t.id })).status).toBe(404);
  });

  it("tagId eksikse 400 döner", async () => {
    const owner = await user();
    const f = await createTestFolder({ ownerId: owner.id });
    expect((await addTag(owner, f.id, {})).status).toBe(400);
  });

  it("etiket silme yalnız o klasörün bağını kaldırır, başka klasördeki aynı etiket kalır", async () => {
    const owner = await user();
    const f1 = await createTestFolder({ ownerId: owner.id });
    const f2 = await createTestFolder({ ownerId: owner.id });
    const t = await tag();
    await prisma.folderTag.createMany({ data: [{ tagId: t.id, folderId: f1.id }, { tagId: t.id, folderId: f2.id }] });
    expect((await removeTag(owner, f1.id, t.id)).status).toBe(200);
    expect(await count(f1.id)).toBe(0);
    expect(await count(f2.id)).toBe(1);
  });
});
