"use client";

import { withBasePath } from "@/lib/basePath";

/** Tarayıcı Service Worker + PushManager + Notification API desteğine sahip mi? */
export function isPushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

/** URL-safe base64 VAPID açık anahtarını PushManager.subscribe için Uint8Array'e çevirir. */
export function urlBase64ToUint8Array(base64String: string) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i++) {
    output[i] = rawData.charCodeAt(i);
  }
  return output;
}

/** Uç noktayı sunucudaki endpointHash ile karşılaştırmak için SHA-256 hex özeti üretir. */
export async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Çıkış yaparken bu tarayıcıdaki Web Push aboneliğini (varsa) sessizce iptal eder
 * ve sunucunun da temizleyebilmesi için eski uç noktayı döner. Hiçbir hata fırlatmaz.
 */
export async function unsubscribeBrowserPush(): Promise<string | null> {
  try {
    if (!isPushSupported()) return null;
    const reg = await navigator.serviceWorker.getRegistration(withBasePath("/"));
    if (!reg) return null;
    const sub = await reg.pushManager.getSubscription();
    if (!sub) return null;
    const endpoint = sub.endpoint;
    await sub.unsubscribe().catch(() => {});
    return endpoint;
  } catch {
    return null;
  }
}
