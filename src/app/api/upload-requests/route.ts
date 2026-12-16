import { NextResponse } from "next/server";
import { z } from "zod";
import { randomBytes } from "crypto";
import { prisma } from "@/lib/prisma";
import { requireUser, hashPassword } from "@/lib/auth";
import { canAccessFolder } from "@/lib/access";
import { logAudit } from "@/lib/audit";
import { errorResponse, clientIp } from "@/lib/api-helpers";
import {
  isFolderActive,
  UPLOAD_REQUEST_DEFAULT_MAX_FILES,
  UPLOAD_REQUEST_MAX_FILES_LIMIT,
  UPLOAD_REQUEST_MAX_HOURS,
  UPLOAD_REQUEST_MIN_HOURS,
  UPLOAD_REQUEST_NOTE_MAX_LEN,
  UPLOAD_REQUEST_TITLE_MAX_LEN,
} from "@/lib/upload-request";

const createSchema = z.object({
  folderId: z.string().min(1, "Klasör seçilmeli"),
  title: z
    .string()
    .trim()
    .min(1, "Başlık gerekli")
    .max(UPLOAD_REQUEST_TITLE_MAX_LEN, `Başlık en çok ${UPLOAD_REQUEST_TITLE_MAX_LEN} karakter olabilir`),
  note: z
    .string()
    .trim()
    .max(UPLOAD_REQUEST_NOTE_MAX_LEN, `Not en çok ${UPLOAD_REQUEST_NOTE_MAX_LEN} karakter olabilir`)
    .optional()
    .nullable(),
  expiresInHours: z
    .number()
    .min(UPLOAD_REQUEST_MIN_HOURS, "Süre en az 1 saat olmalı")
    .max(UPLOAD_REQUEST_MAX_HOURS, "Süre en çok 30 gün olabilir"),
  maxFiles: z
    .number()
    .int("Dosya sayısı tam sayı olmalı")
    .min(1, "En az 1 dosya seçilmeli")
    .max(UPLOAD_REQUEST_MAX_FILES_LIMIT, `En çok ${UPLOAD_REQUEST_MAX_FILES_LIMIT} dosya seçilebilir`)
    .optional(),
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
        { error: "Dosya isteği oluşturmak için bu klasörde düzenleme yetkiniz olmalı" },
        { status: 403 }
      );
    }

    if (!(await isFolderActive(body.folderId))) {
      return NextResponse.json({ error: "Klasör bulunamadı" }, { status: 404 });
    }

    const token = randomBytes(24).toString("base64url");
    const created = await prisma.uploadRequest.create({
      data: {
        token,
        folderId: body.folderId,
        createdById: user.id,
        title: body.title,
        note: body.note ? body.note : null,
        expiresAt: new Date(Date.now() + body.expiresInHours * 3600_000),
        maxFiles: body.maxFiles ?? UPLOAD_REQUEST_DEFAULT_MAX_FILES,
        passwordHash: body.password ? await hashPassword(body.password) : null,
      },
    });

    await logAudit({
      userId: user.id,
      ip: clientIp(req),
      action: "UPLOAD_REQUEST_CREATE",
      targetType: "folder",
      targetId: body.folderId,
      detail: `${body.title} (${token})`,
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

    const list = await prisma.uploadRequest.findMany({
      where: {
        ...(user.role === "ADMIN" ? {} : { createdById: user.id }),
        ...(folderId ? { folderId } : {}),
      },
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
