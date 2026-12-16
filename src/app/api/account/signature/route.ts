import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { clientIp, errorResponse, limitOr429 } from "@/lib/api-helpers";
import {
  requireSignatureOwner,
  writeSignatureFile,
  deleteSignatureFile,
} from "@/lib/signature-storage";
import {
  SIGNATURE_MAX_BYTES,
  SignatureImageError,
  normalizeSensitivity,
  processSignatureImage,
} from "@/lib/signature-image";
import { enforceVirusScanBuffer } from "@/lib/virus-scan";

/** Oturum sahibinin kayıtlı imza künyesini döner (yalnızca sahibine özel; taklit oturumunda 403). */
export async function GET() {
  try {
    const user = await requireSignatureOwner();
    const sig = await prisma.userSignature.findUnique({ where: { userId: user.id } });
    if (!sig) {
      return NextResponse.json({ hasSignature: false }, { headers: { "Cache-Control": "private, no-store" } });
    }
    return NextResponse.json(
      {
        hasSignature: true,
        width: sig.width,
        height: sig.height,
        size: sig.size,
        sensitivity: sig.sensitivity,
        updatedAt: sig.updatedAt.toISOString(),
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * İmza görselini yükler, sharp ile arka planını kaldırır ve saydam PNG olarak kaydeder.
 * `?preview=1` (veya form alanında `preview=1`) verildiğinde diske/veritabanına yazmadan
 * yalnızca işlenmiş saydam PNG önizlemesi döner.
 */
export async function POST(req: Request) {
  try {
    const user = await requireSignatureOwner();
    const limited = limitOr429("signature-upload", user.id, 40, 60_000);
    if (limited) return limited;

    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      throw new SignatureImageError("İmza görseli bulunamadı", 400);
    }
    if (file.size === 0) {
      throw new SignatureImageError("İmza görseli boş olamaz", 400);
    }
    if (file.size > SIGNATURE_MAX_BYTES) {
      throw new SignatureImageError("İmza görseli en fazla 10 MB olabilir", 413);
    }

    const sensitivityRaw = form.get("sensitivity");
    const sensitivity = normalizeSensitivity(typeof sensitivityRaw === "string" ? sensitivityRaw : undefined);
    const preview =
      new URL(req.url).searchParams.get("preview") === "1" || form.get("preview") === "1";

    const inputBuf = Buffer.from(await file.arrayBuffer());
    if (!preview) {
      await enforceVirusScanBuffer(inputBuf, {
        fileName: file.name || "imza.png",
        userId: user.id,
        ip: clientIp(req),
        targetType: "signature",
        targetId: user.id,
        source: "kişisel imza",
      });
    }
    const processed = await processSignatureImage(inputBuf, sensitivity);

    if (preview) {
      return new NextResponse(new Uint8Array(processed.buffer), {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Content-Length": String(processed.buffer.byteLength),
          "Cache-Control": "private, no-store, max-age=0",
          "X-Content-Type-Options": "nosniff",
          "X-Signature-Width": String(processed.width),
          "X-Signature-Height": String(processed.height),
        },
      });
    }

    const previous = await prisma.userSignature.findUnique({
      where: { userId: user.id },
      select: { storageKey: true },
    });
    const newKey = await writeSignatureFile(processed.buffer);

    let saved;
    try {
      saved = await prisma.userSignature.upsert({
        where: { userId: user.id },
        create: {
          userId: user.id,
          storageKey: newKey,
          width: processed.width,
          height: processed.height,
          size: processed.size,
          sensitivity: processed.sensitivity,
        },
        update: {
          storageKey: newKey,
          width: processed.width,
          height: processed.height,
          size: processed.size,
          sensitivity: processed.sensitivity,
        },
      });
    } catch (err) {
      await deleteSignatureFile(newKey).catch(() => {});
      throw err;
    }

    if (previous?.storageKey && previous.storageKey !== newKey) {
      await deleteSignatureFile(previous.storageKey).catch(() => {});
    }

    await logAudit({
      userId: user.id,
      action: "SETTINGS_UPDATE",
      targetType: "signature",
      targetId: user.id,
      detail: previous ? "Kişisel imza güncellendi" : "Kişisel imza kaydedildi",
      ip: clientIp(req),
    });

    return NextResponse.json(
      {
        hasSignature: true,
        width: saved.width,
        height: saved.height,
        size: saved.size,
        sensitivity: saved.sensitivity,
        updatedAt: saved.updatedAt.toISOString(),
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (err) {
    return errorResponse(err);
  }
}

/** Oturum sahibinin kayıtlı imzasını kalıcı olarak siler (taklit oturumunda 403). */
export async function DELETE(req: Request) {
  try {
    const user = await requireSignatureOwner();
    const existing = await prisma.userSignature.findUnique({ where: { userId: user.id } });
    if (existing) {
      await prisma.userSignature.delete({ where: { userId: user.id } });
      await deleteSignatureFile(existing.storageKey).catch(() => {});
      await logAudit({
        userId: user.id,
        action: "SETTINGS_UPDATE",
        targetType: "signature",
        targetId: user.id,
        detail: "Kişisel imza silindi",
        ip: clientIp(req),
      });
    }
    return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (err) {
    return errorResponse(err);
  }
}
