import { describe, it, expect } from "vitest";
import nodemailer from "nodemailer";
import { buildMailOptions, assertSingleRecipient } from "@/lib/mailer";

// Ağ yok: jsonTransport mesajı JSON olarak üretir.
const transport = nodemailer.createTransport({ jsonTransport: true });
const cfg = { from: "Cdrive <no-reply@example.com>" };

describe("mailer — mesaj üretimi", () => {
  it("from/to/subject/text/html doğru kurulur", async () => {
    const info = await transport.sendMail(
      buildMailOptions(cfg, { to: "ali@example.com", subject: "Merhaba", text: "metin", html: "<p>html</p>" }),
    );
    const msg = JSON.parse(info.message as string);
    expect(msg.from.address).toBe("no-reply@example.com");
    expect(msg.from.name).toBe("Cdrive");
    expect(msg.to).toEqual([{ address: "ali@example.com", name: "" }]);
    expect(msg.subject).toBe("Merhaba");
    expect(msg.text).toBe("metin");
    expect(msg.html).toBe("<p>html</p>");
    expect(info.envelope.to).toEqual(["ali@example.com"]);
  });

  it("alıcıdaki boşluk kırpılır", () => {
    expect(assertSingleRecipient("  a@b.co ")).toBe("a@b.co");
  });

  it.each([
    "a@b.co, evil@x.com",
    "a@b.co;evil@x.com",
    "a@b.co\r\nBcc: evil@x.com",
    "Ad <a@b.co>",
    "yok-at-isareti",
    "",
    "a@b.co>",
  ])("biçimsiz alıcı reddedilir: %j", (bad) => {
    expect(() => assertSingleRecipient(bad)).toThrow("Geçersiz alıcı");
  });

  it("string olmayan (dizi/iç içe dizi) alıcı reddedilir", () => {
    expect(() => assertSingleRecipient(["a@b.co"])).toThrow();
    expect(() => assertSingleRecipient([["a@b.co"]])).toThrow();
    expect(() => assertSingleRecipient(undefined)).toThrow();
    expect(() => buildMailOptions(cfg, { to: ["x@y.co"] as unknown as string, subject: "s", text: "t" })).toThrow();
  });
});
