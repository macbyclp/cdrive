import { describe, it, expect, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import type { User } from "@prisma/client";

const cookieJar = vi.hoisted(() => new Map<string, string>());
const sendNotificationMock = vi.hoisted(() => vi.fn());

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieJar.get(name);
      return value !== undefined ? { name, value } : undefined;
    },
    set: (name: string, value: string) => {
      cookieJar.set(name, value);
    },
    delete: (name: string) => {
      cookieJar.delete(name);
    },
  }),
}));

vi.mock("web-push", () => ({
  sendNotification: sendNotificationMock,
}));

import { prisma } from "@/lib/prisma";
import { createSession, hashPassword, revokeOtherSessions, revokeSession } from "@/lib/auth";
import { notifyUser } from "@/lib/notify";
import { GET as getPush, POST as postPush, DELETE as deletePush } from "@/app/api/account/push/route";
import { DELETE as deletePushById } from "@/app/api/account/push/[id]/route";
import { POST as postChatMessage } from "@/app/api/chat/messages/route";
import { POST as postLogout } from "@/app/api/auth/logout/route";
import { POST as postChangePassword } from "@/app/api/account/password/route";
import { POST as postResetPassword } from "@/app/api/auth/reset-password/route";
import { PATCH as patchAdminUser } from "@/app/api/admin/users/[id]/route";
import { createTestUser, cleanupTestData } from "../helpers/db";

const VALID_P256DH = "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM";
const VALID_AUTH = "tBHItJI5svbpez7KI4CCXg";

const ORIG_VAPID = {
  pub: process.env.VAPID_PUBLIC_KEY,
  priv: process.env.VAPID_PRIVATE_KEY,
  subj: process.env.VAPID_SUBJECT,
};

let userIds: string[] = [];
let channelIds: string[] = [];
let endpointSeq = 1;

function nextEndpoint(provider: "fcm" | "mozilla" | "apple" | "windows" = "fcm") {
  const id = `${Date.now()}-${endpointSeq++}`;
  if (provider === "mozilla") return `https://updates.push.services.mozilla.com/wpush/v2/test-${id}`;
  if (provider === "apple") return `https://web.push.apple.com/Qtest-${id}`;
  if (provider === "windows") return `https://wns2-par02p.notify.windows.com/w/?token=test-${id}`;
  return `https://fcm.googleapis.com/fcm/send/test-${id}`;
}

function enableVapid() {
  process.env.VAPID_PUBLIC_KEY = "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U";
  process.env.VAPID_PRIVATE_KEY = "UUxI4O8-FbRouAevSmBQ6o18hgE4nSG3qwvJTfKc-ls";
  process.env.VAPID_SUBJECT = "mailto:bildirim@cdrive.test";
}

function disableVapid() {
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  delete process.env.VAPID_SUBJECT;
}

function restoreVapid() {
  if (ORIG_VAPID.pub === undefined) delete process.env.VAPID_PUBLIC_KEY;
  else process.env.VAPID_PUBLIC_KEY = ORIG_VAPID.pub;
  if (ORIG_VAPID.priv === undefined) delete process.env.VAPID_PRIVATE_KEY;
  else process.env.VAPID_PRIVATE_KEY = ORIG_VAPID.priv;
  if (ORIG_VAPID.subj === undefined) delete process.env.VAPID_SUBJECT;
  else process.env.VAPID_SUBJECT = ORIG_VAPID.subj;
}

async function loginAs(user: User): Promise<string> {
  cookieJar.clear();
  return createSession({
    userId: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    mustChangePassword: false,
    twoFactorRequired: false,
  });
}

function logoutClient() {
  cookieJar.clear();
}

function jsonReq(url: string, body: unknown, method = "POST") {
  return new Request(url, {
    method,
    headers: { "Content-Type": "application/json", "user-agent": "Mozilla/5.0 (Windows NT 10.0)" },
    body: JSON.stringify(body),
  });
}

afterEach(async () => {
  cookieJar.clear();
  sendNotificationMock.mockReset();
  restoreVapid();

  if (channelIds.length || userIds.length) {
    await prisma.chatMessage.deleteMany({
      where: {
        OR: [
          ...(channelIds.length ? [{ channelId: { in: channelIds } }] : []),
          ...(userIds.length ? [{ senderId: { in: userIds } }, { recipientId: { in: userIds } }] : []),
        ],
      },
    });
    if (channelIds.length) {
      await prisma.chatChannel.deleteMany({ where: { id: { in: channelIds } } });
    }
    if (userIds.length) {
      await prisma.pushSubscription.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.passwordResetToken.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.auditLog.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
    }
  }
  await cleanupTestData({ userIds });
  userIds = [];
  channelIds = [];
});

describe("Web Push abonelik API — VAPID kapalı, SSRF ve sahiplik yalıtımı", () => {
  it("VAPID anahtarları yoksa özellik sessizce kapalıdır ve notifyUser push denemez", async () => {
    disableVapid();
    const user = await createTestUser();
    userIds.push(user.id);
    await loginAs(user);

    const g = await getPush();
    expect(g.status).toBe(200);
    expect(await g.json()).toEqual({ enabled: false, publicKey: null, subscriptions: [] });

    const p = await postPush(
      jsonReq("http://localhost/api/account/push", {
        endpoint: nextEndpoint("fcm"),
        keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
      })
    );
    expect(p.status).toBe(503);

    await notifyUser({ userId: user.id, type: "APPROVAL_REQUESTED", message: "Test onay" });
    expect(sendNotificationMock).not.toHaveBeenCalled();
  });

  it("oturumsuz istekleri 401, SSRF uç noktalarını ve bozuk anahtarları 400 ile reddeder", async () => {
    enableVapid();
    const user = await createTestUser();
    userIds.push(user.id);

    logoutClient();
    expect((await getPush()).status).toBe(401);
    expect(
      (
        await postPush(
          jsonReq("http://localhost/api/account/push", {
            endpoint: nextEndpoint("fcm"),
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
          })
        )
      ).status
    ).toBe(401);
    expect((await deletePush(jsonReq("http://localhost/api/account/push", { all: true }, "DELETE"))).status).toBe(401);

    await loginAs(user);
    for (const badEndpoint of [
      "http://fcm.googleapis.com/fcm/send/plain",
      "https://127.0.0.1/internal",
      "https://evil.example.com/push/1",
      "https://fcm.googleapis.com:8443/fcm/send/port",
    ]) {
      const r = await postPush(
        jsonReq("http://localhost/api/account/push", {
          endpoint: badEndpoint,
          keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
        })
      );
      expect(r.status, badEndpoint).toBe(400);
    }

    const rBadKeys = await postPush(
      jsonReq("http://localhost/api/account/push", {
        endpoint: nextEndpoint("fcm"),
        keys: { p256dh: "kisa", auth: "kisa" },
      })
    );
    expect(rBadKeys.status).toBe(400);
  });

  it("yalnız kendi aboneliğini görebilir ve silebilir; ham endpoint ve anahtarlar GET yanıtında sızmaz", async () => {
    enableVapid();
    const userA = await createTestUser();
    const userB = await createTestUser();
    userIds.push(userA.id, userB.id);

    const epA = nextEndpoint("mozilla");
    await loginAs(userA);
    const createdRes = await postPush(
      jsonReq("http://localhost/api/account/push", {
        endpoint: epA,
        keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
      })
    );
    expect(createdRes.status).toBe(201);
    const created = await createdRes.json();

    const getA = await (await getPush()).json();
    expect(getA.enabled).toBe(true);
    expect(getA.publicKey).toBe(process.env.VAPID_PUBLIC_KEY);
    expect(getA.subscriptions).toHaveLength(1);
    expect(JSON.stringify(getA)).not.toContain(epA);
    expect(JSON.stringify(getA)).not.toContain(VALID_P256DH);
    expect(JSON.stringify(getA)).not.toContain(VALID_AUTH);
    expect(JSON.stringify(getA)).not.toContain(process.env.VAPID_PRIVATE_KEY!);

    // Kullanıcı B, A'nın aboneliğini göremez ve hiçbir yolla silemez
    await loginAs(userB);
    const getB = await (await getPush()).json();
    expect(getB.subscriptions).toHaveLength(0);

    const delByIdB = await deletePushById(new Request(`http://localhost/api/account/push/${created.id}`, { method: "DELETE" }), {
      params: Promise.resolve({ id: created.id }),
    });
    expect(delByIdB.status).toBe(404);

    const delByBodyIdB = await deletePush(jsonReq("http://localhost/api/account/push", { id: created.id }, "DELETE"));
    expect(delByBodyIdB.status).toBe(404);

    const delByEndpointB = await deletePush(jsonReq("http://localhost/api/account/push", { endpoint: epA }, "DELETE"));
    expect(delByEndpointB.status).toBe(200);
    expect(await delByEndpointB.json()).toEqual({ ok: true, deleted: 0 });
    expect(await prisma.pushSubscription.count({ where: { id: created.id } })).toBe(1);

    // Kullanıcı A kendi aboneliğini silebilir
    await loginAs(userA);
    const delByIdA = await deletePushById(new Request(`http://localhost/api/account/push/${created.id}`, { method: "DELETE" }), {
      params: Promise.resolve({ id: created.id }),
    });
    expect(delByIdA.status).toBe(200);
    expect(await prisma.pushSubscription.count({ where: { id: created.id } })).toBe(0);
  });
});

describe("Web Push gönderimi — notifyUser, sohbet DM/mention, pasif kullanıcı, 404/410 ve hata yalıtımı", () => {
  it("notifyUser, sohbet DM ve kanal @mention aktif abonelere push gönderir; pasif kullanıcıya asla göndermez", async () => {
    enableVapid();
    sendNotificationMock.mockResolvedValue({ statusCode: 201 });

    const sender = await createTestUser();
    const receiver = await createTestUser();
    const inactive = await createTestUser();
    userIds.push(sender.id, receiver.id, inactive.id);

    const epReceiver = nextEndpoint("apple");
    const epInactive = nextEndpoint("windows");

    await loginAs(receiver);
    expect(
      (
        await postPush(
          jsonReq("http://localhost/api/account/push", {
            endpoint: epReceiver,
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
          })
        )
      ).status
    ).toBe(201);

    await loginAs(inactive);
    expect(
      (
        await postPush(
          jsonReq("http://localhost/api/account/push", {
            endpoint: epInactive,
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
          })
        )
      ).status
    ).toBe(201);

    // Pasif kullanıcı: DB'de aboneliği dursa bile pasifleştirildikten sonra push gitmemeli
    await prisma.user.update({ where: { id: inactive.id }, data: { active: false } });

    // 1) notifyUser -> aktif kullanıcıya push gider
    await notifyUser({
      userId: receiver.id,
      type: "UPLOAD_REQUEST_RECEIVED",
      message: "Yeni dosya yüklendi",
      targetType: "folder",
      targetId: "fld-1",
    });
    expect(sendNotificationMock).toHaveBeenCalledTimes(1);
    const [sub1, rawPayload1] = sendNotificationMock.mock.calls[0];
    expect(sub1.endpoint).toBe(epReceiver);
    expect(JSON.parse(rawPayload1)).toMatchObject({
      title: "Yeni dosya yüklendi",
      body: "Yeni dosya yüklendi",
    });

    // 2) notifyUser -> pasif kullanıcıya push GİTMEZ
    sendNotificationMock.mockClear();
    await notifyUser({
      userId: inactive.id,
      type: "APPROVAL_REQUESTED",
      message: "Pasif kullanıcı bildirimi",
      targetType: "approval",
      targetId: "file-1",
    });
    expect(sendNotificationMock).not.toHaveBeenCalled();

    // 3) Sohbet DM -> alıcıya CHAT_DM push gider
    sendNotificationMock.mockClear();
    await loginAs(sender);
    const dmRes = await postChatMessage(
      jsonReq("http://localhost/api/chat/messages", {
        recipientId: receiver.id,
        content: "Selam, belge hazır mı?",
      })
    );
    expect(dmRes.status).toBe(200);
    expect(sendNotificationMock).toHaveBeenCalledTimes(1);
    const [dmSub, dmPayload] = sendNotificationMock.mock.calls[0];
    expect(dmSub.endpoint).toBe(epReceiver);
    expect(JSON.parse(dmPayload)).toMatchObject({
      title: "Yeni mesaj",
      url: expect.stringContaining(`/chat?dm=${sender.id}`),
    });

    // 4) Sohbet kanal @mention -> aktif bahsedilen kullanıcıya CHAT_MENTION push gider, pasife gitmez
    sendNotificationMock.mockClear();
    const channel = await prisma.chatChannel.create({
      data: { name: `kanal-${Date.now()}`, createdById: sender.id, isPrivate: false },
    });
    channelIds.push(channel.id);

    const mentionRes = await postChatMessage(
      jsonReq("http://localhost/api/chat/messages", {
        channelId: channel.id,
        content: "Lütfen kontrol edin",
        mentionedUserIds: [receiver.id, sender.id, inactive.id],
      })
    );
    expect(mentionRes.status).toBe(200);
    expect(sendNotificationMock).toHaveBeenCalledTimes(1);
    const [mentionSub, mentionPayload] = sendNotificationMock.mock.calls[0];
    expect(mentionSub.endpoint).toBe(epReceiver);
    expect(JSON.parse(mentionPayload)).toMatchObject({
      title: "Sohbette bahsedildin",
      url: expect.stringContaining(`/chat?channel=${channel.id}`),
    });
  });

  it("404 ve 410 dönen abonelikleri siler; 500/ağ hatası aboneliği silmez ve asıl işlemi asla bozmaz", async () => {
    enableVapid();
    const user = await createTestUser();
    userIds.push(user.id);
    await loginAs(user);

    const ep410 = nextEndpoint("fcm");
    const ep404 = nextEndpoint("mozilla");
    const epOk = nextEndpoint("apple");

    for (const ep of [ep410, ep404, epOk]) {
      expect(
        (
          await postPush(
            jsonReq("http://localhost/api/account/push", {
              endpoint: ep,
              keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
            })
          )
        ).status
      ).toBe(201);
    }

    sendNotificationMock.mockImplementation(async (sub: { endpoint: string }) => {
      if (sub.endpoint === ep410) throw Object.assign(new Error("Gone"), { statusCode: 410 });
      if (sub.endpoint === ep404) throw Object.assign(new Error("Not Found"), { statusCode: 404 });
      return { statusCode: 201 };
    });

    const notif = await notifyUser({
      userId: user.id,
      type: "APPROVAL_DECIDED",
      message: "Belgen onaylandı",
      targetType: "approval",
      targetId: "f-99",
    });
    expect(notif.id).toBeTruthy();

    const remaining = await prisma.pushSubscription.findMany({ where: { userId: user.id } });
    expect(remaining.map((r) => r.endpoint)).toEqual([epOk]);

    // Geçici 500 / ağ hatası: abonelik silinmez ve notifyUser hata fırlatmaz
    sendNotificationMock.mockRejectedValueOnce(Object.assign(new Error("Push servisi geçici hatası"), { statusCode: 500 }));
    const notif2 = await notifyUser({
      userId: user.id,
      type: "ORDER_STATUS_CHANGED",
      message: "Sipariş onaylandı",
      targetType: "order",
      targetId: "ord-1",
    });
    expect(notif2.id).toBeTruthy();
    expect(await prisma.pushSubscription.count({ where: { userId: user.id } })).toBe(1);
  });
});

describe("oturum kapatma, oturum sonlandırma, parola değişimi ve pasifleştirme yaşam döngüsü", () => {
  it("çıkış yapıldığında yalnız o oturumun aboneliği silinir; diğer cihaz aboneliği korunur", async () => {
    enableVapid();
    const user = await createTestUser();
    userIds.push(user.id);

    const epDevice1 = nextEndpoint("fcm");
    const epDevice2 = nextEndpoint("apple");

    // Cihaz 1 oturumu + abonelik
    await loginAs(user);
    expect(
      (
        await postPush(
          jsonReq("http://localhost/api/account/push", {
            endpoint: epDevice1,
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
          })
        )
      ).status
    ).toBe(201);
    const cookieDevice1 = cookieJar.get("cdrive_session")!;

    // Cihaz 2 oturumu + abonelik
    const session2Id = await loginAs(user);
    expect(
      (
        await postPush(
          jsonReq("http://localhost/api/account/push", {
            endpoint: epDevice2,
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
          })
        )
      ).status
    ).toBe(201);

    // Cihaz 1 çıkış yapar
    cookieJar.set("cdrive_session", cookieDevice1);
    const outRes = await postLogout(new Request("http://localhost/api/auth/logout", { method: "POST" }));
    expect(outRes.status).toBe(200);

    const leftAfterLogout = await prisma.pushSubscription.findMany({ where: { userId: user.id } });
    expect(leftAfterLogout.map((s) => s.endpoint)).toEqual([epDevice2]);

    // Cihaz 2 oturumu uzaktan sonlandırılırsa onun aboneliği de silinir
    await revokeSession(user.id, session2Id);
    expect(await prisma.pushSubscription.count({ where: { userId: user.id } })).toBe(0);
  });

  it("diğer oturumları kapatma, parola değişimi, şifre sıfırlama ve yönetici pasifleştirmesi abonelikleri temizler", async () => {
    enableVapid();
    const user = await createTestUser();
    const admin = await createTestUser({ role: "ADMIN" });
    userIds.push(user.id, admin.id);

    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: await hashPassword("EskiSifre123!") },
    });

    // 1) revokeOtherSessions -> mevcut oturum hariç diğerleri silinir
    const s1 = await loginAs(user);
    const ep1 = nextEndpoint("fcm");
    await postPush(jsonReq("http://localhost/api/account/push", { endpoint: ep1, keys: { p256dh: VALID_P256DH, auth: VALID_AUTH } }));

    const s2 = await loginAs(user);
    const ep2 = nextEndpoint("mozilla");
    await postPush(jsonReq("http://localhost/api/account/push", { endpoint: ep2, keys: { p256dh: VALID_P256DH, auth: VALID_AUTH } }));

    await revokeOtherSessions(user.id, s2);
    expect((await prisma.pushSubscription.findMany({ where: { userId: user.id } })).map((x) => x.endpoint)).toEqual([ep2]);
    expect(s1).not.toBe(s2);

    // 2) Parola değişimi (/api/account/password) -> tüm push abonelikleri temizlenir
    const pwRes = await postChangePassword(
      jsonReq("http://localhost/api/account/password", {
        currentPassword: "EskiSifre123!",
        newPassword: "YeniSifre456!",
      })
    );
    expect(pwRes.status).toBe(200);
    expect(await prisma.pushSubscription.count({ where: { userId: user.id } })).toBe(0);

    // 3) Şifre sıfırlama (/api/auth/reset-password) -> tüm push abonelikleri temizlenir
    await postPush(
      jsonReq("http://localhost/api/account/push", {
        endpoint: nextEndpoint("apple"),
        keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
      })
    );
    expect(await prisma.pushSubscription.count({ where: { userId: user.id } })).toBe(1);

    const rawResetToken = `reset-token-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash: createHash("sha256").update(rawResetToken).digest("hex"),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    const resetRes = await postResetPassword(
      jsonReq("http://localhost/api/auth/reset-password", {
        token: rawResetToken,
        password: "SifirlananSifre789!",
      })
    );
    expect(resetRes.status).toBe(200);
    expect(await prisma.pushSubscription.count({ where: { userId: user.id } })).toBe(0);

    // 4) Admin kullanıcıyı pasifleştirince (/api/admin/users/[id]) -> abonelikler temizlenir
    await loginAs(user);
    await postPush(
      jsonReq("http://localhost/api/account/push", {
        endpoint: nextEndpoint("windows"),
        keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
      })
    );
    expect(await prisma.pushSubscription.count({ where: { userId: user.id } })).toBe(1);

    await loginAs(admin);
    const deactivateRes = await patchAdminUser(
      jsonReq(`http://localhost/api/admin/users/${user.id}`, { active: false }, "PATCH"),
      { params: Promise.resolve({ id: user.id }) }
    );
    expect(deactivateRes.status).toBe(200);
    expect(await prisma.pushSubscription.count({ where: { userId: user.id } })).toBe(0);
  });
});
