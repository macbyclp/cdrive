import { describe, it, expect, afterEach } from "vitest";
import net from "node:net";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_CLAMAV_PORT,
  DEFAULT_CLAMAV_TIMEOUT_MS,
  INSTREAM_CHUNK_SIZE,
  VirusDetectedError,
  VirusScannerUnavailableError,
  formatVirusAuditDetail,
  getClamAvConfig,
  isVirusScanEnabled,
  parseClamdResponse,
  scanBuffer,
  scanFilePath,
} from "@/lib/virus-scan";
import { publicUploadErrorResponse } from "@/lib/upload-request";

// Test dizesi parçalı yazılır: geliştirme makinesindeki antivirüs test dosyasını karantinaya almasın.
const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$" + "EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

type MockClamd = {
  host: string;
  port: number;
  close: () => Promise<void>;
};

const activeServers: MockClamd[] = [];

async function startMockClamd(opts: {
  onComplete?: (payload: Buffer, chunkSizes: number[], socket: net.Socket) => void;
  onChunk?: (chunk: Buffer, socket: net.Socket) => boolean;
  onConnect?: (socket: net.Socket) => void;
}): Promise<MockClamd> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));

    if (opts.onConnect) {
      opts.onConnect(socket);
      return;
    }

    let buf: Buffer = Buffer.alloc(0);
    let sawCmd = false;
    let responded = false;
    const chunks: Buffer[] = [];
    const chunkSizes: number[] = [];

    socket.on("error", () => {
      // İstemci erken yanıtı okuyup bağlantıyı kapattığında oluşan RST hatalarını yoksay.
    });

    socket.on("data", (data: Buffer) => {
      if (responded) return;
      buf = Buffer.concat([buf, data]);
      if (!sawCmd) {
        const nul = buf.indexOf(0);
        if (nul === -1) return;
        const cmd = buf.subarray(0, nul).toString("ascii");
        buf = buf.subarray(nul + 1);
        sawCmd = true;
        if (cmd !== "zINSTREAM") {
          responded = true;
          socket.end("UNKNOWN COMMAND\0");
          return;
        }
      }
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len === 0) {
          buf = buf.subarray(4);
          responded = true;
          opts.onComplete?.(Buffer.concat(chunks), chunkSizes, socket);
          return;
        }
        if (buf.length < 4 + len) break;
        const chunk = buf.subarray(4, 4 + len);
        chunks.push(chunk);
        chunkSizes.push(len);
        buf = buf.subarray(4 + len);
        if (opts.onChunk?.(chunk, socket)) {
          responded = true;
          return;
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as net.AddressInfo;
  const mock: MockClamd = {
    host: "127.0.0.1",
    port: addr.port,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  activeServers.push(mock);
  return mock;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const s = activeServers.pop()!;
    await s.close();
  }
});

describe("ClamAV yapılandırması ve yanıt çözümleme", () => {
  it("CLAMAV_HOST yoksa veya boşsa tarama kapalıdır", () => {
    expect(isVirusScanEnabled({})).toBe(false);
    expect(isVirusScanEnabled({ CLAMAV_HOST: "   " })).toBe(false);
    expect(getClamAvConfig({})).toBeNull();
    expect(getClamAvConfig({ CLAMAV_HOST: "" })).toBeNull();
  });

  it("CLAMAV_HOST tanımlıysa varsayılan port (3310) ve zaman aşımıyla yapılandırma döner", () => {
    expect(isVirusScanEnabled({ CLAMAV_HOST: "clamav" })).toBe(true);
    expect(getClamAvConfig({ CLAMAV_HOST: " clamav " })).toEqual({
      host: "clamav",
      port: DEFAULT_CLAMAV_PORT,
      timeoutMs: DEFAULT_CLAMAV_TIMEOUT_MS,
    });
    expect(
      getClamAvConfig({ CLAMAV_HOST: "127.0.0.1", CLAMAV_PORT: "13310", CLAMAV_TIMEOUT_MS: "5000" })
    ).toEqual({
      host: "127.0.0.1",
      port: 13310,
      timeoutMs: 5000,
    });
  });

  it("geçersiz CLAMAV_PORT değerinde fail-closed (503) fırlatır", () => {
    for (const badPort of ["abc", "0", "-1", "65536", "3310.5"]) {
      expect(() => getClamAvConfig({ CLAMAV_HOST: "clamav", CLAMAV_PORT: badPort })).toThrow(
        VirusScannerUnavailableError
      );
    }
  });

  it("parseClamdResponse temiz, virüslü ve hatalı yanıtları doğru ayırır", () => {
    expect(parseClamdResponse("stream: OK\0")).toEqual({ status: "clean" });
    expect(parseClamdResponse("stream: OK\n")).toEqual({ status: "clean" });
    expect(parseClamdResponse("stream: Eicar-Signature FOUND\0")).toEqual({
      status: "infected",
      virus: "Eicar-Signature",
    });
    expect(parseClamdResponse("stream: Win.Test.EICAR_HDB-1 FOUND\n")).toEqual({
      status: "infected",
      virus: "Win.Test.EICAR_HDB-1",
    });
    expect(parseClamdResponse("INSTREAM size limit exceeded. ERROR\0")).toMatchObject({ status: "error" });
    expect(parseClamdResponse("")).toMatchObject({ status: "error" });
    expect(parseClamdResponse("garip yanit")).toMatchObject({ status: "error" });
  });

  it("hata sınıfları ve denetim ayrıntısı beklenen durum kodlarını taşır", () => {
    const detected = new VirusDetectedError("Eicar-Signature", "test.exe");
    expect(detected.status).toBe(422);
    expect(detected.virus).toBe("Eicar-Signature");
    expect(detected.message).toContain("test.exe");

    const unavailable = new VirusScannerUnavailableError();
    expect(unavailable.status).toBe(503);

    expect(
      formatVirusAuditDetail("Eicar-Signature", { fileName: "rapor.pdf", source: "parçalı yükleme" })
    ).toBe("rapor.pdf — Eicar-Signature (parçalı yükleme)");
    expect(formatVirusAuditDetail("Eicar-Signature")).toBe("Eicar-Signature");
  });

  it("publicUploadErrorResponse virüs (422) ve tarayıcı kesintisinde (503) iç ayrıntı sızdırmaz", async () => {
    const r422 = publicUploadErrorResponse(new VirusDetectedError("Win.Test.EICAR_HDB-1", "gizli.pdf"));
    expect(r422.status).toBe(422);
    const b422 = await r422.json();
    expect(b422.error).not.toContain("EICAR");
    expect(b422.error).not.toContain("gizli.pdf");

    const r503 = publicUploadErrorResponse(new VirusScannerUnavailableError());
    expect(r503.status).toBe(503);
  });
});

describe("clamd INSTREAM TCP istemcisi", () => {
  it("temiz ve çok parçalı (>64 KB) veriyi doğru çerçeveleyip OK alır", async () => {
    let receivedPayload: Buffer = Buffer.alloc(0);
    let receivedChunkSizes: number[] = [];

    const mock = await startMockClamd({
      onComplete: (payload, chunkSizes, socket) => {
        receivedPayload = payload;
        receivedChunkSizes = chunkSizes;
        socket.end("stream: OK\0");
      },
    });

    const bigPayload = Buffer.alloc(INSTREAM_CHUNK_SIZE * 2 + 1234, 0x41);
    const res = await scanBuffer(bigPayload, { host: mock.host, port: mock.port, timeoutMs: 5000 });

    expect(res).toEqual({ status: "clean" });
    expect(receivedPayload.equals(bigPayload)).toBe(true);
    expect(receivedChunkSizes).toEqual([INSTREAM_CHUNK_SIZE, INSTREAM_CHUNK_SIZE, 1234]);
  });

  it("boş (0 bayt) arabelleği geçerli INSTREAM sonlandırıcısıyla tarar", async () => {
    let seenLen = -1;
    const mock = await startMockClamd({
      onComplete: (payload, _sizes, socket) => {
        seenLen = payload.byteLength;
        socket.end("stream: OK\0");
      },
    });

    const res = await scanBuffer(Buffer.alloc(0), { host: mock.host, port: mock.port, timeoutMs: 5000 });
    expect(res).toEqual({ status: "clean" });
    expect(seenLen).toBe(0);
  });

  it("diskteki dosyayı akışlı (scanFilePath) olarak tarar", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cdrive-clam-unit-"));
    const tmpFile = path.join(tmpDir, "sample.bin");
    const content = Buffer.from("merhaba dunya " + EICAR, "utf8");
    await fs.writeFile(tmpFile, content);

    const mock = await startMockClamd({
      onComplete: (payload, _sizes, socket) => {
        if (payload.includes(EICAR)) socket.end("stream: Win.Test.EICAR_HDB-1 FOUND\0");
        else socket.end("stream: OK\0");
      },
    });

    try {
      const res = await scanFilePath(tmpFile, { host: mock.host, port: mock.port, timeoutMs: 5000 });
      expect(res).toEqual({ status: "infected", virus: "Win.Test.EICAR_HDB-1" });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("clamd akış ortasında FOUND gönderip bağlantıyı kapatsa bile virüsü doğru bildirir", async () => {
    const mock = await startMockClamd({
      onChunk: (_chunk, socket) => {
        socket.end("stream: Early.Detect FOUND\0");
        return true;
      },
    });

    const large = Buffer.alloc(INSTREAM_CHUNK_SIZE * 5, 0x42);
    const res = await scanBuffer(large, { host: mock.host, port: mock.port, timeoutMs: 5000 });
    expect(res).toEqual({ status: "infected", virus: "Early.Detect" });
  });

  it("tarayıcıya erişilemiyorsa (ECONNREFUSED) fail-closed olarak 503 fırlatır", async () => {
    // Boşta bir port bulup hemen kapatarak kesinlikle kapalı bir port elde et.
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const closedPort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    await expect(
      scanBuffer(Buffer.from("temiz"), { host: "127.0.0.1", port: closedPort, timeoutMs: 2000 })
    ).rejects.toBeInstanceOf(VirusScannerUnavailableError);
  });

  it("clamd yanıt vermeden zaman aşımına uğrarsa fail-closed (503) fırlatır", async () => {
    const mock = await startMockClamd({
      onConnect: () => {
        // Hiçbir şey yazma ve kapatma -> istemci zaman aşımına düşmeli.
      },
    });

    await expect(
      scanBuffer(Buffer.from("temiz"), { host: mock.host, port: mock.port, timeoutMs: 150 })
    ).rejects.toBeInstanceOf(VirusScannerUnavailableError);
  });

  it("clamd ERROR veya boş yanıt döndürürse fail-closed (503) fırlatır", async () => {
    const errServer = await startMockClamd({
      onComplete: (_payload, _sizes, socket) => {
        socket.end("INSTREAM size limit exceeded. ERROR\0");
      },
    });
    await expect(
      scanBuffer(Buffer.from("temiz"), { host: errServer.host, port: errServer.port, timeoutMs: 5000 })
    ).rejects.toBeInstanceOf(VirusScannerUnavailableError);

    const emptyServer = await startMockClamd({
      onComplete: (_payload, _sizes, socket) => {
        socket.end();
      },
    });
    await expect(
      scanBuffer(Buffer.from("temiz"), { host: emptyServer.host, port: emptyServer.port, timeoutMs: 5000 })
    ).rejects.toBeInstanceOf(VirusScannerUnavailableError);
  });
});
