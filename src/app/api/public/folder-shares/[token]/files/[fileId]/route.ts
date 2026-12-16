import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { serveStoredFile } from "@/lib/http-range";
import { isRangeContinuation } from "@/lib/share";
import { logAudit } from "@/lib/audit";
import { rateLimit } from "@/lib/rate-limit";
import { clientIp } from "@/lib/api-helpers";
import { contentDisposition } from "@/lib/download-names";
import {
  authorizeFolderShareRequest,
  publicFolderShareErrorResponse,
  resolveFolderInSubtree,
  validateFolderShareLive,
} from "@/lib/folder-share";

/**
 * Herkese açık klasör paylaşımı içinden tek dosya indirme uç noktası.
 * Parola URL'den ASLA kabul edilmez: imzalı HttpOnly kilit çerezi, `x-folder-share-password`
 * başlığı veya POST gövdesi (`{ password }`) kullanılır.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ token: string; fileId: string }> }
) {
  const { token, fileId } = await params;
  return serveFile(req, token, fileId);
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ token: string; fileId: string }> }
) {
  const { token, fileId } = await params;
  const body = (await req.json().catch(() => ({}))) as { password?: unknown };
  const bodyPassword = typeof body.password === "string" ? body.password : undefined;
  return serveFile(req, token, fileId, bodyPassword);
}

async function serveFile(req: Request, token: string, fileId: string, bodyPassword?: string) {
  try {
    const ip = clientIp(req);
    const ipKey = ip ?? "unknown";
    if (!rateLimit(`fs-dl:${token}:${ipKey}`, 60, 60_000) || !rateLimit(`fs-dl-t:${token}`, 300, 60_000)) {
      return NextResponse.json({ error: "Çok fazla istek. Lütfen biraz bekleyin." }, { status: 429 });
    }

    const gate = await validateFolderShareLive(token);
    if (!gate.ok) {
      return NextResponse.json({ error: gate.error }, { status: gate.status });
    }

    const auth = await authorizeFolderShareRequest(req, gate.link, ipKey, { bodyPassword });
    if (!auth.ok) {
      return NextResponse.json(
        { error: auth.error, ...(auth.status === 401 ? { requiresPassword: true } : {}) },
        { status: auth.status, headers: { "Cache-Control": "no-store" } }
      );
    }

    const file = await prisma.file.findUnique({
      where: { id: fileId },
      select: {
        id: true,
        name: true,
        mimeType: true,
        folderId: true,
        deletedAt: true,
        currentVersion: { select: { storageKey: true } },
      },
    });

    if (!file || file.deletedAt || !file.folderId || !file.currentVersion) {
      return NextResponse.json({ error: "Dosya bulunamadı" }, { status: 404 });
    }

    // IDOR koruması: dosya gerçekten paylaşılan klasör ağacının içinde ve aradaki tüm klasörler silinmemiş olmalı.
    const inTree = await resolveFolderInSubtree(gate.link.folderId, file.folderId);
    if (!inTree.ok) {
      return NextResponse.json({ error: "Dosya bulunamadı" }, { status: 404 });
    }

    if (!isRangeContinuation(req.headers.get("range"))) {
      await logAudit({
        userId: null,
        ip,
        action: "FOLDER_SHARE_DOWNLOAD",
        targetType: "file",
        targetId: file.id,
        detail: `klasör paylaşım linki: ${token} (${file.name})`,
      });
    }

    return serveStoredFile(req, {
      storageKey: file.currentVersion.storageKey,
      contentType: file.mimeType || "application/octet-stream",
      headers: {
        "Content-Disposition": contentDisposition("attachment", file.name),
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return publicFolderShareErrorResponse(err, "Dosya indirilemedi");
  }
}
