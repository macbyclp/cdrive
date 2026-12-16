import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { clientIp, errorResponse, limitOr429 } from "@/lib/api-helpers";
import { prisma } from "@/lib/prisma";
import { canAccessFile } from "@/lib/access";
import { AgentUploadError, AgentVersionConflict, MAX_SESSION_SYNC_BYTES, uploadFileVersion } from "@/lib/agent-upload";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** Masaüstü uygulaması (oturum çerezi): dosya üst verisi. VIEW yetkisi gerekir; yoksa/çöpteyse 404. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const limited = limitOr429("file-sync-meta", user.id, 300, 60_000);
    if (limited) return limited;
    const { id } = await params;
    const file = await prisma.file.findUnique({ where: { id } });
    if (!file || file.deletedAt || !(await canAccessFile(user, id, "VIEW"))) return NextResponse.json({ error: "Dosya bulunamadı" }, { status: 404 });
    return NextResponse.json({
      id: file.id,
      name: file.name,
      folderId: file.folderId,
      size: Number(file.size),
      updatedAt: file.updatedAt,
      currentVersionId: file.currentVersionId,
    });
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * Masaüstü uygulaması (oturum çerezi): var olan dosyaya yeni SÜRÜM yükler (multipart: file, expectedVersionId?).
 * expectedVersionId güncel sürümden farklıysa 409 {error, currentVersionId} döner ve hiçbir şey yazılmaz.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const limited = limitOr429("upload", user.id, 300, 60_000);
    if (limited) return limited;
    // Content-Length zorunlu: yoksa formData() gövdeyi sınırsız belleğe alırdı (ajan sürüm ucuyla aynı gerekçe).
    const lenHeader = req.headers.get("content-length");
    const declared = lenHeader === null || lenHeader.trim() === "" ? NaN : Number(lenHeader);
    if (!Number.isFinite(declared) || declared < 0) return NextResponse.json({ error: "Content-Length başlığı gerekli" }, { status: 411 });
    if (declared > MAX_SESSION_SYNC_BYTES + 1_000_000) return NextResponse.json({ error: "Dosya çok büyük" }, { status: 413 });

    const { id } = await params;
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) return NextResponse.json({ error: "file alanı gerekli (multipart)" }, { status: 400 });
    const expectedRaw = form.get("expectedVersionId");
    const result = await uploadFileVersion({
      user,
      fileId: id,
      mimeType: file.type || "application/octet-stream",
      buffer: Buffer.from(await file.arrayBuffer()),
      expectedVersionId: typeof expectedRaw === "string" && expectedRaw ? expectedRaw : null,
      auditDetailPrefix: "Masaüstü eşitleme — ",
      maxBytes: MAX_SESSION_SYNC_BYTES,
      ip: clientIp(req),
    });
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    if (err instanceof AgentVersionConflict) return NextResponse.json({ error: err.message, currentVersionId: err.currentVersionId }, { status: 409 });
    if (err instanceof AgentUploadError) return NextResponse.json({ error: err.message }, { status: err.status });
    return errorResponse(err);
  }
}
