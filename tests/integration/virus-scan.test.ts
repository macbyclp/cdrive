import { describe, it, expect, afterEach, vi } from "vitest";
import net from "node:net";
import http from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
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
import { createApiToken } from "@/lib/agent-token";
import { deleteFile, storagePathFor, uploadsDir } from "@/lib/storage";
import { signOfficeContentToken } from "@/lib/onlyoffice";
import { POST as postFile } from "@/app/api/files/route";
import { POST as postUploadInit } from "@/app/api/uploads/route";
import { PUT as putUploadChunk } from "@/app/api/uploads/[id]/chunks/[index]/route";
import { POST as postUploadComplete } from "@/app/api/uploads/[id]/complete/route";
import { POST as postAgentUpload } from "@/app/api/agent/upload/route";
import { POST as postAgentVersion } from "@/app/api/agent/files/[id]/version/route";
import { POST as postFileSync } from "@/app/api/files/[id]/sync/route";
import { POST as postPublicUpload } from "@/app/api/public/upload-requests/[token]/route";
import { POST as postFileExtract } from "@/app/api/files/[id]/extract/route";
import { POST as postDocumentScan } from "@/app/api/files/scan/route";
import { POST as postOfficeCallback } from "@/app/api/files/[id]/office/callback/route";
import { createTestUser, createTestFolder, createTestFile, cleanupTestData } from "../helpers/db";

// EICAR test imzası parçalı yazılır: geliştirme ortamı antivirüsü test dosyasını engellemesin.
const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$" + "EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
const EICAR_SIGNATURE = "Win.Test.EICAR_HDB-1";

type MockClamd = {
  host: string;
  port: number;
  close: () => Promise<void>;
};

let userIds: string[] = [];
let folderIds: string[] = [];
let extraStorageKeys: string[] = [];
const closers: Array<() => Promise<void>> = [];

const origClamHost = process.env.CLAMAV_HOST;
const origClamPort = process.env.CLAMAV_PORT;
const origClamTimeout = process.env.CLAMAV_TIMEOUT_MS;
const origOnlyOfficeUrl = process.env.ONLYOFFICE_URL;
const origOnlyOfficeJwt = process.env.ONLYOFFICE_JWT_SECRET;

function restoreEnv(key: string, val: string | undefined) {
  if (val === undefined) delete process.env[key];
  else process.env[key] = val;
}

async function startMockClamd(): Promise<MockClamd> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));

    let buf: Buffer = Buffer.alloc(0);
    let sawCmd = false;
    const chunks: Buffer[] = [];

    socket.on("data", (data: Buffer) => {
      buf = Buffer.concat([buf, data]);
      if (!sawCmd) {
        const nul = buf.indexOf(0);
        if (nul === -1) return;
        const cmd = buf.subarray(0, nul).toString("ascii");
        buf = buf.subarray(nul + 1);
        sawCmd = true;
        if (cmd !== "zINSTREAM") {
          socket.end("UNKNOWN COMMAND\0");
          return;
        }
      }
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len === 0) {
          buf = buf.subarray(4);
          const full = Buffer.concat(chunks);
          if (full.includes(EICAR)) {
            socket.end(`stream: ${EICAR_SIGNATURE} FOUND\0`);
          } else {
            socket.end("stream: OK\0");
          }
          return;
        }
        if (buf.length < 4 + len) break;
        chunks.push(buf.subarray(4, 4 + len));
        buf = buf.subarray(4 + len);
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as net.AddressInfo;
  const close = async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  closers.push(close);
  return { host: "127.0.0.1", port: addr.port, close };
}

async function getClosedPort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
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

/**
 * Geçerli, 1×1 piksel baseline JPEG üretir. İsteğe bağlı COM (0xFFFE) segmentine verilen metni
 * gömer — PDFKit JPEG baytlarını ham gömdüğü için belge tarama çıktısı PDF içinde de taşınır.
 */
function makeMinimalJpeg(comment?: string): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const app0 = Buffer.from([
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);
  const parts: Buffer[] = [soi, app0];
  if (comment) {
    const body = Buffer.from(comment, "ascii");
    const hdr = Buffer.alloc(4);
    hdr[0] = 0xff;
    hdr[1] = 0xfe;
    hdr.writeUInt16BE(body.byteLength + 2, 2);
    parts.push(hdr, body);
  }
  const sof0 = Buffer.from([
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
  ]);
  const sosAndEoi = Buffer.from([
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f, 0xff, 0xd9,
  ]);
  parts.push(sof0, sosAndEoi);
  return Buffer.concat(parts);
}

afterEach(async () => {
  cookieJar.clear();
  restoreEnv("CLAMAV_HOST", origClamHost);
  restoreEnv("CLAMAV_PORT", origClamPort);
  restoreEnv("CLAMAV_TIMEOUT_MS", origClamTimeout);
  restoreEnv("ONLYOFFICE_URL", origOnlyOfficeUrl);
  restoreEnv("ONLYOFFICE_JWT_SECRET", origOnlyOfficeJwt);

  while (closers.length > 0) {
    await closers.pop()!();
  }

  for (const key of extraStorageKeys) {
    await deleteFile(key).catch(() => {});
  }
  extraStorageKeys = [];

  if (folderIds.length || userIds.length) {
    const versions = await prisma.fileVersion.findMany({
      where: {
        OR: [
          ...(folderIds.length ? [{ file: { folderId: { in: folderIds } } }] : []),
          ...(userIds.length ? [{ uploadedById: { in: userIds } }] : []),
        ],
      },
      select: { storageKey: true },
    });
    for (const v of versions) {
      await deleteFile(v.storageKey).catch(() => {});
    }
    if (userIds.length) {
      await prisma.auditLog.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.apiToken.deleteMany({ where: { userId: { in: userIds } } });
    }
    if (folderIds.length) {
      await prisma.auditLog.deleteMany({ where: { targetId: { in: folderIds } } });
      await prisma.uploadRequest.deleteMany({ where: { folderId: { in: folderIds } } });
    }
  }
  await cleanupTestData({ userIds });
  userIds = [];
  folderIds = [];
});

describe("ClamAV virüs taraması — tüm kalıcı kayıt yolları", () => {
  it("CLAMAV_HOST tanımlı değilse tarama kapalıdır; tanımlı ama erişilemezse fail-closed (503) reddeder", async () => {
    const user = await createTestUser();
    userIds.push(user.id);
    const folder = await createTestFolder({ ownerId: user.id });
    folderIds.push(folder.id);
    await loginAs(user);

    // 1) Host yok -> tarama kapalı -> EICAR bile kabul edilir
    delete process.env.CLAMAV_HOST;
    const formOff = new FormData();
    formOff.append("folderId", folder.id);
    formOff.append("file", new File([EICAR], "taramasiz.txt", { type: "text/plain" }));
    const rOff = await postFile(new Request("http://localhost/api/files", { method: "POST", body: formOff }));
    expect(rOff.status).toBe(200);

    // 2) Host tanımlı ama port kapalı -> fail-closed (503), dosya yazılmaz
    process.env.CLAMAV_HOST = "127.0.0.1";
    process.env.CLAMAV_PORT = String(await getClosedPort());
    const formDown = new FormData();
    formDown.append("folderId", folder.id);
    formDown.append("file", new File(["temiz icerik"], "engellenen.txt", { type: "text/plain" }));
    const rDown = await postFile(new Request("http://localhost/api/files", { method: "POST", body: formDown }));
    expect(rDown.status).toBe(503);
    expect(await prisma.file.findFirst({ where: { folderId: folder.id, name: "engellenen.txt" } })).toBeNull();
  });

  it("normal yükleme ve aynı adlı yeni sürüm: temiz geçer, virüslü 422 + VIRUS_DETECTED denetim kaydı", async () => {
    const clam = await startMockClamd();
    process.env.CLAMAV_HOST = clam.host;
    process.env.CLAMAV_PORT = String(clam.port);

    const user = await createTestUser();
    userIds.push(user.id);
    const folder = await createTestFolder({ ownerId: user.id });
    folderIds.push(folder.id);
    await loginAs(user);

    // Temiz yeni dosya -> 200
    const cleanForm = new FormData();
    cleanForm.append("folderId", folder.id);
    cleanForm.append("file", new File(["temiz belge"], "rapor.txt", { type: "text/plain" }));
    const rClean = await postFile(new Request("http://localhost/api/files", { method: "POST", body: cleanForm }));
    expect(rClean.status).toBe(200);
    const created = (await rClean.json()) as { id: string };

    // Virüslü yeni dosya -> 422, DB'ye yazılmaz
    const badForm = new FormData();
    badForm.append("folderId", folder.id);
    badForm.append("file", new File([EICAR], "zararli.txt", { type: "text/plain" }));
    const rBad = await postFile(
      new Request("http://localhost/api/files", {
        method: "POST",
        headers: { "x-forwarded-for": "198.51.100.10" },
        body: badForm,
      })
    );
    expect(rBad.status).toBe(422);
    expect(await prisma.file.findFirst({ where: { folderId: folder.id, name: "zararli.txt" } })).toBeNull();

    // Aynı adlı mevcut dosyaya virüslü yeni sürüm -> 422, sürüm sayısı 1 kalır
    const badVerForm = new FormData();
    badVerForm.append("folderId", folder.id);
    badVerForm.append("file", new File([EICAR], "rapor.txt", { type: "text/plain" }));
    const rBadVer = await postFile(new Request("http://localhost/api/files", { method: "POST", body: badVerForm }));
    expect(rBadVer.status).toBe(422);
    expect(await prisma.fileVersion.count({ where: { fileId: created.id } })).toBe(1);

    const audits = await prisma.auditLog.findMany({
      where: { userId: user.id, action: "VIRUS_DETECTED" },
      orderBy: { createdAt: "asc" },
    });
    expect(audits).toHaveLength(2);
    expect(audits[0].detail).toContain("zararli.txt");
    expect(audits[0].detail).toContain(EICAR_SIGNATURE);
    expect(audits[0].ip).toBe("198.51.100.10");
    expect(audits[1].targetType).toBe("file");
    expect(audits[1].targetId).toBe(created.id);
  });

  it("parçalı yükleme: virüslü dosya complete aşamasında 422 ile reddedilir ve geçici .part silinir", async () => {
    const clam = await startMockClamd();
    process.env.CLAMAV_HOST = clam.host;
    process.env.CLAMAV_PORT = String(clam.port);

    const user = await createTestUser();
    userIds.push(user.id);
    const folder = await createTestFolder({ ownerId: user.id });
    folderIds.push(folder.id);
    await loginAs(user);

    const payload = Buffer.from(EICAR, "utf8");
    const initRes = await postUploadInit(
      new Request("http://localhost/api/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "parcali.txt", size: payload.byteLength, folderId: folder.id }),
      })
    );
    expect(initRes.status).toBe(201);
    const { id: sessionId } = (await initRes.json()) as { id: string };

    const chunkRes = await putUploadChunk(
      new Request(`http://localhost/api/uploads/${sessionId}/chunks/0`, {
        method: "PUT",
        body: new Uint8Array(payload),
      }),
      { params: Promise.resolve({ id: sessionId, index: "0" }) }
    );
    expect(chunkRes.status).toBe(200);

    const completeRes = await postUploadComplete(
      new Request(`http://localhost/api/uploads/${sessionId}/complete`, { method: "POST" }),
      { params: Promise.resolve({ id: sessionId }) }
    );
    expect(completeRes.status).toBe(422);
    expect(await prisma.file.count({ where: { folderId: folder.id } })).toBe(0);

    // Geçici .part ve .json oturum dosyaları temizlenmiş olmalı
    const dir = await uploadsDir();
    await expect(fs.stat(path.join(dir, `${sessionId}.part`))).rejects.toThrow();
    await expect(fs.stat(path.join(dir, `${sessionId}.json`))).rejects.toThrow();

    const audits = await prisma.auditLog.findMany({ where: { userId: user.id, action: "VIRUS_DETECTED" } });
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toContain("parcali.txt");
  });

  it("ajan yükleme, ajan sürüm ve masaüstü eşitleme: virüslü dosya 422 + denetim kaydı", async () => {
    const clam = await startMockClamd();
    process.env.CLAMAV_HOST = clam.host;
    process.env.CLAMAV_PORT = String(clam.port);

    const user = await createTestUser();
    userIds.push(user.id);
    const folder = await createTestFolder({ ownerId: user.id });
    folderIds.push(folder.id);
    const existing = await createTestFile({ ownerId: user.id, folderId: folder.id, name: "sync.txt", size: 10n });
    const { token } = await createApiToken(user.id, "Test Ajan");

    // 1) Ajan tek-istek yükleme
    const agentForm = new FormData();
    agentForm.append("folderId", folder.id);
    agentForm.append("file", new File([EICAR], "ajan.txt", { type: "text/plain" }));
    const rAgent = await postAgentUpload(
      new Request("http://localhost/api/agent/upload", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-length": "512",
          "x-cdrive-agent": "codex",
        },
        body: agentForm,
      })
    );
    expect(rAgent.status).toBe(422);
    expect(await prisma.file.findFirst({ where: { folderId: folder.id, name: "ajan.txt" } })).toBeNull();

    // 2) Ajan sürüm (PC -> Cdrive token eşitleme)
    const agentVerForm = new FormData();
    agentVerForm.append("file", new File([EICAR], "sync.txt", { type: "text/plain" }));
    const rAgentVer = await postAgentVersion(
      new Request(`http://localhost/api/agent/files/${existing.id}/version`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-length": "512" },
        body: agentVerForm,
      }),
      { params: Promise.resolve({ id: existing.id }) }
    );
    expect(rAgentVer.status).toBe(422);
    expect(await prisma.fileVersion.count({ where: { fileId: existing.id } })).toBe(1);

    // 3) Masaüstü eşitleme (oturum çerezi)
    await loginAs(user);
    const syncForm = new FormData();
    syncForm.append("file", new File([EICAR], "sync.txt", { type: "text/plain" }));
    const rSync = await postFileSync(
      new Request(`http://localhost/api/files/${existing.id}/sync`, {
        method: "POST",
        headers: { "content-length": "512" },
        body: syncForm,
      }),
      { params: Promise.resolve({ id: existing.id }) }
    );
    expect(rSync.status).toBe(422);
    expect(await prisma.fileVersion.count({ where: { fileId: existing.id } })).toBe(1);

    const audits = await prisma.auditLog.findMany({ where: { userId: user.id, action: "VIRUS_DETECTED" } });
    expect(audits).toHaveLength(3);
  });

  it("herkese açık dosya isteği: virüslü dosya 422 (sızıntısız), slot geri verilir ve IP'li denetim kaydı düşer", async () => {
    const clam = await startMockClamd();
    process.env.CLAMAV_HOST = clam.host;
    process.env.CLAMAV_PORT = String(clam.port);

    const owner = await createTestUser();
    userIds.push(owner.id);
    const folder = await createTestFolder({ ownerId: owner.id });
    folderIds.push(folder.id);

    const ur = await prisma.uploadRequest.create({
      data: {
        token: `vscan-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        folderId: folder.id,
        createdById: owner.id,
        title: "Müşteri Evrakları",
        expiresAt: new Date(Date.now() + 3600_000),
        maxFiles: 3,
      },
    });
    logoutClient();

    const badForm = new FormData();
    badForm.append("file", new File([EICAR], "kimlik.txt", { type: "text/plain" }));
    const rBad = await postPublicUpload(
      new Request(`http://localhost/api/public/upload-requests/${ur.token}`, {
        method: "POST",
        headers: { "content-length": "512", "x-forwarded-for": "203.0.113.77" },
        body: badForm,
      }),
      { params: Promise.resolve({ token: ur.token }) }
    );
    expect(rBad.status).toBe(422);
    const body = (await rBad.json()) as { error: string };
    expect(body.error).not.toContain(EICAR_SIGNATURE); // dış kullanıcıya imza adı sızmaz
    expect(await prisma.file.count({ where: { folderId: folder.id } })).toBe(0);
    expect((await prisma.uploadRequest.findUniqueOrThrow({ where: { id: ur.id } })).uploadCount).toBe(0);

    const audits = await prisma.auditLog.findMany({
      where: { action: "VIRUS_DETECTED", targetId: folder.id },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].userId).toBeNull();
    expect(audits[0].ip).toBe("203.0.113.77");
    expect(audits[0].detail).toContain("kimlik.txt");
    expect(audits[0].detail).toContain(EICAR_SIGNATURE);

    // Tarayıcı erişilemezse 503 ve slot geri verilir
    process.env.CLAMAV_PORT = String(await getClosedPort());
    const downForm = new FormData();
    downForm.append("file", new File(["temiz"], "ok.txt", { type: "text/plain" }));
    const rDown = await postPublicUpload(
      new Request(`http://localhost/api/public/upload-requests/${ur.token}`, {
        method: "POST",
        headers: { "content-length": "512", "x-forwarded-for": "203.0.113.78" },
        body: downForm,
      }),
      { params: Promise.resolve({ token: ur.token }) }
    );
    expect(rDown.status).toBe(503);
    expect((await prisma.uploadRequest.findUniqueOrThrow({ where: { id: ur.id } })).uploadCount).toBe(0);
  });

  it("ZIP çıkarma (parçalı extract=true ve sürücüdeki mevcut ZIP): virüslü girdi 422 ile durdurulur", async () => {
    const clam = await startMockClamd();
    process.env.CLAMAV_HOST = clam.host;
    process.env.CLAMAV_PORT = String(clam.port);

    const user = await createTestUser();
    userIds.push(user.id);
    const folder = await createTestFolder({ ownerId: user.id });
    folderIds.push(folder.id);
    await loginAs(user);

    const zip = new AdmZip();
    zip.addFile("icerde.txt", Buffer.from(EICAR, "utf8"));
    const zipBuf = zip.toBuffer();

    // 1) Parçalı yükleme + extract: true
    const initRes = await postUploadInit(
      new Request("http://localhost/api/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "paket.zip", size: zipBuf.byteLength, folderId: folder.id, extract: true }),
      })
    );
    expect(initRes.status).toBe(201);
    const { id: sessionId } = (await initRes.json()) as { id: string };

    const chunkRes = await putUploadChunk(
      new Request(`http://localhost/api/uploads/${sessionId}/chunks/0`, {
        method: "PUT",
        body: new Uint8Array(zipBuf),
      }),
      { params: Promise.resolve({ id: sessionId, index: "0" }) }
    );
    expect(chunkRes.status).toBe(200);

    const completeRes = await postUploadComplete(
      new Request(`http://localhost/api/uploads/${sessionId}/complete`, { method: "POST" }),
      { params: Promise.resolve({ id: sessionId }) }
    );
    expect(completeRes.status).toBe(422);
    expect(await prisma.file.count({ where: { folderId: folder.id } })).toBe(0);

    // 2) Sürücüde zaten bulunan ZIP dosyasını çıkarma (POST /api/files/[id]/extract)
    const zipFile = await createTestFile({
      ownerId: user.id,
      folderId: folder.id,
      name: "mevcut.zip",
      size: BigInt(zipBuf.byteLength),
    });
    const version = await prisma.fileVersion.findUniqueOrThrow({ where: { id: zipFile.currentVersionId! } });
    extraStorageKeys.push(version.storageKey);
    await fs.mkdir(path.dirname(storagePathFor(version.storageKey)), { recursive: true });
    await fs.writeFile(storagePathFor(version.storageKey), zipBuf);

    const extractRes = await postFileExtract(
      new Request(`http://localhost/api/files/${zipFile.id}/extract`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
      { params: Promise.resolve({ id: zipFile.id }) }
    );
    expect(extractRes.status).toBe(422);
    // Boş kalan sarmalayıcı klasör temizlenmiş olmalı
    expect(await prisma.folder.count({ where: { parentId: folder.id } })).toBe(0);

    const audits = await prisma.auditLog.findMany({ where: { userId: user.id, action: "VIRUS_DETECTED" } });
    expect(audits).toHaveLength(2);
    expect(audits[0].detail).toContain("icerde.txt");
  });

  it("belge tarama (POST /api/files/scan): virüslü PDF 422 ile reddedilir, temiz tarama 200 döner", async () => {
    const clam = await startMockClamd();
    process.env.CLAMAV_HOST = clam.host;
    process.env.CLAMAV_PORT = String(clam.port);

    const user = await createTestUser();
    userIds.push(user.id);
    const folder = await createTestFolder({ ownerId: user.id });
    folderIds.push(folder.id);
    await loginAs(user);

    // Virüslü sayfa (JPEG COM segmentinde EICAR -> PDFKit ham JPEG'i PDF'e gömer)
    const infectedForm = new FormData();
    infectedForm.append("folderId", folder.id);
    infectedForm.append("name", "Tarama-Vir");
    infectedForm.append("ocr", "0");
    infectedForm.append("docx", "0");
    infectedForm.append("pages", new File([new Uint8Array(makeMinimalJpeg(EICAR))], "page-1.jpg", { type: "image/jpeg" }));

    const rBad = await postDocumentScan(
      new Request("http://localhost/api/files/scan", { method: "POST", body: infectedForm })
    );
    expect(rBad.status).toBe(422);
    expect(await prisma.file.count({ where: { folderId: folder.id } })).toBe(0);

    const audits = await prisma.auditLog.findMany({ where: { userId: user.id, action: "VIRUS_DETECTED" } });
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toContain("Tarama-Vir.pdf");

    // Temiz sayfa -> 200
    const cleanForm = new FormData();
    cleanForm.append("folderId", folder.id);
    cleanForm.append("name", "Tarama-Temiz");
    cleanForm.append("ocr", "0");
    cleanForm.append("docx", "0");
    cleanForm.append("pages", new File([new Uint8Array(makeMinimalJpeg())], "page-1.jpg", { type: "image/jpeg" }));

    const rOk = await postDocumentScan(
      new Request("http://localhost/api/files/scan", { method: "POST", body: cleanForm })
    );
    expect(rOk.status).toBe(200);
    expect(await prisma.file.count({ where: { folderId: folder.id } })).toBe(1);
  });

  it("OnlyOffice geri çağrısı: virüslü kaydedilmiş belge 422 ve { error: 1 } ile reddedilir, sürüm eklenmez", async () => {
    const clam = await startMockClamd();
    process.env.CLAMAV_HOST = clam.host;
    process.env.CLAMAV_PORT = String(clam.port);
    delete process.env.ONLYOFFICE_JWT_SECRET;

    // Document Server'ın indirme URL'sini taklit eden yerel HTTP sunucusu
    const docServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(EICAR);
    });
    await new Promise<void>((resolve) => docServer.listen(0, "127.0.0.1", resolve));
    const docPort = (docServer.address() as net.AddressInfo).port;
    closers.push(() => new Promise<void>((resolve) => docServer.close(() => resolve())));
    process.env.ONLYOFFICE_URL = `http://127.0.0.1:${docPort}`;

    const user = await createTestUser();
    userIds.push(user.id);
    const folder = await createTestFolder({ ownerId: user.id });
    folderIds.push(folder.id);
    const file = await createTestFile({ ownerId: user.id, folderId: folder.id, name: "sozlesme.docx", size: 32n });

    const token = await signOfficeContentToken({
      fileId: file.id,
      versionId: file.currentVersionId!,
      userId: user.id,
    });

    const cbRes = await postOfficeCallback(
      new Request(`http://localhost/api/files/${file.id}/office/callback?token=${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: 2, url: `http://127.0.0.1:${docPort}/saved.docx` }),
      }),
      { params: Promise.resolve({ id: file.id }) }
    );
    expect(cbRes.status).toBe(422);
    const cbBody = (await cbRes.json()) as { error: number; message?: string };
    expect(cbBody.error).toBe(1);
    expect(await prisma.fileVersion.count({ where: { fileId: file.id } })).toBe(1);

    const audits = await prisma.auditLog.findMany({
      where: { userId: user.id, action: "VIRUS_DETECTED", targetId: file.id },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toContain("sozlesme.docx");
  });
});
