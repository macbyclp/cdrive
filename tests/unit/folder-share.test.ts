import { describe, it, expect, afterEach } from "vitest";
import {
  FOLDER_SHARE_PW_LIMIT_IP_TOKEN,
  FOLDER_SHARE_PW_LIMIT_TOKEN,
  FOLDER_SHARE_PW_WINDOW_IP_TOKEN_MS,
  FOLDER_SHARE_UNLOCK_TTL_S,
  FOLDER_SHARE_ZIP_MAX_BYTES,
  FOLDER_SHARE_ZIP_MAX_FILES,
  folderShareCookieName,
  folderShareLinkStatus,
  folderShareZipLimits,
  isFolderSharePasswordRateLimited,
  makeFolderShareUnlock,
  recordFolderSharePasswordFailure,
  verifyFolderShareUnlock,
  type FolderShareLinkGate,
} from "@/lib/folder-share";

const SIMDI = new Date("2026-12-17T12:00:00Z");

function gate(over: Partial<FolderShareLinkGate> = {}): FolderShareLinkGate {
  return {
    revoked: false,
    expiresAt: new Date("2026-12-18T12:00:00Z"),
    ...over,
  };
}

describe("folderShareLinkStatus — geçerli ve geçersiz durumlar", () => {
  it("süresi dolmamış ve iptal edilmemiş bağlantıya izin verir", () => {
    expect(folderShareLinkStatus(gate(), SIMDI)).toEqual({ ok: true });
  });

  it("kayıt yoksa veya iptal edildiyse 404 döner", () => {
    expect(folderShareLinkStatus(null, SIMDI)).toMatchObject({ ok: false, reason: "revoked", status: 404 });
    expect(folderShareLinkStatus(undefined, SIMDI)).toMatchObject({ ok: false, reason: "revoked", status: 404 });
    expect(folderShareLinkStatus(gate({ revoked: true }), SIMDI)).toMatchObject({
      ok: false,
      reason: "revoked",
      status: 404,
    });
  });

  it("süresi dolmuş bağlantıyı 410 ile reddeder", () => {
    const gecmis = new Date(SIMDI.getTime() - 1);
    expect(folderShareLinkStatus(gate({ expiresAt: gecmis }), SIMDI)).toMatchObject({
      ok: false,
      reason: "expired",
      status: 410,
    });
  });

  it("tam sona erme anında henüz geçerlidir (expiresAt < now kuralı)", () => {
    expect(folderShareLinkStatus(gate({ expiresAt: SIMDI }), SIMDI).ok).toBe(true);
  });

  it("iptal durumunu süre dolumundan önce değerlendirir", () => {
    const gecmis = new Date("2026-01-01T00:00:00Z");
    expect(folderShareLinkStatus(gate({ revoked: true, expiresAt: gecmis }), SIMDI)).toMatchObject({
      ok: false,
      reason: "revoked",
      status: 404,
    });
  });
});

describe("imzalı kilit-açma çerezi (makeFolderShareUnlock / verifyFolderShareUnlock)", () => {
  const linkId = "cm1234567890abcdef";
  const pwHash = "$2a$10$examplehashvalueforunittest";
  const t0 = 1_700_000_000_000;

  it("üretilen çerez aynı bağlantı, parola özeti ve süre içinde doğrulanır", () => {
    const val = makeFolderShareUnlock(linkId, pwHash, t0);
    expect(verifyFolderShareUnlock(linkId, pwHash, val, t0)).toBe(true);
    expect(verifyFolderShareUnlock(linkId, pwHash, val, t0 + (FOLDER_SHARE_UNLOCK_TTL_S - 1) * 1000)).toBe(true);
    expect(folderShareCookieName(linkId)).toBe(`fsh_${linkId.slice(-12)}`);
  });

  it("farklı bağlantı kimliği, farklı parola özeti, kurcalanmış imza veya süresi dolmuş çerezi reddeder", () => {
    const val = makeFolderShareUnlock(linkId, pwHash, t0);
    expect(verifyFolderShareUnlock("baska-id", pwHash, val, t0)).toBe(false);
    expect(verifyFolderShareUnlock(linkId, "$2a$10$farklihash", val, t0)).toBe(false);
    expect(verifyFolderShareUnlock(linkId, pwHash, `${val.slice(0, -1)}x`, t0)).toBe(false);
    expect(verifyFolderShareUnlock(linkId, pwHash, val, t0 + (FOLDER_SHARE_UNLOCK_TTL_S + 1) * 1000)).toBe(false);
  });

  it("boş veya bozuk çerez değerlerini reddeder", () => {
    for (const bad of [null, undefined, "", "123", "abc.def", "123.sig.extra", "12.5.sig"]) {
      expect(verifyFolderShareUnlock(linkId, pwHash, bad, t0)).toBe(false);
    }
  });
});

describe("parola başarısızlık hız sınırı", () => {
  it("IP+token için limite kadar izin verir, sonrasında engeller ve pencere bitince açılır", () => {
    const tok = `fs-unit-tok-${Date.now()}`;
    const ip = "198.51.100.20";
    const t0 = 1_700_000_000_000;

    for (let i = 0; i < FOLDER_SHARE_PW_LIMIT_IP_TOKEN; i++) {
      expect(isFolderSharePasswordRateLimited(tok, ip, t0)).toBe(false);
      recordFolderSharePasswordFailure(tok, ip, t0);
    }
    expect(isFolderSharePasswordRateLimited(tok, ip, t0)).toBe(true);
    // Farklı IP henüz engellenmemiştir.
    expect(isFolderSharePasswordRateLimited(tok, "198.51.100.21", t0)).toBe(false);
    // Pencere geçince tekrar açılır.
    expect(isFolderSharePasswordRateLimited(tok, ip, t0 + FOLDER_SHARE_PW_WINDOW_IP_TOKEN_MS + 1)).toBe(false);
  });

  it("farklı IP'lerden gelen toplam denemeler token sınırını aşınca tüm IP'leri keser", () => {
    const tok = `fs-unit-tok-global-${Date.now()}`;
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < FOLDER_SHARE_PW_LIMIT_TOKEN; i++) {
      recordFolderSharePasswordFailure(tok, `198.51.100.${(i % 200) + 1}`, t0);
    }
    expect(isFolderSharePasswordRateLimited(tok, "198.51.100.250", t0)).toBe(true);
  });
});

describe("folderShareZipLimits", () => {
  const prevFiles = process.env.FOLDER_SHARE_ZIP_MAX_FILES;
  const prevBytes = process.env.FOLDER_SHARE_ZIP_MAX_BYTES;

  afterEach(() => {
    if (prevFiles === undefined) delete process.env.FOLDER_SHARE_ZIP_MAX_FILES;
    else process.env.FOLDER_SHARE_ZIP_MAX_FILES = prevFiles;
    if (prevBytes === undefined) delete process.env.FOLDER_SHARE_ZIP_MAX_BYTES;
    else process.env.FOLDER_SHARE_ZIP_MAX_BYTES = prevBytes;
  });

  it("ortam değişkeni yokken güvenli varsayılanları döner", () => {
    delete process.env.FOLDER_SHARE_ZIP_MAX_FILES;
    delete process.env.FOLDER_SHARE_ZIP_MAX_BYTES;
    const limits = folderShareZipLimits();
    expect(limits.maxFiles).toBe(FOLDER_SHARE_ZIP_MAX_FILES);
    expect(limits.maxBytes).toBe(FOLDER_SHARE_ZIP_MAX_BYTES);
  });

  it("ortam değişkeni ile yalnızca güvenli tavanın altına indirilebilir, üstüne çıkamaz", () => {
    process.env.FOLDER_SHARE_ZIP_MAX_FILES = "5";
    process.env.FOLDER_SHARE_ZIP_MAX_BYTES = "1024";
    expect(folderShareZipLimits()).toMatchObject({ maxFiles: 5, maxBytes: 1024 });

    process.env.FOLDER_SHARE_ZIP_MAX_FILES = "999999";
    process.env.FOLDER_SHARE_ZIP_MAX_BYTES = String(FOLDER_SHARE_ZIP_MAX_BYTES * 10);
    expect(folderShareZipLimits()).toMatchObject({
      maxFiles: FOLDER_SHARE_ZIP_MAX_FILES,
      maxBytes: FOLDER_SHARE_ZIP_MAX_BYTES,
    });

    process.env.FOLDER_SHARE_ZIP_MAX_FILES = "0";
    process.env.FOLDER_SHARE_ZIP_MAX_BYTES = "-5";
    expect(folderShareZipLimits()).toMatchObject({
      maxFiles: FOLDER_SHARE_ZIP_MAX_FILES,
      maxBytes: FOLDER_SHARE_ZIP_MAX_BYTES,
    });
  });
});
