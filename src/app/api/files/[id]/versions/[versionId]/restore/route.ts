import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireUser } from "@/lib/auth";
import { canAccessFile } from "@/lib/access";
import { logAudit } from "@/lib/audit";
import { errorResponse } from "@/lib/api-helpers";
import { readFile } from "@/lib/storage";
import { extractSearchText } from "@/lib/text-extract";

const SEARCH_TEXT_MAX_BYTES = 25 * 1024 * 1024; // bundan büyük dosyadan metin çıkarılmaz

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string; versionId: string }> }
) {
  try {
    const { id, versionId } = await params;
    const user = await requireUser();
    const ok = await canAccessFile(user, id, "EDIT");
    if (!ok) return NextResponse.json({ error: "Yetkiniz yok" }, { status: 403 });

    const file = await prisma.file.findUnique({ where: { id }, select: { deletedAt: true, mimeType: true } });
    if (!file || file.deletedAt) return NextResponse.json({ error: "Dosya bulunamadı" }, { status: 404 });

    const version = await prisma.fileVersion.findUnique({ where: { id: versionId } });
    if (!version || version.fileId !== id) {
      return NextResponse.json({ error: "Versiyon bulunamadı" }, { status: 404 });
    }

    // Tam metin arama içeriği geri yüklenen sürümden yeniden çıkarılır; aksi halde arama artık güncel
    // olmayan içeriği bulurdu. FileVersion mimeType saklamaz, dosyanın mevcut mimeType'ı kullanılır.
    let searchText: string | null = null;
    if (version.size <= BigInt(SEARCH_TEXT_MAX_BYTES)) {
      searchText = await extractSearchText(await readFile(version.storageKey), file.mimeType).catch(() => null);
    }

    // Kota: tüm sürümler zaten kotaya sayıldığı için eski bir sürümü güncel yapmak kullanımı DEĞİŞTİRMEZ.
    const updated = await prisma.file.update({
      where: { id },
      data: { currentVersionId: version.id, size: version.size, searchText },
    });
    await logAudit({
      userId: user.id,
      action: "RESTORE",
      targetType: "file",
      targetId: id,
      detail: `v${version.versionNo} geri yüklendi`,
    });
    return NextResponse.json({ ...updated, size: updated.size.toString(), searchText: undefined });
  } catch (err) {
    return errorResponse(err);
  }
}
