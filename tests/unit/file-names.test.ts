import { describe, it, expect } from "vitest";
import { copyNameFor, firstFreeName } from "@/lib/file-names";
import { validFileName } from "@/lib/agent-upload";

describe("copyNameFor", () => {
  it("uzantıdan önce (kopya) ekler", () => {
    expect(copyNameFor("rapor.pdf")).toBe("rapor (kopya).pdf");
    expect(copyNameFor("arşiv.tar.gz")).toBe("arşiv.tar (kopya).gz");
  });
  it("uzantısız ve nokta ile başlayan adlarda sona ekler", () => {
    expect(copyNameFor("README")).toBe("README (kopya)");
    expect(copyNameFor(".env")).toBe(".env (kopya)");
  });
});

describe("firstFreeName", () => {
  it("ad boştaysa olduğu gibi döner", async () => {
    expect(await firstFreeName("a.txt", async () => false)).toBe("a.txt");
  });
  it("dolu adlar için (2), (3) ... dener", async () => {
    const taken = new Set(["a.txt", "a (2).txt"]);
    expect(await firstFreeName("a.txt", async (n) => taken.has(n))).toBe("a (3).txt");
  });
});

describe("191 karakter sınırı (VARCHAR(191))", () => {
  const long = "a".repeat(187) + ".pdf"; // 191
  it("validFileName: 191 geçer, 192 reddedilir", () => {
    expect(long.length).toBe(191);
    expect(validFileName(long)).toBe(true);
    expect(validFileName("a".repeat(192))).toBe(false);
    expect(validFileName("a".repeat(190) + " ")).toBe(true); // kırpılmış 190, ham 191
    expect(validFileName(" " + "a".repeat(191))).toBe(false); // ham 192
  });
  it("copyNameFor 191 karakterlik adı aşmaz ve uzantıyı korur", () => {
    const out = copyNameFor(long);
    expect(out.length).toBeLessThanOrEqual(191);
    expect(out.endsWith(" (kopya).pdf")).toBe(true);
    expect(copyNameFor("b".repeat(191)).length).toBeLessThanOrEqual(191);
  });
  it("firstFreeName sıralı ve rastgele sonekte 191'i aşmaz", async () => {
    const seq = await firstFreeName(long, async (n) => n === long);
    expect(seq.length).toBeLessThanOrEqual(191);
    expect(seq.endsWith(" (2).pdf")).toBe(true);
    const rnd = await firstFreeName(long, async () => true);
    expect(rnd.length).toBeLessThanOrEqual(191);
    const folder = await firstFreeName("k".repeat(191), async (n) => n.length === 191, { withExt: false });
    expect(folder.length).toBeLessThanOrEqual(191);
  });
});
