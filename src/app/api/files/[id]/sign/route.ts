import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { canAccessFile } from "@/lib/access";
import { readFile } from "@/lib/storage";
import { assertFilePolicy } from "@/lib/policy";
import { saveNewFileVersion } from "@/lib/file-versions";
import { clientIp, errorResponse, limitOr429 } from "@/lib/api-helpers";
import { requireSignatureOwner, readSignatureFile } from "@/lib/signature-storage";
import { embedSignaturesInPdf, signPdfRequestSchema } from "@/lib/pdf-sign";

const CONFLICT_MESSAGE =
  "Dosya siz imzalarken başka biri tarafından güncellenmiş. Lütfen yeniden yükleyip tekrar deneyin.";

/**
 * Bir PDF dosyasını oturum sahibinin sunucuda kayıtlı imzasıyla imzalar ve
 * aynı dosyanın YENİ SÜRÜMÜ olarak kaydeder. İmza görseli asla istemciden alınmaz;
 * taklit oturumunda (impersonation) işlem engellenir.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const user = await requireSignatureOwner();
    const limited = limitOr429("pdf-sign", user.id, 30, 60_000);
    if (limited) return limited;

    const canEdit = await canAccessFile(user, id, "EDIT");
    if (!canEdit) {
      return NextResponse.json({ error: "Bu dosyayı imzalama yetkiniz yok" }, { status: 403 });
    }

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      return NextResponse.json({ error: "Geçersiz JSON gövdesi" }, { status: 400 });
    }
    const body = signPdfRequestSchema.parse(rawBody);

    const file = await prisma.file.findUnique({
      where: { id },
      include: { currentVersion: true },
    });
    if (!file || file.deletedAt || !file.currentVersion) {
      return NextResponse.json({ error: "Dosya bulunamadı" }, { status: 404 });
    }

    const isPdf = file.mimeType === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
    if (!isPdf) {
      return NextResponse.json({ error: "Yalnızca PDF dosyaları imzalanabilir" }, { status: 400 });
    }

    // Erken çakışma denetimi (asıl atomik denetim kilit altında saveNewFileVersion içinde tekrarlanır).
    if (body.expectedVersionId && file.currentVersionId !== body.expectedVersionId) {
      return NextResponse.json(
        { error: CONFLICT_MESSAGE, currentVersionId: file.currentVersionId },
        { status: 409 }
      );
    }

    // İmza görseli ASLA istemciden alınmaz: her zaman oturum sahibinin kayıtlı imzası okunur.
    const signature = await prisma.userSignature.findUnique({ where: { userId: user.id } });
    if (!signature) {
      return NextResponse.json(
        { error: "Kayıtlı imzanız bulunamadı. Önce Hesap ayarlarından imzanızı yükleyin." },
        { status: 400 }
      );
    }

    let signaturePngBytes: Buffer;
    try {
      signaturePngBytes = await readSignatureFile(signature.storageKey);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
        return NextResponse.json(
          { error: "Kayıtlı imza dosyanız bulunamadı. Hesap ayarlarından imzanızı yeniden yükleyin." },
          { status: 400 }
        );
      }
      throw e;
    }

    let pdfBytes: Buffer;
    try {
      pdfBytes = await readFile(file.currentVersion.storageKey);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
        return NextResponse.json({ error: "Dosya içeriği depolamada bulunamadı" }, { status: 404 });
      }
      throw e;
    }

    const signedBuffer = await embedSignaturesInPdf(pdfBytes, signaturePngBytes, body.placements);

    // Yönetici dosya politikası (maksimum boyut, engelli uzantı) imzalı çıktıya da uygulanır.
    await assertFilePolicy(file.name, BigInt(signedBuffer.byteLength));

    let saved;
    try {
      saved = await saveNewFileVersion(file, signedBuffer, user.id, {
        mimeType: "application/pdf",
        expectedVersionId: body.expectedVersionId ?? null,
        auditDetailPrefix: `PDF imzalandı (${body.placements.length} imza) · `,
        auditIp: clientIp(req),
        auditSource: "PDF imzalama",
      });
    } catch (err) {
      if ((err as { status?: number })?.status === 409) {
        return NextResponse.json(
          {
            error: CONFLICT_MESSAGE,
            currentVersionId: (err as { currentVersionId?: string | null }).currentVersionId ?? null,
          },
          { status: 409 }
        );
      }
      throw err;
    }

    return NextResponse.json({
      file: { ...saved.file, size: saved.file.size.toString(), searchText: undefined },
      version: {
        id: saved.version.id,
        versionNo: saved.version.versionNo,
        size: saved.version.size.toString(),
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}
