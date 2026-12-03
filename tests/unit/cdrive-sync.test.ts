import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// İstemci yardımcıları düz .mjs (public/ altında, sıfır bağımlılık)
import { backoffDelay, conflictName, loadState, saveState, findLink, pathKey, isRetriable, parseArgs, sha256File, sha256Buffer, stamp } from "../../public/cdrive-sync/lib.mjs";


function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cdrive-sync-test-"));
}

describe("conflictName", () => {
  const d = new Date(2026, 11, 4, 9, 5); // yerel saat: 2026-12-04 09:05
  it("gövde + (çakışma tarih saat) + uzantı", () => {
    expect(conflictName("rapor.xlsx", d)).toBe("rapor (çakışma 2026-12-04 0905).xlsx");
    expect(conflictName("a.b.tar.gz", d)).toBe("a.b.tar (çakışma 2026-12-04 0905).gz");
  });
  it("uzantısız ve baştaki noktalı adlar", () => {
    expect(conflictName("NOTLAR", d)).toBe("NOTLAR (çakışma 2026-12-04 0905)");
    expect(conflictName(".env", d)).toBe(".env (çakışma 2026-12-04 0905)");
  });
  it("stamp biçimi", () => {
    expect(stamp(new Date(2026, 0, 2, 23, 59))).toBe("2026-01-02 2359");
  });
});

describe("backoffDelay / isRetriable", () => {
  it("1,2,4,… sn ve 60 sn tavanı", () => {
    expect([0, 1, 2, 3, 4, 5].map(backoffDelay)).toEqual([1000, 2000, 4000, 8000, 16000, 32000]);
    expect(backoffDelay(6)).toBe(60_000);
    expect(backoffDelay(50)).toBe(60_000);
    expect(backoffDelay(-3)).toBe(1000);
    expect(backoffDelay(NaN)).toBe(1000);
  });
  it("yalnız ağ hatası, 429 ve 5xx yeniden denenir", () => {
    expect(isRetriable({ ok: false, network: true })).toBe(true);
    expect(isRetriable({ ok: false, status: 429 })).toBe(true);
    expect(isRetriable({ ok: false, status: 503 })).toBe(true);
    for (const status of [400, 401, 403, 404, 409, 413]) expect(isRetriable({ ok: false, status })).toBe(false);
    expect(isRetriable({ ok: true, status: 201 })).toBe(false);
  });
});

describe("durum dosyası", () => {
  it("yoksa boş; yaz → oku gidiş-dönüş; geçici dosya kalmaz", () => {
    const dir = tmpDir();
    const file = path.join(dir, "state.json");
    expect(loadState(file)).toEqual({ links: [] });
    const link = { path: path.join(dir, "a.txt"), fileId: "F1", lastHash: "h", lastVersionId: "v1", lastSyncedAt: "2026-12-04T00:00:00.000Z" };
    saveState(file, { links: [link] });
    expect(loadState(file).links).toEqual([link]);
    saveState(file, { links: [{ ...link, lastVersionId: "v2" }] }); // üzerine yazma
    expect(loadState(file).links[0].lastVersionId).toBe("v2");
    expect(fs.readdirSync(dir)).toEqual(["state.json"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it("bozuk JSON hata verir (sessizce sıfırlanmaz)", () => {
    const dir = tmpDir();
    const file = path.join(dir, "state.json");
    fs.writeFileSync(file, "{bozuk");
    expect(() => loadState(file)).toThrow(/bozuk JSON/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it("geçersiz kayıtlar süzülür; findLink yol anahtarıyla eşleşir", () => {
    const dir = tmpDir();
    const file = path.join(dir, "state.json");
    fs.writeFileSync(file, JSON.stringify({ links: [{ path: "x" }, null, { path: path.join(dir, "b.txt"), fileId: "F2" }] }));
    const st = loadState(file);
    expect(st.links).toHaveLength(1);
    expect(findLink(st, path.join(dir, ".", "b.txt"))?.fileId).toBe("F2");
    expect(findLink(st, path.join(dir, "yok.txt"))).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it("pathKey: Windows'ta büyük/küçük harf duyarsız, diğerlerinde duyarlı", () => {
    expect(pathKey("C:\\Dosya\\A.txt", "win32")).toBe(pathKey("c:\\dosya\\a.TXT", "win32"));
    expect(pathKey("/a/B", "linux")).not.toBe(pathKey("/a/b", "linux"));
  });
});

describe("parseArgs / sha256", () => {
  it("konumsal + bayraklar", () => {
    expect(parseArgs(["a.txt", "--folder", "F", "--name", "ad.txt"])).toEqual({ positional: ["a.txt"], flags: { folder: "F", name: "ad.txt" } });
    expect(parseArgs(["--help"]).flags.help).toBe(true);
    expect(() => parseArgs(["--bilinmeyen", "x"])).toThrow(/Bilinmeyen/);
    expect(() => parseArgs(["a", "--file"])).toThrow(/değer gerekli/);
  });
  it("akışlı özet, bellek özetiyle aynı", async () => {
    const dir = tmpDir();
    const f = path.join(dir, "x.bin");
    fs.writeFileSync(f, "merhaba");
    expect(await sha256File(f)).toBe(sha256Buffer(Buffer.from("merhaba")));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
