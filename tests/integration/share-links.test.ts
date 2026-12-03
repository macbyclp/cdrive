import { describe, it, expect, afterEach, afterAll, beforeEach, vi } from "vitest";
import { rmSync } from "fs";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { createFileFromBuffer } from "@/lib/file-versions";
import { createTestUser, cleanupTestData } from "../helpers/db";

// Herkese açık paylaşım bağlantıları (/api/share/**): oluşturma yetkisi, iptal, süre/limit/şifre kapıları,
// hız sınırları ve Range devamı. Bu uç noktalar uygulamanın OTURUM GEREKTİRMEYEN tek yüzeyidir.
// Ayrı depolama dizini: diğer testlerin depolama sayımlarını bozmamak için.
const STORAGE_DIR = vi.hoisted(() => {
  const dir = "./.test-storage-share";
  process.env.STORAGE_ROOT = dir;
  return dir;
});

afterAll(() => {
  rmSync(STORAGE_DIR, { recursive: true, force: true });
});

const CONTENT = "0123456789abcdef";
const PASSWORD = "dogru-parola";
// Düşük maliyetli bcrypt: testlerde hızlı; verifyPassword (bcrypt.compare) maliyeti hash'ten okur.
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4);

let userIds: string[] = [];
let ipCounter = 0;

beforeEach(() => {
  process.env.SESSION_SECRET = "test-secret-test-secret-test-secret-123";
  delete process.env.SHARE_ALLOW_QUERY_PASSWORD;
});

afterEach(async () => {
  vi.doUnmock("@/lib/auth");
  vi.resetModules();
  await prisma.shareLink.deleteMany({ where: { createdById: { in: userIds } } });
  await cleanupTestData({ userIds });
  userIds = [];
});

async function user(role: "ADMIN" | "MEMBER" = "MEMBER") {
  const u = await createTestUser({ role });
  userIds.push(u.id);
  return prisma.user.findUniqueOrThrow({ where: { id: u.id } });
}

const file = (owner: { id: string }, name = "paylasim.txt") =>
  createFileFromBuffer({ name, mimeType: "text/plain", folderId: null, ownerId: owner.id, buffer: Buffer.from(CONTENT) });

/** requireUser'ı verilen kullanıcıya bağlar; hashPassword/verifyPassword/AuthError gerçek kalır. */
function asUser(u: { id: string }) {
  vi.resetModules();
  vi.doMock("@/lib/auth", async () => {
    const actual = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
    return { ...actual, requireUser: async () => prisma.user.findUniqueOrThrow({ where: { id: u.id } }) };
  });
}

/** Her çağrıda yeni bir IP: hız sınırı kovaları testler arasında karışmasın. */
const freshIp = () => `10.${Math.floor(ipCounter / 250) % 250}.${(ipCounter += 1) % 250}.1`;

let tokenSeq = 0;
async function link(
  owner: { id: string },
  f: { id: string },
  opts: {
    expiresAt?: Date | null;
    maxDownloads?: number | null;
    downloadCount?: number;
    revoked?: boolean;
    password?: boolean;
  } = {}
) {
  return prisma.shareLink.create({
    data: {
      token: `tok-${owner.id.slice(-8)}-${(tokenSeq += 1)}-${Math.random().toString(36).slice(2, 10)}`,
      fileId: f.id,
      createdById: owner.id,
      expiresAt: opts.expiresAt ?? null,
      maxDownloads: opts.maxDownloads ?? null,
      downloadCount: opts.downloadCount ?? 0,
      revoked: opts.revoked ?? false,
      passwordHash: opts.password ? PASSWORD_HASH : null,
    },
  });
}

const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });

function jsonReq(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/** Genel indirme isteği (GET). */
function dl(token: string, headers: Record<string, string> = {}, query = "") {
  return new Request(`http://x/api/share/${token}${query}`, { headers: { "x-forwarded-for": freshIp(), ...headers } });
}

async function download(token: string, headers: Record<string, string> = {}, query = "") {
  const { GET } = await import("@/app/api/share/[token]/route");
  return GET(dl(token, headers, query), params({ token }));
}

/** Set-Cookie başlığından "ad=değer" çifti (sonraki isteğin Cookie başlığı için). */
function proofCookie(res: Response) {
  const setCookie = res.headers.get("set-cookie");
  expect(setCookie).toBeTruthy();
  return setCookie!.split(";")[0];
}

const counter = async (id: string) => (await prisma.shareLink.findUniqueOrThrow({ where: { id } })).downloadCount;

describe("paylaşım bağlantısı oluşturma (POST /api/share)", () => {
  it("dosya sahibi oluşturabilir; yanıtta passwordHash sızmaz, DB'ye doğru kaydedilir, denetim kaydı düşer", async () => {
    const owner = await user();
    const f = await file(owner);
    asUser(owner);
    const { POST } = await import("@/app/api/share/route");
    const before = Date.now();
    const res = await POST(jsonReq("http://x/api/share", { fileId: f.id, expiresInHours: 2, maxDownloads: 5, password: "abcd1234" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.token).toEqual(expect.any(String));
    expect(body.passwordHash).toBeUndefined();
    expect(body.hasPassword).toBe(true);

    const row = await prisma.shareLink.findUniqueOrThrow({ where: { token: body.token } });
    expect(row.createdById).toBe(owner.id);
    expect(row.fileId).toBe(f.id);
    expect(row.maxDownloads).toBe(5);
    expect(row.passwordHash).toBeTruthy();
    expect(row.passwordHash).not.toBe("abcd1234"); // düz metin saklanmaz
    const expMs = row.expiresAt!.getTime();
    expect(expMs).toBeGreaterThanOrEqual(before + 2 * 3600_000 - 1000);
    expect(expMs).toBeLessThanOrEqual(Date.now() + 2 * 3600_000 + 1000);
    expect(await prisma.auditLog.count({ where: { action: "SHARE_CREATE", targetId: f.id, userId: owner.id } })).toBe(1);
  });

  it("süre/limit/şifre verilmezse sınırsız ve şifresiz bağlantı oluşur", async () => {
    const owner = await user();
    const f = await file(owner);
    asUser(owner);
    const { POST } = await import("@/app/api/share/route");
    const body = await (await POST(jsonReq("http://x/api/share", { fileId: f.id }))).json();
    expect(body.hasPassword).toBe(false);
    expect(body.expiresAt).toBeNull();
    expect(body.maxDownloads).toBeNull();
  });

  it("dosyaya hiç erişimi olmayan (yabancı) kullanıcı 403 alır ve bağlantı oluşmaz", async () => {
    const owner = await user();
    const stranger = await user();
    const f = await file(owner);
    asUser(stranger);
    const { POST } = await import("@/app/api/share/route");
    const res = await POST(jsonReq("http://x/api/share", { fileId: f.id }));
    expect(res.status).toBe(403);
    expect(await prisma.shareLink.count({ where: { fileId: f.id } })).toBe(0);
  });

  it("olmayan dosya için (admin olmayan) 403 döner", async () => {
    const stranger = await user();
    asUser(stranger);
    const { POST } = await import("@/app/api/share/route");
    const res = await POST(jsonReq("http://x/api/share", { fileId: "yok-boyle-bir-dosya" }));
    expect(res.status).toBe(403);
  });

  it("salt-okunur (VIEW) kullanıcı herkese açık bağlantı OLUŞTURAMAZ; EDIT yetkilisi oluşturabilir", async () => {
    const owner = await user();
    const viewer = await user();
    const editor = await user();
    const f = await file(owner);
    await prisma.filePermission.create({ data: { fileId: f.id, userId: viewer.id, permission: "VIEW" } });
    await prisma.filePermission.create({ data: { fileId: f.id, userId: editor.id, permission: "EDIT" } });
    asUser(viewer);
    let mod = await import("@/app/api/share/route");
    expect((await mod.POST(jsonReq("http://x/api/share", { fileId: f.id }))).status).toBe(403);
    expect(await prisma.shareLink.count({ where: { fileId: f.id } })).toBe(0);
    asUser(editor);
    mod = await import("@/app/api/share/route");
    const res = await mod.POST(jsonReq("http://x/api/share", { fileId: f.id }));
    expect(res.status).toBe(200);
    expect((await res.json()).createdById).toBe(editor.id);
  });

  it("geçersiz gövde 400 döner (kısa şifre, sınır dışı süre/limit)", async () => {
    const owner = await user();
    const f = await file(owner);
    asUser(owner);
    const { POST } = await import("@/app/api/share/route");
    for (const bad of [{ password: "abc" }, { expiresInHours: 0 }, { expiresInHours: 24 * 30 + 1 }, { maxDownloads: 0 }, { maxDownloads: 1.5 }]) {
      const res = await POST(jsonReq("http://x/api/share", { fileId: f.id, ...bad }));
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    expect(await prisma.shareLink.count({ where: { fileId: f.id } })).toBe(0);
  });

  it("GET /api/share?fileId: yetkisiz 403, fileId yoksa 400, sahibine passwordHash'siz liste", async () => {
    const owner = await user();
    const stranger = await user();
    const f = await file(owner);
    await link(owner, f, { password: true });

    asUser(stranger);
    let mod = await import("@/app/api/share/route");
    expect((await mod.GET(new Request(`http://x/api/share?fileId=${f.id}`))).status).toBe(403);

    asUser(owner);
    mod = await import("@/app/api/share/route");
    expect((await mod.GET(new Request("http://x/api/share"))).status).toBe(400);
    const res = await mod.GET(new Request(`http://x/api/share?fileId=${f.id}`));
    expect(res.status).toBe(200);
    const list = await res.json();
    expect(list).toHaveLength(1);
    expect(list[0].passwordHash).toBeUndefined();
    expect(list[0].hasPassword).toBe(true);
  });

  it("GET /api/share?fileId: VIEW kullanıcı yalnızca kendi bağlantılarını görür; sahip ve EDIT kullanıcı hepsini görür", async () => {
    const owner = await user();
    const viewer = await user();
    const editor = await user();
    const f = await file(owner);
    await prisma.filePermission.create({ data: { fileId: f.id, userId: viewer.id, permission: "VIEW" } });
    await prisma.filePermission.create({ data: { fileId: f.id, userId: editor.id, permission: "EDIT" } });

    asUser(owner);
    let mod = await import("@/app/api/share/route");
    const ownerLink = await (await mod.POST(jsonReq("http://x/api/share", { fileId: f.id, password: "abcd1234" }))).json();

    // Kullanıcı bağlantıyı EDIT yetkisi varken oluşturmuş, sonra yetkisi VIEW'e düşürülmüş olabilir: kaydı doğrudan kur.
    const viewerLink = await link(viewer, f);
    asUser(viewer);
    mod = await import("@/app/api/share/route");

    // VIEW kullanıcı: yalnızca kendi bağlantısı; sahibin (şifreli) bağlantısının token'ı görünmez.
    const viewerList = await (await mod.GET(new Request(`http://x/api/share?fileId=${f.id}`))).json();
    expect(viewerList.map((l: { id: string }) => l.id)).toEqual([viewerLink.id]);
    expect(JSON.stringify(viewerList)).not.toContain(ownerLink.token);
    expect(viewerList[0].passwordHash).toBeUndefined();

    // Sahip ve EDIT kullanıcı: ikisini de görür, passwordHash hiçbirinde yok.
    for (const u of [owner, editor]) {
      asUser(u);
      mod = await import("@/app/api/share/route");
      const list = await (await mod.GET(new Request(`http://x/api/share?fileId=${f.id}`))).json();
      expect(list.map((l: { id: string }) => l.id).sort()).toEqual([ownerLink.id, viewerLink.id].sort());
      for (const l of list) expect(l.passwordHash).toBeUndefined();
    }
  });
});

describe("iptal (POST /api/share/revoke/[id])", () => {
  it("oluşturan iptal eder; iptal sonrası info ve indirme 404 döner", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f);
    // iptalden önce çalışıyor
    const info = await import("@/app/api/share/[token]/info/route");
    expect((await info.GET(new Request("http://x"), params({ token: l.token }))).status).toBe(200);

    asUser(owner);
    const { POST } = await import("@/app/api/share/revoke/[id]/route");
    const res = await POST(new Request("http://x", { method: "POST" }), params({ id: l.id }));
    expect(res.status).toBe(200);
    expect((await prisma.shareLink.findUniqueOrThrow({ where: { id: l.id } })).revoked).toBe(true);
    expect(await prisma.auditLog.count({ where: { action: "SHARE_REVOKE", targetId: f.id, userId: owner.id } })).toBe(1);

    expect((await info.GET(new Request("http://x"), params({ token: l.token }))).status).toBe(404);
    const dlRes = await download(l.token);
    expect(dlRes.status).toBe(404);
    expect(await counter(l.id)).toBe(0);
  });

  it("başka bir MEMBER (dosyayı görebilse bile) iptal edemez: 403, bağlantı yaşamaya devam eder", async () => {
    const owner = await user();
    const other = await user();
    const f = await file(owner);
    await prisma.filePermission.create({ data: { fileId: f.id, userId: other.id, permission: "EDIT" } });
    const l = await link(owner, f);
    asUser(other);
    const { POST } = await import("@/app/api/share/revoke/[id]/route");
    const res = await POST(new Request("http://x", { method: "POST" }), params({ id: l.id }));
    expect(res.status).toBe(403);
    expect((await prisma.shareLink.findUniqueOrThrow({ where: { id: l.id } })).revoked).toBe(false);
    expect((await download(l.token)).status).toBe(200);
  });

  it("ADMIN başkasının bağlantısını iptal edebilir", async () => {
    const owner = await user();
    const admin = await user("ADMIN");
    const f = await file(owner);
    const l = await link(owner, f);
    asUser(admin);
    const { POST } = await import("@/app/api/share/revoke/[id]/route");
    const res = await POST(new Request("http://x", { method: "POST" }), params({ id: l.id }));
    expect(res.status).toBe(200);
    expect((await prisma.shareLink.findUniqueOrThrow({ where: { id: l.id } })).revoked).toBe(true);
  });

  it("olmayan bağlantı için 404", async () => {
    const owner = await user();
    asUser(owner);
    const { POST } = await import("@/app/api/share/revoke/[id]/route");
    const res = await POST(new Request("http://x", { method: "POST" }), params({ id: "yok-boyle-bir-id" }));
    expect(res.status).toBe(404);
  });
});

describe("info / verify / indirme: iptal, süre ve silinmiş dosya kapıları", () => {
  it("süresi dolmuş bağlantı info, verify ve indirmede 410 döner; sayaç artmaz", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f, { expiresAt: new Date(Date.now() - 60_000), password: true });

    const info = await import("@/app/api/share/[token]/info/route");
    expect((await info.GET(new Request("http://x"), params({ token: l.token }))).status).toBe(410);

    const verify = await import("@/app/api/share/[token]/verify/route");
    const v = await verify.POST(jsonReq("http://x", { password: PASSWORD }, { "x-forwarded-for": freshIp() }), params({ token: l.token }));
    expect(v.status).toBe(410);

    const res = await download(l.token, { "x-share-password": PASSWORD });
    expect(res.status).toBe(410);
    expect(await counter(l.id)).toBe(0);
  });

  it("süresi dolmamış bağlantı çalışır", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f, { expiresAt: new Date(Date.now() + 3600_000) });
    const res = await download(l.token);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(CONTENT);
  });

  it("iptal edilmiş bağlantı verify'da da 404 döner (şifre doğru olsa bile)", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f, { revoked: true, password: true });
    const verify = await import("@/app/api/share/[token]/verify/route");
    const v = await verify.POST(jsonReq("http://x", { password: PASSWORD }, { "x-forwarded-for": freshIp() }), params({ token: l.token }));
    expect(v.status).toBe(404);
  });

  it("bilinmeyen token info ve indirmede 404", async () => {
    const info = await import("@/app/api/share/[token]/info/route");
    expect((await info.GET(new Request("http://x"), params({ token: "yok" }))).status).toBe(404);
    expect((await download("yok")).status).toBe(404);
  });

  it("info: ad/tür/boyut ve requiresPassword döner, içerik/hash sızmaz", async () => {
    const owner = await user();
    const f = await file(owner, "rapor.txt");
    const l = await link(owner, f, { password: true });
    const info = await import("@/app/api/share/[token]/info/route");
    const res = await info.GET(new Request("http://x"), params({ token: l.token }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: "rapor.txt",
      mimeType: "text/plain",
      size: String(CONTENT.length),
      requiresPassword: true,
    });
  });

  it("çöpe atılmış dosyanın bağlantısı info ve indirmede 404 döner", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f);
    await prisma.file.update({ where: { id: f.id }, data: { deletedAt: new Date() } });
    const info = await import("@/app/api/share/[token]/info/route");
    expect((await info.GET(new Request("http://x"), params({ token: l.token }))).status).toBe(404);
    expect((await download(l.token)).status).toBe(404);
    expect(await counter(l.id)).toBe(0);
  });
});

describe("şifreli bağlantı", () => {
  it("şifresiz / yanlış şifreli indirme 401; doğru şifre (başlık veya POST gövdesi) 200", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f, { password: true });

    const none = await download(l.token);
    expect(none.status).toBe(401);
    expect((await none.json()).requiresPassword).toBe(true);
    expect((await download(l.token, { "x-share-password": "yanlis-parola" })).status).toBe(401);
    expect(await counter(l.id)).toBe(0);

    const ok = await download(l.token, { "x-share-password": PASSWORD });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe(CONTENT);
    expect(await counter(l.id)).toBe(1);

    const { POST } = await import("@/app/api/share/[token]/route");
    const viaPost = await POST(jsonReq(`http://x/api/share/${l.token}`, { password: PASSWORD }, { "x-forwarded-for": freshIp() }), params({ token: l.token }));
    expect(viaPost.status).toBe(200);
    expect(await viaPost.text()).toBe(CONTENT);
    expect(await counter(l.id)).toBe(2);
  });

  it("şifre URL'den (?password=) KABUL EDİLMEZ (SHARE_ALLOW_QUERY_PASSWORD kapalıyken)", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f, { password: true });
    const res = await download(l.token, {}, `?password=${PASSWORD}`);
    expect(res.status).toBe(401);
    expect(await counter(l.id)).toBe(0);
  });

  it("verify: doğru şifre ok, yanlış 401; şifresiz bağlantı ok", async () => {
    const owner = await user();
    const f = await file(owner);
    const protectedLink = await link(owner, f, { password: true });
    const openLink = await link(owner, f);
    const { POST } = await import("@/app/api/share/[token]/verify/route");
    const call = (token: string, password: string) =>
      POST(jsonReq("http://x", { password }, { "x-forwarded-for": freshIp() }), params({ token }));
    expect((await call(protectedLink.token, PASSWORD)).status).toBe(200);
    expect((await call(protectedLink.token, "yanlis")).status).toBe(401);
    expect(await (await call(openLink.token, "her-sey")).json()).toEqual({ ok: true });
  });

  it("verify hız sınırı: bağlantı+IP başına dakikada 10 deneme, 11. istek 429 (doğru şifre bile)", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f, { password: true });
    const { POST } = await import("@/app/api/share/[token]/verify/route");
    const ip = freshIp();
    const call = (password: string) => POST(jsonReq("http://x", { password }, { "x-forwarded-for": ip }), params({ token: l.token }));
    for (let i = 0; i < 10; i++) expect((await call("yanlis")).status).toBe(401);
    expect((await call("yanlis")).status).toBe(429);
    expect((await call(PASSWORD)).status).toBe(429);
    // Başka IP'nin kovası ayrı (bağlantı başına toplam sınır 40'a daha ulaşılmadı).
    const other = await POST(jsonReq("http://x", { password: PASSWORD }, { "x-forwarded-for": freshIp() }), params({ token: l.token }));
    expect(other.status).toBe(200);
  });

  it("verify bağlantı başına toplam sınır: farklı IP'lerden 10 dakikada 40 deneme, sonrası 429", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f, { password: true });
    const { POST } = await import("@/app/api/share/[token]/verify/route");
    // 4 IP x 10 deneme = 40 (her IP kendi 10/dk sınırı altında)
    for (let ipN = 0; ipN < 4; ipN++) {
      const ip = freshIp();
      for (let i = 0; i < 10; i++) {
        const r = await POST(jsonReq("http://x", { password: "yanlis" }, { "x-forwarded-for": ip }), params({ token: l.token }));
        expect(r.status).toBe(401);
      }
    }
    const r = await POST(jsonReq("http://x", { password: PASSWORD }, { "x-forwarded-for": freshIp() }), params({ token: l.token }));
    expect(r.status).toBe(429);
  });

  it("indirme uç noktasında şifre denemesi bağlantı+IP başına dakikada 10 ile sınırlı (11. istek 429)", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f, { password: true });
    const { GET } = await import("@/app/api/share/[token]/route");
    const ip = freshIp();
    const call = (pw: string) =>
      GET(new Request(`http://x/api/share/${l.token}`, { headers: { "x-forwarded-for": ip, "x-share-password": pw } }), params({ token: l.token }));
    for (let i = 0; i < 10; i++) expect((await call("yanlis")).status).toBe(401);
    expect((await call("yanlis")).status).toBe(429);
    expect((await call(PASSWORD)).status).toBe(429);
    expect(await counter(l.id)).toBe(0);
  });

  it("indirme genel IP sınırı: IP başına dakikada 60 istek, 61. istek 429", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f, { revoked: true }); // ucuz 404 yolu; sınır bağlantıdan önce kontrol edilir
    const { GET } = await import("@/app/api/share/[token]/route");
    const ip = freshIp();
    const call = () => GET(new Request(`http://x/api/share/${l.token}`, { headers: { "x-forwarded-for": ip } }), params({ token: l.token }));
    for (let i = 0; i < 60; i++) expect((await call()).status).toBe(404);
    expect((await call()).status).toBe(429);
  });
});

describe("indirme limiti ve Range devamı", () => {
  it("sayaç her TAM indirmede bir artar; limit dolunca yeni indirme 410 ile reddedilir ve sayaç aşılmaz", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f, { maxDownloads: 2 });

    const r1 = await download(l.token);
    expect(r1.status).toBe(200);
    expect(await r1.text()).toBe(CONTENT);
    expect(await counter(l.id)).toBe(1);
    const r2 = await download(l.token);
    expect(r2.status).toBe(200);
    await r2.text();
    expect(await counter(l.id)).toBe(2);

    const r3 = await download(l.token);
    expect(r3.status).toBe(410);
    expect(await counter(l.id)).toBe(2);
    expect(await prisma.auditLog.count({ where: { action: "DOWNLOAD", targetId: f.id } })).toBe(2);

    const info = await import("@/app/api/share/[token]/info/route");
    expect((await info.GET(new Request("http://x"), params({ token: l.token }))).status).toBe(410);
  });

  it("zaten limiti dolmuş bağlantı (downloadCount == maxDownloads) hiç indirilemez", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f, { maxDownloads: 1, downloadCount: 1 });
    expect((await download(l.token)).status).toBe(410);
    expect(await counter(l.id)).toBe(1);
  });

  it("ilk istek imzalı kanıt çerezi verir; sonraki Range devamları (bytes=N-, N>0) sayacı ve denetim kaydını ARTIRMAZ", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f, { maxDownloads: 5 });

    const first = await download(l.token);
    expect(first.status).toBe(200);
    expect(first.headers.get("accept-ranges")).toBe("bytes");
    expect(first.headers.get("set-cookie")).toMatch(/HttpOnly/);
    const cookie = proofCookie(first);
    await first.text();
    expect(await counter(l.id)).toBe(1);

    const cont = await download(l.token, { range: "bytes=5-9", cookie });
    expect(cont.status).toBe(206);
    expect(cont.headers.get("content-range")).toBe(`bytes 5-9/${CONTENT.length}`);
    expect(cont.headers.get("set-cookie")).toBeNull();
    expect(await cont.text()).toBe(CONTENT.slice(5, 10));
    expect(await counter(l.id)).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: "DOWNLOAD", targetId: f.id } })).toBe(1);
  });

  it("limit DOLDUKTAN sonra: çerezli Range devamı 206 ile sürer, çerezsiz veya sahte çerezli Range 410", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f, { maxDownloads: 1 });

    const first = await download(l.token);
    expect(first.status).toBe(200);
    const cookie = proofCookie(first);
    await first.text();
    expect(await counter(l.id)).toBe(1);

    // gerçek devam: kabul
    const cont = await download(l.token, { range: "bytes=8-", cookie });
    expect(cont.status).toBe(206);
    expect(await cont.text()).toBe(CONTENT.slice(8));
    expect(await counter(l.id)).toBe(1);

    // çerez yok: Range başlığı tek başına yetmez
    expect((await download(l.token, { range: "bytes=8-" })).status).toBe(410);
    // başlık biçimiyle oynama (bytes=00-) da bir şey kazandırmaz
    expect((await download(l.token, { range: "bytes=00-" })).status).toBe(410);
    // sahte imza
    const name = cookie.split("=")[0];
    const forged = `${name}=${Math.floor(Date.now() / 1000) + 3600}.${"0".repeat(64)}`;
    expect((await download(l.token, { range: "bytes=8-", cookie: forged })).status).toBe(410);
    // çerezli bile olsa "baştan" sayılan biçimler (bytes=0-, bytes=00-, büyük harf, çoklu aralık, sonek) ilk istek
    // sayılır: limit doluyken reddedilir, sayaç aşılmaz (tam içeriği sayaçsız tekrar indirme açığı)
    for (const range of ["bytes=0-", "bytes=00-", "Bytes=0-", "bytes=1-2,3-4", "bytes=-99999"]) {
      expect((await download(l.token, { range, cookie })).status, range).toBe(410);
    }
    expect(await counter(l.id)).toBe(1);
  });

  it("başka bir bağlantının kanıt çerezi bu bağlantı için devam sayılmaz", async () => {
    const owner = await user();
    const f = await file(owner);
    const a = await link(owner, f, { maxDownloads: 5 });
    const b = await link(owner, f, { maxDownloads: 1, downloadCount: 1 });
    const first = await download(a.token);
    const cookieA = proofCookie(first);
    await first.text();
    // A'nın çerezi B için farklı ada sahip (ad bağlantı kimliğinden türer) -> B'de çerez yok sayılır
    expect((await download(b.token, { range: "bytes=4-", cookie: cookieA })).status).toBe(410);
    // çerez adı kopyalansa bile imza bağlantı kimliğine bağlı
    const forgedName = `shdl_${b.id.slice(-12)}=${cookieA.split("=")[1]}`;
    expect((await download(b.token, { range: "bytes=4-", cookie: forgedName })).status).toBe(410);
  });

  it("limit dolu + çerezli devam, iptal edilmiş bağlantıda yine reddedilir (404)", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f, { maxDownloads: 3 });
    const first = await download(l.token);
    const cookie = proofCookie(first);
    await first.text();
    await prisma.shareLink.update({ where: { id: l.id }, data: { revoked: true } });
    expect((await download(l.token, { range: "bytes=3-", cookie })).status).toBe(404);
  });

  it("şifreli bağlantıda çerezli Range devamı da şifre ister", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f, { password: true, maxDownloads: 1 });
    const first = await download(l.token, { "x-share-password": PASSWORD });
    expect(first.status).toBe(200);
    const cookie = proofCookie(first);
    await first.text();
    expect((await download(l.token, { range: "bytes=3-", cookie })).status).toBe(401);
    const cont = await download(l.token, { range: "bytes=3-", cookie, "x-share-password": PASSWORD });
    expect(cont.status).toBe(206);
    await cont.text();
    expect(await counter(l.id)).toBe(1);
  });

  it("eşzamanlı indirmeler limiti aşamaz (sayaç tek SQL'de koşullu artırılır)", async () => {
    const owner = await user();
    const f = await file(owner);
    const l = await link(owner, f, { maxDownloads: 3 });
    const results = await Promise.all(Array.from({ length: 8 }, () => download(l.token)));
    const statuses = results.map((r) => r.status).sort();
    await Promise.all(results.map((r) => r.text()));
    expect(statuses.filter((s) => s === 200)).toHaveLength(3);
    expect(statuses.filter((s) => s === 410)).toHaveLength(5);
    expect(await counter(l.id)).toBe(3);
  });
});

describe("paylaşımlarım (GET /api/share/mine)", () => {
  it("yalnızca çağıranın bağlantılarını listeler; iptal edilmiş ve çöpteki dosyanın bağlantıları görünmez", async () => {
    const a = await user();
    const b = await user();
    const fa = await file(a, "a.txt");
    const fb = await file(b, "b.txt");
    const trashed = await file(a, "cop.txt");
    const mineActive = await link(a, fa);
    await link(a, fa, { revoked: true });
    await link(a, trashed);
    await prisma.file.update({ where: { id: trashed.id }, data: { deletedAt: new Date() } });
    const theirs = await link(b, fb);

    asUser(a);
    let { GET } = await import("@/app/api/share/mine/route");
    const listA = await (await GET()).json();
    expect(listA.map((l: { id: string }) => l.id)).toEqual([mineActive.id]);
    expect(listA[0].file).toMatchObject({ id: fa.id, name: "a.txt" });

    asUser(b);
    ({ GET } = await import("@/app/api/share/mine/route"));
    const listB = await (await GET()).json();
    expect(listB.map((l: { id: string }) => l.id)).toEqual([theirs.id]);
  });

  it("ADMIN bile yalnızca kendi bağlantılarını görür", async () => {
    const admin = await user("ADMIN");
    const member = await user();
    const f = await file(member);
    await link(member, f);
    asUser(admin);
    const { GET } = await import("@/app/api/share/mine/route");
    expect(await (await GET()).json()).toEqual([]);
  });

  it("status alanı active/expired/limit olur; passwordHash sızmaz, hasPassword doğru", async () => {
    const u = await user();
    const f = await file(u);
    const active = await link(u, f, { password: true });
    const expired = await link(u, f, { expiresAt: new Date(Date.now() - 1000) });
    const limited = await link(u, f, { maxDownloads: 1, downloadCount: 1 });

    asUser(u);
    const { GET } = await import("@/app/api/share/mine/route");
    const list: { id: string; status: string; hasPassword: boolean; passwordHash?: unknown }[] = await (await GET()).json();
    const byId = Object.fromEntries(list.map((l) => [l.id, l]));
    expect(byId[active.id]).toMatchObject({ status: "active", hasPassword: true });
    expect(byId[expired.id].status).toBe("expired");
    expect(byId[limited.id].status).toBe("limit");
    for (const l of list) expect("passwordHash" in l).toBe(false);
  });
});
