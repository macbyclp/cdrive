import { describe, expect, it } from "vitest";
import sharp from "sharp";
import {
  SIGNATURE_MAX_BYTES,
  SignatureImageError,
  detectSignatureImageType,
  normalizeSensitivity,
  processSignatureImage,
} from "@/lib/signature-image";

/** Testler için düz/degradeli RGB ham piksel tamponu üretir. */
function makeRgbCanvas(w: number, h: number, fill: (x: number, y: number) => [number, number, number]): Buffer {
  const buf = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = fill(x, y);
      const p = (y * w + x) * 3;
      buf[p] = r;
      buf[p + 1] = g;
      buf[p + 2] = b;
    }
  }
  return buf;
}

describe("detectSignatureImageType & normalizeSensitivity", () => {
  it("PNG, JPEG ve WebP bayt imzalarını tanır; diğerlerini reddeder", async () => {
    const raw = makeRgbCanvas(8, 8, () => [255, 255, 255]);
    const png = await sharp(raw, { raw: { width: 8, height: 8, channels: 3 } }).png().toBuffer();
    const jpg = await sharp(raw, { raw: { width: 8, height: 8, channels: 3 } }).jpeg().toBuffer();
    const webp = await sharp(raw, { raw: { width: 8, height: 8, channels: 3 } }).webp().toBuffer();

    expect(detectSignatureImageType(png)).toBe("png");
    expect(detectSignatureImageType(jpg)).toBe("jpeg");
    expect(detectSignatureImageType(webp)).toBe("webp");
    expect(detectSignatureImageType(Buffer.from("<svg></svg>"))).toBeNull();
    expect(detectSignatureImageType(Buffer.from("%PDF-1.7"))).toBeNull();
    expect(detectSignatureImageType(Buffer.from("GIF89a......"))).toBeNull();
  });

  it("hassasiyet değerini 0..100 aralığına normalize eder, geçersiz değeri reddeder", () => {
    expect(normalizeSensitivity(undefined)).toBe(50);
    expect(normalizeSensitivity("75")).toBe(75);
    expect(normalizeSensitivity(-10)).toBe(0);
    expect(normalizeSensitivity(150)).toBe(100);
    expect(() => normalizeSensitivity("abc")).toThrow(SignatureImageError);
  });
});

describe("processSignatureImage", () => {
  it("beyaz kağıttaki siyah imzanın arka planını kaldırır, boşlukları kırpar ve saydam PNG üretir", async () => {
    const w = 200;
    const h = 100;
    const raw = makeRgbCanvas(w, h, (x, y) => {
      if (x >= 60 && x <= 140 && y >= 42 && y <= 56) return [18, 18, 22];
      return [246, 245, 242];
    });
    const input = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();

    const result = await processSignatureImage(input, 50);
    expect(detectSignatureImageType(result.buffer)).toBe("png");
    expect(result.width).toBeLessThan(w);
    expect(result.height).toBeLessThan(h);
    expect(result.width).toBeGreaterThanOrEqual(75);
    expect(result.height).toBeGreaterThanOrEqual(12);

    const { data, info } = await sharp(result.buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(info.channels).toBe(4);
    // Kırpma kenarındaki köşe pikseli saydam olmalı
    expect(data[3]).toBe(0);
    // Orta çizgi opak olmalı
    const midIdx = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * 4;
    expect(data[midIdx + 3]).toBeGreaterThan(220);
  });

  it("mavi mürekkep rengini korur ve gri kağıt arka planını temizler", async () => {
    const w = 160;
    const h = 80;
    const raw = makeRgbCanvas(w, h, (x, y) => {
      if (x >= 40 && x <= 120 && y >= 32 && y <= 46) return [24, 58, 175]; // kobalt/mavi tükenmez
      return [215, 215, 212]; // gri kağıt
    });
    const input = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();

    const result = await processSignatureImage(input, 50);
    const { data, info } = await sharp(result.buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

    let blueInkPixels = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 200) {
        expect(data[i + 2]).toBeGreaterThan(data[i] + 50); // mavi kanal belirgin biçimde baskın
        blueInkPixels++;
      }
    }
    expect(blueInkPixels).toBeGreaterThan(400);
    // Köşe şeffaf
    expect(data[3]).toBe(0);
    expect(info.width).toBeLessThan(w);
  });

  it("gölgeli ve dengesiz aydınlatmalı fotoğrafta hem aydınlık hem gölgeli taraftaki imzayı koruyup kağıdı siler", async () => {
    const w = 240;
    const h = 120;
    const raw = makeRgbCanvas(w, h, (x, y) => {
      // Soldan sağa güçlü aydınlatma gradyanı: 238 -> 108 (ağır gölge)
      const t = x / (w - 1);
      const paper = Math.round(238 - t * 130);
      const inLeftStroke = x >= 30 && x <= 86 && y >= 50 && y <= 66;
      const inRightStroke = x >= 154 && x <= 210 && y >= 50 && y <= 66;
      if (inLeftStroke || inRightStroke) {
        // Mürekkep yerel ışığa oranla koyu mavi
        const scale = paper / 240;
        return [Math.round(22 * scale), Math.round(45 * scale), Math.round(140 * scale)];
      }
      return [paper, Math.max(0, paper - 2), Math.max(0, paper - 4)];
    });
    const input = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).webp({ quality: 92 }).toBuffer();

    const result = await processSignatureImage(input, 50);
    const { data, info } = await sharp(result.buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

    const midY = Math.floor(info.height / 2);
    // Sol (aydınlık) çizgi korunmuş
    const leftX = Math.floor(info.width * 0.15);
    expect(data[(midY * info.width + leftX) * 4 + 3]).toBeGreaterThan(180);
    // Orta (iki çizgi arası gölgeli geçiş kağıdı) temizlenmiş
    const centerX = Math.floor(info.width * 0.5);
    expect(data[(midY * info.width + centerX) * 4 + 3]).toBe(0);
    // Sağ (ağır gölgeli) çizgi korunmuş
    const rightX = Math.floor(info.width * 0.85);
    expect(data[(midY * info.width + rightX) * 4 + 3]).toBeGreaterThan(180);
  });

  it("çizgi kenarlarında yumuşak alfa (anti-aliasing) üretir ve hassasiyet artınca silik gürültüyü temizler", async () => {
    const w = 160;
    const h = 80;
    const raw = makeRgbCanvas(w, h, (x, y) => {
      // Ana imza çizgisi (yumuşak kenarlı)
      if (x >= 30 && x <= 90 && y >= 32 && y <= 46) return [20, 25, 35];
      if (x >= 29 && x <= 91 && y >= 31 && y <= 47) return [186, 188, 192]; // yarı ton kenar
      // Silik kağıt lekesi (%18 koyuluk)
      if (x >= 115 && x <= 140 && y >= 32 && y <= 46) return [208, 208, 208];
      return [252, 252, 252];
    });
    const input = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();

    const lowSens = await processSignatureImage(input, 10);
    const midSens = await processSignatureImage(input, 50);
    const highSens = await processSignatureImage(input, 80);

    // Düşük hassasiyette silik leke de kaldığı için kırpılmış genişlik daha büyük olur
    expect(lowSens.width).toBeGreaterThan(highSens.width + 20);

    // Varsayılan hassasiyette yarı ton kenar pikselleri yumuşak alfa (0 < a < 255) üretmeli
    const { data } = await sharp(midSens.buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    let softPixels = 0;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] > 0 && data[i] < 255) softPixels++;
    }
    expect(softPixels).toBeGreaterThan(0);
  });

  it("boş beyaz kağıtta, çok büyük dosyada, piksel sınırında ve geçersiz türde hata fırlatır", async () => {
    const blankRaw = makeRgbCanvas(80, 40, () => [250, 250, 250]);
    const blankPng = await sharp(blankRaw, { raw: { width: 80, height: 40, channels: 3 } }).png().toBuffer();
    await expect(processSignatureImage(blankPng, 50)).rejects.toMatchObject({ status: 400 });

    await expect(processSignatureImage(Buffer.alloc(0), 50)).rejects.toMatchObject({ status: 400 });
    await expect(processSignatureImage(Buffer.alloc(SIGNATURE_MAX_BYTES + 1), 50)).rejects.toMatchObject({
      status: 413,
    });
    await expect(processSignatureImage(Buffer.from("<svg><rect/></svg>"), 50)).rejects.toMatchObject({
      status: 400,
    });

    // Genişliği > 8000 px olan görsel piksel sınırında reddedilmeli
    const widePng = await sharp({
      create: { width: 8200, height: 10, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .png()
      .toBuffer();
    await expect(processSignatureImage(widePng, 50)).rejects.toMatchObject({ status: 400 });
  });

  it("saydam zeminli çizilmiş PNG imzasını bozmadan işler: saydam pikseller siyaha düşmez, yarı saydam kenarlar ve mürekkep rengi korunur", async () => {
    const w = 220;
    const h = 100;
    const raw = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 4;
        // Saydam zemin: (0, 0, 0, 0) — kağıt sayılmalı, siyaha düşmemeli
        if (x >= 50 && x <= 170 && y >= 42 && y <= 56) {
          // Kalın lacivert ana çizgi (#1e3a8a)
          raw[p] = 30;
          raw[p + 1] = 58;
          raw[p + 2] = 138;
          raw[p + 3] = 255;
        } else if (x >= 49 && x <= 171 && y >= 41 && y <= 57) {
          // Yumuşak kenarlı (anti-aliased) düşük alfa kenar pikseli (alpha = 48)
          raw[p] = 30;
          raw[p + 1] = 58;
          raw[p + 2] = 138;
          raw[p + 3] = 48;
        } else {
          raw[p] = 0;
          raw[p + 1] = 0;
          raw[p + 2] = 0;
          raw[p + 3] = 0;
        }
      }
    }
    const drawnPng = await sharp(raw, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();

    // Yüksek hassasiyette bile saydam zeminli çizim kenarları erimemeli ve orta çizgi oyulmamalı
    const result = await processSignatureImage(drawnPng, 85);
    expect(detectSignatureImageType(result.buffer)).toBe("png");
    expect(result.width).toBeLessThan(w);
    expect(result.height).toBeLessThan(h);

    const { data, info } = await sharp(result.buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    // Köşe pikseli tamamen saydam kalmalı (siyaha düşmemeli)
    expect(data[3]).toBe(0);

    // Çizginin merkezi tamamen opak ve lacivert tonunu korumalı
    const midIdx = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * 4;
    expect(data[midIdx + 3]).toBe(255);
    expect(data[midIdx]).toBeLessThan(50);
    expect(data[midIdx + 2]).toBeGreaterThan(120);

    // Yarı saydam kenar pikselleri (alpha ~ 48) korunmuş olmalı
    let preservedSoftEdge = 0;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] >= 40 && data[i] <= 56) preservedSoftEdge++;
    }
    expect(preservedSoftEdge).toBeGreaterThan(100);

    // Tamamen saydam (boş çizim) PNG imza olarak kabul edilmemeli -> 400
    const emptyTransparent = await sharp({
      create: { width: 120, height: 60, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .png()
      .toBuffer();
    await expect(processSignatureImage(emptyTransparent, 50)).rejects.toMatchObject({ status: 400 });
  });
});
