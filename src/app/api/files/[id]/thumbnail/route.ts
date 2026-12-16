import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireUser } from "@/lib/auth";
import { canAccessFile } from "@/lib/access";
import { errorResponse } from "@/lib/api-helpers";
import {
  isThumbnailImageMime,
  THUMBNAIL_CACHE_CONTROL,
  THUMBNAIL_MAX_SOURCE_BYTES,
} from "@/lib/thumbnail-meta";
import { getOrCreateThumbnail } from "@/lib/thumbnail";

/**
 * Görsel dosyaları (JPEG, PNG, WebP, GIF) için küçük resim döndürür.
 * Oturum + VIEW yetkisi zorunludur; sonuç sürüm kimliğine göre STORAGE_ROOT altında önbelleklenir.
 * SVG, desteklenmeyen türler, sınır dışı boyut/piksel ve bozuk dosyalarda 404 döner.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const user = await requireUser();

    const ok = await canAccessFile(user, id, "VIEW");
    if (!ok) {
      return NextResponse.json({ error: "Bu dosyaya erişiminiz yok" }, { status: 403 });
    }

    const file = await prisma.file.findUnique({
      where: { id },
      include: { currentVersion: true },
    });
    if (!file || file.deletedAt || !file.currentVersion) {
      return NextResponse.json({ error: "Dosya bulunamadı" }, { status: 404 });
    }

    // Yalnız JPEG, PNG, WebP ve GIF desteklenir; SVG ve diğer türler asla işlenmez.
    if (!isThumbnailImageMime(file.mimeType)) {
      return NextResponse.json({ error: "Bu dosya türü için küçük resim desteklenmiyor" }, { status: 404 });
    }

    if (file.size <= 0n || file.size > BigInt(THUMBNAIL_MAX_SOURCE_BYTES)) {
      return NextResponse.json({ error: "Küçük resim oluşturulamadı" }, { status: 404 });
    }

    const versionId = file.currentVersion.id;
    const thumb = await getOrCreateThumbnail({
      versionId,
      storageKey: file.currentVersion.storageKey,
      mimeType: file.mimeType,
    });
    if (!thumb) {
      return NextResponse.json({ error: "Küçük resim oluşturulamadı" }, { status: 404 });
    }

    const etag = `"thumb-${versionId}"`;
    const headers: Record<string, string> = {
      "Cache-Control": THUMBNAIL_CACHE_CONTROL,
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
      "X-Cdrive-Version-Id": versionId,
    };

    if (req.headers.get("if-none-match") === etag) {
      return new Response(null, { status: 304, headers });
    }

    return new Response(new Uint8Array(thumb), {
      status: 200,
      headers: {
        ...headers,
        "Content-Type": "image/webp",
        "Content-Length": String(thumb.byteLength),
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}
