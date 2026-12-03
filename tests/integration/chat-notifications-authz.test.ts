import { describe, it, expect, afterEach, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { createTestUser, createTestFile, cleanupTestData, testTag } from "../helpers/db";

// Sohbet / bildirim / yıldız / son kullanılanlar / panel uçları için yetki (IDOR) testleri:
// B kullanıcısı, A'nın mesajını/bildirimini/dosyasını okuyamaz, değiştiremez, silemez.

let userIds: string[] = [];
let channelIds: string[] = [];

afterEach(async () => {
  vi.doUnmock("@/lib/auth");
  vi.resetModules();
  // Mesaj/kanal/sipariş kayıtlarında kullanıcıya cascade yok: önce onlar silinmeli.
  await prisma.chatMessage.deleteMany({
    where: { OR: [{ senderId: { in: userIds } }, { recipientId: { in: userIds } }, { channelId: { in: channelIds } }] },
  });
  await prisma.chatChannelMember.deleteMany({ where: { channelId: { in: channelIds } } });
  await prisma.chatChannel.deleteMany({ where: { id: { in: channelIds } } });
  await prisma.chatReadState.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.auditLog.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.order.deleteMany({ where: { createdById: { in: userIds } } });
  await cleanupTestData({ userIds });
  userIds = [];
  channelIds = [];
});

async function user() {
  const u = await createTestUser();
  userIds.push(u.id);
  return prisma.user.findUniqueOrThrow({ where: { id: u.id } });
}

function asUser(u: { id: string }) {
  vi.resetModules();
  vi.doMock("@/lib/auth", () => ({
    requireUser: async () => prisma.user.findUniqueOrThrow({ where: { id: u.id } }),
    AuthError: class extends Error {},
  }));
}

async function channel(creatorId: string, opts: { isPrivate: boolean; members?: string[] }) {
  const ch = await prisma.chatChannel.create({
    data: { name: `t-${testTag()}`, createdById: creatorId, isPrivate: opts.isPrivate },
  });
  channelIds.push(ch.id);
  for (const m of opts.members ?? []) {
    await prisma.chatChannelMember.create({ data: { channelId: ch.id, userId: m } });
  }
  return ch;
}

const json = (url: string, method: string, body?: unknown) =>
  new Request(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

describe("sohbet mesajları", () => {
  it("B, A'nın C ile olan DM'ini dmUserId tahmin ederek okuyamaz", async () => {
    const a = await user();
    const b = await user();
    const c = await user();
    await prisma.chatMessage.create({ data: { content: "gizli-dm", senderId: a.id, recipientId: c.id } });
    asUser(b);
    const { GET } = await import("@/app/api/chat/messages/route");
    // B, A veya C'yi karşı taraf olarak verse de filtre hep B'den türetilir.
    for (const other of [a.id, c.id]) {
      const res = await GET(new Request(`http://x/api/chat/messages?dmUserId=${other}`));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([]);
    }
  });

  it("B, üyesi olmadığı gizli kanalın mesajlarını okuyamaz / mesaj atamaz / üye listesini göremez", async () => {
    const a = await user();
    const b = await user();
    const ch = await channel(a.id, { isPrivate: true, members: [a.id] });
    await prisma.chatMessage.create({ data: { content: "gizli-kanal", senderId: a.id, channelId: ch.id } });
    asUser(b);
    const messages = await import("@/app/api/chat/messages/route");
    const get = await messages.GET(new Request(`http://x/api/chat/messages?channelId=${ch.id}`));
    expect(get.status).toBe(403);
    const post = await messages.POST(json("http://x/api/chat/messages", "POST", { content: "selam", channelId: ch.id }));
    expect(post.status).toBe(403);
    expect(await prisma.chatMessage.count({ where: { channelId: ch.id } })).toBe(1);

    const members = await import("@/app/api/chat/channels/[id]/members/route");
    expect((await members.GET(new Request("http://x"), ctx(ch.id))).status).toBe(403);
    const add = await members.POST(json("http://x", "POST", { userIds: [b.id] }), ctx(ch.id));
    expect(add.status).toBe(403);
    expect(await prisma.chatChannelMember.count({ where: { channelId: ch.id, userId: b.id } })).toBe(0);

    const channels = await import("@/app/api/chat/channels/route");
    const list = await (await channels.GET()).json();
    expect(list.map((c: { id: string }) => c.id)).not.toContain(ch.id);
  });

  it("B, A'nın mesajını düzenleyemez ve silemez", async () => {
    const a = await user();
    const b = await user();
    const msg = await prisma.chatMessage.create({ data: { content: "orijinal", senderId: a.id, recipientId: b.id } });
    asUser(b);
    const route = await import("@/app/api/chat/messages/[id]/route");
    const patch = await route.PATCH(json("http://x", "PATCH", { content: "ele geçirildi" }), ctx(msg.id));
    expect(patch.status).toBe(403);
    const del = await route.DELETE(json("http://x", "DELETE"), ctx(msg.id));
    expect(del.status).toBe(403);
    const after = await prisma.chatMessage.findUniqueOrThrow({ where: { id: msg.id } });
    expect(after.content).toBe("orijinal");
    expect(after.deletedAt).toBeNull();
    expect(after.editedAt).toBeNull();
  });

  it("gönderen kendi mesajını düzenleyip silebilir (pozitif kontrol)", async () => {
    const a = await user();
    const b = await user();
    const msg = await prisma.chatMessage.create({ data: { content: "ilk", senderId: a.id, recipientId: b.id } });
    asUser(a);
    const route = await import("@/app/api/chat/messages/[id]/route");
    expect((await route.PATCH(json("http://x", "PATCH", { content: "yeni" }), ctx(msg.id))).status).toBe(200);
    expect((await route.DELETE(json("http://x", "DELETE"), ctx(msg.id))).status).toBe(200);
  });

  it("kullanıcı erişemediği dosyayı sohbete ekleyemez", async () => {
    const a = await user();
    const b = await user();
    const c = await user();
    const file = await createTestFile({ ownerId: a.id });
    asUser(b);
    const { POST } = await import("@/app/api/chat/messages/route");
    const res = await POST(json("http://x/api/chat/messages", "POST", { recipientId: c.id, fileId: file.id }));
    expect(res.status).toBe(403);
    expect(await prisma.chatMessage.count({ where: { senderId: b.id } })).toBe(0);
  });

  it("gizli kanalda üye olmayan kullanıcıya @bahsetme bildirimi gitmez", async () => {
    const a = await user();
    const b = await user();
    const outsider = await user();
    const ch = await channel(a.id, { isPrivate: true, members: [a.id, b.id] });
    asUser(a);
    const { POST } = await import("@/app/api/chat/messages/route");
    const res = await POST(
      json("http://x/api/chat/messages", "POST", { content: "merhaba", channelId: ch.id, mentionedUserIds: [outsider.id, b.id] })
    );
    expect(res.status).toBe(200);
    expect(await prisma.notification.count({ where: { userId: outsider.id } })).toBe(0);
    expect(await prisma.notification.count({ where: { userId: b.id, type: "CHAT_MENTION" } })).toBe(1);
  });
});

describe("sohbet araması", () => {
  it("B, başkalarının DM'lerinde ve üyesi olmadığı gizli kanalda arama yapıp sonuç alamaz", async () => {
    const a = await user();
    const b = await user();
    const c = await user();
    const marker = `zzgizli${testTag().replace(/-/g, "")}`;
    const ch = await channel(a.id, { isPrivate: true, members: [a.id] });
    await prisma.chatMessage.create({ data: { content: `dm ${marker}`, senderId: a.id, recipientId: c.id } });
    await prisma.chatMessage.create({ data: { content: `kanal ${marker}`, senderId: a.id, channelId: ch.id } });
    asUser(b);
    const { GET } = await import("@/app/api/chat/search/route");
    const res = await GET(new Request(`http://x/api/chat/search?q=${marker}`));
    expect((await res.json()).results).toEqual([]);

    asUser(a);
    const { GET: GET2 } = await import("@/app/api/chat/search/route");
    const own = await (await GET2(new Request(`http://x/api/chat/search?q=${marker}`))).json();
    expect(own.results).toHaveLength(2);
  });
});

describe("sohbet okundu durumu", () => {
  it("okundu işareti yalnız oturumdaki kullanıcının durumunu yazar", async () => {
    const a = await user();
    const b = await user();
    asUser(b);
    const { POST } = await import("@/app/api/chat/read/route");
    const res = await POST(json("http://x", "POST", { dmUserId: a.id }));
    expect(res.status).toBe(200);
    expect(await prisma.chatReadState.count({ where: { userId: a.id } })).toBe(0);
    expect(await prisma.chatReadState.count({ where: { userId: b.id } })).toBe(1);
  });

  it("olmayan kullanıcı veya erişilemeyen kanal için kayıt açmaz (404)", async () => {
    const b = await user();
    asUser(b);
    const { POST } = await import("@/app/api/chat/read/route");
    expect((await POST(json("http://x", "POST", { dmUserId: "yok-" + Date.now() }))).status).toBe(404);
    expect((await POST(json("http://x", "POST", { channelId: "yok-" + Date.now() }))).status).toBe(404);
    expect(await prisma.chatReadState.count({ where: { userId: b.id } })).toBe(0);
  });
});

describe("bildirimler", () => {
  async function notif(userId: string, message = "n") {
    return prisma.notification.create({ data: { userId, type: "CHAT_DM", message } });
  }

  it("B, A'nın bildirimlerini listede görmez", async () => {
    const a = await user();
    const b = await user();
    await notif(a.id, "a-ya-ozel");
    asUser(b);
    const { GET } = await import("@/app/api/notifications/route");
    const body = await (await GET(new Request("http://x/api/notifications"))).json();
    expect(body.notifications).toEqual([]);
    expect(body.unreadCount).toBe(0);
  });

  it("B, id vererek A'nın bildirimini okundu yapamaz; 'hepsi' de yalnız B'ninkini etkiler", async () => {
    const a = await user();
    const b = await user();
    const na = await notif(a.id);
    const nb = await notif(b.id);
    asUser(b);
    const { POST } = await import("@/app/api/notifications/read/route");
    await POST(json("http://x", "POST", { id: na.id }));
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: na.id } })).read).toBe(false);
    await POST(json("http://x", "POST", {}));
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: na.id } })).read).toBe(false);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: nb.id } })).read).toBe(true);
  });
});

describe("yıldızlar", () => {
  it("B, erişemediği dosyayı/klasörü yıldızlayamaz", async () => {
    const a = await user();
    const b = await user();
    const file = await createTestFile({ ownerId: a.id });
    const folder = await prisma.folder.create({ data: { name: testTag(), ownerId: a.id } });
    asUser(b);
    const { POST } = await import("@/app/api/stars/route");
    const rf = await POST(json("http://x", "POST", { targetType: "file", targetId: file.id }));
    expect(rf.status).toBe(403);
    const rd = await POST(json("http://x", "POST", { targetType: "folder", targetId: folder.id }));
    expect(rd.status).toBe(403);
    expect(await prisma.fileStar.count({ where: { userId: b.id } })).toBe(0);
    expect(await prisma.folderStar.count({ where: { userId: b.id } })).toBe(0);
    await prisma.folder.delete({ where: { id: folder.id } });
  });

  it("yıldız listesi başkasının yıldızlarını sızdırmaz; erişimi kalkan dosya listeden düşer", async () => {
    const a = await user();
    const b = await user();
    const fileA = await createTestFile({ ownerId: a.id });
    await prisma.fileStar.create({ data: { userId: a.id, fileId: fileA.id } });
    // B'nin (erişimi olmayan) A'nın dosyasına eski/sızdırılmış yıldız kaydı olsa bile listede görünmez.
    await prisma.fileStar.create({ data: { userId: b.id, fileId: fileA.id } });
    asUser(b);
    const stars = await import("@/app/api/stars/route");
    const body = await (await stars.GET()).json();
    expect(body.files).toEqual([]);

    asUser(a);
    const starsA = await import("@/app/api/stars/route");
    const bodyA = await (await starsA.GET()).json();
    expect(bodyA.files.map((f: { id: string }) => f.id)).toEqual([fileA.id]);
  });

  it("B, A'nın yıldızını DELETE ile kaldıramaz; ids ucu yalnız kendi yıldızlarını döner", async () => {
    const a = await user();
    const b = await user();
    const fileA = await createTestFile({ ownerId: a.id });
    await prisma.fileStar.create({ data: { userId: a.id, fileId: fileA.id } });
    asUser(b);
    const stars = await import("@/app/api/stars/route");
    await stars.DELETE(json("http://x", "DELETE", { targetType: "file", targetId: fileA.id }));
    expect(await prisma.fileStar.count({ where: { userId: a.id, fileId: fileA.id } })).toBe(1);
    const ids = await import("@/app/api/stars/ids/route");
    const body = await (await ids.GET()).json();
    expect(body.fileIds).toEqual([]);
    expect(body.folderIds).toEqual([]);
  });
});

describe("son kullanılanlar", () => {
  it("B'nin geçmişinde A'nın dosyası görünmez; A kendi dosyasını görür", async () => {
    const a = await user();
    const b = await user();
    const fileA = await createTestFile({ ownerId: a.id });
    // B'nin audit geçmişinde erişemediği bir dosya (ör. erişimi sonradan kalkmış) var.
    await prisma.auditLog.create({ data: { userId: b.id, action: "DOWNLOAD", targetType: "file", targetId: fileA.id } });
    // A'nın kendi geçmişi B'ye sızmaz.
    await prisma.auditLog.create({ data: { userId: a.id, action: "UPLOAD", targetType: "file", targetId: fileA.id } });
    asUser(b);
    const recentB = await import("@/app/api/recent/route");
    expect((await (await recentB.GET()).json()).files).toEqual([]);

    asUser(a);
    const recentA = await import("@/app/api/recent/route");
    const own = await (await recentA.GET()).json();
    expect(own.files.map((f: { id: string }) => f.id)).toEqual([fileA.id]);
  });
});

describe("panel (dashboard)", () => {
  it("sipariş yetkisi olmayan kullanıcı başkasının siparişlerini/müşterilerini görmez", async () => {
    const a = await user();
    const b = await user();
    const customer = await prisma.customer.create({ data: { name: `m-${testTag()}`, lat: 41, lng: 29 } });
    try {
      await prisma.order.create({ data: { customerName: customer.name, createdById: a.id, customerId: customer.id } });
      asUser(b);
      const { GET } = await import("@/app/api/dashboard/route");
      const body = await (await GET()).json();
      expect(body.scoped).toBe(true);
      expect(body.recentOrder).toBeNull();
      expect(body.latestCustomers).toEqual([]);
      expect(body.mapPoints).toEqual([]);
      expect(body.stats.thisMonthOrderCount).toBe(0);

      asUser(a);
      const dashA = await import("@/app/api/dashboard/route");
      const own = await (await dashA.GET()).json();
      expect(own.recentOrder?.customerName).toBe(customer.name);
    } finally {
      await prisma.order.deleteMany({ where: { createdById: a.id } });
      await prisma.customer.delete({ where: { id: customer.id } });
    }
  });
});
