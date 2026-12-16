import { describe, it, expect } from "vitest";
import {
  contentLengthHeaderLimit,
  decodePasswordHeader,
  effectiveMaxFileBytes,
  isUploadPasswordRateLimited,
  parseContentLength,
  PW_LIMIT_IP_TOKEN,
  PW_WINDOW_IP_TOKEN_MS,
  recordUploadPasswordFailure,
  remainingUploadSlots,
  UPLOAD_REQUEST_MAX_FILE_BYTES,
  uploadRequestStatus,
  type UploadRequestGate,
} from "@/lib/upload-request";

const SIMDI = new Date("2026-12-16T12:00:00Z");

function gate(over: Partial<UploadRequestGate> = {}): UploadRequestGate {
  return {
    revoked: false,
    expiresAt: new Date("2026-12-17T12:00:00Z"),
    maxFiles: 20,
    uploadCount: 0,
    ...over,
  };
}

describe("uploadRequestStatus — geçerli ve geçersiz durumlar", () => {
  it("süresi dolmamış, iptal edilmemiş ve limiti aşmamış isteğe izin verir", () => {
    expect(uploadRequestStatus(gate(), SIMDI)).toEqual({ ok: true });
    expect(uploadRequestStatus(gate({ maxFiles: 5, uploadCount: 4 }), SIMDI)).toEqual({ ok: true });
  });

  it("kayıt yoksa veya iptal edildiyse 404 döner", () => {
    expect(uploadRequestStatus(null, SIMDI)).toMatchObject({ ok: false, reason: "revoked", status: 404 });
    expect(uploadRequestStatus(undefined, SIMDI)).toMatchObject({ ok: false, reason: "revoked", status: 404 });
    expect(uploadRequestStatus(gate({ revoked: true }), SIMDI)).toMatchObject({ ok: false, reason: "revoked", status: 404 });
  });

  it("süresi dolmuş isteği 410 ile reddeder", () => {
    const gecmis = new Date(SIMDI.getTime() - 1);
    expect(uploadRequestStatus(gate({ expiresAt: gecmis }), SIMDI)).toMatchObject({
      ok: false,
      reason: "expired",
      status: 410,
    });
  });

  it("tam sona erme anında henüz geçerlidir (expiresAt < now kuralı)", () => {
    expect(uploadRequestStatus(gate({ expiresAt: SIMDI }), SIMDI).ok).toBe(true);
  });

  it("dosya sayısı limitine ulaşıldığında veya aşıldığında 410 ile reddeder", () => {
    expect(uploadRequestStatus(gate({ maxFiles: 3, uploadCount: 3 }), SIMDI)).toMatchObject({
      ok: false,
      reason: "limit",
      status: 410,
    });
    expect(uploadRequestStatus(gate({ maxFiles: 3, uploadCount: 5 }), SIMDI)).toMatchObject({
      ok: false,
      reason: "limit",
      status: 410,
    });
  });

  it("iptal durumunu süre ve limitten önce değerlendirir", () => {
    const gecmis = new Date("2026-01-01T00:00:00Z");
    expect(uploadRequestStatus(gate({ revoked: true, expiresAt: gecmis, maxFiles: 1, uploadCount: 1 }), SIMDI)).toMatchObject({
      ok: false,
      reason: "revoked",
      status: 404,
    });
  });
});

describe("decodePasswordHeader", () => {
  it("boş veya eksik başlıkta boş dize döner", () => {
    expect(decodePasswordHeader(null)).toEqual({ ok: true, password: "" });
    expect(decodePasswordHeader("")).toEqual({ ok: true, password: "" });
  });

  it("encodeURIComponent ile kodlanmış ASCII dışı Türkçe parolayı doğru çözer", () => {
    const raw = "Şifre-ğüşıöçİ!#2026";
    const encoded = encodeURIComponent(raw);
    expect(decodePasswordHeader(encoded)).toEqual({ ok: true, password: raw });
  });

  it("bozuk yüzde-kodlamada ok: false döner", () => {
    expect(decodePasswordHeader("%E0%A4%A")).toEqual({ ok: false });
  });
});

describe("boyut sınırları ve content-length", () => {
  it("effectiveMaxFileBytes varsayılan olarak 100 MB döner ve 100 MB'ı asla aşmaz", () => {
    expect(effectiveMaxFileBytes(null)).toBe(UPLOAD_REQUEST_MAX_FILE_BYTES);
    expect(effectiveMaxFileBytes(undefined)).toBe(UPLOAD_REQUEST_MAX_FILE_BYTES);
    expect(effectiveMaxFileBytes(0n)).toBe(UPLOAD_REQUEST_MAX_FILE_BYTES);
    expect(effectiveMaxFileBytes(BigInt(500 * 1024 * 1024))).toBe(UPLOAD_REQUEST_MAX_FILE_BYTES);
  });

  it("sistem politikası daha düşükse o sınırı uygular ve contentLengthHeaderLimit 64 KB multipart payı ekler", () => {
    const fiveMb = 5 * 1024 * 1024;
    const overhead = 64 * 1024;
    expect(effectiveMaxFileBytes(BigInt(fiveMb))).toBe(fiveMb);
    expect(contentLengthHeaderLimit(fiveMb)).toBe(fiveMb + overhead);
    expect(contentLengthHeaderLimit(UPLOAD_REQUEST_MAX_FILE_BYTES)).toBe(UPLOAD_REQUEST_MAX_FILE_BYTES + overhead);
    expect(contentLengthHeaderLimit(500 * 1024 * 1024)).toBe(UPLOAD_REQUEST_MAX_FILE_BYTES + overhead);
  });

  it("parseContentLength yalnızca geçerli negatif olmayan tam sayıları kabul eder", () => {
    expect(parseContentLength("0")).toBe(0);
    expect(parseContentLength("104857600")).toBe(104857600);
    expect(parseContentLength(" 42 ")).toBe(42);
    expect(parseContentLength(null)).toBeNull();
    expect(parseContentLength("")).toBeNull();
    expect(parseContentLength("-5")).toBeNull();
    expect(parseContentLength("12.5")).toBeNull();
    expect(parseContentLength("abc")).toBeNull();
  });

  it("remainingUploadSlots 0'ın altına düşmez", () => {
    expect(remainingUploadSlots({ maxFiles: 5, uploadCount: 2 })).toBe(3);
    expect(remainingUploadSlots({ maxFiles: 5, uploadCount: 5 })).toBe(0);
    expect(remainingUploadSlots({ maxFiles: 5, uploadCount: 9 })).toBe(0);
  });
});

describe("parola başarısızlık hız sınırı", () => {
  it("IP+token için limite kadar izin verir, sonrasında engeller ve pencere bitince açılır", () => {
    const tok = `unit-tok-${Date.now()}`;
    const ip = "198.51.100.10";
    const t0 = 1_700_000_000_000;

    for (let i = 0; i < PW_LIMIT_IP_TOKEN; i++) {
      expect(isUploadPasswordRateLimited(tok, ip, t0)).toBe(false);
      recordUploadPasswordFailure(tok, ip, t0);
    }
    expect(isUploadPasswordRateLimited(tok, ip, t0)).toBe(true);
    // Farklı IP henüz engellenmemiştir.
    expect(isUploadPasswordRateLimited(tok, "198.51.100.11", t0)).toBe(false);
    // Pencere geçince tekrar açılır.
    expect(isUploadPasswordRateLimited(tok, ip, t0 + PW_WINDOW_IP_TOKEN_MS + 1)).toBe(false);
  });
});
