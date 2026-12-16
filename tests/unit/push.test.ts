import { describe, it, expect } from "vitest";
import {
  buildPushPayload,
  getVapidConfig,
  hashPushEndpoint,
  isAllowedPushEndpoint,
  isGonePushError,
  isPushConfigured,
  isValidPushKey,
  PUSH_BODY_MAX_LEN,
  PUSH_ENDPOINT_MAX_LEN,
  pushTitleForType,
  pushUrlForNotification,
  validatePushEndpoint,
  validatePushKeys,
} from "@/lib/push";

describe("VAPID yapılandırması", () => {
  it("üç ortam değişkeninden herhangi biri eksik veya boşsa null döner (sessizce kapalı)", () => {
    expect(getVapidConfig({} as NodeJS.ProcessEnv)).toBeNull();
    expect(isPushConfigured({} as NodeJS.ProcessEnv)).toBe(false);
    expect(
      getVapidConfig({
        VAPID_PUBLIC_KEY: "pub",
        VAPID_PRIVATE_KEY: "priv",
      } as NodeJS.ProcessEnv)
    ).toBeNull();
    expect(
      getVapidConfig({
        VAPID_PUBLIC_KEY: "   ",
        VAPID_PRIVATE_KEY: "priv",
        VAPID_SUBJECT: "mailto:a@example.com",
      } as NodeJS.ProcessEnv)
    ).toBeNull();
  });

  it("VAPID_SUBJECT mailto: veya https:// ile başlamıyorsa geçersiz sayar", () => {
    expect(
      getVapidConfig({
        VAPID_PUBLIC_KEY: "pub",
        VAPID_PRIVATE_KEY: "priv",
        VAPID_SUBJECT: "http://example.com",
      } as NodeJS.ProcessEnv)
    ).toBeNull();
    expect(
      getVapidConfig({
        VAPID_PUBLIC_KEY: "pub",
        VAPID_PRIVATE_KEY: "priv",
        VAPID_SUBJECT: "bildirim@example.com",
      } as NodeJS.ProcessEnv)
    ).toBeNull();
  });

  it("geçerli mailto: ve https:// subject ile yapılandırmayı kırparak döner", () => {
    expect(
      getVapidConfig({
        VAPID_PUBLIC_KEY: " pubKey123 ",
        VAPID_PRIVATE_KEY: " privKey456 ",
        VAPID_SUBJECT: " mailto:bildirim@example.com ",
      } as NodeJS.ProcessEnv)
    ).toEqual({
      publicKey: "pubKey123",
      privateKey: "privKey456",
      subject: "mailto:bildirim@example.com",
    });

    expect(
      isPushConfigured({
        VAPID_PUBLIC_KEY: "pubKey123",
        VAPID_PRIVATE_KEY: "privKey456",
        VAPID_SUBJECT: "https://cdrive.example.com",
      } as NodeJS.ProcessEnv)
    ).toBe(true);
  });
});

describe("validatePushEndpoint — SSRF koruması", () => {
  it("bilinen push servislerinin (FCM, Mozilla, Apple, Windows) HTTPS uç noktalarını kabul eder", () => {
    const valid = [
      "https://fcm.googleapis.com/fcm/send/dGVzdC10b2tlbg",
      "https://fcm.googleapis.com:443/fcm/send/dGVzdC10b2tlbg",
      "https://updates.push.services.mozilla.com/wpush/v2/gAAAAABtest",
      "https://shard-1.push.services.mozilla.com/wpush/v2/abc",
      "https://web.push.apple.com/QAbCdEf123456",
      "https://apns-01.push.apple.com/QAbCdEf123456",
      "https://wns2-par02p.notify.windows.com/w/?token=BQYAAAB",
    ];
    for (const ep of valid) {
      expect(validatePushEndpoint(ep), ep).toEqual({ ok: true, endpoint: ep });
      expect(isAllowedPushEndpoint(ep), ep).toBe(true);
    }
  });

  it("HTTPS dışındaki protokolleri reddeder", () => {
    for (const ep of [
      "http://fcm.googleapis.com/fcm/send/abc",
      "http://updates.push.services.mozilla.com/wpush/v2/abc",
      "ftp://fcm.googleapis.com/fcm/send/abc",
      "file:///etc/passwd",
      "javascript:alert(1)",
    ]) {
      expect(isAllowedPushEndpoint(ep), ep).toBe(false);
    }
  });

  it("özel port, kimlik bilgisi, yerel ağ/IP ve bilinmeyen alan adlarını reddeder", () => {
    const blocked = [
      "https://fcm.googleapis.com:8443/fcm/send/abc",
      "https://updates.push.services.mozilla.com:9000/wpush/v2/abc",
      "https://user:pass@fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com@evil.com/fcm/send/abc",
      "https://localhost/push/1",
      "https://127.0.0.1/push/1",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::1]/push/1",
      "https://10.0.0.1/push/1",
      "https://cdrive-updater/update",
      "https://evil.example.com/fcm/send/abc",
      "https://fcm.googleapis.com.evil.com/fcm/send/abc",
      "https://evilfcm.googleapis.com/fcm/send/abc",
      "https://sub.fcm.googleapis.com/fcm/send/abc",
      "https://evilnotify.windows.com/w/?token=1",
      "https://notify.windows.com/w/?token=1",
      "https://push.apple.com/Qabc",
      "https://push.services.mozilla.com/wpush/v2/abc",
      "https://fcm.googleapis.com./fcm/send/abc",
      "https://fcm.googleapis.com",
      "https://fcm.googleapis.com/",
      "https://fcm.googleapis.com/fcm/send/a\nb",
      `https://fcm.googleapis.com/fcm/send/${"a".repeat(PUSH_ENDPOINT_MAX_LEN)}`,
      "",
      null,
      123,
    ];
    for (const ep of blocked) {
      expect(isAllowedPushEndpoint(ep), String(ep)).toBe(false);
    }
  });
});

describe("anahtar doğrulama ve endpoint hash", () => {
  it("geçerli base64url p256dh ve auth anahtarlarını kabul eder, kısaları ve geçersizleri reddeder", () => {
    const validP256dh = "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM";
    const validAuth = "tBHItJI5svbpez7KI4CCXg";

    expect(validatePushKeys({ p256dh: validP256dh, auth: validAuth })).toBe(true);
    expect(validatePushKeys({ p256dh: "kisa", auth: validAuth })).toBe(false);
    expect(validatePushKeys({ p256dh: validP256dh, auth: "kisa" })).toBe(false);
    expect(validatePushKeys({ p256dh: `${validP256dh}!@#`, auth: validAuth })).toBe(false);
    expect(isValidPushKey(null, 16)).toBe(false);
  });

  it("hashPushEndpoint 64 karakterlik sabit SHA-256 hex özeti döner", () => {
    const h1 = hashPushEndpoint("https://fcm.googleapis.com/fcm/send/abc");
    const h2 = hashPushEndpoint("https://fcm.googleapis.com/fcm/send/abc");
    const h3 = hashPushEndpoint("https://fcm.googleapis.com/fcm/send/def");
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });
});

describe("bildirim yükü ve yönlendirme URL'si", () => {
  it("tür ve hedefe göre doğru Türkçe başlık ve URL üretir", () => {
    expect(pushTitleForType("CHAT_DM")).toBe("Yeni mesaj");
    expect(pushTitleForType("CHAT_MENTION")).toBe("Sohbette bahsedildin");
    expect(pushTitleForType("APPROVAL_REQUESTED")).toBe("Onayınız bekleniyor");

    expect(pushUrlForNotification({ targetType: "chat_dm", targetId: "u1" })).toContain("/chat?dm=u1");
    expect(pushUrlForNotification({ targetType: "chat_channel", targetId: "c1" })).toContain("/chat?channel=c1");
    expect(pushUrlForNotification({ targetType: "approval", targetId: "f1" })).toContain("/drive?approval=f1");
    expect(pushUrlForNotification({ targetType: "folder", targetId: "fld1" })).toContain("/drive?folder=fld1");
    expect(pushUrlForNotification({ targetType: "drive_root" })).toMatch(/\/drive$/);
    expect(pushUrlForNotification({ targetType: "order", targetId: "o1", canManageOrders: true })).toContain("/accounting?open=o1");
    expect(pushUrlForNotification({ targetType: "order", targetId: "o1", canManageOrders: false })).toContain("/orders?open=o1");
    expect(pushUrlForNotification({})).toContain("/drive?view=shared");
  });

  it("uzun bildirim gövdesini kırpar ve hedef varsa tag ekler", () => {
    const longMsg = "a".repeat(PUSH_BODY_MAX_LEN + 50);
    const payload = buildPushPayload({
      type: "CHAT_DM",
      message: longMsg,
      targetType: "chat_dm",
      targetId: "sender1",
    });
    expect(payload.title).toBe("Yeni mesaj");
    expect(payload.body.length).toBe(PUSH_BODY_MAX_LEN);
    expect(payload.body.endsWith("…")).toBe(true);
    expect(payload.tag).toBe("cdrive:chat_dm:sender1");
    expect(payload.url).toContain("/chat?dm=sender1");
  });
});

describe("isGonePushError", () => {
  it("yalnız 404 ve 410 durum kodlarını kalıcı geçersiz abonelik sayar", () => {
    expect(isGonePushError({ statusCode: 404 })).toBe(true);
    expect(isGonePushError({ statusCode: 410 })).toBe(true);
    expect(isGonePushError(Object.assign(new Error("Gone"), { statusCode: 410 }))).toBe(true);

    expect(isGonePushError({ statusCode: 400 })).toBe(false);
    expect(isGonePushError({ statusCode: 401 })).toBe(false);
    expect(isGonePushError({ statusCode: 429 })).toBe(false);
    expect(isGonePushError({ statusCode: 500 })).toBe(false);
    expect(isGonePushError({ statusCode: 503 })).toBe(false);
    expect(isGonePushError(new Error("timeout"))).toBe(false);
    expect(isGonePushError(null)).toBe(false);
    expect(isGonePushError(undefined)).toBe(false);
  });
});
