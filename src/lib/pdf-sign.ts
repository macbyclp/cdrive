import { PDFDocument, StandardFonts, degrees, rgb } from "pdf-lib";
import { z } from "zod";

export const MAX_PLACEMENTS_PER_SIGN = 100;

export const signaturePlacementSchema = z
  .object({
    page: z.number().int().min(1).max(10_000),
    x: z.number().finite().min(0).max(0.995),
    y: z.number().finite().min(0).max(0.995),
    width: z.number().finite().gt(0.005).max(1),
    height: z.number().finite().gt(0.005).max(1),
    dateText: z.string().trim().max(40).optional(),
  })
  .refine((p) => p.x + p.width <= 1.0005 && p.y + p.height <= 1.0005, {
    message: "İmza konumu sayfa sınırlarını aşamaz",
  });

export const signPdfRequestSchema = z.object({
  expectedVersionId: z.string().min(1).max(191).optional(),
  placements: z
    .array(signaturePlacementSchema)
    .min(1, "En az bir imza yerleşimi gerekli")
    .max(MAX_PLACEMENTS_PER_SIGN, `Tek seferde en fazla ${MAX_PLACEMENTS_PER_SIGN} imza eklenebilir`),
});

export type SignaturePlacement = z.infer<typeof signaturePlacementSchema>;

export type PdfBox = { x: number; y: number; width: number; height: number };
export type PdfRotation = 0 | 90 | 180 | 270;

export class PdfSignError extends Error {
  status: number;
  constructor(message: string, status = 422) {
    super(message);
    this.name = "PdfSignError";
    this.status = status;
  }
}

export function normalizeRotation(angle: number): PdfRotation {
  const r = (((Math.round(angle / 90) * 90) % 360) + 360) % 360;
  if (r === 90 || r === 180 || r === 270) return r;
  return 0;
}

function normalizeBox(box: PdfBox): PdfBox {
  const x = box.width < 0 ? box.x + box.width : box.x;
  const y = box.height < 0 ? box.y + box.height : box.y;
  return { x, y, width: Math.abs(box.width), height: Math.abs(box.height) };
}

/** Görünür sayfa dikdörtgeni (CropBox ∩ MediaBox, kesişim boşsa MediaBox). */
export function resolveVisibleBox(mediaBox: PdfBox, cropBox: PdfBox): PdfBox {
  const m = normalizeBox(mediaBox);
  const c = normalizeBox(cropBox);
  const x0 = Math.max(m.x, c.x);
  const y0 = Math.max(m.y, c.y);
  const x1 = Math.min(m.x + m.width, c.x + c.width);
  const y1 = Math.min(m.y + m.height, c.y + c.height);
  if (x1 > x0 && y1 > y0) {
    return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  }
  return m;
}

/**
 * Ekranda görünen (rotasyon ve cropBox uygulanmış) oransal (u, v) koordinatını PDF kullanıcı uzayına çevirir.
 * u: soldan sağa [0..1], v: üstten alta [0..1].
 */
export function visualToPdf(u: number, v: number, box: PdfBox, rotation: PdfRotation): { x: number; y: number } {
  switch (rotation) {
    case 0:
      return {
        x: box.x + u * box.width,
        y: box.y + (1 - v) * box.height,
      };
    case 90:
      return {
        x: box.x + v * box.width,
        y: box.y + u * box.height,
      };
    case 180:
      return {
        x: box.x + (1 - u) * box.width,
        y: box.y + v * box.height,
      };
    case 270:
      return {
        x: box.x + (1 - v) * box.width,
        y: box.y + (1 - u) * box.height,
      };
  }
}

export type DrawImageParams = {
  x: number;
  y: number;
  width: number;
  height: number;
  rotate: PdfRotation;
  visualWidth: number;
  visualHeight: number;
};

/**
 * Oransal imza kutusunu (x, y, width, height ∈ [0..1], üst-sol başlangıçlı) pdf-lib `page.drawImage`
 * parametrelerine dönüştürür. Sayfa rotasyonu (0/90/180/270) ve cropBox kaymasını tam telafi eder.
 */
export function computeSignatureDrawBox(
  placement: Pick<SignaturePlacement, "x" | "y" | "width" | "height">,
  box: PdfBox,
  rotation: PdfRotation
): DrawImageParams {
  const visualWidth = rotation === 90 || rotation === 270 ? box.height : box.width;
  const visualHeight = rotation === 90 || rotation === 270 ? box.width : box.height;
  // drawImage başlangıç noktası görselin sol-alt köşesidir: görsel koordinatta (x, y + height).
  const bl = visualToPdf(placement.x, placement.y + placement.height, box, rotation);
  return {
    x: bl.x,
    y: bl.y,
    width: placement.width * visualWidth,
    height: placement.height * visualHeight,
    rotate: rotation,
    visualWidth,
    visualHeight,
  };
}

export type DrawTextParams = {
  x: number;
  y: number;
  size: number;
  rotate: PdfRotation;
};

/** İsteğe bağlı tarih yazısını imzanın hemen altında (sayfa dibine dayanırsa üstünde) konumlandırır. */
export function computeDateDrawParams(
  placement: Pick<SignaturePlacement, "x" | "y" | "width" | "height">,
  box: PdfBox,
  rotation: PdfRotation,
  drawHeight: number
): DrawTextParams {
  const visualHeight = rotation === 90 || rotation === 270 ? box.width : box.height;
  const size = Math.max(7, Math.min(14, drawHeight * 0.22));
  const gapV = Math.max(0.004, (size * 1.15) / Math.max(1, visualHeight));
  const belowV = placement.y + placement.height + gapV;
  const textV = belowV <= 0.99 ? belowV : Math.max(size / Math.max(1, visualHeight), placement.y - 0.006);
  const origin = visualToPdf(placement.x, textV, box, rotation);
  return {
    x: origin.x,
    y: origin.y,
    size,
    rotate: rotation,
  };
}

const WINANSI_FALLBACK: Record<string, string> = {
  ğ: "g",
  Ğ: "G",
  ş: "s",
  Ş: "S",
  ı: "i",
  İ: "I",
};

/** Standart Helvetica (WinAnsi) fontuyla sorunsuz çizilebilecek güvenli metne çevirir. */
export function toWinAnsiSafe(text: string): string {
  return text
    .replace(/[ğĞşŞıİ]/g, (ch) => WINANSI_FALLBACK[ch] ?? ch)
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, "")
    .trim();
}

function hasPdfHeader(buf: Buffer): boolean {
  if (buf.byteLength < 8) return false;
  const head = buf.subarray(0, Math.min(buf.byteLength, 1024)).toString("latin1");
  return head.includes("%PDF-");
}

function isEncryptionError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; message?: string };
  return e.name === "EncryptedPDFError" || /encrypt/i.test(String(e.message ?? ""));
}

/**
 * Kayıtlı saydam PNG imzayı verilen oransal yerleşimlerle PDF'e gömer ve yeni PDF baytlarını döner.
 * Şifreli veya bozuk PDF'lerde anlaşılır Türkçe `PdfSignError` fırlatır.
 */
export async function embedSignaturesInPdf(
  pdfBytes: Buffer,
  signaturePngBytes: Buffer,
  placements: SignaturePlacement[]
): Promise<Buffer> {
  if (placements.length === 0) {
    throw new PdfSignError("En az bir imza yerleşimi gerekli", 400);
  }
  if (!hasPdfHeader(pdfBytes)) {
    throw new PdfSignError("Bu dosya geçerli bir PDF belgesi değil veya bozuk.", 422);
  }

  let pdfDoc: PDFDocument;
  let pages: ReturnType<PDFDocument["getPages"]>;
  try {
    pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: false });
    pages = pdfDoc.getPages();
  } catch (err) {
    if (isEncryptionError(err)) {
      throw new PdfSignError("Şifreli veya parola korumalı PDF dosyaları imzalanamaz.", 422);
    }
    throw new PdfSignError("PDF dosyası okunamadı; dosya bozuk veya desteklenmeyen biçimde olabilir.", 422);
  }

  if (pages.length === 0) {
    throw new PdfSignError("PDF dosyasında imzalanabilecek sayfa bulunamadı.", 422);
  }

  for (const p of placements) {
    if (p.page < 1 || p.page > pages.length) {
      throw new PdfSignError(`Geçersiz sayfa numarası: ${p.page} (belge ${pages.length} sayfa).`, 400);
    }
  }

  let embeddedImage;
  try {
    embeddedImage = await pdfDoc.embedPng(signaturePngBytes);
  } catch {
    throw new PdfSignError("Kayıtlı imza görseli okunamadı. Hesap ayarlarından imzanızı yeniden yükleyin.", 422);
  }

  const needsFont = placements.some((p) => p.dateText && toWinAnsiSafe(p.dateText).length > 0);
  const font = needsFont ? await pdfDoc.embedFont(StandardFonts.Helvetica) : null;

  for (const p of placements) {
    const page = pages[p.page - 1];
    const visibleBox = resolveVisibleBox(page.getMediaBox(), page.getCropBox());
    const rotation = normalizeRotation(page.getRotation().angle);
    const clampedPlacement = {
      x: Math.max(0, Math.min(1, p.x)),
      y: Math.max(0, Math.min(1, p.y)),
      width: Math.max(0.005, Math.min(1 - p.x, p.width)),
      height: Math.max(0.005, Math.min(1 - p.y, p.height)),
    };
    const draw = computeSignatureDrawBox(clampedPlacement, visibleBox, rotation);
    page.drawImage(embeddedImage, {
      x: draw.x,
      y: draw.y,
      width: draw.width,
      height: draw.height,
      rotate: degrees(draw.rotate),
    });

    if (font && p.dateText) {
      const safeDate = toWinAnsiSafe(p.dateText);
      if (safeDate.length > 0) {
        const textDraw = computeDateDrawParams(clampedPlacement, visibleBox, rotation, draw.height);
        page.drawText(safeDate, {
          x: textDraw.x,
          y: textDraw.y,
          size: textDraw.size,
          font,
          color: rgb(0.15, 0.17, 0.22),
          rotate: degrees(textDraw.rotate),
        });
      }
    }
  }

  try {
    const saved = await pdfDoc.save();
    return Buffer.from(saved);
  } catch {
    throw new PdfSignError("İmzalı PDF kaydedilirken bir hata oluştu.", 422);
  }
}
