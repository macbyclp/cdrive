import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { rateLimit } from "@/lib/rate-limit";
import { clientIp } from "@/lib/api-helpers";
import {
  authorizeFolderShareRequest,
  folderShareZipLimits,
  publicFolderShareErrorResponse,
  resolveFolderInSubtree,
  validateFolderShareLive,
} from "@/lib/folder-share";

/**
 * Herkese açık klasör paylaşımı bilgisi ve içerik listesi — oturum gerektirmez.
 *
 * - Parolalı ve kilit açılmamışsa (kök istekte) yalnız kilitli durum ve son tarih döner;
 *   klasör adı, içerik, kullanıcı bilgisi veya storageKey ASLA sızdırılmaz.
 * - `?folderId=` parametresi her istekte paylaşılan klasör ağacının içinde ve silinmemiş
 *   olduğu doğrulanır (IDOR koruması); breadcrumb paylaşılan kökten başlar.
 * - Parola URL'den ASLA okunmaz.
 */
export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  try {
    const { token } = await params;
    const ipKey = clientIp(req) ?? "unknown";
    if (!rateLimit(`fs-list:${token}:${ipKey}`, 60, 60_000) || !rateLimit(`fs-list-t:${token}`, 300, 60_000)) {
      return NextResponse.json({ error: "Çok fazla istek. Lütfen biraz bekleyin." }, { status: 429 });
    }

    const gate = await validateFolderShareLive(token);
    if (!gate.ok) {
      return NextResponse.json({ error: gate.error }, { status: gate.status });
    }

    const requestedFolderId = new URL(req.url).searchParams.get("folderId")?.trim() || null;

    const auth = await authorizeFolderShareRequest(req, gate.link, ipKey, {
      allowMissing: !requestedFolderId,
    });
    if (!auth.ok) {
      if (auth.missing && !requestedFolderId) {
        return NextResponse.json(
          {
            locked: true,
            requiresPassword: true,
            expiresAt: gate.link.expiresAt.toISOString(),
          },
          { headers: { "Cache-Control": "no-store" } }
        );
      }
      return NextResponse.json(
        { error: auth.error, ...(auth.status === 401 ? { requiresPassword: true } : {}) },
        { status: auth.status, headers: { "Cache-Control": "no-store" } }
      );
    }

    const targetFolderId = requestedFolderId ?? gate.link.folderId;
    const subtree = await resolveFolderInSubtree(gate.link.folderId, targetFolderId);
    if (!subtree.ok) {
      return NextResponse.json({ error: "Klasör bulunamadı" }, { status: 404 });
    }

    const [folders, files] = await Promise.all([
      prisma.folder.findMany({
        where: { parentId: targetFolderId, deletedAt: null },
        orderBy: { name: "asc" },
        select: { id: true, name: true, updatedAt: true },
      }),
      prisma.file.findMany({
        where: { folderId: targetFolderId, deletedAt: null, currentVersionId: { not: null } },
        orderBy: { name: "asc" },
        select: { id: true, name: true, mimeType: true, size: true, updatedAt: true },
      }),
    ]);

    const limits = folderShareZipLimits();

    return NextResponse.json(
      {
        locked: false,
        requiresPassword: !!gate.link.passwordHash,
        expiresAt: gate.link.expiresAt.toISOString(),
        rootFolder: { id: gate.folder.id, name: gate.folder.name },
        currentFolder: subtree.trail[subtree.trail.length - 1],
        breadcrumb: subtree.trail,
        folders: folders.map((f) => ({
          id: f.id,
          name: f.name,
          updatedAt: f.updatedAt.toISOString(),
        })),
        files: files.map((f) => ({
          id: f.id,
          name: f.name,
          mimeType: f.mimeType,
          size: f.size.toString(),
          updatedAt: f.updatedAt.toISOString(),
        })),
        zipLimits: {
          maxFiles: limits.maxFiles,
          maxBytes: limits.maxBytes,
        },
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    return publicFolderShareErrorResponse(err, "Klasör bilgisi alınamadı");
  }
}
