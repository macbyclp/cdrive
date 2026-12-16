import sharp from "sharp";

export const SIGNATURE_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
export const SIGNATURE_MAX_DIMENSION = 8000;
export const SIGNATURE_MAX_PIXELS = 25_000_000; // 25 MP piksel bombası sınırı
export const SIGNATURE_DEFAULT_SENSITIVITY = 50;
const WORKING_MAX_SIDE = 1600;

export type SignatureImageFormat = "png" | "jpeg" | "webp";

export class SignatureImageError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "SignatureImageError";
    this.status = status;
  }
}

/** Dosya bayt imzasından (magic bytes) desteklenen görsel türünü algılar. */
export function detectSignatureImageType(buf: Buffer): SignatureImageFormat | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "jpeg";
  }
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "webp";
  }
  return null;
}

export function normalizeSensitivity(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return SIGNATURE_DEFAULT_SENSITIVITY;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) {
    throw new SignatureImageError("Hassasiyet değeri 0 ile 100 arasında bir sayı olmalıdır", 400);
  }
  return Math.max(0, Math.min(100, Math.round(n)));
}

function clampByte(v: number): number {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return Math.round(v);
}

/** Tek kanal 2D dizi üzerinde ayrılabilir (separable) maksimum filtresi — ince/kalın mürekkep çizgilerini silip yerel kağıt parlaklığını korur. */
function maxFilter2D(src: Float32Array, w: number, h: number, radius: number): Float32Array {
  const tmp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      let m = 0;
      for (let k = x0; k <= x1; k++) {
        const v = src[row + k];
        if (v > m) m = v;
      }
      tmp[row + x] = m;
    }
  }
  const dst = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x++) {
      let m = 0;
      for (let k = y0; k <= y1; k++) {
        const v = tmp[k * w + x];
        if (v > m) m = v;
      }
      dst[y * w + x] = m;
    }
  }
  return dst;
}

/** Tek kanal 2D dizi üzerinde ayrılabilir kutu bulanıklaştırması (gölge geçişlerini yumuşatır). */
function boxBlur2D(src: Float32Array, w: number, h: number, radius: number): Float32Array {
  const tmp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      let sum = 0;
      for (let k = x0; k <= x1; k++) sum += src[row + k];
      tmp[row + x] = sum / (x1 - x0 + 1);
    }
  }
  const dst = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(h - 1, y + radius);
    const count = y1 - y0 + 1;
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let k = y0; k <= y1; k++) sum += tmp[k * w + x];
      dst[y * w + x] = sum / count;
    }
  }
  return dst;
}

/** Kaba ızgaradan (gw x gh) çift doğrusal (bilinear) örnekleme. */
function sampleBilinear(grid: Float32Array, gw: number, gh: number, fx: number, fy: number): number {
  const cx = Math.max(0, Math.min(gw - 1, fx));
  const cy = Math.max(0, Math.min(gh - 1, fy));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(gw - 1, x0 + 1);
  const y1 = Math.min(gh - 1, y0 + 1);
  const tx = cx - x0;
  const ty = cy - y0;
  const v00 = grid[y0 * gw + x0];
  const v10 = grid[y0 * gw + x1];
  const v01 = grid[y1 * gw + x0];
  const v11 = grid[y1 * gw + x1];
  const top = v00 + (v10 - v00) * tx;
  const bot = v01 + (v11 - v01) * tx;
  return top + (bot - top) * ty;
}

/**
 * Kaba ızgara üzerinde yerel arka plan aydınlatmasını (R, G, B) kestirir:
 * blok ortalaması (gürültü bastırma) -> morfolojik genişletme (mürekkep silme) -> 2 geçişli bulanıklaştırma.
 */
function estimateLocalBackground(
  compR: Uint8Array,
  compG: Uint8Array,
  compB: Uint8Array,
  w: number,
  h: number
): { bgR: Float32Array; bgG: Float32Array; bgB: Float32Array; gw: number; gh: number } {
  const maxDim = Math.max(w, h);
  const scale = maxDim > 128 ? maxDim / 128 : 1;
  const gw = Math.max(1, Math.min(w, Math.round(w / scale)));
  const gh = Math.max(1, Math.min(h, Math.round(h / scale)));

  const gR = new Float32Array(gw * gh);
  const gG = new Float32Array(gw * gh);
  const gB = new Float32Array(gw * gh);

  for (let gy = 0; gy < gh; gy++) {
    const y0 = Math.floor((gy * h) / gh);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * h) / gh));
    for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.floor((gx * w) / gw);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * w) / gw));
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let cnt = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * w;
        for (let x = x0; x < x1; x++) {
          const i = row + x;
          sr += compR[i];
          sg += compG[i];
          sb += compB[i];
          cnt++;
        }
      }
      const gi = gy * gw + gx;
      gR[gi] = sr / cnt;
      gG[gi] = sg / cnt;
      gB[gi] = sb / cnt;
    }
  }

  const maxRadius = Math.max(6, Math.round(Math.max(gw, gh) * 0.09));
  const blurRadius = Math.max(3, Math.round(maxRadius * 0.7));

  const dilR = maxFilter2D(gR, gw, gh, maxRadius);
  const dilG = maxFilter2D(gG, gw, gh, maxRadius);
  const dilB = maxFilter2D(gB, gw, gh, maxRadius);

  const bgR = boxBlur2D(boxBlur2D(dilR, gw, gh, blurRadius), gw, gh, blurRadius);
  const bgG = boxBlur2D(boxBlur2D(dilG, gw, gh, blurRadius), gw, gh, blurRadius);
  const bgB = boxBlur2D(boxBlur2D(dilB, gw, gh, blurRadius), gw, gh, blurRadius);

  return { bgR, bgG, bgB, gw, gh };
}

export type ProcessedSignature = {
  buffer: Buffer;
  width: number;
  height: number;
  size: number;
  sensitivity: number;
};

/**
 * Yüklenen imza fotoğrafını/görselini işler:
 * 1) Tür (PNG/JPEG/WebP), dosya boyutu ve piksel sınırlarını doğrular.
 * 2) EXIF yönünü düzeltir, çalışma boyutuna indirger.
 * 3) Gölgeli ve dengesiz aydınlatmalı fotoğraflarda bile çalışacak biçimde yerel parlaklık
 *    normalizasyonu + hassasiyete bağlı eşik + yumuşak alfa (anti-aliasing) uygular.
 * 4) Mürekkep rengini (mavi, siyah, kırmızı vb.) beyaz hale bırakmadan korur.
 * 5) Kenar boşluklarını kırpar ve saydam RGBA PNG döner.
 */
export async function processSignatureImage(
  input: Buffer,
  rawSensitivity: number = SIGNATURE_DEFAULT_SENSITIVITY
): Promise<ProcessedSignature> {
  if (!input || input.byteLength === 0) {
    throw new SignatureImageError("İmza görseli boş olamaz", 400);
  }
  if (input.byteLength > SIGNATURE_MAX_BYTES) {
    throw new SignatureImageError("İmza görseli en fazla 10 MB olabilir", 413);
  }
  const detected = detectSignatureImageType(input);
  if (!detected) {
    throw new SignatureImageError("Yalnızca PNG, JPEG veya WebP görselleri kabul edilir", 400);
  }

  const sensitivity = normalizeSensitivity(rawSensitivity);

  const meta = await sharp(input, { limitInputPixels: SIGNATURE_MAX_PIXELS })
    .metadata()
    .catch(() => {
      throw new SignatureImageError("Görsel okunamadı; dosya bozuk veya piksel sınırı aşıldı", 400);
    });

  if (meta.format !== "png" && meta.format !== "jpeg" && meta.format !== "webp") {
    throw new SignatureImageError("Yalnızca PNG, JPEG veya WebP görselleri kabul edilir", 400);
  }
  const srcW = meta.width ?? 0;
  const srcH = meta.height ?? 0;
  if (
    srcW < 1 ||
    srcH < 1 ||
    srcW > SIGNATURE_MAX_DIMENSION ||
    srcH > SIGNATURE_MAX_DIMENSION ||
    srcW * srcH > SIGNATURE_MAX_PIXELS
  ) {
    throw new SignatureImageError(
      `Görsel boyutları sınırı aşıyor (en fazla ${SIGNATURE_MAX_DIMENSION}x${SIGNATURE_MAX_DIMENSION} px ve 25 MP)`,
      400
    );
  }

  let raw: Buffer;
  let w: number;
  let h: number;
  try {
    const decoded = await sharp(input, { limitInputPixels: SIGNATURE_MAX_PIXELS })
      .rotate()
      .resize({
        width: WORKING_MAX_SIDE,
        height: WORKING_MAX_SIDE,
        fit: "inside",
        withoutEnlargement: true,
      })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    raw = decoded.data;
    w = decoded.info.width;
    h = decoded.info.height;
  } catch {
    throw new SignatureImageError("Görsel işlenemedi; dosya bozuk olabilir", 400);
  }

  const total = w * h;
  const compR = new Uint8Array(total);
  const compG = new Uint8Array(total);
  const compB = new Uint8Array(total);
  const origA = new Uint8Array(total);

  // Mevcut saydam pikselleri beyaz kağıt üstüne birleştirerek arka plan kestirimi yap,
  // ancak özgün alfa kanalını saklayıp son aşamada koru (saydam pikseller asla siyaha düşmez).
  let transparentCount = 0;
  let borderTotal = 0;
  let borderTransparent = 0;
  let opaqueCount = 0;
  let opaquePaperCount = 0;

  for (let y = 0; y < h; y++) {
    const isBorderY = y === 0 || y === h - 1;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      const p = i * 4;
      const a = raw[p + 3];
      origA[i] = a;
      const isBorder = isBorderY || x === 0 || x === w - 1;
      if (isBorder) borderTotal++;

      if (a === 255) {
        const rr = raw[p];
        const gg = raw[p + 1];
        const bb = raw[p + 2];
        compR[i] = rr;
        compG[i] = gg;
        compB[i] = bb;
        opaqueCount++;
        const luma = 0.2126 * rr + 0.7152 * gg + 0.0722 * bb;
        const chroma = (Math.max(rr, gg, bb) - Math.min(rr, gg, bb)) / 255;
        if (luma >= 165 && chroma <= 0.14) opaquePaperCount++;
      } else if (a === 0) {
        transparentCount++;
        if (isBorder) borderTransparent++;
        compR[i] = 255;
        compG[i] = 255;
        compB[i] = 255;
      } else {
        const inv = 255 - a;
        compR[i] = Math.round((raw[p] * a + 255 * inv) / 255);
        compG[i] = Math.round((raw[p + 1] * a + 255 * inv) / 255);
        compB[i] = Math.round((raw[p + 2] * a + 255 * inv) / 255);
      }
    }
  }

  // Zemin zaten saydamsa (ör. tuvalde çizilmiş imza PNG'si) gölge normalizasyonu yerine saf beyaz
  // referans kullan: kalın çizgilerin içi oyulmaz, kenar yumuşatması (anti-aliasing) bozulmaz.
  const isTransparentCanvas =
    transparentCount > 0 &&
    borderTotal > 0 &&
    borderTransparent >= borderTotal * 0.5 &&
    (opaqueCount === 0 || opaquePaperCount / opaqueCount < 0.25);

  const localBg = isTransparentCanvas ? null : estimateLocalBackground(compR, compG, compB, w, h);

  // Hassasiyet (0..100): yükseldikçe daha fazla kağıt gri/gölge gürültüsü temizlenir.
  const s = sensitivity / 100;
  const lowThresh = 0.06 + s * 0.28; // 0.06 .. 0.34
  const softBand = 0.14;
  const highThresh = Math.min(0.95, lowThresh + softBand);

  const out = Buffer.allocUnsafe(total * 4);
  let visibleCount = 0;

  for (let y = 0; y < h; y++) {
    const fy = localBg ? ((y + 0.5) * localBg.gh) / h - 0.5 : 0;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      const p = idx * 4;
      const oa = origA[idx];
      if (oa === 0) {
        out[p] = 0;
        out[p + 1] = 0;
        out[p + 2] = 0;
        out[p + 3] = 0;
        continue;
      }

      let localR = 255;
      let localG = 255;
      let localB = 255;
      let localL = 255;
      if (localBg) {
        const fx = ((x + 0.5) * localBg.gw) / w - 0.5;
        localR = Math.max(24, sampleBilinear(localBg.bgR, localBg.gw, localBg.gh, fx, fy));
        localG = Math.max(24, sampleBilinear(localBg.bgG, localBg.gw, localBg.gh, fx, fy));
        localB = Math.max(24, sampleBilinear(localBg.bgB, localBg.gw, localBg.gh, fx, fy));
        localL = Math.max(24, 0.2126 * localR + 0.7152 * localG + 0.0722 * localB);
      }

      // Yarı saydam kenar piksellerinde (ör. çizilmiş imza kenarı) beyaza karıştırılmış renk yerine
      // özgün mürekkep rengini değerlendirerek yumuşak alfa geçişini koru.
      const r = oa < 255 ? raw[p] : compR[idx];
      const g = oa < 255 ? raw[p + 1] : compG[idx];
      const b = oa < 255 ? raw[p + 2] : compB[idx];
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;

      const normR = Math.min(255, (r / localR) * 255);
      const normG = Math.min(255, (g / localG) * 255);
      const normB = Math.min(255, (b / localB) * 255);
      const normL = Math.min(255, (luma / localL) * 255);

      const darkness = Math.max(0, 1 - normL / 255);
      const maxC = Math.max(normR, normG, normB);
      const minC = Math.min(normR, normG, normB);
      const chroma = (maxC - minC) / 255;
      const inkSignal = Math.min(1, Math.max(darkness, darkness * 0.55 + chroma * 0.65));

      let alphaNorm = 0;
      if (inkSignal >= highThresh) {
        alphaNorm = 1;
      } else if (inkSignal > lowThresh) {
        const t = (inkSignal - lowThresh) / (highThresh - lowThresh);
        alphaNorm = t * t * (3 - 2 * t); // yumuşak geçiş (smoothstep)
      }

      const finalA = Math.round(alphaNorm * oa);
      if (finalA <= 0) {
        out[p] = 0;
        out[p + 1] = 0;
        out[p + 2] = 0;
        out[p + 3] = 0;
        continue;
      }

      if (finalA >= 16) visibleCount++;

      if (oa < 255) {
        // Önceden saydam PNG kenarlarında özgün mürekkep rengini bozma.
        out[p] = raw[p];
        out[p + 1] = raw[p + 1];
        out[p + 2] = raw[p + 2];
        out[p + 3] = finalA;
      } else {
        // Kenar piksellerindeki beyaz kağıt karışımını geri alarak mürekkep rengini koru.
        const effA = Math.max(alphaNorm, 0.25);
        out[p] = clampByte((normR - 255 * (1 - effA)) / effA);
        out[p + 1] = clampByte((normG - 255 * (1 - effA)) / effA);
        out[p + 2] = clampByte((normB - 255 * (1 - effA)) / effA);
        out[p + 3] = finalA;
      }
    }
  }

  // Tek piksellik izole kamera gürültüsü beneklerini temizle (yeterli mürekkep varsa).
  if (visibleCount > 20 && w >= 3 && h >= 3) {
    const clearList: number[] = [];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        const a = out[idx * 4 + 3];
        if (a === 0) continue;
        let hasNeighbor = false;
        for (let dy = -1; dy <= 1 && !hasNeighbor; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            if (out[(ny * w + nx) * 4 + 3] >= 10) {
              hasNeighbor = true;
              break;
            }
          }
        }
        if (!hasNeighbor) clearList.push(idx);
      }
    }
    for (const idx of clearList) {
      const p = idx * 4;
      out[p] = 0;
      out[p + 1] = 0;
      out[p + 2] = 0;
      out[p + 3] = 0;
    }
  }

  // Boşlukları kırp (sıkı sınırlayıcı kutu).
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (out[(row + x) * 4 + 3] >= 16) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX) {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        if (out[(row + x) * 4 + 3] > 0) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    throw new SignatureImageError(
      "Görselde imza algılanamadı. Daha belirgin bir görsel yükleyin veya hassasiyeti düşürün.",
      400
    );
  }

  const cropW = maxX - minX + 1;
  const cropH = maxY - minY + 1;
  const pad = Math.max(w, h) >= 16 ? Math.min(12, Math.max(2, Math.round(Math.max(cropW, cropH) * 0.02))) : 0;
  const x0 = Math.max(0, minX - pad);
  const y0 = Math.max(0, minY - pad);
  const x1 = Math.min(w - 1, maxX + pad);
  const y1 = Math.min(h - 1, maxY + pad);
  const outW = x1 - x0 + 1;
  const outH = y1 - y0 + 1;

  const cropped = Buffer.allocUnsafe(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    const srcStart = ((y0 + y) * w + x0) * 4;
    const dstStart = y * outW * 4;
    out.copy(cropped, dstStart, srcStart, srcStart + outW * 4);
  }

  const pngBuffer = await sharp(cropped, {
    raw: { width: outW, height: outH, channels: 4 },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();

  return {
    buffer: pngBuffer,
    width: outW,
    height: outH,
    size: pngBuffer.byteLength,
    sensitivity,
  };
}
