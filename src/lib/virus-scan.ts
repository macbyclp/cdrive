/**
 * ClamAV (clamd) virüs tarama istemcisi — harici bağımlılık olmadan yalnızca `node:net` ile
 * clamd `zINSTREAM\0` TCP protokolünü uygular.
 *
 * Kurallar:
 *  - `CLAMAV_HOST` tanımlı değilse veya boşsa tarama KAPALIDIR (hiçbir bağlantı açılmaz).
 *  - `CLAMAV_HOST` tanımlıysa tarayıcıya ulaşılamaması, zaman aşımı, protokol/boyut hatası veya
 *    geçersiz yapılandırma durumunda yükleme reddedilir (fail-closed, HTTP 503).
 *  - Zararlı yazılım tespit edilirse denetim kaydı (`VIRUS_DETECTED`) düşülür ve HTTP 422 fırlatılır.
 */

import net from "node:net";
import { createReadStream } from "node:fs";
import { logAudit } from "@/lib/audit";

export const DEFAULT_CLAMAV_PORT = 3310;
export const DEFAULT_CLAMAV_TIMEOUT_MS = 30_000;
export const INSTREAM_CHUNK_SIZE = 64 * 1024; // 64 KB akış parçası
const MAX_RESPONSE_BYTES = 4096;

const INSTREAM_CMD = Buffer.from("zINSTREAM\0", "ascii");
const INSTREAM_END = Buffer.alloc(4); // 0x00000000: akış sonu

export type ClamAvConfig = {
  host: string;
  port: number;
  timeoutMs: number;
};

export type ClamScanResult =
  | { status: "clean" }
  | { status: "infected"; virus: string };

export type ParsedClamdResponse =
  | ClamScanResult
  | { status: "error"; message: string };

export type ScanAuditContext = {
  fileName?: string;
  userId?: string | null;
  ip?: string | null;
  targetType?: string;
  targetId?: string;
  source?: string;
};

/** Zararlı yazılım tespit edildiğinde fırlatılır — API katmanı HTTP 422 döner. */
export class VirusDetectedError extends Error {
  status = 422;
  virus: string;
  constructor(virus: string, fileName?: string) {
    super(
      fileName
        ? `"${fileName}" dosyasında zararlı yazılım tespit edildi (${virus})`
        : `Dosyada zararlı yazılım tespit edildi (${virus})`
    );
    this.name = "VirusDetectedError";
    this.virus = virus;
  }
}

/** ClamAV yapılandırılmış ama erişilemiyorsa/yanıt veremiyorsa fırlatılır (fail-closed, HTTP 503). */
export class VirusScannerUnavailableError extends Error {
  status = 503;
  constructor(message = "Virüs tarama servisine ulaşılamıyor; güvenlik gereği yükleme reddedildi") {
    super(message);
    this.name = "VirusScannerUnavailableError";
  }
}

/** `CLAMAV_HOST` ortam değişkeni tanımlıysa true; boş/yoksa tarama kapalıdır. */
export function isVirusScanEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.CLAMAV_HOST?.trim());
}

/**
 * Ortam değişkenlerinden ClamAV yapılandırmasını okur.
 * `CLAMAV_HOST` boşsa `null` döner (tarama kapalı).
 * Host tanımlı ama `CLAMAV_PORT` geçersizse fail-closed olarak `VirusScannerUnavailableError` fırlatır.
 */
export function getClamAvConfig(env: Record<string, string | undefined> = process.env): ClamAvConfig | null {
  const host = env.CLAMAV_HOST?.trim();
  if (!host) return null;

  let port = DEFAULT_CLAMAV_PORT;
  const rawPort = env.CLAMAV_PORT?.trim();
  if (rawPort) {
    if (!/^\d+$/.test(rawPort)) {
      console.error("[virus-scan] Geçersiz CLAMAV_PORT değeri:", rawPort);
      throw new VirusScannerUnavailableError();
    }
    const parsed = Number(rawPort);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      console.error("[virus-scan] CLAMAV_PORT aralık dışında:", rawPort);
      throw new VirusScannerUnavailableError();
    }
    port = parsed;
  }

  let timeoutMs = DEFAULT_CLAMAV_TIMEOUT_MS;
  const rawTimeout = env.CLAMAV_TIMEOUT_MS?.trim();
  if (rawTimeout) {
    const parsed = Number(rawTimeout);
    if (Number.isInteger(parsed) && parsed > 0) {
      timeoutMs = parsed;
    }
  }

  return { host, port, timeoutMs };
}

/**
 * clamd `INSTREAM` yanıtını çözümler.
 *  - `stream: OK` -> temiz
 *  - `stream: <imza> FOUND` -> virüslü
 *  - diğer her şey (`... ERROR`, boş, bilinmeyen biçim) -> hata (fail-closed)
 */
export function parseClamdResponse(raw: string): ParsedClamdResponse {
  const trimmed = raw.replace(/\0+$/g, "").trim();
  if (!trimmed) {
    return { status: "error", message: "ClamAV boş yanıt döndürdü" };
  }
  if (/^stream:\s+OK$/i.test(trimmed)) {
    return { status: "clean" };
  }
  const foundMatch = /^stream:\s+(.+?)\s+FOUND$/i.exec(trimmed);
  if (foundMatch) {
    const virus = foundMatch[1].trim();
    if (virus) return { status: "infected", virus };
  }
  return { status: "error", message: trimmed };
}

/** Denetim günlüğü `detail` alanını tutarlı Türkçe biçimde üretir. */
export function formatVirusAuditDetail(virus: string, ctx?: ScanAuditContext): string {
  const head = ctx?.fileName ? `${ctx.fileName} — ${virus}` : virus;
  return ctx?.source ? `${head} (${ctx.source})` : head;
}

/**
 * Bir bayt akışını TCP üzerinden clamd `zINSTREAM\0` protokolüyle tarar.
 * Büyük dosyalarda sabit bellek kullanımı için 64 KB'lık parçalar ve soket geri basıncı (drain) kullanır.
 */
export async function scanStream(
  source: AsyncIterable<Buffer | Uint8Array>,
  config: ClamAvConfig
): Promise<ClamScanResult> {
  const socket = net.createConnection({ host: config.host, port: config.port });
  socket.setTimeout(config.timeoutMs);

  const responseChunks: Buffer[] = [];
  let responseBytes = 0;
  let responseComplete = false;
  let socketClosed = false;
  let socketError: Error | null = null;
  let timedOut = false;

  let resolveResponse!: () => void;
  const responsePromise = new Promise<void>((resolve) => {
    resolveResponse = resolve;
  });
  const stopWaiters = new Set<() => void>();
  const finishResponse = () => {
    if (!responseComplete) {
      responseComplete = true;
      resolveResponse();
      for (const wake of stopWaiters) wake();
      stopWaiters.clear();
    }
  };

  socket.on("data", (chunk: Buffer) => {
    if (responseComplete) return;
    const nulIdx = chunk.indexOf(0);
    const slice = nulIdx !== -1 ? chunk.subarray(0, nulIdx) : chunk;
    responseBytes += slice.byteLength;
    if (responseBytes > MAX_RESPONSE_BYTES) {
      socketError = new Error("ClamAV yanıtı beklenenden büyük");
      socket.destroy();
      finishResponse();
      return;
    }
    if (slice.byteLength > 0) responseChunks.push(slice);
    if (nulIdx !== -1) finishResponse();
  });

  socket.on("timeout", () => {
    timedOut = true;
    if (!socketError) socketError = new Error(`ClamAV zaman aşımı (${config.timeoutMs} ms)`);
    socket.destroy();
  });

  socket.on("error", (err: Error) => {
    if (!socketError) socketError = err;
  });

  socket.on("end", () => {
    finishResponse();
  });

  socket.on("close", () => {
    socketClosed = true;
    finishResponse();
  });

  const waitConnect = () =>
    new Promise<void>((resolve, reject) => {
      if (socket.readyState === "open") {
        resolve();
        return;
      }
      const onConnect = () => {
        cleanup();
        resolve();
      };
      const onFail = () => {
        cleanup();
        reject(socketError ?? new Error("ClamAV bağlantısı kurulamadı"));
      };
      const cleanup = () => {
        socket.off("connect", onConnect);
        socket.off("error", onFail);
        socket.off("close", onFail);
      };
      socket.once("connect", onConnect);
      socket.once("error", onFail);
      socket.once("close", onFail);
    });

  const writeBytes = (data: Buffer): Promise<boolean> => {
    if (responseComplete || socketClosed || socket.destroyed || !socket.writable || socket.writableEnded) {
      return Promise.resolve(false);
    }
    let ok: boolean;
    try {
      ok = socket.write(data);
    } catch (err) {
      if (!socketError && err instanceof Error) socketError = err;
      return Promise.resolve(false);
    }
    if (ok) return Promise.resolve(!responseComplete);

    return new Promise<boolean>((resolve) => {
      const onDrain = () => {
        cleanup();
        resolve(!responseComplete);
      };
      const onStop = () => {
        cleanup();
        resolve(false);
      };
      const cleanup = () => {
        socket.off("drain", onDrain);
        socket.off("close", onStop);
        socket.off("error", onStop);
        socket.off("end", onStop);
        stopWaiters.delete(onStop);
      };
      socket.once("drain", onDrain);
      socket.once("close", onStop);
      socket.once("error", onStop);
      socket.once("end", onStop);
      stopWaiters.add(onStop);
    });
  };

  let writeAbortedEarly = false;
  try {
    await waitConnect();

    if (!(await writeBytes(INSTREAM_CMD))) {
      writeAbortedEarly = true;
    }

    if (!writeAbortedEarly) {
      outer: for await (const raw of source) {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        for (let offset = 0; offset < buf.byteLength; offset += INSTREAM_CHUNK_SIZE) {
          const slice = buf.subarray(offset, Math.min(offset + INSTREAM_CHUNK_SIZE, buf.byteLength));
          if (slice.byteLength === 0) continue;
          const frame = Buffer.allocUnsafe(4 + slice.byteLength);
          frame.writeUInt32BE(slice.byteLength, 0);
          slice.copy(frame, 4);
          if (!(await writeBytes(frame))) {
            writeAbortedEarly = true;
            break outer;
          }
        }
      }
    }

    if (!writeAbortedEarly) {
      if (!(await writeBytes(INSTREAM_END))) {
        writeAbortedEarly = true;
      }
    }

    await responsePromise;
  } catch (err) {
    if (!socketError && err instanceof Error) socketError = err;
    if (!responseComplete) {
      socket.destroy();
      await responsePromise;
    }
  } finally {
    if (!socket.destroyed) socket.destroy();
  }

  const rawResponse = Buffer.concat(responseChunks).toString("utf8");
  const parsed = parseClamdResponse(rawResponse);

  if (parsed.status === "infected") {
    return parsed;
  }
  if (parsed.status === "clean" && !writeAbortedEarly && !socketError && !timedOut) {
    return parsed;
  }

  console.error("[virus-scan] ClamAV tarama başarısız (fail-closed):", {
    host: config.host,
    port: config.port,
    timedOut,
    writeAbortedEarly,
    socketError: socketError?.message,
    response: rawResponse.trim() || undefined,
  });
  throw new VirusScannerUnavailableError();
}

/** Bellekteki bir Buffer'ı ClamAV ile tarar. */
export async function scanBuffer(buffer: Buffer, config: ClamAvConfig): Promise<ClamScanResult> {
  async function* fromBuffer() {
    if (buffer.byteLength > 0) yield buffer;
  }
  return scanStream(fromBuffer(), config);
}

/** Diskteki bir dosyayı belleğe yüklemeden akış olarak ClamAV ile tarar. */
export async function scanFilePath(filePath: string, config: ClamAvConfig): Promise<ClamScanResult> {
  const stream = createReadStream(filePath, { highWaterMark: INSTREAM_CHUNK_SIZE });
  try {
    return await scanStream(stream, config);
  } finally {
    stream.destroy();
  }
}

async function recordVirusAudit(virus: string, ctx?: ScanAuditContext): Promise<void> {
  try {
    await logAudit({
      userId: ctx?.userId ?? null,
      ip: ctx?.ip ?? null,
      action: "VIRUS_DETECTED",
      targetType: ctx?.targetType ?? "file",
      targetId: ctx?.targetId,
      detail: formatVirusAuditDetail(virus, ctx),
    });
  } catch (err) {
    // Denetim kaydı hatası zararlı dosyanın reddedilmesini ASLA engellememeli.
    console.error("[virus-scan] Denetim kaydı yazılamadı:", err);
  }
}

/**
 * Bellekteki içeriği diske yazmadan önce tarar.
 * `CLAMAV_HOST` tanımlı değilse işlem yapmadan döner; virüslüyse denetim kaydı düşüp 422 fırlatır;
 * tarayıcı erişilemezse 503 fırlatır (fail-closed).
 */
export async function enforceVirusScanBuffer(buffer: Buffer, ctx?: ScanAuditContext): Promise<void> {
  const config = getClamAvConfig();
  if (!config) return;
  const result = await scanBuffer(buffer, config);
  if (result.status === "infected") {
    await recordVirusAudit(result.virus, ctx);
    throw new VirusDetectedError(result.virus, ctx?.fileName);
  }
}

/**
 * Diskteki geçici dosyayı kalıcı depolamaya taşımadan önce akışlı olarak tarar.
 * `CLAMAV_HOST` tanımlı değilse işlem yapmadan döner; virüslüyse denetim kaydı düşüp 422 fırlatır;
 * tarayıcı erişilemezse 503 fırlatır (fail-closed).
 */
export async function enforceVirusScanFile(filePath: string, ctx?: ScanAuditContext): Promise<void> {
  const config = getClamAvConfig();
  if (!config) return;
  const result = await scanFilePath(filePath, config);
  if (result.status === "infected") {
    await recordVirusAudit(result.virus, ctx);
    throw new VirusDetectedError(result.virus, ctx?.fileName);
  }
}
