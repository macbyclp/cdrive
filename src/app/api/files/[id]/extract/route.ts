import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireUser } from "@/lib/auth";
import { canAccessFile, canAccessFolder } from "@/lib/access";
import { clientIp, errorResponse, limitOr429 } from "@/lib/api-helpers";
import { storagePathFor } from "@/lib/storage";
import { extractZipToFolder } from "@/lib/zip-extract";
import { validFileName } from "@/lib/agent-upload";
import { firstFreeName } from "@/lib/file-names";

export const dynamic = "force-dynamic";
export const maxDuration = 900;

const schema = z.object({ folderId: z.string().nullable().optional() });

/**
 * Sürücüdeki bir .zip dosyasının içeriğini, zip'in adıyla yeni bir klasöre çıkarır (akışlı; bellek kullanmaz).
 * Hedef klasör verilmezse zip'in bulunduğu klasör kullanılır.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const limited = limitOr429("zip-extract", user.id, 10, 60_000);
    if (limited) return limited;
    const { id } = await params;
    const body = schema.parse(await req.json().catch(() => ({})));

    if (!(await canAccessFile(user, id, "VIEW"))) return NextResponse.json({ error: "Bu dosyaya erişim izniniz yok" }, { status: 403 });
    const file = await prisma.file.findUnique({ where: { id }, include: { currentVersion: true } });
    if (!file || file.deletedAt || !file.currentVersion) return NextResponse.json({ error: "Dosya bulunamadı" }, { status: 404 });
    if (!file.name.toLowerCase().endsWith(".zip")) return NextResponse.json({ error: "Yalnızca .zip dosyaları çıkarılabilir" }, { status: 400 });

    const destParent = body.folderId === undefined ? file.folderId : body.folderId;
    if (destParent && !(await canAccessFolder(user, destParent, "EDIT"))) {
      return NextResponse.json({ error: "Bu klasöre dosya çıkarma izniniz yok" }, { status: 403 });
    }

    // Sarmalayıcı klasör: zip adı (çakışırsa " (2)"…) — arşivin içeriği mevcut dosyaların arasına dağılmasın.
    let base = file.name.replace(/\.zip$/i, "").trim();
    if (!validFileName(base)) base = "Cdrive-arsiv";
    const folderName = await firstFreeName(
      base,
      async (candidate) => !!(await prisma.folder.findFirst({ where: { name: candidate, parentId: destParent, deletedAt: null, ...(destParent === null ? { ownerId: user.id } : {}) } })),
      { withExt: false },
    );
    const parent = destParent ? await prisma.folder.findUnique({ where: { id: destParent } }) : null;
    const wrapper = await prisma.folder.create({
      data: { name: folderName, parentId: destParent, ownerId: user.id, departmentId: parent?.departmentId ?? (user.role === "MANAGER" ? user.departmentId : null) },
    });

    try {
      const result = await extractZipToFolder({
        user,
        zipPath: storagePathFor(file.currentVersion.storageKey),
        zipName: file.name,
        rootFolderId: wrapper.id,
        ip: clientIp(req),
      });
      return NextResponse.json({ folderId: wrapper.id, folderName, ...result });
    } catch (extractErr) {
      const [fileCount, childCount] = await Promise.all([
        prisma.file.count({ where: { folderId: wrapper.id } }),
        prisma.folder.count({ where: { parentId: wrapper.id } }),
      ]);
      if (fileCount === 0 && childCount === 0) {
        await prisma.folder.delete({ where: { id: wrapper.id } }).catch(() => {});
      }
      throw extractErr;
    }
  } catch (err) {
    return errorResponse(err);
  }
}
