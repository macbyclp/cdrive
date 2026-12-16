import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { verifyPassword } from "@/lib/auth";
import { assertQuota } from "@/lib/access";
import { assertFilePolicy } from "@/lib/policy";
import { validFileName } from "@/lib/agent-upload";
import { uniqueFileName } from "@/lib/file-names";
import { createFileFromBuffer } from "@/lib/file-versions";
import { extractSearchText } from "@/lib/text-extract";
import { notifyIfQuotaWarning } from "@/lib/quota-notify";
import { notifyUser } from "@/lib/notify";
import { logAudit } from "@/lib/audit";
import { rateLimit } from "@/lib/rate-limit";
import { clientIp } from "@/lib/api-helpers";
import {
  claimUploadSlot,
  contentLengthHeaderLimit,
  decodePasswordHeader,
  effectiveMaxFileBytes,
  isUploadPasswordRateLimited,
  parseContentLength,
  publicUploadErrorResponse,
  recordUploadPasswordFailure,
  releaseUploadSlot,
  remainingUploadSlots,
  UPLOAD_REQUEST_MAX_FILE_BYTES,
  validateUploadRequestLive,
} from "@/lib/upload-request";

/**
 * Herkese açık dosya isteği bilgisi — oturum gerektirmez.
 * Yalnız başlık, not, son tarih, parola gereksinimi, kalan dosya sayısı ve boyut sınırı döner;
 * klasör adı, içerik, kullanıcı bilgisi veya iç kimlikler ASLA sızdırılmaz.
 */
export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  try {
    const { token } = await params;
    const ipKey = clientIp(req) ?? "unknown";
    if (!rateLimit(`ur-info:${token}:${ipKey}`, 60, 60_000) || !rateLimit(`ur-info-t:${token}`, 300, 60_000)) {
      return NextResponse.json({ error: "Çok fazla istek. Lütfen biraz bekleyin." }, { status: 429 });
    }

    const gate = await validateUploadRequestLive(token);
    if (!gate.ok) {
      return NextResponse.json({ error: gate.error }, { status: gate.status });
    }

    const settings = await prisma.systemSettings.findUnique({
      where: { id: 1 },
      select: { maxFileSizeBytes: true },
    });

    return NextResponse.json(
      {
        title: gate.request.title,
        note: gate.request.note,
        expiresAt: gate.request.expiresAt.toISOString(),
        requiresPassword: !!gate.request.passwordHash,
        remainingFiles: remainingUploadSlots(gate.request),
        maxFileSizeBytes: effectiveMaxFileBytes(settings?.maxFileSizeBytes),
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    console.error(err);
    return NextResponse.json({ error: "Bağlantı bilgisi alınamadı" }, { status: 500 });
  }
}

/**
 * Herkese açık tek-dosya yükleme uç noktası (multipart/form-data).
 * Parola yalnızca `x-upload-password` başlığından (URL-encoded) okunur; URL'de asla taşınmaz.
 */
export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  try {
    const { token } = await params;
    const ip = clientIp(req);
    const ipKey = ip ?? "unknown";

    // Hız sınırı: IP+token ve token bazında.
    if (!rateLimit(`ur-up:${token}:${ipKey}`, 60, 60_000) || !rateLimit(`ur-up-t:${token}`, 240, 600_000)) {
      return NextResponse.json({ error: "Çok fazla istek. Lütfen biraz bekleyin." }, { status: 429 });
    }

    // Gövde okunmadan önce content-length zorunluluğu ve üst sınır kontrolü (100 MB + 64 KB multipart payı).
    const contentLength = parseContentLength(req.headers.get("content-length"));
    if (contentLength === null) {
      return NextResponse.json({ error: "Content-Length başlığı gerekli" }, { status: 411 });
    }
    if (contentLength > contentLengthHeaderLimit(UPLOAD_REQUEST_MAX_FILE_BYTES)) {
      return NextResponse.json({ error: "Dosya boyutu sınırı aşıldı" }, { status: 413 });
    }

    // Her yüklemede yeniden kontrol: iptal, süre, limit, klasör aktifliği, oluşturan aktif + EDIT yetkili.
    const gate = await validateUploadRequestLive(token);
    if (!gate.ok) {
      return NextResponse.json({ error: gate.error }, { status: gate.status });
    }
    const { request, creator } = gate;

    // Parola kontrolü (ayrı hız sınırıyla; yalnızca x-upload-password başlığından).
    if (request.passwordHash) {
      if (isUploadPasswordRateLimited(token, ipKey)) {
        return NextResponse.json({ error: "Çok fazla deneme. Lütfen biraz bekleyin." }, { status: 429 });
      }
      const decoded = decodePasswordHeader(req.headers.get("x-upload-password"));
      if (!decoded.ok || !decoded.password || !(await verifyPassword(decoded.password, request.passwordHash))) {
        recordUploadPasswordFailure(token, ipKey);
        return NextResponse.json({ error: "Şifre gerekli veya hatalı", requiresPassword: true }, { status: 401 });
      }
    }

    // Yönetici sistem ayarı daha düşükse gövde okunmadan önce ona göre de kontrol et.
    const settings = await prisma.systemSettings.findUnique({
      where: { id: 1 },
      select: { maxFileSizeBytes: true },
    });
    const maxFileBytes = effectiveMaxFileBytes(settings?.maxFileSizeBytes);
    if (contentLength > contentLengthHeaderLimit(maxFileBytes)) {
      return NextResponse.json({ error: "Dosya boyutu sınırı aşıldı" }, { status: 413 });
    }

    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return NextResponse.json({ error: "Geçersiz dosya yükleme isteği" }, { status: 400 });
    }

    // İstek başına kesinlikle tek dosya.
    const uploadedFiles = Array.from(form.values()).filter((v): v is File => v instanceof File);
    if (uploadedFiles.length === 0) {
      return NextResponse.json({ error: "Dosya bulunamadı" }, { status: 400 });
    }
    if (uploadedFiles.length > 1) {
      return NextResponse.json({ error: "Her istekte yalnız bir dosya yüklenebilir" }, { status: 400 });
    }

    const file = uploadedFiles[0];
    const rawName = file.name.trim();
    if (!validFileName(rawName)) {
      return NextResponse.json({ error: "Geçersiz dosya adı" }, { status: 400 });
    }
    if (file.size === 0) {
      return NextResponse.json({ error: "Dosya boş" }, { status: 400 });
    }
    if (file.size > maxFileBytes) {
      return NextResponse.json({ error: "Dosya boyutu sınırı aşıldı" }, { status: 413 });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    if (buffer.byteLength === 0) {
      return NextResponse.json({ error: "Dosya boş" }, { status: 400 });
    }
    if (buffer.byteLength > maxFileBytes) {
      return NextResponse.json({ error: "Dosya boyutu sınırı aşıldı" }, { status: 413 });
    }

    const size = BigInt(buffer.byteLength);
    await assertFilePolicy(rawName, size);

    // maxFiles slotunu tek SQL UPDATE ile atomik ayır; yükleme başarısız olursa geri ver.
    const claimed = await claimUploadSlot(request.id);
    if (!claimed) {
      return NextResponse.json({ error: "Dosya yükleme limitine ulaşıldı" }, { status: 410 });
    }

    let createdId: string;
    let finalName: string;
    try {
      // Diske yazmadan önce erken kota kontrolü (asıl kilitli kontrol createFileFromBuffer içinde yapılır).
      await assertQuota(creator, size);
      // Var olan dosyanın üzerine ASLA yazma ve yeni sürüm oluşturma; çakışmada "ad (2).uzantı".
      finalName = await uniqueFileName(request.folderId, rawName);
      const mimeType = file.type || "application/octet-stream";
      const searchText = await extractSearchText(buffer, mimeType);
      const created = await createFileFromBuffer({
        name: finalName,
        mimeType,
        folderId: request.folderId,
        ownerId: creator.id,
        uploaderId: creator.id,
        buffer,
        searchText,
        auditUserId: null,
        auditIp: ip,
        auditSource: `dosya isteği: ${request.title}`,
      });
      createdId = created.id;
    } catch (err) {
      await releaseUploadSlot(request.id);
      throw err;
    }

    await Promise.all([
      notifyIfQuotaWarning(creator.id),
      logAudit({
        userId: null,
        ip,
        action: "UPLOAD_REQUEST_UPLOAD",
        targetType: "file",
        targetId: createdId,
        detail: `${finalName} (dosya isteği: ${request.title})`,
      }),
      notifyUser({
        userId: creator.id,
        type: "UPLOAD_REQUEST_RECEIVED",
        message: `"${request.title}" dosya isteğine "${finalName}" yüklendi`,
        targetType: "folder",
        targetId: request.folderId,
      }),
    ]);

    const fresh = await prisma.uploadRequest.findUnique({
      where: { id: request.id },
      select: { maxFiles: true, uploadCount: true },
    });

    // Yanıtta klasör adı, içerik, kullanıcı bilgisi, dosya kimliği veya çakışma sonrası ad sızdırılmaz.
    return NextResponse.json(
      {
        ok: true,
        remainingFiles: fresh ? remainingUploadSlots(fresh) : 0,
      },
      { status: 201 }
    );
  } catch (err) {
    return publicUploadErrorResponse(err);
  }
}
