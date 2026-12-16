"use client";

import { useCallback, useEffect, useState } from "react";
import { useToast } from "@/components/ToastProvider";
import { withBasePath } from "@/lib/basePath";
import { isPushSupported, sha256Hex, urlBase64ToUint8Array } from "@/lib/push-client";

type PushSubscriptionItem = {
  id: string;
  endpointHash: string;
  userAgent: string | null;
  isCurrentSession: boolean;
  createdAt: string;
  updatedAt: string;
};

type PushStateResponse = {
  enabled: boolean;
  publicKey: string | null;
  subscriptions: PushSubscriptionItem[];
};

function describePushDevice(userAgent: string | null) {
  if (!userAgent) return "Bilinmeyen cihaz";
  if (/iPhone|iPad|iPod/i.test(userAgent)) return "iOS · tarayıcı / uygulama";
  if (/Android/i.test(userAgent)) return "Android · tarayıcı";
  if (/mobile/i.test(userAgent)) return "Mobil tarayıcı";
  if (/Windows/i.test(userAgent)) return "Windows · tarayıcı";
  if (/Macintosh/i.test(userAgent)) return "Mac · tarayıcı";
  if (/Linux/i.test(userAgent)) return "Linux · tarayıcı";
  return "Tarayıcı";
}

function uint8ArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Hesap ayarları: Web Push anlık bildirimlerini bu cihazda aç/kapat ve kayıtlı cihazları yönet.
 * Sunucuda VAPID anahtarları tanımlı değilse bileşen sessizce gizlenir.
 */
export default function PushNotificationsCard() {
  const toast = useToast();
  const [loaded, setLoaded] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [subscriptions, setSubscriptions] = useState<PushSubscriptionItem[]>([]);
  const [currentHash, setCurrentHash] = useState<string | null>(null);
  const [supported, setSupported] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission>("default");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const syncBrowserState = useCallback(async () => {
    const ok = isPushSupported();
    setSupported(ok);
    if (!ok) {
      setCurrentHash(null);
      return;
    }
    setPermission(Notification.permission);
    try {
      const reg = await navigator.serviceWorker.getRegistration(withBasePath("/"));
      const sub = await reg?.pushManager.getSubscription();
      if (sub?.endpoint) {
        setCurrentHash(await sha256Hex(sub.endpoint));
      } else {
        setCurrentHash(null);
      }
    } catch {
      setCurrentHash(null);
    }
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await fetch(withBasePath("/api/account/push"));
      if (!res.ok) {
        setLoaded(true);
        return;
      }
      const data = (await res.json()) as PushStateResponse;
      setEnabled(!!data.enabled);
      setPublicKey(data.publicKey ?? null);
      setSubscriptions(Array.isArray(data.subscriptions) ? data.subscriptions : []);
      setLoaded(true);
      if (data.enabled) {
        await syncBrowserState();
      }
    } catch {
      setLoaded(true);
    }
  }, [syncBrowserState]);

  useEffect(() => {
    let cancelled = false;
    fetch(withBasePath("/api/account/push"))
      .then(async (res) => {
        if (!res.ok) {
          if (!cancelled) setLoaded(true);
          return;
        }
        const data = (await res.json()) as PushStateResponse;
        if (cancelled) return;
        setEnabled(!!data.enabled);
        setPublicKey(data.publicKey ?? null);
        setSubscriptions(Array.isArray(data.subscriptions) ? data.subscriptions : []);
        setLoaded(true);
        if (data.enabled) {
          const ok = isPushSupported();
          setSupported(ok);
          if (!ok) {
            setCurrentHash(null);
            return;
          }
          setPermission(Notification.permission);
          try {
            const reg = await navigator.serviceWorker.getRegistration(withBasePath("/"));
            const sub = await reg?.pushManager.getSubscription();
            if (cancelled) return;
            if (sub?.endpoint) {
              const hash = await sha256Hex(sub.endpoint);
              if (!cancelled) setCurrentHash(hash);
            } else {
              setCurrentHash(null);
            }
          } catch {
            if (!cancelled) setCurrentHash(null);
          }
        }
      })
      .catch(() => {
        if (!cancelled) setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Sunucuda VAPID yoksa özellik sessizce kapalıdır.
  if (!loaded || !enabled || !publicKey) return null;

  const isSubscribedHere = !!currentHash && subscriptions.some((s) => s.endpointHash === currentHash);

  async function enablePush() {
    if (!publicKey) return;
    setError(null);
    setBusy(true);
    try {
      if (!isPushSupported()) {
        setError("Bu tarayıcı anlık bildirimleri desteklemiyor.");
        return;
      }

      let perm = Notification.permission;
      if (perm === "default") {
        perm = await Notification.requestPermission();
      }
      setPermission(perm);
      if (perm !== "granted") {
        setError(
          perm === "denied"
            ? "Bildirim izni engellenmiş. Tarayıcı site ayarlarından izin verip tekrar deneyin."
            : "Bildirim izni verilmedi."
        );
        return;
      }

      const registration = await navigator.serviceWorker.register(withBasePath("/sw.js"), {
        scope: withBasePath("/"),
      });
      if (!registration.active) {
        await navigator.serviceWorker.ready;
      }

      const desiredKey = urlBase64ToUint8Array(publicKey);
      let sub = await registration.pushManager.getSubscription();
      if (sub) {
        const existingKey = sub.options?.applicationServerKey;
        if (existingKey && !uint8ArraysEqual(new Uint8Array(existingKey), desiredKey)) {
          await sub.unsubscribe().catch(() => {});
          sub = null;
        }
      }
      if (!sub) {
        sub = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: desiredKey,
        });
      }

      const json = sub.toJSON();
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        setError("Tarayıcı abonelik anahtarları alınamadı.");
        return;
      }

      const res = await fetch(withBasePath("/api/account/push"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          endpoint: json.endpoint,
          keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        setError(d.error ?? "Bildirim aboneliği kaydedilemedi.");
        return;
      }

      toast("Anlık bildirimler bu cihazda açıldı", "success");
      await load();
    } catch {
      setError("Anlık bildirimler etkinleştirilemedi. Bağlantının HTTPS olduğundan emin olun.");
    } finally {
      setBusy(false);
    }
  }

  async function disablePush() {
    setError(null);
    setBusy(true);
    try {
      const reg = await navigator.serviceWorker.getRegistration(withBasePath("/"));
      const sub = await reg?.pushManager.getSubscription();
      if (sub?.endpoint) {
        await fetch(withBasePath("/api/account/push"), {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint: sub.endpoint }),
        });
        await sub.unsubscribe().catch(() => {});
      }
      toast("Anlık bildirimler bu cihazda kapatıldı");
      await load();
    } catch {
      setError("Bildirim aboneliği kapatılamadı.");
    } finally {
      setBusy(false);
    }
  }

  async function removeSubscription(item: PushSubscriptionItem) {
    setError(null);
    setBusy(true);
    try {
      const res = await fetch(withBasePath(`/api/account/push/${item.id}`), { method: "DELETE" });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        setError(d.error ?? "Abonelik kaldırılamadı.");
        return;
      }
      if (currentHash && item.endpointHash === currentHash && isPushSupported()) {
        const reg = await navigator.serviceWorker.getRegistration(withBasePath("/"));
        const sub = await reg?.pushManager.getSubscription();
        await sub?.unsubscribe().catch(() => {});
      }
      toast("Cihaz bildirimi kaldırıldı");
      await load();
    } catch {
      setError("Abonelik kaldırılamadı.");
    } finally {
      setBusy(false);
    }
  }

  async function removeAll() {
    setError(null);
    setBusy(true);
    try {
      const res = await fetch(withBasePath("/api/account/push"), {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ all: true }),
      });
      if (!res.ok) {
        setError("Abonelikler kapatılamadı.");
        return;
      }
      if (isPushSupported()) {
        const reg = await navigator.serviceWorker.getRegistration(withBasePath("/"));
        const sub = await reg?.pushManager.getSubscription();
        await sub?.unsubscribe().catch(() => {});
      }
      toast("Tüm cihaz bildirimleri kapatıldı");
      await load();
    } catch {
      setError("Abonelikler kapatılamadı.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card p-5">
      <div className="mb-1 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
          Anlık bildirimler
        </h2>
        <span className="badge">{isSubscribedHere ? "Açık" : "Kapalı"}</span>
      </div>
      <p className="mb-4 text-sm" style={{ color: "var(--text-secondary)" }}>
        Cdrive kapalıyken bile yeni sohbet mesajı, @bahsetme, belge onayı ve sipariş bildirimlerini bu cihazda al.
      </p>

      {error && (
        <p className="mb-3 text-sm" style={{ color: "var(--danger)" }}>
          {error}
        </p>
      )}

      {!supported ? (
        <p className="text-sm" style={{ color: "var(--text-tertiary)" }}>
          Bu tarayıcı anlık bildirimleri desteklemiyor. iOS&apos;ta bildirim almak için uygulamayı &ldquo;Ana Ekrana Ekle&rdquo; ile kurun.
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {!isSubscribedHere ? (
            <button type="button" disabled={busy || permission === "denied"} onClick={enablePush} className="btn-primary">
              {busy ? "Açılıyor…" : "Bu cihazda aç"}
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={disablePush}
              className="btn-secondary text-red-600 dark:text-red-400"
            >
              {busy ? "Kapatılıyor…" : "Bu cihazda kapat"}
            </button>
          )}
          {subscriptions.length > 1 && (
            <button type="button" disabled={busy} onClick={removeAll} className="btn-ghost text-xs text-red-600 dark:text-red-400">
              Tüm cihazlarda kapat
            </button>
          )}
        </div>
      )}

      {supported && permission === "denied" && (
        <p className="mt-3 text-xs" style={{ color: "var(--text-secondary)" }}>
          Tarayıcı bildirim izni engellenmiş. Açmak için tarayıcınızın site ayarlarından bildirimlere izin verin.
        </p>
      )}

      {subscriptions.length > 0 && (
        <div className="mt-4 space-y-2">
          <h3 className="text-xs font-semibold" style={{ color: "var(--text-secondary)" }}>
            Kayıtlı cihazlar ({subscriptions.length})
          </h3>
          {subscriptions.map((s) => {
            const isThisBrowser = currentHash ? s.endpointHash === currentHash : s.isCurrentSession;
            return (
              <div
                key={s.id}
                className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm"
                style={{ borderColor: "var(--border)" }}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 font-medium" style={{ color: "var(--text-primary)" }}>
                    <span className="truncate">{describePushDevice(s.userAgent)}</span>
                    {isThisBrowser && <span className="badge shrink-0">bu cihaz</span>}
                  </div>
                  <div className="text-xs" style={{ color: "var(--text-secondary)" }}>
                    Eklendi: {new Date(s.createdAt).toLocaleString("tr-TR")}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => removeSubscription(s)}
                  className="btn-ghost shrink-0 text-xs text-red-600 dark:text-red-400"
                >
                  Kaldır
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
