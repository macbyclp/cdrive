import { NextResponse } from "next/server";
import { Readable } from "stream";
import { logAudit } from "@/lib/audit";
import { rateLimit } from "@/lib/rate-limit";
import { clientIp } from "@/lib/api-helpers";
import { contentDisposition } from "@/lib/download-names";
import { buildArchive } from "@/lib/zip-pack";
import {
  authorizeFolderShareRequest,
  collectPublicFolderTree,
  publicFolderShareErrorResponse,
  resolveFolderInSubtree,
  validateFolderShareLive,
} from "@/lib/folder-share";

export const dynamic = "force-dynamic";
export const maxDuration = 600;

/**
 * Herkese açık paylaşılan klasörün tamamını (veya ağacı içindeki bir alt klasörü) akışlı ZIP olarak indirir.
 * Parola URL'de ASLA taşınmaz; dosya sayısı ve toplam boyut sınırları katı biçimde uygulanır.
 */
export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const requestedFolderId = new URL(req.url).searchParams.get("folderId")?.trim() || null;
  return serveZip(req, token, { requestedFolderId });
}

export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const body = (await req.json().catch(() => ({}))) as { password?: unknown; folderId?: unknown };
  const bodyPassword = typeof body.password === "string" ? body.password : undefined;
  const requestedFolderId =
    typeof body.folderId === "string" && body.folderId.trim()
      ? body.folderId.trim()
      : new URL(req.url).searchParams.get("folderId")?.trim() || null;
  return serveZip(req, token, { bodyPassword, requestedFolderId });
}

async function serveZip(
  req: Request,
  token: string,
  opts: { bodyPassword?: string; requestedFolderId?: string | null }
) {
  try {
    const ip = clientIp(req);
    const ipKey = ip ?? "unknown";
    if (!rateLimit(`fs-zip:${token}:${ipKey}`, 10, 60_000) || !rateLimit(`fs-zip-t:${token}`, 40, 600_000)) {
      return NextResponse.json({ error: "Çok fazla istek. Lütfen biraz bekleyin." }, { status: 429 });
    }

    const gate = await validateFolderShareLive(token);
    if (!gate.ok) {
      return NextResponse.json({ error: gate.error }, { status: gate.status });
    }

    const auth = await authorizeFolderShareRequest(req, gate.link, ipKey, {
      bodyPassword: opts.bodyPassword,
    });
    if (!auth.ok) {
      return NextResponse.json(
        { error: auth.error, ...(auth.status === 401 ? { requiresPassword: true } : {}) },
        { status: auth.status, headers: { "Cache-Control": "no-store" } }
      );
    }

    let targetId = gate.folder.id;
    let targetName = gate.folder.name;
    if (opts.requestedFolderId && opts.requestedFolderId !== gate.folder.id) {
      const subtree = await resolveFolderInSubtree(gate.link.folderId, opts.requestedFolderId);
      if (!subtree.ok) {
        return NextResponse.json({ error: "Klasör bulunamadı" }, { status: 404 });
      }
      const leaf = subtree.trail[subtree.trail.length - 1];
      targetId = leaf.id;
      targetName = leaf.name;
    }

    const { entries } = await collectPublicFolderTree(targetId);
    const { stream } = buildArchive(entries);

    await logAudit({
      userId: null,
      ip,
      action: "FOLDER_SHARE_DOWNLOAD",
      targetType: "folder",
      targetId,
      detail: `klasör paylaşım linki (zip, ${entries.length} dosya): ${token}`,
    });

    return new Response(Readable.toWeb(stream) as unknown as ReadableStream, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": contentDisposition("attachment", `${targetName}.zip`),
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return publicFolderShareErrorResponse(err, "ZIP arşivi oluşturulamadı");
  }
}
