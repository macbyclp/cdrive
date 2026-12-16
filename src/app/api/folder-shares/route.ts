import { NextResponse } from "next/server";
import { z } from "zod";
import { randomBytes } from "crypto";
import { prisma } from "@/lib/prisma";
import { requireUser, hashPassword } from "@/lib/auth";
import { canAccessFolder, folderPermissionLevel } from "@/lib/access";
import { logAudit } from "@/lib/audit";
import { errorResponse, clientIp } from "@/lib/api-helpers";
import { isFolderActive } from "@/lib/upload-request";
import { FOLDER_SHARE_MAX_HOURS, FOLDER_SHARE_MIN_HOURS } from "@/lib/folder-share";

const createSchema = z.object({
  folderId: z.string().min(1, "Klasör seçilmeli"),
  expiresInHours: z
    .number()
    .min(FOLDER_SHARE_MIN_HOURS, "Süre en az 1 saat olmalı")
    .max(FOLDER_SHARE_MAX_HOURS, "Süre en çok 30 gün olabilir"),
  password: z
    .string()
    .min(4, "Şifre en az 4 karakter olmalı")
    .max(100, "Şifre en çok 100 karakter olabilir")
    .optional(),
});

function serialize<T extends { passwordHash: string | null }>(item: T) {
  return { ...item, passwordHash: undefined, hasPassword: !!item.passwordHash };
}

export async function POST(req: Request) {
  try {
    const user = await requireUser();
    const body = createSchema.parse(await req.json());

    const canEdit = await canAccessFolder(user, body.folderId, "EDIT");
    if (!canEdit) {
      return NextResponse.json(
        { error: "Klasör paylaşım bağlantısı oluşturmak için bu klasörde düzenleme yetkiniz olmalı" },
        { status: 403 }
      );
    }

    if (!(await isFolderActive(body.folderId))) {
      return NextResponse.json({ error: "Klasör bulunamadı" }, { status: 404 });
    }

    const token = randomBytes(24).toString("base64url");
    const created = await prisma.folderShareLink.create({
      data: {
        token,
        folderId: body.folderId,
        createdById: user.id,
        expiresAt: new Date(Date.now() + body.expiresInHours * 3600_000),
        passwordHash: body.password ? await hashPassword(body.password) : null,
      },
    });

    await logAudit({
      userId: user.id,
      ip: clientIp(req),
      action: "FOLDER_SHARE_CREATE",
      targetType: "folder",
      targetId: body.folderId,
      detail: token,
    });

    return NextResponse.json(serialize(created), { status: 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function GET(req: Request) {
  try {
    const user = await requireUser();
    const { searchParams } = new URL(req.url);
    const folderId = searchParams.get("folderId");

    let where: { folderId?: string; createdById?: string };
    if (folderId) {
      const level = await folderPermissionLevel(user, folderId);
      if (!level) {
        return NextResponse.json({ error: "Yetkiniz yok" }, { status: 403 });
      }
      // Sahip, ADMIN ve EDIT yetkililer klasörün tüm bağlantılarını görür;
      // yalnızca VIEW yetkisi olan kullanıcı sadece kendi oluşturduklarını görür.
      where = level === "EDIT" ? { folderId } : { folderId, createdById: user.id };
    } else {
      where = user.role === "ADMIN" ? {} : { createdById: user.id };
    }

    const list = await prisma.folderShareLink.findMany({
      where,
      include: {
        folder: { select: { id: true, name: true } },
        createdBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    return NextResponse.json(list.map(serialize));
  } catch (err) {
    return errorResponse(err);
  }
}
