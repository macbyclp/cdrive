import { describe, it, expect, afterEach, vi } from "vitest";
import ExcelJS from "exceljs";
import type { OrderStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { createTestUser, createTestFile, cleanupTestData, testTag } from "../helpers/db";

// Sipariş modülünün yetki matrisi: canCreateOrders (pazarlama), canManageOrders (muhasebe),
// canManageProduction (üretim) ve ADMIN. Hem "yetkisiz 403" hem de IDOR (başkasının sipariş/şablon id'si)
// senaryoları burada doğrulanır. Kural kaynağı: src/lib/access.ts + ilgili route dosyaları.

type Flags = { canCreateOrders?: boolean; canManageOrders?: boolean; canManageProduction?: boolean; admin?: boolean };

const PREFIX = `ORD-${testTag()}`; // bu dosyanın müşteri/şablon adları — q filtresi ve temizlik için
let userIds: string[] = [];
let seq = 0;

afterEach(async () => {
  vi.doUnmock("@/lib/auth");
  vi.resetModules();
  // Order.createdById / Payment.recordedById / AuditLog.userId cascade değil: kullanıcıdan önce temizle.
  await prisma.order.deleteMany({ where: { createdById: { in: userIds } } }); // kalem/ek/tahsilat cascade
  await prisma.orderTemplate.deleteMany({ where: { createdById: { in: userIds } } });
  await prisma.customer.deleteMany({ where: { name: { startsWith: PREFIX } } });
  await prisma.auditLog.deleteMany({ where: { userId: { in: userIds } } });
  await cleanupTestData({ userIds });
  userIds = [];
});

async function userWith(flags: Flags = {}) {
  const base = await createTestUser({ role: flags.admin ? "ADMIN" : "MEMBER" });
  userIds.push(base.id);
  return prisma.user.update({
    where: { id: base.id },
    data: {
      canCreateOrders: !!flags.canCreateOrders,
      canManageOrders: !!flags.canManageOrders,
      canManageProduction: !!flags.canManageProduction,
    },
  });
}

function asUser(u: { id: string }) {
  vi.resetModules();
  vi.doMock("@/lib/auth", () => ({
    requireUser: async () => prisma.user.findUniqueOrThrow({ where: { id: u.id } }),
    AuthError: class extends Error {
      status = 401;
    },
  }));
}

async function makeOrder(createdById: string, status: OrderStatus = "PENDING", name = `${PREFIX}-${++seq}`) {
  return prisma.order.create({
    data: {
      customerName: name,
      createdById,
      status,
      items: { create: [{ productName: "Ürün", quantity: 2, unitPrice: 50 }] },
    },
    include: { items: true },
  });
}

const json = (method: string, body?: unknown, url = "http://x/api/orders") =>
  new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const mine = (rows: { customerName: string }[]) => rows.filter((r) => r.customerName.startsWith(PREFIX));

const newOrderBody = (name = `${PREFIX}-new`) => ({
  customerName: name,
  items: [{ productName: "Kalem", quantity: 1, unitPrice: 10 }],
});

describe("GET /api/orders — liste görünürlüğü", () => {
  it("hiçbir sipariş yetkisi olmayan kullanıcı 403 alır", async () => {
    const u = await userWith();
    asUser(u);
    const { GET } = await import("@/app/api/orders/route");
    expect((await GET(json("GET"))).status).toBe(403);
  });

  it("canCreateOrders yalnız kendi siparişlerini görür", async () => {
    const a = await userWith({ canCreateOrders: true });
    const b = await userWith({ canCreateOrders: true });
    const oa = await makeOrder(a.id);
    const ob = await makeOrder(b.id);
    asUser(a);
    const { GET } = await import("@/app/api/orders/route");
    const res = await GET(json("GET", undefined, `http://x/api/orders?q=${PREFIX}`));
    expect(res.status).toBe(200);
    const ids = (await res.json()).map((o: { id: string }) => o.id);
    expect(ids).toContain(oa.id);
    expect(ids).not.toContain(ob.id);
  });

  it("canManageOrders, ADMIN ve canManageProduction tüm siparişleri görür", async () => {
    const creator = await userWith({ canCreateOrders: true });
    const o = await makeOrder(creator.id);
    for (const flags of [{ canManageOrders: true }, { admin: true }, { canManageProduction: true }] as Flags[]) {
      asUser(await userWith(flags));
      const { GET: G } = await import("@/app/api/orders/route");
      const res = await G(json("GET", undefined, `http://x/api/orders?q=${PREFIX}`));
      expect(res.status).toBe(200);
      expect((await res.json()).map((x: { id: string }) => x.id)).toContain(o.id);
    }
  });

  it("mine=1: muhasebe yetkisi olan biri de yalnız kendi açtıklarını görür", async () => {
    const mgr = await userWith({ canCreateOrders: true, canManageOrders: true });
    const other = await userWith({ canCreateOrders: true });
    const own = await makeOrder(mgr.id);
    const foreign = await makeOrder(other.id);
    asUser(mgr);
    const { GET } = await import("@/app/api/orders/route");
    const res = await GET(json("GET", undefined, `http://x/api/orders?q=${PREFIX}&mine=1`));
    const ids = (await res.json()).map((x: { id: string }) => x.id);
    expect(ids).toContain(own.id);
    expect(ids).not.toContain(foreign.id);
  });

  it("geçersiz durum filtresi 400 döner", async () => {
    asUser(await userWith({ canManageOrders: true }));
    const { GET } = await import("@/app/api/orders/route");
    expect((await GET(json("GET", undefined, "http://x/api/orders?status=BOGUS"))).status).toBe(400);
  });
});

describe("POST /api/orders — oluşturma", () => {
  it("yetkisiz kullanıcı ve yalnız muhasebe/üretim yetkisi olan kullanıcı 403 alır", async () => {
    for (const flags of [{}, { canManageOrders: true }, { canManageProduction: true }] as Flags[]) {
      asUser(await userWith(flags));
      const { POST } = await import("@/app/api/orders/route");
      const res = await POST(json("POST", newOrderBody()));
      expect(res.status).toBe(403);
    }
    expect(await prisma.order.count({ where: { customerName: { startsWith: PREFIX } } })).toBe(0);
  });

  it("canCreateOrders oluşturabilir; createdById her zaman oturumdaki kullanıcıdır", async () => {
    const a = await userWith({ canCreateOrders: true });
    const victim = await userWith({ canCreateOrders: true });
    asUser(a);
    const { POST } = await import("@/app/api/orders/route");
    const res = await POST(json("POST", { ...newOrderBody(), createdById: victim.id }));
    expect(res.status).toBe(200);
    const created = await res.json();
    const row = await prisma.order.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.createdById).toBe(a.id);
  });

  it("ADMIN oluşturabilir", async () => {
    asUser(await userWith({ admin: true }));
    const { POST } = await import("@/app/api/orders/route");
    expect((await POST(json("POST", newOrderBody()))).status).toBe(200);
  });

  it("başkasının özel dosyasını siparişe iliştirmek 403 (IDOR) ve sipariş açılmaz", async () => {
    const a = await userWith({ canCreateOrders: true });
    const b = await userWith();
    const secret = await createTestFile({ ownerId: b.id });
    asUser(a);
    const { POST } = await import("@/app/api/orders/route");
    const res = await POST(json("POST", { ...newOrderBody(), fileIds: [secret.id] }));
    expect(res.status).toBe(403);
    expect(await prisma.order.count({ where: { customerName: { startsWith: PREFIX } } })).toBe(0);
  });

  it("geçersiz gövde 400 döner", async () => {
    asUser(await userWith({ canCreateOrders: true }));
    const { POST } = await import("@/app/api/orders/route");
    expect((await POST(json("POST", { customerName: "x", items: [] }))).status).toBe(400);
  });
});

describe("GET /api/orders/[id] — sipariş id'siyle erişim (IDOR)", () => {
  it("yetkisiz kullanıcı 403; olmayan id 404", async () => {
    const creator = await userWith({ canCreateOrders: true });
    const o = await makeOrder(creator.id);
    asUser(await userWith());
    const { GET } = await import("@/app/api/orders/[id]/route");
    expect((await GET(json("GET"), ctx(o.id))).status).toBe(403);
    asUser(await userWith({ admin: true }));
    const { GET: G2 } = await import("@/app/api/orders/[id]/route");
    expect((await G2(json("GET"), ctx("yok-boyle-bir-id"))).status).toBe(404);
  });

  it("canCreateOrders kendi siparişini görür, başkasınınkini göremez", async () => {
    const a = await userWith({ canCreateOrders: true });
    const b = await userWith({ canCreateOrders: true });
    const oa = await makeOrder(a.id);
    const ob = await makeOrder(b.id);
    asUser(a);
    const { GET } = await import("@/app/api/orders/[id]/route");
    expect((await GET(json("GET"), ctx(oa.id))).status).toBe(200);
    expect((await GET(json("GET"), ctx(ob.id))).status).toBe(403);
  });

  it("muhasebe, üretim ve admin herhangi bir siparişi görür", async () => {
    const creator = await userWith({ canCreateOrders: true });
    const o = await makeOrder(creator.id);
    for (const flags of [{ canManageOrders: true }, { canManageProduction: true }, { admin: true }] as Flags[]) {
      asUser(await userWith(flags));
      const { GET } = await import("@/app/api/orders/[id]/route");
      expect((await GET(json("GET"), ctx(o.id))).status).toBe(200);
    }
  });
});

describe("PATCH /api/orders/[id] — durum, içerik, stok", () => {
  const patch = async (u: { id: string }, id: string, body: unknown) => {
    asUser(u);
    const { PATCH } = await import("@/app/api/orders/[id]/route");
    return PATCH(json("PATCH", body), ctx(id));
  };
  const statusOf = async (id: string) => (await prisma.order.findUniqueOrThrow({ where: { id } })).status;

  it("yetkisiz kullanıcı 403 alır", async () => {
    const creator = await userWith({ canCreateOrders: true });
    const o = await makeOrder(creator.id);
    expect((await patch(await userWith(), o.id, { notes: "x" })).status).toBe(403);
  });

  it("canCreateOrders kendi siparişinin durumunu değiştiremez (kendini onaylayamaz)", async () => {
    const a = await userWith({ canCreateOrders: true });
    const o = await makeOrder(a.id);
    expect((await patch(a, o.id, { status: "APPROVED" })).status).toBe(403);
    expect((await patch(a, o.id, { accountingNote: "onaylandı" })).status).toBe(403);
    expect(await statusOf(o.id)).toBe("PENDING");
  });

  it("canCreateOrders başkasının siparişinin içeriğini ve eklerini değiştiremez", async () => {
    const a = await userWith({ canCreateOrders: true });
    const b = await userWith({ canCreateOrders: true });
    const ob = await makeOrder(b.id);
    expect((await patch(a, ob.id, { notes: "ele geçirildi" })).status).toBe(403);
    expect((await patch(a, ob.id, { customerName: `${PREFIX}-hack` })).status).toBe(403);
    expect((await patch(a, ob.id, { items: [{ productName: "x", quantity: 1, unitPrice: 0 }] })).status).toBe(403);
    expect((await patch(a, ob.id, { fileIds: [] })).status).toBe(403);
    const after = await prisma.order.findUniqueOrThrow({ where: { id: ob.id }, include: { items: true } });
    expect(after.notes).toBeNull();
    expect(after.items).toHaveLength(1);
    expect(after.items[0].productName).toBe("Ürün");
  });

  it("sahibi, beklemedeki siparişin içeriğini değiştirebilir; beklemede değilse 403", async () => {
    const a = await userWith({ canCreateOrders: true });
    const pending = await makeOrder(a.id);
    const approved = await makeOrder(a.id, "APPROVED");
    expect((await patch(a, pending.id, { notes: "güncel" })).status).toBe(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: pending.id } })).notes).toBe("güncel");
    expect((await patch(a, approved.id, { notes: "güncel" })).status).toBe(403);
  });

  it("muhasebe (admin olmayan) başkasının içeriğini değiştiremez ama durumu değiştirir", async () => {
    const creator = await userWith({ canCreateOrders: true });
    const acct = await userWith({ canManageOrders: true });
    const o = await makeOrder(creator.id);
    expect((await patch(acct, o.id, { notes: "x" })).status).toBe(403);
    expect((await patch(acct, o.id, { status: "APPROVED", accountingNote: "tamam" })).status).toBe(200);
    expect(await statusOf(o.id)).toBe("APPROVED");
    // Sahibe bildirim gitti.
    expect(await prisma.notification.count({ where: { userId: creator.id, type: "ORDER_STATUS_CHANGED" } })).toBe(1);
  });

  it("ADMIN içerik ve durum değiştirebilir", async () => {
    const creator = await userWith({ canCreateOrders: true });
    const admin = await userWith({ admin: true });
    const o = await makeOrder(creator.id, "APPROVED");
    expect((await patch(admin, o.id, { notes: "admin notu", status: "INVOICED" })).status).toBe(200);
    const after = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
    expect(after.notes).toBe("admin notu");
    expect(after.status).toBe("INVOICED");
  });

  it("canManageProduction yalnız IN_PRODUCTION → APPROVED geçişini yapabilir", async () => {
    const creator = await userWith({ canCreateOrders: true });
    const prod = await userWith({ canManageProduction: true });
    const pending = await makeOrder(creator.id, "PENDING");
    const approved = await makeOrder(creator.id, "APPROVED");
    const inProd = await makeOrder(creator.id, "IN_PRODUCTION");

    expect((await patch(prod, pending.id, { status: "APPROVED" })).status).toBe(403);
    expect((await patch(prod, approved.id, { status: "IN_PRODUCTION" })).status).toBe(403);
    expect((await patch(prod, inProd.id, { status: "INVOICED" })).status).toBe(403);
    expect((await patch(prod, inProd.id, { status: "CANCELLED" })).status).toBe(403);
    expect((await patch(prod, inProd.id, { status: "APPROVED", accountingNote: "not" })).status).toBe(403);
    expect(await statusOf(pending.id)).toBe("PENDING");
    expect(await statusOf(approved.id)).toBe("APPROVED");
    expect(await statusOf(inProd.id)).toBe("IN_PRODUCTION");

    expect((await patch(prod, inProd.id, { status: "APPROVED" })).status).toBe(200);
    expect(await statusOf(inProd.id)).toBe("APPROVED");
  });

  it("canManageProduction içerik ve ek değiştiremez", async () => {
    const creator = await userWith({ canCreateOrders: true });
    const prod = await userWith({ canManageProduction: true });
    const o = await makeOrder(creator.id, "APPROVED");
    expect((await patch(prod, o.id, { notes: "x" })).status).toBe(403);
    expect((await patch(prod, o.id, { fileIds: [] })).status).toBe(403);
  });

  it("stok güncelleme: yalnız üretim yetkisi; yalnız APPROVED/IN_PRODUCTION; stokta-yok → üretime düşer", async () => {
    const creator = await userWith({ canCreateOrders: true });
    const acct = await userWith({ canManageOrders: true });
    const prod = await userWith({ canManageProduction: true });
    const approved = await makeOrder(creator.id, "APPROVED");
    const pending = await makeOrder(creator.id, "PENDING");
    const upd = (o: { items: { id: string }[] }, inStock: boolean) => ({
      stockUpdates: [{ itemId: o.items[0].id, inStock }],
    });

    expect((await patch(creator, approved.id, upd(approved, false))).status).toBe(403);
    expect((await patch(acct, approved.id, upd(approved, false))).status).toBe(403);
    expect((await patch(prod, pending.id, upd(pending, false))).status).toBe(400);

    expect((await patch(prod, approved.id, upd(approved, false))).status).toBe(200);
    const after = await prisma.order.findUniqueOrThrow({ where: { id: approved.id }, include: { items: true } });
    expect(after.items[0].inStock).toBe(false);
    expect(after.status).toBe("IN_PRODUCTION");
  });

  it("stok güncellemede başka siparişin kalem id'si (IDOR) sessizce etkisiz kalır", async () => {
    const creator = await userWith({ canCreateOrders: true });
    const prod = await userWith({ canManageProduction: true });
    const mineOrder = await makeOrder(creator.id, "APPROVED");
    const foreign = await makeOrder(creator.id, "APPROVED");
    const res = await patch(prod, mineOrder.id, { stockUpdates: [{ itemId: foreign.items[0].id, inStock: false }] });
    expect(res.status).toBe(200);
    const f = await prisma.orderItem.findUniqueOrThrow({ where: { id: foreign.items[0].id } });
    expect(f.inStock).toBeNull();
    expect(await statusOf(mineOrder.id)).toBe("APPROVED");
  });

  it("olmayan sipariş 404", async () => {
    expect((await patch(await userWith({ admin: true }), "yok", { notes: "x" })).status).toBe(404);
  });
});

describe("DELETE /api/orders/[id]", () => {
  const del = async (u: { id: string }, id: string) => {
    asUser(u);
    const { DELETE } = await import("@/app/api/orders/[id]/route");
    return DELETE(json("DELETE"), ctx(id));
  };

  it("sahibi dahil muhasebe/admin dışındaki kimse silemez", async () => {
    const a = await userWith({ canCreateOrders: true });
    const o = await makeOrder(a.id, "INVOICED");
    for (const u of [a, await userWith(), await userWith({ canManageProduction: true })]) {
      expect((await del(u, o.id)).status).toBe(403);
    }
    expect(await prisma.order.count({ where: { id: o.id } })).toBe(1);
  });

  it("muhasebe yalnız INVOICED siparişi siler; diğer durumlarda 400; olmayan 404", async () => {
    const creator = await userWith({ canCreateOrders: true });
    const acct = await userWith({ canManageOrders: true });
    const pending = await makeOrder(creator.id, "PENDING");
    const invoiced = await makeOrder(creator.id, "INVOICED");
    expect((await del(acct, pending.id)).status).toBe(400);
    expect((await del(acct, invoiced.id)).status).toBe(200);
    expect(await prisma.order.count({ where: { id: invoiced.id } })).toBe(0);
    expect((await del(acct, invoiced.id)).status).toBe(404);
  });
});

describe("tahsilat uçları", () => {
  it("yalnız canManageOrders/ADMIN tahsilat ekleyip silebilir", async () => {
    const creator = await userWith({ canCreateOrders: true });
    const acct = await userWith({ canManageOrders: true });
    const o = await makeOrder(creator.id, "APPROVED");

    for (const u of [creator, await userWith(), await userWith({ canManageProduction: true })]) {
      asUser(u);
      const { POST } = await import("@/app/api/orders/[id]/payments/route");
      expect((await POST(json("POST", { amount: 10 }), ctx(o.id))).status).toBe(403);
    }
    expect(await prisma.payment.count({ where: { orderId: o.id } })).toBe(0);

    asUser(acct);
    const { POST } = await import("@/app/api/orders/[id]/payments/route");
    expect((await POST(json("POST", { amount: 10 }), ctx(o.id))).status).toBe(200);
    const payment = await prisma.payment.findFirstOrThrow({ where: { orderId: o.id } });

    asUser(creator);
    const { DELETE } = await import("@/app/api/orders/[id]/payments/[paymentId]/route");
    const denied = await DELETE(json("DELETE"), { params: Promise.resolve({ id: o.id, paymentId: payment.id }) });
    expect(denied.status).toBe(403);
    expect(await prisma.payment.count({ where: { id: payment.id } })).toBe(1);
  });

  it("başka siparişin tahsilat id'siyle silme 404 (IDOR)", async () => {
    const creator = await userWith({ canCreateOrders: true });
    const acct = await userWith({ canManageOrders: true });
    const o1 = await makeOrder(creator.id, "APPROVED");
    const o2 = await makeOrder(creator.id, "APPROVED");
    const p = await prisma.payment.create({ data: { orderId: o1.id, amount: 5, recordedById: acct.id } });
    asUser(acct);
    const { DELETE } = await import("@/app/api/orders/[id]/payments/[paymentId]/route");
    const res = await DELETE(json("DELETE"), { params: Promise.resolve({ id: o2.id, paymentId: p.id }) });
    expect(res.status).toBe(404);
    expect(await prisma.payment.count({ where: { id: p.id } })).toBe(1);
  });
});

describe("GET /api/orders/[id]/invoice", () => {
  it("başkasının siparişinin PDF'i 403; yetkisiz 403; sahibi ve muhasebe 200", async () => {
    const a = await userWith({ canCreateOrders: true });
    const b = await userWith({ canCreateOrders: true });
    const acct = await userWith({ canManageOrders: true });
    const o = await makeOrder(a.id, "APPROVED");

    for (const u of [b, await userWith()]) {
      asUser(u);
      const { GET } = await import("@/app/api/orders/[id]/invoice/route");
      expect((await GET(json("GET"), ctx(o.id))).status).toBe(403);
    }
    for (const u of [a, acct]) {
      asUser(u);
      const { GET } = await import("@/app/api/orders/[id]/invoice/route");
      const res = await GET(json("GET"), ctx(o.id));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("pdf");
    }
  });
});

describe("GET /api/orders/export", () => {
  async function exportedCustomers(u: { id: string }, query = "") {
    asUser(u);
    const { GET } = await import("@/app/api/orders/export/route");
    const res = await GET(json("GET", undefined, `http://x/api/orders/export?q=${PREFIX}${query}`));
    expect(res.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await res.arrayBuffer());
    const names: string[] = [];
    wb.getWorksheet("Siparişler")!.eachRow((row, n) => {
      if (n > 1) names.push(String(row.getCell(1).value));
    });
    return names;
  }

  it("yetkisiz kullanıcı 403, geçersiz durum 400", async () => {
    asUser(await userWith());
    const { GET } = await import("@/app/api/orders/export/route");
    expect((await GET(json("GET"))).status).toBe(403);
    asUser(await userWith({ canManageOrders: true }));
    const { GET: G2 } = await import("@/app/api/orders/export/route");
    expect((await G2(json("GET", undefined, "http://x/api/orders/export?status=BOGUS"))).status).toBe(400);
  });

  it("canCreateOrders yalnız kendi siparişlerini dışa aktarır", async () => {
    const a = await userWith({ canCreateOrders: true });
    const b = await userWith({ canCreateOrders: true });
    const oa = await makeOrder(a.id);
    const ob = await makeOrder(b.id);
    const names = await exportedCustomers(a);
    expect(names).toContain(oa.customerName);
    expect(names).not.toContain(ob.customerName);
  });

  it("muhasebe/üretim/admin hepsini, mine=1 ise yalnız kendininkini dışa aktarır", async () => {
    const creator = await userWith({ canCreateOrders: true });
    const acct = await userWith({ canCreateOrders: true, canManageOrders: true });
    const oc = await makeOrder(creator.id);
    const oa = await makeOrder(acct.id);
    for (const flags of [{ canManageOrders: true }, { canManageProduction: true }, { admin: true }] as Flags[]) {
      const names = await exportedCustomers(await userWith(flags));
      expect(names).toContain(oc.customerName);
      expect(names).toContain(oa.customerName);
    }
    const scoped = await exportedCustomers(acct, "&mine=1");
    expect(scoped).toContain(oa.customerName);
    expect(scoped).not.toContain(oc.customerName);
  });
});

describe("GET /api/customers", () => {
  it("yetkisiz kullanıcı 403 alır", async () => {
    asUser(await userWith());
    const { GET } = await import("@/app/api/customers/route");
    expect((await GET()).status).toBe(403);
  });

  it("canCreateOrders yalnız kendi siparişlerinin müşterilerini; muhasebe/admin hepsini görür", async () => {
    const a = await userWith({ canCreateOrders: true });
    const b = await userWith({ canCreateOrders: true });
    const ca = await prisma.customer.create({ data: { name: `${PREFIX}-ca` } });
    const cb = await prisma.customer.create({ data: { name: `${PREFIX}-cb` } });
    await prisma.order.create({ data: { customerName: ca.name, customerId: ca.id, createdById: a.id } });
    await prisma.order.create({ data: { customerName: cb.name, customerId: cb.id, createdById: b.id } });

    const names = async (u: { id: string }) => {
      asUser(u);
      const { GET } = await import("@/app/api/customers/route");
      const res = await GET();
      expect(res.status).toBe(200);
      return mine((await res.json()).map((c: { name: string }) => ({ customerName: c.name }))).map((c) => c.customerName);
    };
    expect(await names(a)).toEqual([ca.name]);
    for (const flags of [{ canManageOrders: true }, { admin: true }] as Flags[]) {
      expect((await names(await userWith(flags))).sort()).toEqual([ca.name, cb.name].sort());
    }
  });
});

describe("/api/order-templates", () => {
  const tpl = (name = `${PREFIX}-sablon`) => ({
    name,
    customerName: `${PREFIX}-musteri`,
    items: [{ productName: "Kalem", quantity: 1, unitPrice: 10 }],
  });

  it("yetkisiz ve yalnız muhasebe/üretim yetkisi olanlar listeleyemez/oluşturamaz (403)", async () => {
    for (const flags of [{}, { canManageOrders: true }, { canManageProduction: true }] as Flags[]) {
      asUser(await userWith(flags));
      const { GET, POST } = await import("@/app/api/order-templates/route");
      expect((await GET()).status).toBe(403);
      expect((await POST(json("POST", tpl()))).status).toBe(403);
    }
    expect(await prisma.orderTemplate.count({ where: { name: { startsWith: PREFIX } } })).toBe(0);
  });

  it("canCreateOrders oluşturur; başka canCreateOrders kullanıcısı da listede görür (paylaşımlı)", async () => {
    const a = await userWith({ canCreateOrders: true });
    const b = await userWith({ canCreateOrders: true });
    asUser(a);
    const { POST } = await import("@/app/api/order-templates/route");
    const created = await (await POST(json("POST", tpl()))).json();
    expect(created.createdById).toBe(a.id);
    asUser(b);
    const { GET } = await import("@/app/api/order-templates/route");
    const list = await (await GET()).json();
    expect(list.map((t: { id: string }) => t.id)).toContain(created.id);
  });

  it("silme: başka canCreateOrders kullanıcısı 403 (IDOR); sahibi ve muhasebe 200; olmayan 404", async () => {
    const a = await userWith({ canCreateOrders: true });
    const b = await userWith({ canCreateOrders: true });
    const acct = await userWith({ canManageOrders: true });
    const t1 = await prisma.orderTemplate.create({
      data: { name: `${PREFIX}-t1`, customerName: "x", items: "[]", createdById: a.id },
    });
    const t2 = await prisma.orderTemplate.create({
      data: { name: `${PREFIX}-t2`, customerName: "x", items: "[]", createdById: a.id },
    });
    const del = async (u: { id: string }, id: string) => {
      asUser(u);
      const { DELETE } = await import("@/app/api/order-templates/[id]/route");
      return DELETE(json("DELETE"), ctx(id));
    };
    expect((await del(b, t1.id)).status).toBe(403);
    expect(await prisma.orderTemplate.count({ where: { id: t1.id } })).toBe(1);
    expect((await del(a, t1.id)).status).toBe(200);
    expect((await del(acct, t2.id)).status).toBe(200);
    expect((await del(acct, t2.id)).status).toBe(404);
  });
});
