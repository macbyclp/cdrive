import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import { rmSync } from "fs";
import { prisma } from "@/lib/prisma";
import { createFileFromBuffer, saveNewFileVersion } from "@/lib/file-versions";
import { createTestUser, createTestFolder, cleanupTestData, testTag } from "../helpers/db";

// AYRI depolama dizini: diğer entegrasyon testleri depolama klasörünün dosya sayısını ölçüyor;
// paralel çalışırken aynı klasöre yazmak onları bozardı (bkz. security-hardening.test.ts).
const STORAGE_DIR = vi.hoisted(() => {
  const dir = "./.test-storage-files-api";
  process.env.STORAGE_ROOT = dir;
  return dir;
});

afterAll(() => {
  rmSync(STORAGE_DIR, { recursive: true, force: true });
});

// /api/files/[id]/** uçlarının yetki ve bütünlük testleri: yabancı, VIEW, EDIT, yazar/admin ayrımı,
// başka dosyanın sürüm/yorum id'siyle IDOR denemesi, kopya/silme/geri yükleme kota muhasebesi.

let userIds: string[] = [];
let tagIds: string[] = [];

afterEach(async () => {
  vi.doUnmock("@/lib/auth");
  vi.resetModules();
  if (tagIds.length) await prisma.tag.deleteMany({ where: { id: { in: tagIds } } });
  tagIds = [];
  await cleanupTestData({ userIds });
  userIds = [];
});

async function user(role: "MEMBER" | "ADMIN" = "MEMBER", quota?: bigint) {
  const u = await createTestUser({ role });
  userIds.push(u.id);
  if (quota !== undefined) await prisma.user.update({ where: { id: u.id }, data: { quotaBytes: quota } });
  return prisma.user.findUniqueOrThrow({ where: { id: u.id } });
}

function asUser(u: { id: string }) {
  vi.resetModules();
  vi.doMock("@/lib/auth", () => ({
    requireUser: async () => prisma.user.findUniqueOrThrow({ where: { id: u.id } }),
    AuthError: class extends Error {},
  }));
}

const routes = {
  file: () => import("@/app/api/files/[id]/route"),
  copy: () => import("@/app/api/files/[id]/copy/route"),
  versions: () => import("@/app/api/files/[id]/versions/route"),
  version: () => import("@/app/api/files/[id]/versions/[versionId]/route"),
  restore: () => import("@/app/api/files/[id]/versions/[versionId]/restore/route"),
  diff: () => import("@/app/api/files/[id]/versions/[versionId]/diff/route"),
  comments: () => import("@/app/api/files/[id]/comments/route"),
  comment: () => import("@/app/api/files/[id]/comments/[commentId]/route"),
  tags: () => import("@/app/api/files/[id]/tags/route"),
  tag: () => import("@/app/api/files/[id]/tags/[tagId]/route"),
};

const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });
const json = (method: string, url: string, body?: unknown) =>
  new Request(`http://x${url}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });

/** İki sürümlü dosya: v1 = "alpha\n" (6 bayt), v2 = "alpha\nbeta\n" (11 bayt); güncel = v2. */
async function twoVersionFile(ownerId: string, folderId: string | null = null) {
  const created = await createFileFromBuffer({
    name: `${testTag()}.txt`,
    mimeType: "text/plain",
    folderId,
    ownerId,
    buffer: Buffer.from("alpha\n"),
  });
  await saveNewFileVersion(created, Buffer.from("alpha\nbeta\n"), ownerId);
  const versions = await prisma.fileVersion.findMany({ where: { fileId: created.id }, orderBy: { versionNo: "asc" } });
  const file = await prisma.file.findUniqueOrThrow({ where: { id: created.id } });
  return { file, v1: versions[0], v2: versions[1] };
}

const share = (fileId: string, userId: string, permission: "VIEW" | "EDIT") =>
  prisma.filePermission.create({ data: { fileId, userId, permission } });
const used = async (id: string) => (await prisma.user.findUniqueOrThrow({ where: { id } })).usedBytes;

describe("GET/PATCH/DELETE /api/files/[id]", () => {
  it("GET: yabancı 403; VIEW içeriği indirir; çöpteki dosya 404", async () => {
    const owner = await user();
    const stranger = await user();
    const viewer = await user();
    const { file } = await twoVersionFile(owner.id);
    await share(file.id, viewer.id, "VIEW");

    asUser(stranger);
    expect((await (await routes.file()).GET(json("GET", `/api/files/${file.id}`), ctx({ id: file.id }))).status).toBe(403);

    asUser(viewer);
    const ok = await (await routes.file()).GET(json("GET", `/api/files/${file.id}`), ctx({ id: file.id }));
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("alpha\nbeta\n");

    await prisma.file.update({ where: { id: file.id }, data: { deletedAt: new Date() } });
    asUser(owner);
    expect((await (await routes.file()).GET(json("GET", `/api/files/${file.id}`), ctx({ id: file.id }))).status).toBe(404);
  });

  it("PATCH: yabancı ve VIEW yeniden adlandıramaz/taşıyamaz; EDIT yapabilir", async () => {
    const owner = await user();
    const stranger = await user();
    const viewer = await user();
    const editor = await user();
    const { file } = await twoVersionFile(owner.id);
    await share(file.id, viewer.id, "VIEW");
    await share(file.id, editor.id, "EDIT");
    const patch = async (u: { id: string }, body: unknown) => {
      asUser(u);
      return (await routes.file()).PATCH(json("PATCH", `/api/files/${file.id}`, body), ctx({ id: file.id }));
    };

    expect((await patch(stranger, { name: "hack.txt" })).status).toBe(403);
    expect((await patch(viewer, { name: "hack.txt" })).status).toBe(403);
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).name).toBe(file.name);

    const res = await patch(editor, { name: "yeni-ad.txt" });
    expect(res.status).toBe(200);
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).name).toBe("yeni-ad.txt");
  });

  it("PATCH: çöpteki dosya yeniden adlandırılamaz/taşınamaz (404)", async () => {
    const owner = await user();
    const { file } = await twoVersionFile(owner.id);
    await prisma.file.update({ where: { id: file.id }, data: { deletedAt: new Date() } });
    asUser(owner);
    const res = await (await routes.file()).PATCH(json("PATCH", `/api/files/${file.id}`, { name: "yeni.txt" }), ctx({ id: file.id }));
    expect(res.status).toBe(404);
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).name).toBe(file.name);
  });

  it("PATCH: EDIT yetkisi olmayan hedef klasöre taşıma 403 (dosya yerinde kalır); yetkili klasöre taşıma çalışır", async () => {
    const owner = await user();
    const editor = await user();
    const { file } = await twoVersionFile(owner.id);
    await share(file.id, editor.id, "EDIT");
    const foreign = await createTestFolder({ ownerId: owner.id });
    const viewOnly = await createTestFolder({ ownerId: owner.id });
    await prisma.folderPermission.create({ data: { folderId: viewOnly.id, userId: editor.id, permission: "VIEW" } });
    // Sahibin klasörü, editörün EDIT yetkisiyle (kendi klasörüne taşıma ayrı bir kuralla kısıtlı: move-authz).
    const mine = await createTestFolder({ ownerId: owner.id });
    await prisma.folderPermission.create({ data: { folderId: mine.id, userId: editor.id, permission: "EDIT" } });

    asUser(editor);
    const { PATCH } = await routes.file();
    for (const dest of [foreign.id, viewOnly.id]) {
      const res = await PATCH(json("PATCH", `/api/files/${file.id}`, { folderId: dest }), ctx({ id: file.id }));
      expect(res.status).toBe(403);
    }
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).folderId).toBeNull();

    const ok = await PATCH(json("PATCH", `/api/files/${file.id}`, { folderId: mine.id }), ctx({ id: file.id }));
    expect(ok.status).toBe(200);
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).folderId).toBe(mine.id);
  });

  it("DELETE: yabancı/VIEW silemez; EDIT siler, SAHİBİN kotası tüm sürümler kadar düşer ve ikinci silme tekrar düşmez", async () => {
    const owner = await user();
    const viewer = await user();
    const editor = await user();
    const { file } = await twoVersionFile(owner.id);
    await share(file.id, viewer.id, "VIEW");
    await share(file.id, editor.id, "EDIT");
    expect(await used(owner.id)).toBe(17n); // 6 + 11

    asUser(viewer);
    expect((await (await routes.file()).DELETE(json("DELETE", "/x"), ctx({ id: file.id }))).status).toBe(403);
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).deletedAt).toBeNull();

    asUser(editor);
    const { DELETE } = await routes.file();
    expect((await DELETE(json("DELETE", "/x"), ctx({ id: file.id }))).status).toBe(200);
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).deletedAt).not.toBeNull();
    expect(await used(owner.id)).toBe(0n);
    expect(await used(editor.id)).toBe(0n);

    // ikinci silme kotayı tekrar düşürmez (0'da sıkışması maskelemesin diye ikinci dosya ekleyelim)
    const other = await createFileFromBuffer({ name: "b.txt", mimeType: "text/plain", folderId: null, ownerId: owner.id, buffer: Buffer.from("12345") });
    expect(other.ownerId).toBe(owner.id);
    expect((await DELETE(json("DELETE", "/x"), ctx({ id: file.id }))).status).toBe(200);
    expect(await used(owner.id)).toBe(5n);
  });
});

describe("/api/files/[id]/copy", () => {
  const copy = async (u: { id: string }, fileId: string, body?: unknown) => {
    asUser(u);
    return (await routes.copy()).POST(json("POST", `/api/files/${fileId}/copy`, body ?? {}), ctx({ id: fileId }));
  };

  it("yabancı 403; çöpteki dosya 404", async () => {
    const owner = await user();
    const stranger = await user();
    const { file } = await twoVersionFile(owner.id);
    expect((await copy(stranger, file.id)).status).toBe(403);
    expect(await prisma.file.count({ where: { ownerId: stranger.id } })).toBe(0);

    await prisma.file.update({ where: { id: file.id }, data: { deletedAt: new Date() } });
    expect((await copy(owner, file.id)).status).toBe(404);
  });

  it("VIEW yetkili kopyalayabilir: kopya KOPYALAYANIN olur, yalnız güncel sürüm, kota kopyalayana yazılır", async () => {
    const owner = await user();
    const viewer = await user();
    const { file } = await twoVersionFile(owner.id);
    await share(file.id, viewer.id, "VIEW");
    const ownerUsedBefore = await used(owner.id);

    const res = await copy(viewer, file.id);
    expect(res.status).toBe(200);
    const created = await res.json();
    expect(created.ownerId).toBe(viewer.id);
    expect(created.folderId).toBeNull();
    const versions = await prisma.fileVersion.findMany({ where: { fileId: created.id } });
    expect(versions).toHaveLength(1);
    expect(versions[0].size).toBe(11n); // yalnız güncel sürüm (v2)
    const src = await prisma.file.findUniqueOrThrow({ where: { id: file.id }, include: { currentVersion: true } });
    expect(versions[0].storageKey).not.toBe(src.currentVersion!.storageKey); // bağımsız depolama kopyası
    expect(await used(viewer.id)).toBe(11n);
    expect(await used(owner.id)).toBe(ownerUsedBefore); // sahibin kotası değişmez
  });

  it("kopyalayanın kotası yetmezse 413 ve hiçbir kayıt/kota değişikliği olmaz", async () => {
    const owner = await user();
    const small = await user("MEMBER", 5n);
    const { file } = await twoVersionFile(owner.id);
    await share(file.id, small.id, "VIEW");
    const res = await copy(small, file.id);
    expect(res.status).toBe(413);
    expect(await prisma.file.count({ where: { ownerId: small.id } })).toBe(0);
    expect(await used(small.id)).toBe(0n);
  });

  it("açıkça verilen, EDIT yetkisi olmayan klasöre kopya 403; VIEW klasörü de reddedilir", async () => {
    const owner = await user();
    const viewer = await user();
    const { file } = await twoVersionFile(owner.id);
    await share(file.id, viewer.id, "VIEW");
    const foreign = await createTestFolder({ ownerId: owner.id });
    const viewOnly = await createTestFolder({ ownerId: owner.id });
    await prisma.folderPermission.create({ data: { folderId: viewOnly.id, userId: viewer.id, permission: "VIEW" } });

    expect((await copy(viewer, file.id, { folderId: foreign.id })).status).toBe(403);
    expect((await copy(viewer, file.id, { folderId: viewOnly.id })).status).toBe(403);
    expect(await prisma.file.count({ where: { ownerId: viewer.id } })).toBe(0);
    expect(await used(viewer.id)).toBe(0n);
  });

  it("folderId verilmezse ve kaynak klasörde yazma izni yoksa kopya kullanıcının köküne düşer (sahibin klasörüne yazılmaz)", async () => {
    const owner = await user();
    const viewer = await user();
    const folder = await createTestFolder({ ownerId: owner.id });
    const { file } = await twoVersionFile(owner.id, folder.id);
    await prisma.folderPermission.create({ data: { folderId: folder.id, userId: viewer.id, permission: "VIEW" } });
    const res = await copy(viewer, file.id);
    expect(res.status).toBe(200);
    const created = await res.json();
    expect(created.folderId).toBeNull();
    expect(await prisma.file.count({ where: { folderId: folder.id } })).toBe(1); // yalnız asıl dosya
  });
});

describe("/api/files/[id]/versions (liste, diff, geri yükleme, silme)", () => {
  it("liste: yabancı 403; VIEW görür ve güncel sürüm işaretlenir", async () => {
    const owner = await user();
    const stranger = await user();
    const viewer = await user();
    const { file, v1, v2 } = await twoVersionFile(owner.id);
    await share(file.id, viewer.id, "VIEW");

    asUser(stranger);
    expect((await (await routes.versions()).GET(json("GET", "/x"), ctx({ id: file.id }))).status).toBe(403);

    asUser(viewer);
    const res = await (await routes.versions()).GET(json("GET", "/x"), ctx({ id: file.id }));
    expect(res.status).toBe(200);
    const list = await res.json();
    expect(list.map((v: { id: string }) => v.id)).toEqual([v2.id, v1.id]);
    expect(list.map((v: { isCurrent: boolean }) => v.isCurrent)).toEqual([true, false]);
  });

  it("restore: VIEW/yabancı yapamaz; EDIT yapabilir, yeni sürüm oluşmaz ve kota DEĞİŞMEZ (tasarım: eski sürümler zaten sayılıyor)", async () => {
    const owner = await user();
    const stranger = await user();
    const viewer = await user();
    const editor = await user();
    const { file, v1, v2 } = await twoVersionFile(owner.id);
    await share(file.id, viewer.id, "VIEW");
    await share(file.id, editor.id, "EDIT");
    const restore = async (u: { id: string }, versionId: string) => {
      asUser(u);
      return (await routes.restore()).POST(json("POST", "/x"), ctx({ id: file.id, versionId }));
    };

    expect((await restore(stranger, v1.id)).status).toBe(403);
    expect((await restore(viewer, v1.id)).status).toBe(403);
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).currentVersionId).toBe(v2.id);

    const usedBefore = await used(owner.id);
    const res = await restore(editor, v1.id);
    expect(res.status).toBe(200);
    const after = await prisma.file.findUniqueOrThrow({ where: { id: file.id } });
    expect(after.currentVersionId).toBe(v1.id);
    expect(after.size).toBe(6n);
    expect(await prisma.fileVersion.count({ where: { fileId: file.id } })).toBe(2);
    expect(await used(owner.id)).toBe(usedBefore);
    expect(usedBefore).toBe(17n);
  });

  it("restore: arama metni (searchText) geri yüklenen sürümden yeniden üretilir", async () => {
    const owner = await user();
    const created = await createFileFromBuffer({
      name: `${testTag()}.txt`,
      mimeType: "text/plain",
      folderId: null,
      ownerId: owner.id,
      buffer: Buffer.from("alfa"),
    });
    await saveNewFileVersion(created, Buffer.from("beta"), owner.id);
    const versions = await prisma.fileVersion.findMany({ where: { fileId: created.id }, orderBy: { versionNo: "asc" } });
    expect((await prisma.file.findUniqueOrThrow({ where: { id: created.id } })).searchText).toContain("beta");

    asUser(owner);
    const res = await (await routes.restore()).POST(json("POST", "/x"), ctx({ id: created.id, versionId: versions[0].id }));
    expect(res.status).toBe(200);
    const after = await prisma.file.findUniqueOrThrow({ where: { id: created.id } });
    expect(after.searchText).toContain("alfa");
    expect(after.searchText).not.toContain("beta");
  });

  it("çöpteki dosyada restore ve diff 404 döner (durum değişmez)", async () => {
    const owner = await user();
    const { file, v1, v2 } = await twoVersionFile(owner.id);
    await prisma.file.update({ where: { id: file.id }, data: { deletedAt: new Date() } });
    asUser(owner);
    const restoreRes = await (await routes.restore()).POST(json("POST", "/x"), ctx({ id: file.id, versionId: v1.id }));
    expect(restoreRes.status).toBe(404);
    expect((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).currentVersionId).toBe(v2.id);
    const diffRes = await (await routes.diff()).GET(json("GET", `/x?against=${v1.id}`), ctx({ id: file.id, versionId: v2.id }));
    expect(diffRes.status).toBe(404);
  });

  it("IDOR: başka dosyanın sürüm id'si bu dosyanın URL'siyle geri yüklenemez/silinemez/diff'lenemez", async () => {
    const owner = await user();
    const attacker = await user();
    const mine = await twoVersionFile(attacker.id); // saldırgan KENDİ dosyasında EDIT sahibi
    const victim = await twoVersionFile(owner.id);
    asUser(attacker);

    const r = await (await routes.restore()).POST(json("POST", "/x"), ctx({ id: mine.file.id, versionId: victim.v1.id }));
    expect(r.status).toBe(404);
    expect((await prisma.file.findUniqueOrThrow({ where: { id: mine.file.id } })).currentVersionId).toBe(mine.v2.id);
    expect((await prisma.file.findUniqueOrThrow({ where: { id: victim.file.id } })).currentVersionId).toBe(victim.v2.id);

    const d = await (await routes.version()).DELETE(json("DELETE", "/x"), ctx({ id: mine.file.id, versionId: victim.v1.id }));
    expect(d.status).toBe(404);
    expect(await prisma.fileVersion.findUnique({ where: { id: victim.v1.id } })).not.toBeNull();

    // diff: hem path versionId'si hem `against` başka dosyaya ait olamaz
    const { GET } = await routes.diff();
    const a = await GET(json("GET", `/x?against=${victim.v1.id}`), ctx({ id: mine.file.id, versionId: mine.v2.id }));
    expect(a.status).toBe(404);
    const b = await GET(json("GET", `/x?against=${mine.v1.id}`), ctx({ id: mine.file.id, versionId: victim.v2.id }));
    expect(b.status).toBe(404);
  });

  it("IDOR: yetkisiz kullanıcı kendi dosyasının id'siyle değil, kurbanın dosyasıyla denerse 403 (içerik sızmaz)", async () => {
    const owner = await user();
    const stranger = await user();
    const { file, v1, v2 } = await twoVersionFile(owner.id);
    asUser(stranger);
    const d = await (await routes.diff()).GET(json("GET", `/x?against=${v1.id}`), ctx({ id: file.id, versionId: v2.id }));
    expect(d.status).toBe(403);
    expect(await d.text()).not.toContain("beta");
    const r = await (await routes.restore()).POST(json("POST", "/x"), ctx({ id: file.id, versionId: v1.id }));
    expect(r.status).toBe(403);
  });

  it("diff: VIEW okuyabilir (satır farkı), `against` zorunlu (400)", async () => {
    const owner = await user();
    const viewer = await user();
    const { file, v1, v2 } = await twoVersionFile(owner.id);
    await share(file.id, viewer.id, "VIEW");
    asUser(viewer);
    const { GET } = await routes.diff();
    const ok = await GET(json("GET", `/x?against=${v1.id}`), ctx({ id: file.id, versionId: v2.id }));
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.binary).toBe(false);
    expect(body.versionNoFrom).toBe(1);
    expect(body.versionNoTo).toBe(2);
    expect(body.parts.some((p: { added: boolean; value: string }) => p.added && p.value.includes("beta"))).toBe(true);
    expect((await GET(json("GET", "/x"), ctx({ id: file.id, versionId: v2.id }))).status).toBe(400);
  });

  it("sürüm silme: VIEW silemez; EDIT eski sürümü siler ve sahibin kotası düşer; güncel sürüm 400", async () => {
    const owner = await user();
    const viewer = await user();
    const editor = await user();
    const { file, v1, v2 } = await twoVersionFile(owner.id);
    await share(file.id, viewer.id, "VIEW");
    await share(file.id, editor.id, "EDIT");

    asUser(viewer);
    expect((await (await routes.version()).DELETE(json("DELETE", "/x"), ctx({ id: file.id, versionId: v1.id }))).status).toBe(403);

    asUser(editor);
    const { DELETE } = await routes.version();
    expect((await DELETE(json("DELETE", "/x"), ctx({ id: file.id, versionId: v2.id }))).status).toBe(400);
    expect((await DELETE(json("DELETE", "/x"), ctx({ id: file.id, versionId: v1.id }))).status).toBe(200);
    expect(await prisma.fileVersion.count({ where: { fileId: file.id } })).toBe(1);
    expect(await used(owner.id)).toBe(11n);
  });
});

describe("/api/files/[id]/comments", () => {
  it("yabancı okuyamaz/yazamaz; VIEW okur ve yorum yazar", async () => {
    const owner = await user();
    const stranger = await user();
    const viewer = await user();
    const { file } = await twoVersionFile(owner.id);
    await share(file.id, viewer.id, "VIEW");

    asUser(stranger);
    const sc = await routes.comments();
    expect((await sc.GET(json("GET", "/x"), ctx({ id: file.id }))).status).toBe(403);
    expect((await sc.POST(json("POST", "/x", { content: "selam" }), ctx({ id: file.id }))).status).toBe(403);
    expect(await prisma.fileComment.count({ where: { fileId: file.id } })).toBe(0);

    asUser(viewer);
    const vc = await routes.comments();
    const created = await vc.POST(json("POST", "/x", { content: "  merhaba  " }), ctx({ id: file.id }));
    expect(created.status).toBe(200);
    expect((await created.json()).userId).toBe(viewer.id);
    const list = await (await vc.GET(json("GET", "/x"), ctx({ id: file.id }))).json();
    expect(list).toHaveLength(1);
    expect(list[0].content).toBe("merhaba");
    // boş yorum reddedilir
    expect((await vc.POST(json("POST", "/x", { content: "   " }), ctx({ id: file.id }))).status).toBe(400);
  });

  it("silme: yalnız yazan kişi veya admin; diğer (yetkili) kullanıcı 403; başka dosyanın yorum id'si 404", async () => {
    const owner = await user();
    const author = await user();
    const bystander = await user();
    const admin = await user("ADMIN");
    const { file } = await twoVersionFile(owner.id);
    const other = await twoVersionFile(owner.id);
    await share(file.id, author.id, "VIEW");
    await share(file.id, bystander.id, "EDIT"); // EDIT bile başkasının yorumunu silemez
    const mk = (userId: string, fileId = file.id) =>
      prisma.fileComment.create({ data: { fileId, userId, content: "x" } });
    const del = async (u: { id: string }, fileId: string, commentId: string) => {
      asUser(u);
      return (await routes.comment()).DELETE(json("DELETE", "/x"), ctx({ id: fileId, commentId }));
    };

    const c1 = await mk(author.id);
    expect((await del(bystander, file.id, c1.id)).status).toBe(403);
    expect((await del(owner, file.id, c1.id)).status).toBe(403); // dosya sahibi de yazar değil
    expect(await prisma.fileComment.findUnique({ where: { id: c1.id } })).not.toBeNull();

    // IDOR: yorum başka dosyaya ait; bu dosyanın URL'siyle (yazar bile olsa) silinemez
    expect((await del(author, other.file.id, c1.id)).status).toBe(404);
    expect(await prisma.fileComment.findUnique({ where: { id: c1.id } })).not.toBeNull();

    expect((await del(author, file.id, c1.id)).status).toBe(200);
    expect(await prisma.fileComment.findUnique({ where: { id: c1.id } })).toBeNull();

    const c2 = await mk(author.id);
    expect((await del(admin, file.id, c2.id)).status).toBe(200);
    expect(await prisma.fileComment.findUnique({ where: { id: c2.id } })).toBeNull();
  });
});

describe("/api/files/[id]/tags", () => {
  const newTag = async () => {
    const t = await prisma.tag.create({ data: { name: testTag() } });
    tagIds.push(t.id);
    return t;
  };

  it("ekleme/çıkarma: yabancı ve VIEW 403; EDIT yapabilir", async () => {
    const owner = await user();
    const stranger = await user();
    const viewer = await user();
    const editor = await user();
    const { file } = await twoVersionFile(owner.id);
    await share(file.id, viewer.id, "VIEW");
    await share(file.id, editor.id, "EDIT");
    const tag = await newTag();
    const add = async (u: { id: string }) => {
      asUser(u);
      return (await routes.tags()).POST(json("POST", "/x", { tagId: tag.id }), ctx({ id: file.id }));
    };
    const remove = async (u: { id: string }) => {
      asUser(u);
      return (await routes.tag()).DELETE(json("DELETE", "/x"), ctx({ id: file.id, tagId: tag.id }));
    };

    expect((await add(stranger)).status).toBe(403);
    expect((await add(viewer)).status).toBe(403);
    expect(await prisma.fileTag.count({ where: { fileId: file.id } })).toBe(0);

    expect((await add(editor)).status).toBe(200);
    expect((await add(editor)).status).toBe(200); // idempotent
    expect(await prisma.fileTag.count({ where: { fileId: file.id } })).toBe(1);

    expect((await remove(viewer)).status).toBe(403);
    expect((await remove(stranger)).status).toBe(403);
    expect(await prisma.fileTag.count({ where: { fileId: file.id } })).toBe(1);
    expect((await remove(editor)).status).toBe(200);
    expect(await prisma.fileTag.count({ where: { fileId: file.id } })).toBe(0);
  });

  it("olmayan etiket id'si 500 değil 404 döner", async () => {
    const owner = await user();
    const { file } = await twoVersionFile(owner.id);
    asUser(owner);
    const res = await (await routes.tags()).POST(json("POST", "/x", { tagId: "yok-boyle-etiket" }), ctx({ id: file.id }));
    expect(res.status).toBe(404);
  });
});
