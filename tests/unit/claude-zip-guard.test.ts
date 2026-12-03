import { describe, it, expect } from "vitest";
import AdmZip from "adm-zip";
import { readableText } from "@/lib/claude";

// Word/PowerPoint okuma: ilan edilen boyutu 0 olan ama sıkıştırılmış verisi bulunan girdi (bomba hilesi) okunmaz.
function docxWith(xml: string, declaredZero: boolean): Buffer {
  const zip = new AdmZip();
  zip.addFile("word/document.xml", Buffer.from(xml));
  const buf = zip.toBuffer();
  if (!declaredZero) return buf;
  // Yerel başlık (ofset 22) ve merkezi dizin (ofset 24) "uncompressed size" alanlarını 0 yap.
  const out = Buffer.from(buf);
  const local = out.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  out.writeUInt32LE(0, local + 22);
  const central = out.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  out.writeUInt32LE(0, central + 24);
  return out;
}

describe("docx okuma: zip bombası koruması", () => {
  const xml = `<w:document><w:body><w:p><w:r><w:t>${"merhaba ".repeat(200)}</w:t></w:r></w:p></w:body></w:document>`;

  it("normal docx okunur", async () => {
    const text = await readableText(docxWith(xml, false), "application/octet-stream", "a.docx");
    expect(text).toContain("merhaba");
  });

  it("boyutu 0 ilan edilmiş sıkıştırılmış girdi reddedilir", async () => {
    const text = await readableText(docxWith(xml, true), "application/octet-stream", "a.docx");
    expect(text).toBeNull();
  });
});
