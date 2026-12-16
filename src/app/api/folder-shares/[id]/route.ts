import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireUser } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { errorResponse, clientIp } from "@/lib/api-helpers";

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const user = await requireUser();

    const record = await prisma.folderShareLink.findUnique({
      where: { id },
      include: { folder: { select: { ownerId: true } } },
    });
    if (!record) {
      return NextResponse.json({ error: "Bulunamadı" }, { status: 404 });
    }
    if (record.createdById !== user.id && user.role !== "ADMIN" && record.folder.ownerId !== user.id) {
      return NextResponse.json({ error: "Yetkiniz yok" }, { status: 403 });
    }

    await prisma.folderShareLink.update({ where: { id }, data: { revoked: true } });

    await logAudit({
      userId: user.id,
      ip: clientIp(req),
      action: "FOLDER_SHARE_REVOKE",
      targetType: "folder",
      targetId: record.folderId,
      detail: record.token,
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err);
  }
}
