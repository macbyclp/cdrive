// Parçalı yüklemede yeniden deneme kararı ve bekleme süreleri (saf mantık; test edilebilir).

/** İlk denemeden sonra en fazla bu kadar yeniden deneme yapılır. */
export const MAX_RETRIES = 3;
/** Yeniden deneme beklemeleri (ms): 1 sn, 2 sn, 4 sn. */
export const RETRY_DELAYS_MS = [1000, 2000, 4000] as const;

/** Geçici hata mı? 0 = ağ hatası/zaman aşımı, 5xx ve 429 yeniden denenir; diğer 4xx kalıcıdır. */
export function isRetryable(status: number): boolean {
  return status === 0 || status === 429 || (status >= 500 && status <= 599);
}

/** retryIndex 0'dan başlar (ilk yeniden deneme = 0). Sınır aşıldıysa null: vazgeç. */
export function retryDelay(retryIndex: number): number | null {
  if (!Number.isInteger(retryIndex) || retryIndex < 0 || retryIndex >= MAX_RETRIES) return null;
  return RETRY_DELAYS_MS[retryIndex];
}

/** Sunucunun { error } mesajını (4xx/5xx) öne alır; yoksa yedek metin. */
export function serverMessage(data: unknown, fallback: string): string {
  const e = (data as { error?: unknown } | null)?.error;
  return typeof e === "string" && e.trim() ? e : fallback;
}

/** GET oturum yanıtından alınmış parça indekslerini güvenle çıkarır. */
export function receivedSet(data: unknown, chunkCount: number): Set<number> {
  const r = (data as { received?: unknown } | null)?.received;
  const out = new Set<number>();
  if (Array.isArray(r)) for (const n of r) if (Number.isInteger(n) && n >= 0 && n < chunkCount) out.add(n as number);
  return out;
}
