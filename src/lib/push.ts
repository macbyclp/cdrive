/**
 * Web Push bildirimleri — VAPID yapılandırması, SSRF korumalı uç nokta doğrulama,
 * yük oluşturma, güvenli gönderim (404/410 otomatik temizlik) ve oturum/şifre temizliği.
 *
 * VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY ve VAPID_SUBJECT ortam değişkenlerinin üçü de
 * tanımlı değilse özellik sessizce kapalı kalır; gönderim hataları asıl işlemi asla bozmaz.
 */

import { createHash } from "node:crypto";
import { sendNotification } from "web-push";
import type { NotificationType, Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { withBasePath } from "@/lib/basePath";

export const PUSH_ENDPOINT_MAX_LEN = 2048;
export const PUSH_MAX_SUBSCRIPTIONS_PER_USER = 20;
export const PUSH_SEND_TIMEOUT_MS = 5_000;
export const PUSH_TTL_SECONDS = 24 * 60 * 60;
export const PUSH_BODY_MAX_LEN = 240;

export type VapidConfig = {
  publicKey: string;
  privateKey: string;
  subject: string;
};

/**
 * VAPID ortam değişkenlerini okur. Herhangi biri eksikse veya VAPID_SUBJECT
 * `mailto:` / `https://` ile başlamıyorsa null döner (özellik sessizce kapalı).
 */
export function getVapidConfig(env: Record<string, string | undefined> = process.env): VapidConfig | null {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim() ?? "";
  const privateKey = env.VAPID_PRIVATE_KEY?.trim() ?? "";
  const subject = env.VAPID_SUBJECT?.trim() ?? "";
  if (!publicKey || !privateKey || !subject) return null;
  if (!subject.startsWith("mailto:") && !subject.startsWith("https://")) return null;
  return { publicKey, privateKey, subject };
}

export function isPushConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return getVapidConfig(env) !== null;
}

// Bilinen tarayıcı/işletim sistemi push servisleri (SSRF izin listesi):
// FCM (Chrome/Edge/Android), Mozilla AutoPush (Firefox), Apple Push (Safari/iOS), Windows WNS.
const EXACT_ALLOWED_HOSTS = new Set<string>([
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "web.push.apple.com",
]);

const ALLOWED_HOST_SUFFIXES = [
  ".push.services.mozilla.com",
  ".push.apple.com",
  ".notify.windows.com",
] as const;

// Katı DNS ana makine adı kontrolü: IPv4/IPv6 literallerini, son noktayı ve geçersiz karakterleri eler.
const VALID_HOSTNAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function isAllowedPushHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (!VALID_HOSTNAME.test(host)) return false;
  if (EXACT_ALLOWED_HOSTS.has(host)) return true;
  for (const suffix of ALLOWED_HOST_SUFFIXES) {
    if (host.endsWith(suffix) && host.length > suffix.length) {
      return true;
    }
  }
  return false;
}

export type EndpointValidationResult =
  | { ok: true; endpoint: string }
  | { ok: false; error: string };

function hasWhitespaceOrControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 32 || code === 127) return true;
  }
  return /\s/.test(value);
}

/**
 * Push abonelik uç noktasını SSRF saldırılarına karşı doğrular:
 * - Yalnız https protokolü (port boş veya 443, kullanıcı adı/şifre yok)
 * - Yalnız bilinen push servisi alan adları (FCM, Mozilla, Apple, Windows)
 * - Boş olmayan yol ve makul uzunluk sınırı
 */
export function validatePushEndpoint(raw: unknown): EndpointValidationResult {
  if (typeof raw !== "string") {
    return { ok: false, error: "Geçersiz bildirim uç noktası" };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > PUSH_ENDPOINT_MAX_LEN || hasWhitespaceOrControl(trimmed)) {
    return { ok: false, error: "Geçersiz bildirim uç noktası" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Geçersiz bildirim uç noktası adresi" };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Bildirim uç noktası yalnızca HTTPS olabilir" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Bildirim uç noktası kimlik bilgisi içeremez" };
  }
  if (parsed.port && parsed.port !== "443") {
    return { ok: false, error: "Bildirim uç noktasında özel port kullanılamaz" };
  }
  if (!parsed.pathname || parsed.pathname === "/") {
    return { ok: false, error: "Geçersiz bildirim uç noktası yolu" };
  }
  if (!isAllowedPushHost(parsed.hostname)) {
    return { ok: false, error: "Desteklenmeyen bildirim servisi" };
  }

  return { ok: true, endpoint: trimmed };
}

export function isAllowedPushEndpoint(raw: unknown): boolean {
  return validatePushEndpoint(raw).ok;
}

const BASE64_KEY_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

export function isValidPushKey(value: unknown, minLen: number, maxLen = 255): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length >= minLen && trimmed.length <= maxLen && BASE64_KEY_RE.test(trimmed);
}

export function validatePushKeys(keys: { p256dh?: unknown; auth?: unknown } | null | undefined): boolean {
  if (!keys) return false;
  return isValidPushKey(keys.p256dh, 40, 255) && isValidPushKey(keys.auth, 16, 255);
}

/** MySQL benzersiz indeks sınırı nedeniyle uç noktanın SHA-256 özeti. */
export function hashPushEndpoint(endpoint: string): string {
  return createHash("sha256").update(endpoint).digest("hex");
}

const PUSH_TITLES: Record<NotificationType, string> = {
  SHARE_GRANTED: "Yeni paylaşım",
  QUOTA_WARNING: "Depolama kotası uyarısı",
  ORDER_CREATED: "Yeni sipariş",
  ORDER_STATUS_CHANGED: "Sipariş durumu güncellendi",
  PAYMENT_RECORDED: "Tahsilat kaydedildi",
  ORDER_OVERDUE: "Vadesi geçen sipariş",
  CHAT_DM: "Yeni mesaj",
  CHAT_MENTION: "Sohbette bahsedildin",
  APPROVAL_REQUESTED: "Onayınız bekleniyor",
  APPROVAL_DECIDED: "Onay isteğiniz sonuçlandı",
  AI_UPLOAD: "Yapay zekâ yüklemesi",
  UPLOAD_REQUEST_RECEIVED: "Yeni dosya yüklendi",
};

export function pushTitleForType(type: NotificationType): string {
  return PUSH_TITLES[type] ?? "Cdrive bildirimi";
}

/** Bildirim tıklandığında açılacak uygulama içi adres (NotificationBell yönlendirmesiyle aynı). */
export function pushUrlForNotification(opts: {
  targetType?: string | null;
  targetId?: string | null;
  canManageOrders?: boolean;
}): string {
  const { targetType, targetId, canManageOrders } = opts;
  if (targetType === "order" && targetId) {
    const id = encodeURIComponent(targetId);
    return withBasePath(canManageOrders ? `/accounting?open=${id}` : `/orders?open=${id}`);
  }
  if (targetType === "approval" && targetId) {
    return withBasePath(`/drive?approval=${encodeURIComponent(targetId)}`);
  }
  if (targetType === "folder" && targetId) {
    return withBasePath(`/drive?folder=${encodeURIComponent(targetId)}`);
  }
  if (targetType === "drive_root") {
    return withBasePath("/drive");
  }
  if (targetType === "chat_dm" && targetId) {
    return withBasePath(`/chat?dm=${encodeURIComponent(targetId)}`);
  }
  if (targetType === "chat_channel" && targetId) {
    return withBasePath(`/chat?channel=${encodeURIComponent(targetId)}`);
  }
  return withBasePath("/drive?view=shared");
}

export type PushPayload = {
  title: string;
  body: string;
  url: string;
  tag?: string;
};

export type PushNotificationInput = {
  type: NotificationType;
  message: string;
  targetType?: string | null;
  targetId?: string | null;
};

export function buildPushPayload(opts: PushNotificationInput & { canManageOrders?: boolean }): PushPayload {
  const clean = opts.message.trim();
  const body = clean.length > PUSH_BODY_MAX_LEN ? `${clean.slice(0, PUSH_BODY_MAX_LEN - 1)}…` : clean;
  const payload: PushPayload = {
    title: pushTitleForType(opts.type),
    body,
    url: pushUrlForNotification({
      targetType: opts.targetType,
      targetId: opts.targetId,
      canManageOrders: opts.canManageOrders,
    }),
  };
  if (opts.targetType && opts.targetId) {
    payload.tag = `cdrive:${opts.targetType}:${opts.targetId}`;
  }
  return payload;
}

/** 404 veya 410 yanıtı aboneliğin artık geçersiz olduğunu gösterir — DB'den silinmelidir. */
export function isGonePushError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const statusCode = (err as { statusCode?: unknown }).statusCode;
  return statusCode === 404 || statusCode === 410;
}

export type PushDispatchResult = {
  sent: number;
  removed: number;
  failed: number;
};

/**
 * Verilen kullanıcıların AKTİF hesaplarına ait tüm kayıtlı push aboneliklerine bildirim gönderir.
 * - VAPID yapılandırılmamışsa sessizce döner.
 * - Pasif kullanıcılara asla göndermez.
 * - 404/410 dönen abonelikleri otomatik siler.
 * - Hiçbir hata dışarı fırlatılmaz (asıl işlemi asla bozmaz).
 */
export async function sendPushToUsers(
  userIds: string[],
  input: PushNotificationInput
): Promise<PushDispatchResult> {
  const result: PushDispatchResult = { sent: 0, removed: 0, failed: 0 };
  const vapid = getVapidConfig();
  if (!vapid) return result;

  const uniqueIds = [...new Set(userIds.filter(Boolean))];
  if (uniqueIds.length === 0) return result;

  try {
    const subs = await prisma.pushSubscription.findMany({
      where: {
        userId: { in: uniqueIds },
        user: { active: true },
      },
      select: {
        id: true,
        endpoint: true,
        p256dh: true,
        auth: true,
        user: { select: { role: true, canManageOrders: true } },
      },
    });

    if (subs.length === 0) return result;

    await Promise.allSettled(
      subs.map(async (sub: {
        id: string;
        endpoint: string;
        p256dh: string;
        auth: string;
        user: { role: Role; canManageOrders: boolean };
      }) => {
        // İkinci savunma katmanı: DB'de izin listesi dışı bir uç nokta olsa bile istek atılmaz.
        if (!isAllowedPushEndpoint(sub.endpoint)) {
          await prisma.pushSubscription.deleteMany({ where: { id: sub.id } }).catch(() => {});
          result.removed++;
          return;
        }

        const payload = buildPushPayload({
          ...input,
          canManageOrders: sub.user.role === "ADMIN" || sub.user.canManageOrders,
        });

        try {
          await sendNotification(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            JSON.stringify(payload),
            {
              vapidDetails: vapid,
              TTL: PUSH_TTL_SECONDS,
              timeout: PUSH_SEND_TIMEOUT_MS,
            }
          );
          result.sent++;
        } catch (err) {
          if (isGonePushError(err)) {
            await prisma.pushSubscription.deleteMany({ where: { id: sub.id } }).catch(() => {});
            result.removed++;
          } else {
            result.failed++;
            console.error("[push] bildirim gönderilemedi:", sub.id, err instanceof Error ? err.message : err);
          }
        }
      })
    );
  } catch (err) {
    console.error("[push] gönderim akışı hatası:", err instanceof Error ? err.message : err);
  }

  return result;
}

export async function sendPushToUser(
  userId: string,
  input: PushNotificationInput
): Promise<PushDispatchResult> {
  return sendPushToUsers([userId], input);
}

// --- Yaşam döngüsü temizlik yardımcıları (parola değişimi, pasifleştirme, oturum kapatma) ---

/** Kullanıcının tüm push aboneliklerini silen Prisma sorgusu ($transaction içinde de kullanılabilir). */
export function deleteUserPushSubscriptionsQuery(
  userId: string,
  db: Pick<typeof prisma, "pushSubscription"> = prisma
) {
  return db.pushSubscription.deleteMany({ where: { userId } });
}

/** Belirli bir oturuma bağlı push aboneliklerini temizler (çıkış / tek oturum sonlandırma). */
export async function deleteSessionPushSubscriptions(userId: string, sessionId: string) {
  await prisma.pushSubscription.deleteMany({ where: { userId, sessionId } });
}

/** Mevcut oturum dışındaki tüm oturumların (ve oturumsuz eski kayıtların) push aboneliklerini temizler. */
export async function deleteOtherSessionsPushSubscriptions(userId: string, exceptSessionId: string) {
  await prisma.pushSubscription.deleteMany({
    where: {
      userId,
      OR: [{ sessionId: null }, { sessionId: { not: exceptSessionId } }],
    },
  });
}

/** Yalnızca belirtilen kullanıcıya ait belirli bir uç nokta aboneliğini siler. */
export async function deleteUserPushSubscriptionByEndpoint(userId: string, endpoint: string) {
  const trimmed = endpoint.trim();
  if (!trimmed) return { count: 0 };
  return prisma.pushSubscription.deleteMany({
    where: { userId, endpointHash: hashPushEndpoint(trimmed) },
  });
}
