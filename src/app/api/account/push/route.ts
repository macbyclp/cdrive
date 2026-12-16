import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireUser, requireSession, getImpersonator } from "@/lib/auth";
import { errorResponse, limitOr429 } from "@/lib/api-helpers";
import {
  deleteUserPushSubscriptionByEndpoint,
  getVapidConfig,
  hashPushEndpoint,
  PUSH_ENDPOINT_MAX_LEN,
  PUSH_MAX_SUBSCRIPTIONS_PER_USER,
  validatePushEndpoint,
  validatePushKeys,
} from "@/lib/push";

const subscribeSchema = z.object({
  endpoint: z.string().min(1).max(PUSH_ENDPOINT_MAX_LEN),
  keys: z.object({
    p256dh: z.string().min(1).max(255),
    auth: z.string().min(1).max(255),
  }),
});

const deleteSchema = z.object({
  id: z.string().min(1).optional(),
  endpoint: z.string().min(1).max(PUSH_ENDPOINT_MAX_LEN).optional(),
  all: z.boolean().optional(),
});

/**
 * Web Push durumu ve kullanıcının YALNIZ KENDİ kayıtlı cihaz abonelikleri.
 * VAPID ortam değişkenleri eksikse özellik sessizce kapalı döner (enabled: false).
 * Ham endpoint, p256dh ve auth anahtarları yanıtta asla dönmez.
 */
export async function GET() {
  try {
    const user = await requireUser();
    const session = await requireSession();
    const vapid = getVapidConfig();

    if (!vapid) {
      return NextResponse.json(
        { enabled: false, publicKey: null, subscriptions: [] },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    const rows = await prisma.pushSubscription.findMany({
      where: { userId: user.id },
      orderBy: { updatedAt: "desc" },
      select: {
        id: true,
        endpointHash: true,
        userAgent: true,
        sessionId: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    return NextResponse.json(
      {
        enabled: true,
        publicKey: vapid.publicKey,
        subscriptions: rows.map((r) => ({
          id: r.id,
          endpointHash: r.endpointHash,
          userAgent: r.userAgent,
          isCurrentSession: r.sessionId === session.sessionId,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
        })),
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    return errorResponse(err);
  }
}

/** Oturum açmış kullanıcının kendi tarayıcısı için Web Push aboneliği kaydeder / günceller. */
export async function POST(req: Request) {
  try {
    const user = await requireUser();
    const session = await requireSession();

    const impersonator = await getImpersonator();
    if (impersonator) {
      return NextResponse.json(
        { error: "Başka kullanıcı adına oturumdayken anlık bildirim aboneliği açılamaz" },
        { status: 403 }
      );
    }

    const limited = limitOr429("push-sub", user.id, 30, 60_000);
    if (limited) return limited;

    const vapid = getVapidConfig();
    if (!vapid) {
      return NextResponse.json({ error: "Anlık bildirimler bu sunucuda etkin değil" }, { status: 503 });
    }

    const body = subscribeSchema.parse(await req.json());
    const endpointCheck = validatePushEndpoint(body.endpoint);
    if (!endpointCheck.ok) {
      return NextResponse.json({ error: endpointCheck.error }, { status: 400 });
    }
    if (!validatePushKeys(body.keys)) {
      return NextResponse.json({ error: "Geçersiz bildirim şifreleme anahtarları" }, { status: 400 });
    }

    const endpointHash = hashPushEndpoint(endpointCheck.endpoint);
    const userAgent = req.headers.get("user-agent")?.slice(0, 500) ?? null;

    // Aynı tarayıcı uç noktası daha önce başka bir kullanıcıya bağlıysa (ortak bilgisayar),
    // upsert ile mevcut oturumdaki kullanıcıya devredilir; eski kullanıcı o tarayıcıdan bildirim almaz.
    const row = await prisma.pushSubscription.upsert({
      where: { endpointHash },
      create: {
        userId: user.id,
        sessionId: session.sessionId,
        endpoint: endpointCheck.endpoint,
        endpointHash,
        p256dh: body.keys.p256dh.trim(),
        auth: body.keys.auth.trim(),
        userAgent,
      },
      update: {
        userId: user.id,
        sessionId: session.sessionId,
        endpoint: endpointCheck.endpoint,
        p256dh: body.keys.p256dh.trim(),
        auth: body.keys.auth.trim(),
        userAgent,
      },
      select: { id: true, endpointHash: true, createdAt: true, updatedAt: true },
    });

    // Kullanıcı başına abonelik tavanı: en eski kayıtları temizle.
    const overflow = await prisma.pushSubscription.findMany({
      where: { userId: user.id },
      orderBy: { updatedAt: "desc" },
      skip: PUSH_MAX_SUBSCRIPTIONS_PER_USER,
      select: { id: true },
    });
    if (overflow.length > 0) {
      await prisma.pushSubscription.deleteMany({
        where: { id: { in: overflow.map((o) => o.id) }, userId: user.id },
      });
    }

    return NextResponse.json(
      {
        id: row.id,
        endpointHash: row.endpointHash,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      },
      { status: 201 }
    );
  } catch (err) {
    return errorResponse(err);
  }
}

/** Kullanıcının YALNIZ KENDİ push aboneliğini (id, endpoint veya all ile) siler. */
export async function DELETE(req: Request) {
  try {
    const user = await requireUser();
    const raw = await req.json().catch(() => ({}));
    const body = deleteSchema.parse(raw);

    if (body.all) {
      const res = await prisma.pushSubscription.deleteMany({ where: { userId: user.id } });
      return NextResponse.json({ ok: true, deleted: res.count });
    }
    if (body.id) {
      const res = await prisma.pushSubscription.deleteMany({ where: { id: body.id, userId: user.id } });
      if (res.count === 0) {
        return NextResponse.json({ error: "Abonelik bulunamadı" }, { status: 404 });
      }
      return NextResponse.json({ ok: true, deleted: res.count });
    }
    if (body.endpoint) {
      const res = await deleteUserPushSubscriptionByEndpoint(user.id, body.endpoint);
      return NextResponse.json({ ok: true, deleted: res.count });
    }

    return NextResponse.json({ error: "Silinecek abonelik belirtilmeli" }, { status: 400 });
  } catch (err) {
    return errorResponse(err);
  }
}
