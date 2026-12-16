import { describe, it, expect, afterEach, vi } from "vitest";
import { promises as fs } from "fs";
import type { User } from "@prisma/client";
import { PDFDocument, PDFHexString, PDFName } from "pdf-lib";
import sharp from "sharp";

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
import { createSession, startImpersonation } from "@/lib/auth";
import { deleteFile, readFile, storagePathFor } from "@/lib/storage";
import { createFileFromBuffer } from "@/lib/file-versions";
import { deleteSignatureFile } from "@/lib/signature-storage";
import { detectSignatureImageType } from "@/lib/signature-image";
import {
  GET as getSignatureMeta,
  POST as uploadSignature,
  DELETE as deleteSignature,
} from "@/app/api/account/signature/route";
import { GET as getSignatureImage } from "@/app/api/account/signature/image/route";
import { POST as signPdfRoute } from "@/app/api/files/[id]/sign/route";
import { GET as listFolders } from "@/app/api/folders/route";
import { GET as searchFiles } from "@/app/api/search/route";
import { createTestUser, createTestFolder, cleanupTestData } from "../helpers/db";

let userIds: string[] = [];
let createdFileIds: string[] = [];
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

async function makeInkPhotoBuffer(color: [number, number, number] = [20, 40, 150]): Promise<Buffer> {
  const w = 160;
  const h = 80;
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 3;
      const isInk = x >= 35 && x <= 125 && y >= 30 && y <= 48;
      raw[p] = isInk ? color[0] : 242;
      raw[p + 1] = isInk ? color[1] : 240;
      raw[p + 2] = isInk ? color[2] : 236;
    }
  }
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 92 }).toBuffer();
}

async function makeSamplePdf(pageCount = 2): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    const p = doc.addPage([595, 842]);
    p.drawText(`Belge sayfa ${i + 1}`);
  }
  return Buffer.from(await doc.save());
}

function signatureUploadReq(buf: Buffer, opts: { sensitivity?: number; preview?: boolean; filename?: string; mime?: string } = {}) {
  const form = new FormData();
  form.append(
    "file",
    new File([new Uint8Array(buf)], opts.filename ?? "imza.jpg", { type: opts.mime ?? "image/jpeg" })
  );
  if (opts.sensitivity !== undefined) form.append("sensitivity", String(opts.sensitivity));
  const qs = opts.preview ? "?preview=1" : "";
  return new Request(`http://localhost/api/account/signature${qs}`, {
    method: "POST",
    headers: { "x-forwarded-for": nextIp() },
    body: form,
  });
}

function signReq(fileId: string, body: unknown) {
  return new Request(`http://localhost/api/files/${fileId}/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": nextIp() },
    body: JSON.stringify(body),
  });
}

afterEach(async () => {
  cookieJar.clear();
  if (userIds.length) {
    const sigs = await prisma.userSignature.findMany({
      where: { userId: { in: userIds } },
      select: { storageKey: true },
    });
    for (const s of sigs) {
      await deleteSignatureFile(s.storageKey).catch(() => {});
    }
    const versions = await prisma.fileVersion.findMany({
      where: {
        OR: [
          { uploadedById: { in: userIds } },
          ...(createdFileIds.length ? [{ fileId: { in: createdFileIds } }] : []),
        ],
      },
      select: { storageKey: true },
    });
    for (const v of versions) {
      await deleteFile(v.storageKey).catch(() => {});
    }
    await prisma.auditLog.deleteMany({
      where: {
        OR: [
          { userId: { in: userIds } },
          ...(createdFileIds.length ? [{ targetId: { in: createdFileIds } }] : []),
        ],
      },
    });
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
  }
  await cleanupTestData({ userIds });
  userIds = [];
  createdFileIds = [];
});

describe("kişisel imza — yükleme, gizlilik ve impersonation engeli", () => {
  it("yükleme, önizleme, değiştirme ve silme STORAGE_ROOT altında çalışır; eski disk dosyası temizlenir", async () => {
    const user = await createTestUser();
    userIds.push(user.id);

    // Oturumsuz -> 401
    logoutClient();
    expect((await getSignatureMeta()).status).toBe(401);
    expect((await getSignatureImage()).status).toBe(401);

    await loginAs(user);
    const initial = await (await getSignatureMeta()).json();
    expect(initial).toEqual({ hasSignature: false });
    expect((await getSignatureImage()).status).toBe(404);

    // ?preview=1 diske veya DB'ye yazmadan işlenmiş PNG döner
    const photo = await makeInkPhotoBuffer();
    const prevRes = await uploadSignature(signatureUploadReq(photo, { sensitivity: 55, preview: true }));
    expect(prevRes.status).toBe(200);
    expect(prevRes.headers.get("content-type")).toBe("image/png");
    const prevBuf = Buffer.from(await prevRes.arrayBuffer());
    expect(detectSignatureImageType(prevBuf)).toBe("png");
    expect(await prisma.userSignature.findUnique({ where: { userId: user.id } })).toBeNull();

    // Gerçek kayıt
    const saveRes = await uploadSignature(signatureUploadReq(photo, { sensitivity: 60 }));
    expect(saveRes.status).toBe(200);
    const savedMeta = await saveRes.json();
    expect(savedMeta.hasSignature).toBe(true);
    expect(savedMeta.sensitivity).toBe(60);
    expect(savedMeta.storageKey).toBeUndefined(); // dahili depolama anahtarı sızmaz

    const row1 = await prisma.userSignature.findUniqueOrThrow({ where: { userId: user.id } });
    expect(row1.storageKey.startsWith(".signatures/")).toBe(true);
    await expect(fs.access(storagePathFor(row1.storageKey))).resolves.toBeUndefined();

    // Görsel endpoint'i PNG ve özel önbellek başlığı döner
    const imgRes = await getSignatureImage();
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("content-type")).toBe("image/png");
    expect(imgRes.headers.get("cache-control")).toContain("no-store");
    expect(detectSignatureImageType(Buffer.from(await imgRes.arrayBuffer()))).toBe("png");

    // Değiştirme: yeni storageKey yazılır, eski dosya silinir
    const photo2 = await makeInkPhotoBuffer([180, 20, 20]);
    const repRes = await uploadSignature(signatureUploadReq(photo2, { sensitivity: 45 }));
    expect(repRes.status).toBe(200);
    const row2 = await prisma.userSignature.findUniqueOrThrow({ where: { userId: user.id } });
    expect(row2.storageKey).not.toBe(row1.storageKey);
    await expect(fs.access(storagePathFor(row1.storageKey))).rejects.toThrow();
    await expect(fs.access(storagePathFor(row2.storageKey))).resolves.toBeUndefined();

    // Silme: DB kaydı ve disk dosyası silinir
    const delRes = await deleteSignature(new Request("http://localhost/api/account/signature", { method: "DELETE" }));
    expect(delRes.status).toBe(200);
    expect(await prisma.userSignature.findUnique({ where: { userId: user.id } })).toBeNull();
    await expect(fs.access(storagePathFor(row2.storageKey))).rejects.toThrow();
    expect((await getSignatureImage()).status).toBe(404);
  });

  it("imza yalnız sahibine özeldir: ADMIN dahil başkası okuyamaz; klasör/aramada görünmez; impersonation'da engellenir", async () => {
    const owner = await createTestUser();
    const admin = await createTestUser({ role: "ADMIN" });
    userIds.push(owner.id, admin.id);

    await loginAs(owner);
    const photo = await makeInkPhotoBuffer();
    expect((await uploadSignature(signatureUploadReq(photo))).status).toBe(200);

    // Klasörlerde ve aramada görünmez
    const rootList = await (await listFolders(new Request("http://localhost/api/folders"))).json();
    expect(rootList.files).toEqual([]);
    const searchRes = await (await searchFiles(new Request("http://localhost/api/search?q=imza"))).json();
    expect(searchRes.files).toEqual([]);

    // Owner'ın PDF dosyası
    const pdfFile = await createFileFromBuffer({
      name: "sozlesme.pdf",
      mimeType: "application/pdf",
      folderId: null,
      ownerId: owner.id,
      buffer: await makeSamplePdf(1),
    });
    createdFileIds.push(pdfFile.id);

    // ADMIN bile owner'ın imzasını okuyamaz (kendi oturumunda kendi imzası yok)
    await loginAs(admin);
    const adminMeta = await (await getSignatureMeta()).json();
    expect(adminMeta).toEqual({ hasSignature: false });
    expect((await getSignatureImage()).status).toBe(404);
    // ADMIN'in kendi imzası olmadığı için owner'ın dosyasını owner'ın imzasıyla imzalayamaz
    const adminSignAttempt = await signPdfRoute(
      signReq(pdfFile.id, {
        expectedVersionId: pdfFile.currentVersionId,
        placements: [{ page: 1, x: 0.1, y: 0.7, width: 0.25, height: 0.08 }],
      }),
      { params: Promise.resolve({ id: pdfFile.id }) }
    );
    expect(adminSignAttempt.status).toBe(400);

    // Taklit (impersonation) oturumunda görüntüleme, değiştirme, silme ve imzalama TAMAMEN 403 ile engellenir
    await startImpersonation(admin, owner);
    expect((await getSignatureMeta()).status).toBe(403);
    expect((await getSignatureImage()).status).toBe(403);
    expect((await uploadSignature(signatureUploadReq(photo))).status).toBe(403);
    expect(
      (await deleteSignature(new Request("http://localhost/api/account/signature", { method: "DELETE" }))).status
    ).toBe(403);
    const impSign = await signPdfRoute(
      signReq(pdfFile.id, {
        expectedVersionId: pdfFile.currentVersionId,
        placements: [{ page: 1, x: 0.1, y: 0.7, width: 0.25, height: 0.08 }],
      }),
      { params: Promise.resolve({ id: pdfFile.id }) }
    );
    expect(impSign.status).toBe(403);
  });
});

describe("PDF imzalama — yeni sürüm, yetki, çakışma, kota, politika ve hata durumları", () => {
  it("EDIT yetkisiyle yeni sürüm üretir, denetim kaydı yazar ve istemciden gelen sahte imza görselini yok sayar", async () => {
    const owner = await createTestUser();
    const editor = await createTestUser();
    const viewer = await createTestUser();
    const stranger = await createTestUser();
    userIds.push(owner.id, editor.id, viewer.id, stranger.id);

    const folder = await createTestFolder({ ownerId: owner.id });
    await prisma.folderPermission.create({ data: { folderId: folder.id, userId: editor.id, permission: "EDIT" } });
    await prisma.folderPermission.create({ data: { folderId: folder.id, userId: viewer.id, permission: "VIEW" } });

    const pdfBytes = await makeSamplePdf(2);
    const pdfFile = await createFileFromBuffer({
      name: "teklif.pdf",
      mimeType: "application/pdf",
      folderId: folder.id,
      ownerId: owner.id,
      buffer: pdfBytes,
    });
    createdFileIds.push(pdfFile.id);
    const v1Id = pdfFile.currentVersionId!;

    // İlgisiz ve yalnız VIEW yetkili -> 403
    await loginAs(stranger);
    expect(
      (
        await signPdfRoute(
          signReq(pdfFile.id, { placements: [{ page: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.08 }] }),
          { params: Promise.resolve({ id: pdfFile.id }) }
        )
      ).status
    ).toBe(403);

    await loginAs(viewer);
    expect(
      (
        await signPdfRoute(
          signReq(pdfFile.id, { placements: [{ page: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.08 }] }),
          { params: Promise.resolve({ id: pdfFile.id }) }
        )
      ).status
    ).toBe(403);

    // EDIT yetkili kendi imzasını kaydeder ve imzalar (istemci sahte signatureImage gönderse de yok sayılır)
    await loginAs(editor);
    expect((await uploadSignature(signatureUploadReq(await makeInkPhotoBuffer()))).status).toBe(200);

    const signRes = await signPdfRoute(
      signReq(pdfFile.id, {
        expectedVersionId: v1Id,
        signatureImage: "data:image/png;base64,iVBORw0KGgo=", // yok sayılmalı
        placements: [
          { page: 1, x: 0.15, y: 0.75, width: 0.25, height: 0.08, dateText: "16.12.2026" },
          { page: 2, x: 0.55, y: 0.78, width: 0.25, height: 0.08 },
        ],
      }),
      { params: Promise.resolve({ id: pdfFile.id }) }
    );
    expect(signRes.status).toBe(200);
    const signBody = await signRes.json();
    expect(signBody.version.versionNo).toBe(2);
    expect(signBody.file.currentVersionId).toBe(signBody.version.id);
    expect(signBody.file.currentVersionId).not.toBe(v1Id);

    // Hem v1 hem v2 veritabanında korunuyor; yeni sürüm geçerli PDF
    const versions = await prisma.fileVersion.findMany({
      where: { fileId: pdfFile.id },
      orderBy: { versionNo: "asc" },
    });
    expect(versions).toHaveLength(2);
    expect(versions[1].uploadedById).toBe(editor.id);
    const v2Bytes = await readFile(versions[1].storageKey);
    const reloaded = await PDFDocument.load(v2Bytes);
    expect(reloaded.getPageCount()).toBe(2);

    // Denetim kaydı yazılmış
    const audit = await prisma.auditLog.findFirst({
      where: { targetType: "file", targetId: pdfFile.id, userId: editor.id },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
    expect(audit?.detail).toContain("imzalandı");

    // Eski expectedVersionId (v1Id) ile tekrar imzalama -> 409 çakışma!
    const conflictRes = await signPdfRoute(
      signReq(pdfFile.id, {
        expectedVersionId: v1Id,
        placements: [{ page: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.08 }],
      }),
      { params: Promise.resolve({ id: pdfFile.id }) }
    );
    expect(conflictRes.status).toBe(409);
    const conflictBody = await conflictRes.json();
    expect(conflictBody.currentVersionId).toBe(versions[1].id);
  });

  it("kota aşımında 413, dosya politikası ihlalinde 400, şifreli/bozuk PDF'te 422 döner", async () => {
    const owner = await createTestUser();
    userIds.push(owner.id);
    await loginAs(owner);
    expect((await uploadSignature(signatureUploadReq(await makeInkPhotoBuffer()))).status).toBe(200);

    // 1) Kota aşımı -> 413
    const pdfFile = await createFileFromBuffer({
      name: "kota.pdf",
      mimeType: "application/pdf",
      folderId: null,
      ownerId: owner.id,
      buffer: await makeSamplePdf(1),
    });
    createdFileIds.push(pdfFile.id);
    await prisma.user.update({ where: { id: owner.id }, data: { quotaBytes: pdfFile.size + 10n } });

    const quotaRes = await signPdfRoute(
      signReq(pdfFile.id, {
        expectedVersionId: pdfFile.currentVersionId,
        placements: [{ page: 1, x: 0.1, y: 0.7, width: 0.25, height: 0.08 }],
      }),
      { params: Promise.resolve({ id: pdfFile.id }) }
    );
    expect(quotaRes.status).toBe(413);
    expect(await prisma.fileVersion.count({ where: { fileId: pdfFile.id } })).toBe(1);

    // Kotayı geri aç
    await prisma.user.update({ where: { id: owner.id }, data: { quotaBytes: 50_000_000n } });

    // 2) Politika ihlali (maxFileSizeBytes) -> 400
    const prevSettings = await prisma.systemSettings.findUnique({ where: { id: 1 } });
    await prisma.systemSettings.upsert({
      where: { id: 1 },
      create: { id: 1, maxFileSizeBytes: 500n, blockedExtensions: null },
      update: { maxFileSizeBytes: 500n },
    });
    try {
      const policyRes = await signPdfRoute(
        signReq(pdfFile.id, {
          expectedVersionId: pdfFile.currentVersionId,
          placements: [{ page: 1, x: 0.1, y: 0.7, width: 0.25, height: 0.08 }],
        }),
        { params: Promise.resolve({ id: pdfFile.id }) }
      );
      expect(policyRes.status).toBe(400);
      expect(await prisma.fileVersion.count({ where: { fileId: pdfFile.id } })).toBe(1);
    } finally {
      if (prevSettings) {
        await prisma.systemSettings.update({
          where: { id: 1 },
          data: {
            maxFileSizeBytes: prevSettings.maxFileSizeBytes,
            blockedExtensions: prevSettings.blockedExtensions,
          },
        });
      } else {
        await prisma.systemSettings.deleteMany({ where: { id: 1 } });
      }
    }

    // 3) Bozuk PDF -> 422
    const corruptFile = await createFileFromBuffer({
      name: "bozuk.pdf",
      mimeType: "application/pdf",
      folderId: null,
      ownerId: owner.id,
      buffer: Buffer.from("%PDF-1.7\nbozuk-icerik"),
    });
    createdFileIds.push(corruptFile.id);
    const corruptRes = await signPdfRoute(
      signReq(corruptFile.id, {
        expectedVersionId: corruptFile.currentVersionId,
        placements: [{ page: 1, x: 0.1, y: 0.7, width: 0.25, height: 0.08 }],
      }),
      { params: Promise.resolve({ id: corruptFile.id }) }
    );
    expect(corruptRes.status).toBe(422);

    // 4) Şifreli PDF -> 422
    const encDoc = await PDFDocument.create();
    encDoc.addPage([400, 400]);
    encDoc.context.trailerInfo.Encrypt = encDoc.context.obj({
      Filter: PDFName.of("Standard"),
      V: 1,
      R: 2,
      O: PDFHexString.of("00".repeat(32)),
      U: PDFHexString.of("00".repeat(32)),
      P: -4,
    });
    const encFile = await createFileFromBuffer({
      name: "sifreli.pdf",
      mimeType: "application/pdf",
      folderId: null,
      ownerId: owner.id,
      buffer: Buffer.from(await encDoc.save()),
    });
    createdFileIds.push(encFile.id);
    const encRes = await signPdfRoute(
      signReq(encFile.id, {
        expectedVersionId: encFile.currentVersionId,
        placements: [{ page: 1, x: 0.1, y: 0.7, width: 0.25, height: 0.08 }],
      }),
      { params: Promise.resolve({ id: encFile.id }) }
    );
    expect(encRes.status).toBe(422);
    const encBody = await encRes.json();
    expect(encBody.error).toMatch(/Şifreli|parola/);
  });
});
