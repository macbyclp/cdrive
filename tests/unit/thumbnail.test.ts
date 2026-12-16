import { describe, it, expect } from "vitest";
import path from "path";
import sharp from "sharp";
import {
  detectSupportedRasterFormat,
  isPdfMime,
  isSafeCacheKey,
  isThumbnailImageMime,
  normalizeMimeType,
  THUMBNAIL_CACHE_CONTROL,
  THUMBNAIL_MAX_DIMENSION,
  THUMBNAIL_MAX_INPUT_PIXELS,
  THUMBNAIL_MAX_SOURCE_BYTES,
  thumbnailKindForMime,
  thumbnailPath,
} from "@/lib/thumbnail-meta";
import { generateThumbnailBuffer, thumbnailCachePath } from "@/lib/thumbnail";

describe("thumbnail-meta — MIME ve tür sınıflandırması", () => {
  it("yalnız JPEG, PNG, WebP ve GIF görsellerini kabul eder", () => {
    for (const mime of [
      "image/jpeg",
      "image/jpg",
      "image/png",
      "image/webp",
      "image/gif",
      "IMAGE/PNG",
      "image/jpeg; charset=binary",
    ]) {
      expect(isThumbnailImageMime(mime), mime).toBe(true);
      expect(thumbnailKindForMime(mime), mime).toBe("image");
    }
  });

  it("SVG ve diğer desteklenmeyen türleri reddeder", () => {
    for (const mime of [
      "image/svg+xml",
      "image/svg",
      "IMAGE/SVG+XML; charset=utf-8",
      "image/bmp",
      "image/tiff",
      "image/x-icon",
      "text/plain",
      "text/html",
      "application/octet-stream",
      "",
      null,
      undefined,
    ]) {
      expect(isThumbnailImageMime(mime), String(mime)).toBe(false);
      expect(thumbnailKindForMime(mime), String(mime)).toBe("none");
    }
  });

  it("PDF türünü istemci küçük resmi olarak sınıflandırır (sunucu görseli değil)", () => {
    expect(isPdfMime("application/pdf")).toBe(true);
    expect(isPdfMime("APPLICATION/PDF; charset=utf-8")).toBe(true);
    expect(isThumbnailImageMime("application/pdf")).toBe(false);
    expect(thumbnailKindForMime("application/pdf")).toBe("pdf");
  });

  it("normalizeMimeType parametreleri temizler ve küçük harfe çevirir", () => {
    expect(normalizeMimeType(" Image/WebP ; foo=bar ")).toBe("image/webp");
    expect(normalizeMimeType(null)).toBe("");
  });

  it("Cache-Control başlığı private içerir ve thumbnailPath sürüm parametresini kodlar", () => {
    expect(THUMBNAIL_CACHE_CONTROL).toMatch(/\bprivate\b/);
    expect(thumbnailPath("file-1")).toBe("/api/files/file-1/thumbnail");
    expect(thumbnailPath("file-1", "ver_2")).toBe("/api/files/file-1/thumbnail?v=ver_2");
  });
});

describe("detectSupportedRasterFormat — sihirli bayt doğrulaması", () => {
  it("geçerli JPEG, PNG, GIF ve WebP başlıklarını tanır", () => {
    expect(detectSupportedRasterFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpeg");
    expect(
      detectSupportedRasterFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    ).toBe("png");
    expect(detectSupportedRasterFormat(Buffer.from("GIF87a..."))).toBe("gif");
    expect(detectSupportedRasterFormat(Buffer.from("GIF89a..."))).toBe("gif");
    expect(detectSupportedRasterFormat(Buffer.from("RIFF\x00\x00\x00\x00WEBP"))).toBe("webp");
  });

  it("SVG, HTML, düz metin, boş tampon ve WebP olmayan RIFF verisini reddeder", () => {
    expect(
      detectSupportedRasterFormat(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))
    ).toBeNull();
    expect(detectSupportedRasterFormat(Buffer.from('<?xml version="1.0"?><svg/>'))).toBeNull();
    expect(detectSupportedRasterFormat(Buffer.from("<html><body>xss</body></html>"))).toBeNull();
    expect(detectSupportedRasterFormat(Buffer.from("RIFF\x00\x00\x00\x00WAVE"))).toBeNull();
    expect(detectSupportedRasterFormat(Buffer.alloc(0))).toBeNull();
  });
});

describe("önbellek anahtarı ve yol güvenliği", () => {
  it("güvenli sürüm kimliklerini kabul eder, yol geçişi içerenleri reddeder", () => {
    expect(isSafeCacheKey("clxyz12345_abc-9")).toBe(true);
    for (const bad of ["", ".", "..", "../secret", "a/b", "a\\b", "v1.webp", "x".repeat(129)]) {
      expect(isSafeCacheKey(bad), bad).toBe(false);
      expect(() => thumbnailCachePath(bad, "/tmp/thumbs")).toThrow();
    }
  });

  it("thumbnailCachePath her zaman verilen dizinin altında .webp yolu döner", () => {
    const dir = path.resolve("tmp-thumb-dir");
    expect(thumbnailCachePath("ver123", dir)).toBe(path.join(dir, "ver123.webp"));
  });
});

describe("generateThumbnailBuffer — sharp dönüşümü ve güvenlik sınırları", () => {
  async function sampleRaster(format: "jpeg" | "png" | "webp" | "gif", width = 400, height = 200) {
    const base = sharp({
      create: { width, height, channels: 4, background: { r: 30, g: 90, b: 200, alpha: 1 } },
    });
    if (format === "jpeg") return base.jpeg().toBuffer();
    if (format === "png") return base.png().toBuffer();
    if (format === "webp") return base.webp().toBuffer();
    return base.gif().toBuffer();
  }

  it("JPEG, PNG, WebP ve GIF dosyalarını en-boy oranını koruyarak WebP küçük resme çevirir", async () => {
    for (const fmt of ["jpeg", "png", "webp", "gif"] as const) {
      const src = await sampleRaster(fmt, 400, 200);
      const out = await generateThumbnailBuffer(src);
      expect(out, fmt).not.toBeNull();
      expect(detectSupportedRasterFormat(out!), fmt).toBe("webp");

      const meta = await sharp(out!).metadata();
      expect(meta.format).toBe("webp");
      expect(meta.width).toBe(THUMBNAIL_MAX_DIMENSION);
      expect(meta.height).toBe(128);
    }
  });

  it("küçük görselleri gereksiz yere büyütmez (withoutEnlargement)", async () => {
    const tiny = await sampleRaster("png", 40, 30);
    const out = await generateThumbnailBuffer(tiny);
    expect(out).not.toBeNull();
    const meta = await sharp(out!).metadata();
    expect(meta.width).toBe(40);
    expect(meta.height).toBe(30);
  });

  it("SVG içeriğini asla işlemez ve null döner", async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect width="120" height="120" fill="#2563eb"/></svg>'
    );
    expect(await generateThumbnailBuffer(svg)).toBeNull();
  });

  it("bozuk veya boş dosyada null döner", async () => {
    const corruptPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from("bozuk-png-govdesi"),
    ]);
    expect(await generateThumbnailBuffer(corruptPng)).toBeNull();
    expect(await generateThumbnailBuffer(Buffer.from("rastgele metin"))).toBeNull();
    expect(await generateThumbnailBuffer(Buffer.alloc(0))).toBeNull();
  });

  it("piksel sınırını (limitInputPixels) aşan görseli reddeder", async () => {
    const valid = await sampleRaster("png", 50, 50); // 2500 piksel
    expect(await generateThumbnailBuffer(valid, { limitInputPixels: 1000 })).toBeNull();
    expect(await generateThumbnailBuffer(valid, { limitInputPixels: 5000 })).not.toBeNull();
    expect(THUMBNAIL_MAX_INPUT_PIXELS).toBeGreaterThan(0);
  });

  it("kaynak boyut sınırını aşan tamponu sharp'a göndermeden reddeder", async () => {
    const oversized = Buffer.alloc(THUMBNAIL_MAX_SOURCE_BYTES + 1);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(oversized);
    expect(await generateThumbnailBuffer(oversized)).toBeNull();
  });
});
