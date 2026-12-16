import { describe, expect, it } from "vitest";
import { PDFDocument, PDFHexString, PDFName, degrees } from "pdf-lib";
import sharp from "sharp";
import {
  PdfSignError,
  computeDateDrawParams,
  computeSignatureDrawBox,
  embedSignaturesInPdf,
  normalizeRotation,
  resolveVisibleBox,
  toWinAnsiSafe,
  visualToPdf,
  type PdfRotation,
} from "@/lib/pdf-sign";

async function makeSignaturePng(): Promise<Buffer> {
  return sharp({
    create: { width: 120, height: 40, channels: 4, background: { r: 15, g: 45, b: 140, alpha: 0.9 } },
  })
    .png()
    .toBuffer();
}

describe("PDF koordinat, rotasyon ve cropBox geometrisi", () => {
  const box = { x: 40, y: 60, width: 500, height: 700 };
  const placement = { x: 0.2, y: 0.3, width: 0.25, height: 0.1 };

  it("normalizeRotation açıları {0, 90, 180, 270} kümesine indirger", () => {
    expect(normalizeRotation(0)).toBe(0);
    expect(normalizeRotation(90)).toBe(90);
    expect(normalizeRotation(180)).toBe(180);
    expect(normalizeRotation(270)).toBe(270);
    expect(normalizeRotation(-90)).toBe(270);
    expect(normalizeRotation(450)).toBe(90);
  });

  it("resolveVisibleBox, MediaBox ile CropBox kesişimini hesaplar", () => {
    const media = { x: 0, y: 0, width: 612, height: 792 };
    const crop = { x: 36, y: 72, width: 540, height: 648 };
    expect(resolveVisibleBox(media, crop)).toEqual(crop);

    // MediaBox dışına taşan CropBox kesişimle kırpılır
    expect(resolveVisibleBox(media, { x: -20, y: 50, width: 700, height: 800 })).toEqual({
      x: 0,
      y: 50,
      width: 612,
      height: 742,
    });
  });

  it("0°, 90°, 180° ve 270° rotasyonlarda + kaymış cropBox'ta 4 köşe tam eşleşir", () => {
    const rotations: PdfRotation[] = [0, 90, 180, 270];
    for (const rot of rotations) {
      const draw = computeSignatureDrawBox(placement, box, rot);
      expect(draw.rotate).toBe(rot);

      const rad = (draw.rotate * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);

      const mapImgCorner = (s: number, t: number) => ({
        x: draw.x + s * draw.width * cos - t * draw.height * sin,
        y: draw.y + s * draw.width * sin + t * draw.height * cos,
      });

      const expectedBL = visualToPdf(placement.x, placement.y + placement.height, box, rot);
      const expectedBR = visualToPdf(placement.x + placement.width, placement.y + placement.height, box, rot);
      const expectedTL = visualToPdf(placement.x, placement.y, box, rot);
      const expectedTR = visualToPdf(placement.x + placement.width, placement.y, box, rot);

      expect(mapImgCorner(0, 0).x).toBeCloseTo(expectedBL.x, 5);
      expect(mapImgCorner(0, 0).y).toBeCloseTo(expectedBL.y, 5);
      expect(mapImgCorner(1, 0).x).toBeCloseTo(expectedBR.x, 5);
      expect(mapImgCorner(1, 0).y).toBeCloseTo(expectedBR.y, 5);
      expect(mapImgCorner(0, 1).x).toBeCloseTo(expectedTL.x, 5);
      expect(mapImgCorner(0, 1).y).toBeCloseTo(expectedTL.y, 5);
      expect(mapImgCorner(1, 1).x).toBeCloseTo(expectedTR.x, 5);
      expect(mapImgCorner(1, 1).y).toBeCloseTo(expectedTR.y, 5);
    }

    // 90° özel sayısal doğrulama
    const draw90 = computeSignatureDrawBox(placement, box, 90);
    expect(draw90.width).toBeCloseTo(0.25 * 700, 5);
    expect(draw90.height).toBeCloseTo(0.1 * 500, 5);
    expect(draw90.x).toBeCloseTo(40 + 0.4 * 500, 5);
    expect(draw90.y).toBeCloseTo(60 + 0.2 * 700, 5);
  });

  it("tarih yazısı konumunu rotasyonla hizalar ve WinAnsi uyumlu metne dönüştürür", () => {
    const draw = computeSignatureDrawBox(placement, box, 270);
    const dateParams = computeDateDrawParams(placement, box, 270, draw.height);
    expect(dateParams.rotate).toBe(270);
    expect(dateParams.size).toBeGreaterThanOrEqual(7);
    expect(dateParams.size).toBeLessThanOrEqual(14);

    expect(toWinAnsiSafe("16.12.2026")).toBe("16.12.2026");
    expect(toWinAnsiSafe("İstanbul, 16 Ağustos 2026")).toBe("Istanbul, 16 Agustos 2026");
  });
});

describe("embedSignaturesInPdf", () => {
  it("farklı rotasyon ve cropBox'lı çok sayfalı PDF'e birden çok imza ve tarih gömer", async () => {
    const doc = await PDFDocument.create();
    const p1 = doc.addPage([595, 842]);
    const p2 = doc.addPage([595, 842]);
    p2.setRotation(degrees(90));
    p2.setCropBox(30, 40, 520, 740);
    const p3 = doc.addPage([595, 842]);
    p3.setRotation(degrees(180));
    const p4 = doc.addPage([595, 842]);
    p4.setRotation(degrees(270));
    p1.drawText("Sayfa 1");

    const rawPdf = Buffer.from(await doc.save());
    const sigPng = await makeSignaturePng();

    const signed = await embedSignaturesInPdf(rawPdf, sigPng, [
      { page: 1, x: 0.1, y: 0.7, width: 0.25, height: 0.08, dateText: "16.12.2026" },
      { page: 1, x: 0.6, y: 0.7, width: 0.25, height: 0.08 },
      { page: 2, x: 0.5, y: 0.5, width: 0.2, height: 0.1, dateText: "Şubat 2026" },
      { page: 3, x: 0.2, y: 0.2, width: 0.2, height: 0.08 },
      { page: 4, x: 0.3, y: 0.6, width: 0.22, height: 0.08, dateText: "16.12.2026" },
    ]);

    expect(signed.byteLength).toBeGreaterThan(rawPdf.byteLength);
    const reloaded = await PDFDocument.load(signed);
    expect(reloaded.getPageCount()).toBe(4);
    expect(reloaded.getPage(1).getRotation().angle).toBe(90);
    expect(reloaded.getPage(3).getRotation().angle).toBe(270);
  });

  it("şifreli, bozuk veya geçersiz sayfa numaralı PDF'lerde anlaşılır PdfSignError fırlatır", async () => {
    const sigPng = await makeSignaturePng();

    // Bozuk / PDF olmayan veri
    await expect(
      embedSignaturesInPdf(Buffer.from("bu bir pdf degil"), sigPng, [
        { page: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
      ])
    ).rejects.toThrow(PdfSignError);

    // Başlığı %PDF- olan ama bozuk gövdeli dosya
    await expect(
      embedSignaturesInPdf(Buffer.from("%PDF-1.7\nbozuk-icerik"), sigPng, [
        { page: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
      ])
    ).rejects.toMatchObject({ status: 422 });

    // Şifreli PDF (trailer'da /Encrypt sözlüğü)
    const encDoc = await PDFDocument.create();
    encDoc.addPage([400, 400]);
    encDoc.context.trailerInfo.Encrypt = encDoc.context.obj({
      Filter: PDFName.of("Standard"),
      V: 1,
      R: 2,
      O: PDFHexString.of("00".repeat(32)),
      U: PDFHexString.of("00".repeat(32)),
      P: -4,
    });
    const encryptedBytes = Buffer.from(await encDoc.save());
    await expect(
      embedSignaturesInPdf(encryptedBytes, sigPng, [{ page: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.1 }])
    ).rejects.toThrow(/Şifreli|parola/);

    // Sayfa sınırı dışı
    const validDoc = await PDFDocument.create();
    validDoc.addPage([400, 400]);
    const validBytes = Buffer.from(await validDoc.save());
    await expect(
      embedSignaturesInPdf(validBytes, sigPng, [{ page: 3, x: 0.1, y: 0.1, width: 0.2, height: 0.1 }])
    ).rejects.toMatchObject({ status: 400 });
  });
});
