import { describe, expect, it } from "vitest";
import { MAX_RETRIES, isRetryable, receivedSet, retryDelay, serverMessage } from "@/lib/upload-retry";

describe("isRetryable", () => {
  it("ağ hatası, 429 ve 5xx yeniden denenir", () => {
    for (const s of [0, 429, 500, 502, 503, 599]) expect(isRetryable(s)).toBe(true);
  });
  it("diğer 4xx ve başarı kodları denenmez", () => {
    for (const s of [200, 400, 401, 404, 409, 411, 413, -1]) expect(isRetryable(s)).toBe(false);
  });
});

describe("retryDelay", () => {
  it("1s/2s/4s sonra null", () => {
    expect([0, 1, 2].map(retryDelay)).toEqual([1000, 2000, 4000]);
    expect(retryDelay(MAX_RETRIES)).toBeNull();
    expect(retryDelay(-1)).toBeNull();
  });
});

describe("serverMessage", () => {
  it("json.error varsa onu kullanır", () => {
    expect(serverMessage({ error: "Bekleyen yükleme sınırı aşıldı" }, "x")).toBe("Bekleyen yükleme sınırı aşıldı");
  });
  it("yoksa yedek", () => {
    expect(serverMessage(null, "x")).toBe("x");
    expect(serverMessage({ error: "  " }, "x")).toBe("x");
    expect(serverMessage({ error: 5 }, "x")).toBe("x");
  });
});

describe("receivedSet", () => {
  it("geçerli indeksleri alır", () => {
    expect([...receivedSet({ received: [0, 2, 2, 9, -1, "a"] }, 5)].sort()).toEqual([0, 2]);
    expect(receivedSet({}, 5).size).toBe(0);
  });
});
