import { describe, it, expect } from "vitest";
import { sanitizeZipSegment } from "@/lib/zip-extract";
import { validFileName } from "@/lib/agent-upload";
import { firstFreeName, FREE_NAME_MAX_TRIES } from "@/lib/file-names";

const BS = String.fromCharCode(92);

describe("sanitizeZipSegment", () => {
  it("normal adları olduğu gibi bırakır", () => {
    expect(sanitizeZipSegment("rapor.pdf")).toBe("rapor.pdf");
    expect(sanitizeZipSegment("Klasör Adı")).toBe("Klasör Adı");
  });
  it("Türkçe karakterleri korur", () => {
    expect(sanitizeZipSegment("ÇğİıÖşÜ çalışma planı.docx")).toBe("ÇğİıÖşÜ çalışma planı.docx");
  });
  it("yasaklı karakterleri _ yapar", () => {
    expect(sanitizeZipSegment(`a${BS}b/c:d*e?f"g<h>i|j.txt`)).toBe("a_b_c_d_e_f_g_h_i_j.txt");
  });
  it("kontrol karakterlerini siler", () => {
    expect(sanitizeZipSegment("a\u0000b\u001fc\u007fd\u0085e.txt")).toBe("abcde.txt");
    expect(sanitizeZipSegment("a\nb\tc.txt")).toBe("abc.txt");
  });
  it("baştaki/sondaki boşluk ve sondaki nokta/boşlukları atar", () => {
    expect(sanitizeZipSegment("  ad.txt  ")).toBe("ad.txt");
    expect(sanitizeZipSegment("ad. . ")).toBe("ad");
    expect(sanitizeZipSegment("klasör...")).toBe("klasör");
  });
  it("baştaki noktayı korur (gizli dosya kararı çağırana ait)", () => {
    expect(sanitizeZipSegment(".gizli")).toBe(".gizli");
  });
  it("boş, '.', '..' ve yalnız kontrol/nokta/boşluk adlarını reddeder", () => {
    for (const bad of ["", ".", "..", "...", "   ", "\u0000\u0001", " . "]) expect(sanitizeZipSegment(bad)).toBeNull();
  });
  it("uzun adı 191 karaktere kısaltır ve uzantıyı korur", () => {
    const out = sanitizeZipSegment("a".repeat(500) + ".pdf")!;
    expect(out.length).toBe(191);
    expect(out.endsWith(".pdf")).toBe(true);
  });
  it("uzantısız uzun adı kısaltır; çok uzun 'uzantıyı' uzantı saymaz", () => {
    expect(sanitizeZipSegment("b".repeat(300))!.length).toBe(191);
    expect(sanitizeZipSegment("x." + "y".repeat(300))!.length).toBeLessThanOrEqual(191);
  });
  it("kısaltmada vekil çiftini bölmez", () => {
    const out = sanitizeZipSegment("a".repeat(190) + "😀😀")!;
    expect(out.length).toBeLessThanOrEqual(191);
    expect(out).not.toMatch(/[\ud800-\udbff]$/);
  });
  it("sonuç her zaman validFileName'den geçer", () => {
    const inputs = [`x${BS}y`, "a:b", "ş".repeat(400), "CON ", "ad\u0000", "..a", "a/b"];
    for (const i of inputs) {
      const out = sanitizeZipSegment(i);
      if (out !== null) expect(validFileName(out)).toBe(true);
    }
  });
});

describe("firstFreeName üst sınırı", () => {
  it("hep doluysa sınırdan sonra rastgele sonek ile biter", async () => {
    let calls = 0;
    const out = await firstFreeName("a.txt", async () => (++calls <= FREE_NAME_MAX_TRIES + 5 ? true : false));
    expect(calls).toBeLessThanOrEqual(FREE_NAME_MAX_TRIES + 2);
    expect(out).toMatch(/^a \([0-9a-f]{8}\)\.txt$/);
  });
  it("withExt:false klasör adında noktadan sonrasını uzantı saymaz", async () => {
    const taken = new Set(["proje.v2"]);
    expect(await firstFreeName("proje.v2", async (n) => taken.has(n), { withExt: false })).toBe("proje.v2 (2)");
  });
});
