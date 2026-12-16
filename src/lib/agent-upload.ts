// Yapay zekâ aracının kullanıcı adına yüklediği dosya: normal yüklemeyle AYNI kurallar (klasör yetkisi, politika, kota,
// aynı adlıysa yeni sürüm, denetim kaydı) + kullanıcıya "AI_UPLOAD" bildirimi (masaüstü uygulaması bunu tepsi balonuna çevirir).

import { NAME_MAX_LEN } from "@/lib/name-limits";
import type { User } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { assertQuota, canAccessFile, canAccessFolder } from "@/lib/access";
import { assertFilePolicy } from "@/lib/policy";
import { createFileFromBuffer, saveNewFileVersion } from "@/lib/file-versions";
import { extractSearchText } from "@/lib/text-extract";
import { notifyIfQuotaWarning } from "@/lib/quota-notify";
import { notifyUser } from "@/lib/notify";
import { logAudit } from "@/lib/audit";

export class AgentUploadError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export const MAX_AGENT_UPLOAD_BYTES = (Number(process.env.AGENT_MAX_UPLOAD_MB) > 0 ? Number(process.env.AGENT_MAX_UPLOAD_MB) : 100) * 1024 * 1024;

// Dosya adında yol ayırıcı, Windows'ta yasak karakterler ve kontrol karakterleri olamaz.
const FORBIDDEN_CHARS = String.fromCharCode(92) + "/:*?" + String.fromCharCode(34) + "<>|";

export { NAME_MAX_LEN };

export function validFileName(name: string): boolean {
  const n = name.trim();
  if (!n || name.length > NAME_MAX_LEN || n === "." || n === "..") return false;
  for (const ch of n) {
    if (FORBIDDEN_CHARS.includes(ch) || ch.charCodeAt(0) < 32) return false;
  }
  return true;
}

/** Kullanıcıya "AI_UPLOAD" bildirimi: tek istekli ve parçalı ajan yüklemeleri aynı metni kullanır. */
export async function notifyAgentUpload(opts: { userId: string; agent: string; name: string; versioned: boolean; folderId: string | null }) {
  const { userId, agent, name, versioned, folderId } = opts;
  await notifyUser({
    userId,
    type: "AI_UPLOAD",
    message: versioned ? `${agent} "${name}" dosyasının yeni sürümünü yükledi` : `${agent} sürücünüze "${name}" yükledi`,
    // Tıklayınca dosyanın bulunduğu klasör açılır (kökteyse sürücü ana sayfası).
    targetType: folderId ? "folder" : "drive_root",
    targetId: folderId,
  });
}

export async function agentUpload(opts: {
  user: User;
  agent: string;
  name: string;
  mimeType: string;
  buffer: Buffer;
  folderId: string | null;
  ip?: string | null;
}) {
  const { user, agent, buffer, folderId, ip } = opts;
  const name = opts.name.trim();
  if (!validFileName(name)) throw new AgentUploadError("Geçersiz dosya adı");
  if (buffer.byteLength === 0) throw new AgentUploadError("Dosya boş");
  if (buffer.byteLength > MAX_AGENT_UPLOAD_BYTES) throw new AgentUploadError("Dosya çok büyük", 413);
  if (folderId && !(await canAccessFolder(user, folderId, "EDIT"))) throw new AgentUploadError("Bu klasöre yükleme izniniz yok", 403);

  const size = BigInt(buffer.byteLength);
  await assertFilePolicy(name, size);

  // Kökte yalnızca kullanıcının KENDİ aynı adlı dosyası eşleşir (başkasının kök dosyasının üzerine yazılmaz).
  const existing = await prisma.file.findFirst({
    where: { folderId, name, deletedAt: null, ...(folderId === null ? { ownerId: user.id } : {}) },
  });

  let fileId: string;
  let versionId: string | null;
  let versioned = false;
  if (existing) {
    if (!(await canAccessFile(user, existing.id, "EDIT"))) throw new AgentUploadError("Aynı adlı dosyayı değiştirme izniniz yok", 403);
    const { file, version } = await saveNewFileVersion(existing, buffer, user.id, {
      mimeType: opts.mimeType || existing.mimeType,
      auditIp: ip ?? null,
      auditSource: agent,
    });
    fileId = file.id;
    versionId = version.id;
    versioned = true;
  } else {
    await assertQuota(user, size);
    const searchText = await extractSearchText(buffer, opts.mimeType);
    const file = await createFileFromBuffer({
      name,
      mimeType: opts.mimeType,
      folderId,
      ownerId: user.id,
      buffer,
      searchText,
      auditIp: ip ?? null,
      auditSource: agent,
    });
    fileId = file.id;
    versionId = file.currentVersionId;
    await notifyIfQuotaWarning(user.id);
  }

  await logAudit({ userId: user.id, action: "UPLOAD", targetType: "file", targetId: fileId, detail: `${name} (${agent})` });
  await notifyAgentUpload({ userId: user.id, agent, name, versioned, folderId });
  return { id: fileId, name, size: buffer.byteLength, versioned, folderId, versionId };
}

/** Hata gövdesine ek alan (ör. 409'da currentVersionId) taşıyabilen ajan hatası. */
export class AgentVersionConflict extends AgentUploadError {
  currentVersionId: string | null;
  constructor(currentVersionId: string | null) {
    super("Dosya Cdrive'da başka biri tarafından değiştirilmiş", 409);
    this.currentVersionId = currentVersionId;
  }
}

/** Oturum (çerez) ile masaüstü eşitlemede tek istekte kabul edilen en büyük dosya: next.config proxyClientMaxBodySize ile aynı (200 MB). */
export const MAX_SESSION_SYNC_BYTES = 200 * 1024 * 1024;

/**
 * Var olan bir dosyanın YENİ SÜRÜMÜNÜ yükler (masaüstü eşitleme; ajan ve oturum uçları ortak kullanır). Dosya adı değişmez.
 * Yetki: EDIT. Görme yetkisi bile yoksa dosyanın varlığı sızmasın diye 404; yalnız görüntüleme yetkisi → 403.
 * expectedVersionId verilmişse ve dosyanın güncel sürümüyle uyuşmuyorsa AgentVersionConflict (409) — üzerine yazılmaz.
 * Bildirim (AI_UPLOAD) gönderilmez: her kaydetmede bildirim yağmuru olmasın; denetim kaydı saveNewFileVersion'da yazılır.
 */
export async function uploadFileVersion(opts: {
  user: User;
  fileId: string;
  mimeType: string;
  buffer: Buffer;
  expectedVersionId: string | null;
  auditDetailPrefix: string;
  maxBytes?: number;
  ip?: string | null;
}) {
  const { user, fileId, buffer, expectedVersionId } = opts;
  const existing = await prisma.file.findUnique({ where: { id: fileId } });
  if (!existing || existing.deletedAt || !(await canAccessFile(user, fileId, "VIEW"))) throw new AgentUploadError("Dosya bulunamadı", 404);
  if (!(await canAccessFile(user, fileId, "EDIT"))) throw new AgentUploadError("Bu dosyayı değiştirme izniniz yok", 403);
  if (buffer.byteLength === 0) throw new AgentUploadError("Dosya boş");
  if (buffer.byteLength > (opts.maxBytes ?? MAX_AGENT_UPLOAD_BYTES)) throw new AgentUploadError("Dosya çok büyük", 413);
  if (expectedVersionId && existing.currentVersionId !== expectedVersionId) throw new AgentVersionConflict(existing.currentVersionId);
  await assertFilePolicy(existing.name, BigInt(buffer.byteLength));

  try {
    const { file, version } = await saveNewFileVersion(existing, buffer, user.id, {
      mimeType: opts.mimeType || existing.mimeType,
      auditDetailPrefix: opts.auditDetailPrefix,
      expectedVersionId,
      auditIp: opts.ip ?? null,
    });
    return { id: file.id, name: file.name, versionId: version.id, size: buffer.byteLength, updatedAt: file.updatedAt };
  } catch (e) {
    // Kontrol ile yazma arasındaki yarış: işlem içindeki 409'u da aynı biçimde döndür.
    const err = e as { status?: number; currentVersionId?: string | null };
    if (err.status === 409) throw new AgentVersionConflict(err.currentVersionId ?? null);
    throw e;
  }
}

/** Ajan (cdrv_ anahtarı) için ince sarmalayıcı: denetim kaydı öneki "<ajan> (eşitleme) — ". */
export async function agentUploadVersion(opts: {
  user: User;
  agent: string;
  fileId: string;
  mimeType: string;
  buffer: Buffer;
  expectedVersionId: string | null;
  ip?: string | null;
}) {
  const { agent, ...rest } = opts;
  return uploadFileVersion({ ...rest, auditDetailPrefix: `${agent} (eşitleme) — ` });
}
