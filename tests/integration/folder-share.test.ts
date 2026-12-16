import { describe, it, expect, afterEach, vi } from "vitest";
import AdmZip from "adm-zip";
import type { User } from "@prisma/client";

const cookieJar = vi.hoisted(() => new Map<string, string>());

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieJar.get(name);
      return value !== undefined ? { name, value } : undefined;
    },
    set: (name: string, value: string) => {
      cookieJar.set(name, value);
    },
    delete: (name: string) => {
      cookieJar.delete(name);
    },
  }),
}));

import { prisma } from "@/lib/prisma";
import { createSession } from "@/lib/auth";
import { writeFile as writeStoredFile, deleteFile } from "@/lib/storage";
import { POST as createFolderShare, GET as listFolderShares } from "@/app/api/folder-shares/route";
import { DELETE as revokeFolderShare } from "@/app/api/folder-shares/[id]/route";
import { GET as getPublicFolderShare } from "@/app/api/public/folder-shares/[token]/route";
import { POST as verifyPublicFolderShare } from "@/app/api/public/folder-shares/[token]/verify/route";
import {
  GET as getPublicFolderFile,
  POST as postPublicFolderFile,
} from "@/app/api/public/folder-shares/[token]/files/[fileId]/route";
import {
  GET as getPublicFolderZip,
  POST as postPublicFolderZip,
} from "@/app/api/public/folder-shares/[token]/zip/route";
import { createTestUser, createTestFolder, cleanupTestData } from "../helpers/db";

let userIds: string[] = [];
let folderIds: string[] = [];
let fileIds: string[] = [];
let storageKeys: string[] = [];
let ipCounter = 1;

function nextIp() {
  return `198.51.100.${(ipCounter++ % 250) + 1}`;
}

async function loginAs(user: User) {
  cookieJar.clear();
  await createSession({
    userId: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    mustChangePassword: false,
    twoFactorRequired: false,
  });
}

function logoutClient() {
  cookieJar.clear();
}

function jsonReq(url: string, body: unknown, method = "POST", headers: Record<string, string> = {}) {
  return new Request(url, {
    method,
    headers: { "Content-Type": "application/json", "x-forwarded-for": nextIp(), ...headers },
    body: JSON.stringify(body),
  });
}

async function createStoredTestFile(opts: {
  ownerId: string;
  folderId: string | null;
  name: string;
  content: string;
  mimeType?: string;
  deletedAt?: Date | null;
}) {
  const buf = Buffer.from(opts.content, "utf8");
  const storageKey = await writeStoredFile(buf);
  storageKeys.push(storageKey);

  const file = await prisma.file.create({
    data: {
      name: opts.name,
      mimeType: opts.mimeType ?? "text/plain",
      size: BigInt(buf.byteLength),
      ownerId: opts.ownerId,
      folderId: opts.folderId,
      deletedAt: opts.deletedAt ?? null,
    },
  });
  const version = await prisma.fileVersion.create({
    data: {
      fileId: file.id,
      versionNo: 1,
      storageKey,
      size: BigInt(buf.byteLength),
      uploadedById: opts.ownerId,
    },
  });
  const updated = await prisma.file.update({
    where: { id: file.id },
    data: { currentVersionId: version.id },
  });
  fileIds.push(updated.id);
  return { file: updated, storageKey };
}

afterEach(async () => {
  cookieJar.clear();
  for (const key of storageKeys) {
    await deleteFile(key).catch(() => {});
  }
  if (userIds.length) {
    await prisma.auditLog.deleteMany({ where: { userId: { in: userIds } } });
  }
  if (fileIds.length) {
    await prisma.auditLog.deleteMany({ where: { targetId: { in: fileIds } } });
  }
  if (folderIds.length) {
    await prisma.auditLog.deleteMany({ where: { targetId: { in: folderIds } } });
    await prisma.folderShareLink.deleteMany({ where: { folderId: { in: folderIds } } });
    await prisma.folder.updateMany({ where: { id: { in: folderIds } }, data: { parentId: null } });
  }
  await cleanupTestData({ userIds });
  userIds = [];
  folderIds = [];
  fileIds = [];
  storageKeys = [];
});

describe("klasör paylaşım bağlantısı — oluşturma, listeleme ve iptal yetkileri", () => {
  it("oturumsuz, ilgisiz ve yalnızca VIEW yetkili kullanıcı bağlantı oluşturamaz; EDIT yetkilisi oluşturabilir", async () => {
    const owner = await createTestUser();
    const viewer = await createTestUser();
    const editor = await createTestUser();
    const stranger = await createTestUser();
    userIds.push(owner.id, viewer.id, editor.id, stranger.id);

    const folder = await createTestFolder({ ownerId: owner.id, name: "Proje" });
    folderIds.push(folder.id);
    await prisma.folderPermission.createMany({
      data: [
        { folderId: folder.id, userId: viewer.id, permission: "VIEW" },
        { folderId: folder.id, userId: editor.id, permission: "EDIT" },
      ],
    });

    // Oturumsuz -> 401
    logoutClient();
    const rUnauth = await createFolderShare(
      jsonReq("http://localhost/api/folder-shares", { folderId: folder.id, expiresInHours: 24 })
    );
    expect(rUnauth.status).toBe(401);

    // İlgisiz kullanıcı -> 403
    await loginAs(stranger);
    const rStranger = await createFolderShare(
      jsonReq("http://localhost/api/folder-shares", { folderId: folder.id, expiresInHours: 24 })
    );
    expect(rStranger.status).toBe(403);

    // Yalnız VIEW yetkili -> 403
    await loginAs(viewer);
    const rViewer = await createFolderShare(
      jsonReq("http://localhost/api/folder-shares", { folderId: folder.id, expiresInHours: 24 })
    );
    expect(rViewer.status).toBe(403);

    // Sınır dışı süre -> 400
    await loginAs(editor);
    const rTooShort = await createFolderShare(
      jsonReq("http://localhost/api/folder-shares", { folderId: folder.id, expiresInHours: 0.5 })
    );
    expect(rTooShort.status).toBe(400);

    const rTooLong = await createFolderShare(
      jsonReq("http://localhost/api/folder-shares", { folderId: folder.id, expiresInHours: 24 * 31 })
    );
    expect(rTooLong.status).toBe(400);

    // EDIT yetkilisi oluşturur -> 201 ve denetim kaydı yazılır
    const rOk = await createFolderShare(
      jsonReq("http://localhost/api/folder-shares", { folderId: folder.id, expiresInHours: 24, password: "gizli" })
    );
    expect(rOk.status).toBe(201);
    const created = await rOk.json();
    expect(created.passwordHash).toBeUndefined();
    expect(created.hasPassword).toBe(true);

    const audits = await prisma.auditLog.findMany({
      where: { action: "FOLDER_SHARE_CREATE", targetType: "folder", targetId: folder.id },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].userId).toBe(editor.id);
  });

  it("listeleme ve iptal yetkilerini uygular (başkası iptal edemez, sahip/oluşturan/ADMIN edebilir)", async () => {
    const owner = await createTestUser();
    const editor = await createTestUser();
    const other = await createTestUser();
    const admin = await createTestUser({ role: "ADMIN" });
    userIds.push(owner.id, editor.id, other.id, admin.id);

    const folder = await createTestFolder({ ownerId: owner.id });
    folderIds.push(folder.id);
    await prisma.folderPermission.create({
      data: { folderId: folder.id, userId: editor.id, permission: "EDIT" },
    });

    await loginAs(editor);
    const created = await (
      await createFolderShare(
        jsonReq("http://localhost/api/folder-shares", { folderId: folder.id, expiresInHours: 24 })
      )
    ).json();

    // İlgisiz kullanıcı listeleyemez ve iptal edemez -> 403
    await loginAs(other);
    const listOther = await listFolderShares(
      new Request(`http://localhost/api/folder-shares?folderId=${folder.id}`)
    );
    expect(listOther.status).toBe(403);

    const revokeOther = await revokeFolderShare(
      new Request(`http://localhost/api/folder-shares/${created.id}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: created.id }) }
    );
    expect(revokeOther.status).toBe(403);

    // Klasör sahibi bağlantıyı görebilir ve iptal edebilir
    await loginAs(owner);
    const listOwner = await (
      await listFolderShares(new Request(`http://localhost/api/folder-shares?folderId=${folder.id}`))
    ).json();
    expect(listOwner.map((x: { id: string }) => x.id)).toEqual([created.id]);

    const revokeOwner = await revokeFolderShare(
      new Request(`http://localhost/api/folder-shares/${created.id}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: created.id }) }
    );
    expect(revokeOwner.status).toBe(200);
    expect((await prisma.folderShareLink.findUniqueOrThrow({ where: { id: created.id } })).revoked).toBe(true);

    const revokeAudits = await prisma.auditLog.findMany({
      where: { action: "FOLDER_SHARE_REVOKE", targetId: folder.id },
    });
    expect(revokeAudits).toHaveLength(1);
    expect(revokeAudits[0].userId).toBe(owner.id);

    // ADMIN tüm bağlantıları görebilir
    await loginAs(admin);
    const listAdmin = await (await listFolderShares(new Request("http://localhost/api/folder-shares"))).json();
    expect(listAdmin.map((x: { id: string }) => x.id)).toContain(created.id);
  });
});

describe("klasör paylaşım bağlantısı — gezinme, indirme, ZIP ve IDOR koruması", () => {
  it("alt klasörlerde gezinme, göreceli breadcrumb, tek dosya indirme ve ZIP indirme çalışır; kullanıcı/storageKey sızmaz", async () => {
    const owner = await createTestUser();
    userIds.push(owner.id);

    const secretParent = await createTestFolder({ ownerId: owner.id, name: "Gizli-Ust-Klasor" });
    const sharedRoot = await createTestFolder({ ownerId: owner.id, parentId: secretParent.id, name: "Paylasilan" });
    const sub = await createTestFolder({ ownerId: owner.id, parentId: sharedRoot.id, name: "AltKlasor" });
    const deletedSub = await createTestFolder({ ownerId: owner.id, parentId: sharedRoot.id, name: "SilinmisAlt" });
    await prisma.folder.update({ where: { id: deletedSub.id }, data: { deletedAt: new Date() } });
    folderIds.push(secretParent.id, sharedRoot.id, sub.id, deletedSub.id);

    const fRoot = await createStoredTestFile({
      ownerId: owner.id,
      folderId: sharedRoot.id,
      name: "kok.txt",
      content: "kok-icerik",
    });
    const fSub = await createStoredTestFile({
      ownerId: owner.id,
      folderId: sub.id,
      name: "alt.txt",
      content: "alt-icerik",
    });
    const fDeleted = await createStoredTestFile({
      ownerId: owner.id,
      folderId: sharedRoot.id,
      name: "silinmis.txt",
      content: "gorunmemeli",
      deletedAt: new Date(),
    });
    const fInDeletedSub = await createStoredTestFile({
      ownerId: owner.id,
      folderId: deletedSub.id,
      name: "gizli-alt.txt",
      content: "gorunmemeli-2",
    });

    await loginAs(owner);
    const created = await (
      await createFolderShare(
        jsonReq("http://localhost/api/folder-shares", { folderId: sharedRoot.id, expiresInHours: 24 })
      )
    ).json();
    logoutClient();

    // 1) Kök listeleme: silinmiş klasör ve silinmiş dosya görünmez; üst klasör, kullanıcı ve storageKey sızmaz
    const rootRes = await getPublicFolderShare(
      new Request(`http://localhost/api/public/folder-shares/${created.token}`, {
        headers: { "x-forwarded-for": nextIp() },
      }),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(rootRes.status).toBe(200);
    const rootBody = await rootRes.json();
    expect(rootBody.locked).toBe(false);
    expect(rootBody.rootFolder).toEqual({ id: sharedRoot.id, name: "Paylasilan" });
    expect(rootBody.breadcrumb).toEqual([{ id: sharedRoot.id, name: "Paylasilan" }]);
    expect(rootBody.folders.map((x: { id: string }) => x.id)).toEqual([sub.id]);
    expect(rootBody.files.map((x: { id: string }) => x.id)).toEqual([fRoot.file.id]);
    const serializedRoot = JSON.stringify(rootBody);
    expect(serializedRoot).not.toContain("Gizli-Ust-Klasor");
    expect(serializedRoot).not.toContain(owner.email);
    expect(serializedRoot).not.toContain(owner.id);
    expect(serializedRoot).not.toContain(fRoot.storageKey);
    expect(serializedRoot).not.toContain("silinmis.txt");
    expect(serializedRoot).not.toContain("SilinmisAlt");

    // 2) Alt klasöre gezinme: breadcrumb paylaşılan kökten başlar (üst klasör yok)
    const subRes = await getPublicFolderShare(
      new Request(`http://localhost/api/public/folder-shares/${created.token}?folderId=${sub.id}`, {
        headers: { "x-forwarded-for": nextIp() },
      }),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(subRes.status).toBe(200);
    const subBody = await subRes.json();
    expect(subBody.breadcrumb).toEqual([
      { id: sharedRoot.id, name: "Paylasilan" },
      { id: sub.id, name: "AltKlasor" },
    ]);
    expect(subBody.files.map((x: { id: string }) => x.id)).toEqual([fSub.file.id]);

    // 3) Tek dosya indirme (alt klasördeki dosya) + denetim kaydı
    const dlIp = nextIp();
    const dlRes = await getPublicFolderFile(
      new Request(`http://localhost/api/public/folder-shares/${created.token}/files/${fSub.file.id}`, {
        headers: { "x-forwarded-for": dlIp },
      }),
      { params: Promise.resolve({ token: created.token, fileId: fSub.file.id }) }
    );
    expect(dlRes.status).toBe(200);
    expect(await dlRes.text()).toBe("alt-icerik");

    // 4) Tümünü ZIP indirme: yalnız silinmemiş dosyalar girer (silinmiş dosya ve silinmiş alt klasör hariç)
    const zipIp = nextIp();
    const zipRes = await getPublicFolderZip(
      new Request(`http://localhost/api/public/folder-shares/${created.token}/zip`, {
        headers: { "x-forwarded-for": zipIp },
      }),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("content-type")).toBe("application/zip");
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    const zip = new AdmZip(zipBuf);
    const entryNames = zip.getEntries().map((e) => e.entryName).sort();
    expect(entryNames).toEqual(["AltKlasor/alt.txt", "kok.txt"]);
    expect(zip.readAsText("AltKlasor/alt.txt")).toBe("alt-icerik");
    expect(zip.readAsText("kok.txt")).toBe("kok-icerik");

    // Silinmiş dosya ve silinmiş alt klasördeki dosya doğrudan da indirilemez -> 404
    const dlDeleted = await getPublicFolderFile(
      new Request(`http://localhost/api/public/folder-shares/${created.token}/files/${fDeleted.file.id}`, {
        headers: { "x-forwarded-for": nextIp() },
      }),
      { params: Promise.resolve({ token: created.token, fileId: fDeleted.file.id }) }
    );
    expect(dlDeleted.status).toBe(404);

    const dlInDeletedSub = await getPublicFolderFile(
      new Request(`http://localhost/api/public/folder-shares/${created.token}/files/${fInDeletedSub.file.id}`, {
        headers: { "x-forwarded-for": nextIp() },
      }),
      { params: Promise.resolve({ token: created.token, fileId: fInDeletedSub.file.id }) }
    );
    expect(dlInDeletedSub.status).toBe(404);

    // Denetim kayıtları (IP ile) yazılmış olmalı
    const fileAudits = await prisma.auditLog.findMany({
      where: { action: "FOLDER_SHARE_DOWNLOAD", targetType: "file", targetId: fSub.file.id },
    });
    expect(fileAudits).toHaveLength(1);
    expect(fileAudits[0].ip).toBe(dlIp);

    const zipAudits = await prisma.auditLog.findMany({
      where: { action: "FOLDER_SHARE_DOWNLOAD", targetType: "folder", targetId: sharedRoot.id },
    });
    expect(zipAudits).toHaveLength(1);
    expect(zipAudits[0].ip).toBe(zipIp);
  });

  it("IDOR koruması: ağaç dışındaki (üst, kardeş, kök, başka kullanıcı) klasör ve dosyaları 404 ile reddeder", async () => {
    const owner = await createTestUser();
    const other = await createTestUser();
    userIds.push(owner.id, other.id);

    const parent = await createTestFolder({ ownerId: owner.id, name: "Ust" });
    const shared = await createTestFolder({ ownerId: owner.id, parentId: parent.id, name: "Paylasilan" });
    const sibling = await createTestFolder({ ownerId: owner.id, parentId: parent.id, name: "Kardes" });
    const otherFolder = await createTestFolder({ ownerId: other.id, name: "Baskasi" });
    folderIds.push(parent.id, shared.id, sibling.id, otherFolder.id);

    const fParent = await createStoredTestFile({ ownerId: owner.id, folderId: parent.id, name: "ust.txt", content: "ust" });
    const fSibling = await createStoredTestFile({ ownerId: owner.id, folderId: sibling.id, name: "kardes.txt", content: "kardes" });
    const fRoot = await createStoredTestFile({ ownerId: owner.id, folderId: null, name: "kok.txt", content: "kok" });
    const fOther = await createStoredTestFile({ ownerId: other.id, folderId: otherFolder.id, name: "baskasi.txt", content: "baskasi" });

    await loginAs(owner);
    const created = await (
      await createFolderShare(
        jsonReq("http://localhost/api/folder-shares", { folderId: shared.id, expiresInHours: 24 })
      )
    ).json();
    logoutClient();

    // Ağaç dışı klasör listeleme ve ZIP -> 404
    for (const badFolderId of [parent.id, sibling.id, otherFolder.id]) {
      const rList = await getPublicFolderShare(
        new Request(`http://localhost/api/public/folder-shares/${created.token}?folderId=${badFolderId}`, {
          headers: { "x-forwarded-for": nextIp() },
        }),
        { params: Promise.resolve({ token: created.token }) }
      );
      expect(rList.status).toBe(404);

      const rZip = await getPublicFolderZip(
        new Request(`http://localhost/api/public/folder-shares/${created.token}/zip?folderId=${badFolderId}`, {
          headers: { "x-forwarded-for": nextIp() },
        }),
        { params: Promise.resolve({ token: created.token }) }
      );
      expect(rZip.status).toBe(404);
    }

    // Ağaç dışı tek dosya indirme -> 404
    for (const badFile of [fParent.file, fSibling.file, fRoot.file, fOther.file]) {
      const rFile = await getPublicFolderFile(
        new Request(`http://localhost/api/public/folder-shares/${created.token}/files/${badFile.id}`, {
          headers: { "x-forwarded-for": nextIp() },
        }),
        { params: Promise.resolve({ token: created.token, fileId: badFile.id }) }
      );
      expect(rFile.status).toBe(404);
    }
  });

  it("ZIP dosya sayısı ve boyut sınırları aşıldığında 413 döner", async () => {
    const owner = await createTestUser();
    userIds.push(owner.id);
    const folder = await createTestFolder({ ownerId: owner.id, name: "Buyuk" });
    folderIds.push(folder.id);

    await createStoredTestFile({ ownerId: owner.id, folderId: folder.id, name: "1.txt", content: "0123456789" });
    await createStoredTestFile({ ownerId: owner.id, folderId: folder.id, name: "2.txt", content: "0123456789" });
    await createStoredTestFile({ ownerId: owner.id, folderId: folder.id, name: "3.txt", content: "0123456789" });

    await loginAs(owner);
    const created = await (
      await createFolderShare(
        jsonReq("http://localhost/api/folder-shares", { folderId: folder.id, expiresInHours: 24 })
      )
    ).json();
    logoutClient();

    const prevFiles = process.env.FOLDER_SHARE_ZIP_MAX_FILES;
    const prevBytes = process.env.FOLDER_SHARE_ZIP_MAX_BYTES;
    try {
      // Dosya sayısı sınırı: 2 dosya -> 3 dosya varken 413
      process.env.FOLDER_SHARE_ZIP_MAX_FILES = "2";
      delete process.env.FOLDER_SHARE_ZIP_MAX_BYTES;
      const rTooManyFiles = await getPublicFolderZip(
        new Request(`http://localhost/api/public/folder-shares/${created.token}/zip`, {
          headers: { "x-forwarded-for": nextIp() },
        }),
        { params: Promise.resolve({ token: created.token }) }
      );
      expect(rTooManyFiles.status).toBe(413);

      // Toplam boyut sınırı: 25 bayt -> 30 bayt varken 413
      process.env.FOLDER_SHARE_ZIP_MAX_FILES = "100";
      process.env.FOLDER_SHARE_ZIP_MAX_BYTES = "25";
      const rTooLarge = await getPublicFolderZip(
        new Request(`http://localhost/api/public/folder-shares/${created.token}/zip`, {
          headers: { "x-forwarded-for": nextIp() },
        }),
        { params: Promise.resolve({ token: created.token }) }
      );
      expect(rTooLarge.status).toBe(413);
    } finally {
      if (prevFiles === undefined) delete process.env.FOLDER_SHARE_ZIP_MAX_FILES;
      else process.env.FOLDER_SHARE_ZIP_MAX_FILES = prevFiles;
      if (prevBytes === undefined) delete process.env.FOLDER_SHARE_ZIP_MAX_BYTES;
      else process.env.FOLDER_SHARE_ZIP_MAX_BYTES = prevBytes;
    }
  });
});

describe("klasör paylaşım bağlantısı — canlı doğrulama ve parola güvenliği", () => {
  it("her istekte iptal, süre, üst klasör silinmesi, pasif oluşturan ve EDIT kaybı reddedilir", async () => {
    const owner = await createTestUser();
    const editor = await createTestUser();
    userIds.push(owner.id, editor.id);

    const parent = await createTestFolder({ ownerId: owner.id, name: "Ust" });
    const folder = await createTestFolder({ ownerId: owner.id, parentId: parent.id, name: "Hedef" });
    folderIds.push(parent.id, folder.id);
    await prisma.folderPermission.create({
      data: { folderId: folder.id, userId: editor.id, permission: "EDIT" },
    });
    const f = await createStoredTestFile({ ownerId: owner.id, folderId: folder.id, name: "a.txt", content: "abc" });

    await loginAs(editor);
    const created = await (
      await createFolderShare(
        jsonReq("http://localhost/api/folder-shares", { folderId: folder.id, expiresInHours: 24 })
      )
    ).json();
    logoutClient();

    async function checkAllEndpoints(expectedStatus: number) {
      const rList = await getPublicFolderShare(
        new Request(`http://localhost/api/public/folder-shares/${created.token}`, {
          headers: { "x-forwarded-for": nextIp() },
        }),
        { params: Promise.resolve({ token: created.token }) }
      );
      expect(rList.status).toBe(expectedStatus);

      const rFile = await getPublicFolderFile(
        new Request(`http://localhost/api/public/folder-shares/${created.token}/files/${f.file.id}`, {
          headers: { "x-forwarded-for": nextIp() },
        }),
        { params: Promise.resolve({ token: created.token, fileId: f.file.id }) }
      );
      expect(rFile.status).toBe(expectedStatus);

      const rZip = await getPublicFolderZip(
        new Request(`http://localhost/api/public/folder-shares/${created.token}/zip`, {
          headers: { "x-forwarded-for": nextIp() },
        }),
        { params: Promise.resolve({ token: created.token }) }
      );
      expect(rZip.status).toBe(expectedStatus);
    }

    // 1) Oluşturanın izni VIEW'a düşürülür -> 410
    await prisma.folderPermission.update({
      where: { folderId_userId: { folderId: folder.id, userId: editor.id } },
      data: { permission: "VIEW" },
    });
    await checkAllEndpoints(410);

    // 2) İzin geri verilir ama oluşturan pasifleştirilir -> 410
    await prisma.folderPermission.update({
      where: { folderId_userId: { folderId: folder.id, userId: editor.id } },
      data: { permission: "EDIT" },
    });
    await prisma.user.update({ where: { id: editor.id }, data: { active: false } });
    await checkAllEndpoints(410);

    // 3) Oluşturan aktifleştirilir ama ÜST klasör silinir -> 410
    await prisma.user.update({ where: { id: editor.id }, data: { active: true } });
    await prisma.folder.update({ where: { id: parent.id }, data: { deletedAt: new Date() } });
    await checkAllEndpoints(410);

    // 4) Üst klasör geri getirilir ama süre dolar -> 410
    await prisma.folder.update({ where: { id: parent.id }, data: { deletedAt: null } });
    await prisma.folderShareLink.update({
      where: { id: created.id },
      data: { expiresAt: new Date(Date.now() - 10_000) },
    });
    await checkAllEndpoints(410);

    // 5) Süre uzatılır ama bağlantı iptal edilir -> 404
    await prisma.folderShareLink.update({
      where: { id: created.id },
      data: { expiresAt: new Date(Date.now() + 3600_000), revoked: true },
    });
    await checkAllEndpoints(404);
  });

  it("parola URL'de asla kabul edilmez; kilitli iken ad/içerik sızmaz; Türkçe parola /verify çerezi ve başlıkla çalışır; kaba kuvvet 429 yer", async () => {
    const owner = await createTestUser();
    userIds.push(owner.id);
    const folder = await createTestFolder({ ownerId: owner.id, name: "GizliKlasorAdi" });
    folderIds.push(folder.id);
    const f = await createStoredTestFile({
      ownerId: owner.id,
      folderId: folder.id,
      name: "sozlesme.txt",
      content: "gizli-sozlesme",
    });

    const turkceParola = "Parola!ğüşıöçİ2026";
    await loginAs(owner);
    const created = await (
      await createFolderShare(
        jsonReq("http://localhost/api/folder-shares", {
          folderId: folder.id,
          expiresInHours: 24,
          password: turkceParola,
        })
      )
    ).json();
    logoutClient();

    // Kilitliyken kök GET klasör adını ve içeriğini sızdırmaz; URL'deki ?password= yok sayılır
    const lockedRes = await getPublicFolderShare(
      new Request(
        `http://localhost/api/public/folder-shares/${created.token}?password=${encodeURIComponent(turkceParola)}`,
        { headers: { "x-forwarded-for": nextIp() } }
      ),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(lockedRes.status).toBe(200);
    const lockedBody = await lockedRes.json();
    expect(lockedBody.locked).toBe(true);
    expect(lockedBody.requiresPassword).toBe(true);
    expect(JSON.stringify(lockedBody)).not.toContain("GizliKlasorAdi");
    expect(JSON.stringify(lockedBody)).not.toContain("sozlesme.txt");

    // URL'de ?password= ile dosya/ZIP indirme -> 401
    const rQueryFile = await getPublicFolderFile(
      new Request(
        `http://localhost/api/public/folder-shares/${created.token}/files/${f.file.id}?password=${encodeURIComponent(turkceParola)}`,
        { headers: { "x-forwarded-for": nextIp() } }
      ),
      { params: Promise.resolve({ token: created.token, fileId: f.file.id }) }
    );
    expect(rQueryFile.status).toBe(401);

    const rQueryZip = await getPublicFolderZip(
      new Request(
        `http://localhost/api/public/folder-shares/${created.token}/zip?password=${encodeURIComponent(turkceParola)}`,
        { headers: { "x-forwarded-for": nextIp() } }
      ),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(rQueryZip.status).toBe(401);

    // Başlıkta Türkçe parola (encodeURIComponent) ile listeleme çalışır
    const headerRes = await getPublicFolderShare(
      new Request(`http://localhost/api/public/folder-shares/${created.token}`, {
        headers: {
          "x-forwarded-for": nextIp(),
          "x-folder-share-password": encodeURIComponent(turkceParola),
        },
      }),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(headerRes.status).toBe(200);
    expect((await headerRes.json()).locked).toBe(false);

    // POST gövdesiyle dosya ve ZIP indirme çalışır
    const postFileRes = await postPublicFolderFile(
      jsonReq(`http://localhost/api/public/folder-shares/${created.token}/files/${f.file.id}`, {
        password: turkceParola,
      }),
      { params: Promise.resolve({ token: created.token, fileId: f.file.id }) }
    );
    expect(postFileRes.status).toBe(200);
    expect(await postFileRes.text()).toBe("gizli-sozlesme");

    const postZipRes = await postPublicFolderZip(
      jsonReq(`http://localhost/api/public/folder-shares/${created.token}/zip`, { password: turkceParola }),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(postZipRes.status).toBe(200);

    // /verify doğru parolada HttpOnly çerez verir; bu çerezle dosya ve listeleme açılır
    const verifyRes = await verifyPublicFolderShare(
      jsonReq(`http://localhost/api/public/folder-shares/${created.token}/verify`, { password: turkceParola }),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(verifyRes.status).toBe(200);
    const setCookie = verifyRes.headers.get("set-cookie");
    expect(setCookie).toBeTruthy();
    expect(setCookie).toContain("HttpOnly");
    const cookiePair = setCookie!.split(";")[0];

    const cookieListRes = await getPublicFolderShare(
      new Request(`http://localhost/api/public/folder-shares/${created.token}`, {
        headers: { "x-forwarded-for": nextIp(), cookie: cookiePair },
      }),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(cookieListRes.status).toBe(200);
    expect((await cookieListRes.json()).rootFolder.name).toBe("GizliKlasorAdi");

    const cookieFileRes = await getPublicFolderFile(
      new Request(`http://localhost/api/public/folder-shares/${created.token}/files/${f.file.id}`, {
        headers: { "x-forwarded-for": nextIp(), cookie: cookiePair },
      }),
      { params: Promise.resolve({ token: created.token, fileId: f.file.id }) }
    );
    expect(cookieFileRes.status).toBe(200);

    // Kaba kuvvet: aynı IP'den 10 yanlış deneme sonrası 11. deneme 429 ile kesilir
    const bruteIp = nextIp();
    for (let i = 0; i < 10; i++) {
      const rWrong = await verifyPublicFolderShare(
        jsonReq(
          `http://localhost/api/public/folder-shares/${created.token}/verify`,
          { password: "yanlis" },
          "POST",
          { "x-forwarded-for": bruteIp }
        ),
        { params: Promise.resolve({ token: created.token }) }
      );
      expect(rWrong.status).toBe(401);
    }
    const rBlocked = await verifyPublicFolderShare(
      jsonReq(
        `http://localhost/api/public/folder-shares/${created.token}/verify`,
        { password: turkceParola },
        "POST",
        { "x-forwarded-for": bruteIp }
      ),
      { params: Promise.resolve({ token: created.token }) }
    );
    expect(rBlocked.status).toBe(429);
  });
});
