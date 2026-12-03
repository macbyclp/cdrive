#!/usr/bin/env node
// Cdrive masaüstü eşitleme — bilgisayarındaki bir dosyayı Cdrive'daki bir dosyaya bağlar; dosyayı her kaydedişinde
// Cdrive'a YENİ SÜRÜM olarak gönderir (tek yönlü: PC → Cdrive; sürümler Cdrive'dan geri yüklenebilir).
// Sıfır bağımlılık (yalnızca Node 18+); lib.mjs ile AYNI klasörde durmalıdır.
//
// Yapılandırma (ortam değişkenleri, cdrive-mcp ile aynı):
//   CDRIVE_URL     Cdrive adresi, ör. https://cdrive.calapverdi.tr
//   CDRIVE_TOKEN   Hesap ayarları → "Yapay zekâ bağlantısı"nda oluşturulan erişim anahtarı (cdrv_…)
//   CDRIVE_SYNC_STATE  (isteğe bağlı) durum dosyası yolu; varsayılan ~/.cdrive-sync.json

import fs from "node:fs";
import path from "node:path";
import {
  backoffDelay,
  conflictName,
  defaultStatePath,
  findLink,
  isRetriable,
  loadState,
  mimeFor,
  parseArgs,
  pathKey,
  saveState,
  sha256Buffer,
  sha256File,
} from "./lib.mjs";

const BASE = (process.env.CDRIVE_URL || "").trim().replace(/\/+$/, "");
const TOKEN = (process.env.CDRIVE_TOKEN || "").trim();
const STATE_FILE = defaultStatePath();

// Tek istekli sürüm/yükleme sınırı (sunucu varsayılanı 100 MB; AGENT_MAX_UPLOAD_MB ile değişir). Üstü: ilk bağlama parçalı yüklenir,
// ama SÜRÜM yüklemesi parçalı değildir (sunucuda yok) — bu boyuttan büyük dosyanın değişiklikleri eşitlenmez.
const SINGLE_LIMIT = 90 * 1024 * 1024;
const DEBOUNCE_MS = 2000;
const STABLE_MS = 1000;
const RESCAN_MS = 60_000;
const CHUNK_RETRIES = 3;

const HELP = `Cdrive masaüstü eşitleme

Kullanım:
  node cdrive-sync.mjs link <yerelYol> [--folder <klasörId>] [--name <ad>]
        Dosyayı Cdrive'a yükler ve bağlar (klasör verilmezse ana klasör).
  node cdrive-sync.mjs link <yerelYol> --file <dosyaId>
        Yerel dosyayı Cdrive'daki mevcut bir dosyaya bağlar; içerik YENİ SÜRÜM olarak gönderilir
        (yerel dosya kazanır). Çakışma durumundaki bağlantıyı da böyle çözersin.
  node cdrive-sync.mjs unlink <yerelYol>     Bağlantıyı kaldırır (Cdrive'daki dosya silinmez).
  node cdrive-sync.mjs list                   Bağlı dosyaları ve durumlarını gösterir.
  node cdrive-sync.mjs sync                   Tek seferlik eşitleme (değişenleri gönderir).
  node cdrive-sync.mjs watch                  Sürekli izler; değişiklikleri otomatik gönderir.

Ortam değişkenleri:
  CDRIVE_URL    Cdrive adresi (ör. https://cdrive.ornek.com)
  CDRIVE_TOKEN  Erişim anahtarı (cdrv_…) — Hesap ayarları → Yapay zekâ bağlantısı
  CDRIVE_SYNC_STATE  (isteğe bağlı) durum dosyası; varsayılan ~/.cdrive-sync.json

Notlar:
  - Yalnızca PC → Cdrive yönünde çalışır; Cdrive'daki dosyaları silmez.
  - Dosya Cdrive'da başka biri tarafından değiştirildiyse üzerine YAZILMAZ: yerel içerik
    "<ad> (çakışma YYYY-MM-DD SSdd).<uzantı>" adıyla yeni dosya olarak yüklenir, bağlantı "çakışma" olur
    ve çözülene kadar eşitlenmez (çözmek için: link <yol> --file <dosyaId>).
  - Sürüm yüklemesi tek istekle yapılır: 90 MB'tan büyük dosyaların değişiklikleri eşitlenmez.
`;

function ts() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
const log = (msg) => console.log(`[${ts()}] ${msg}`);
const warn = (msg) => console.warn(`[${ts()}] UYARI: ${msg}`);
const err = (msg) => console.error(`[${ts()}] HATA: ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- API ----------

async function api(method, pathAndQuery, body, opts = {}) {
  let res;
  try {
    res = await fetch(`${BASE}${pathAndQuery}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, "X-Cdrive-Agent": "cdrive-sync", ...opts.headers },
      body,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
    });
  } catch (e) {
    return { ok: false, network: true, text: `Cdrive'a ulaşılamadı (${e.message})` };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return { ok: false, status: res.status, data, text: data.error || `Cdrive hata döndürdü (${res.status})` };
  return { ok: true, status: res.status, data };
}

/** Ağ hatası / 429 / 5xx'te 1,2,4… sn (en çok 60 sn) bekleyip yeniden dener. fn her denemede çağrılır (gövde yeniden kurulur). */
async function withRetry(fn, what, maxAttempts) {
  let r;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    r = await fn();
    if (!isRetriable(r)) return r;
    if (attempt === maxAttempts - 1) break;
    const wait = backoffDelay(attempt);
    warn(`${what}: ${r.text}; ${Math.round(wait / 1000)} sn sonra yeniden denenecek (${attempt + 1}/${maxAttempts})`);
    await sleep(wait);
  }
  return r;
}

function fileForm(buf, name, extra = {}) {
  const form = new FormData();
  form.append("file", new Blob([buf], { type: mimeFor(name) }), name);
  for (const [k, v] of Object.entries(extra)) if (v) form.append(k, v);
  return form;
}

async function uploadNew(buf, name, folderId, maxAttempts) {
  return withRetry(() => api("POST", "/api/agent/upload", fileForm(buf, name, { name, folderId })), `"${name}" yükleme`, maxAttempts);
}

async function uploadVersion(fileId, buf, name, expectedVersionId, maxAttempts) {
  return withRetry(
    () => api("POST", `/api/agent/files/${encodeURIComponent(fileId)}/version`, fileForm(buf, name, { expectedVersionId })),
    `"${name}" sürüm yükleme`,
    maxAttempts
  );
}

async function getMeta(fileId, maxAttempts = 3) {
  return withRetry(() => api("GET", `/api/agent/files/${encodeURIComponent(fileId)}`), "dosya bilgisi", maxAttempts);
}

// Büyük dosya (ilk bağlama): oturum aç → parçaları sırayla PUT et (belleğe topluca alınmaz) → tamamla.
async function uploadChunked(p, size, name, folderId) {
  const init = await api("POST", "/api/agent/uploads", JSON.stringify({ name, size, mimeType: mimeFor(name), folderId: folderId || null }), {
    headers: { "Content-Type": "application/json" },
  });
  if (!init.ok) return init;
  const { id, chunkSize, chunkCount } = init.data;
  const abort = () => api("DELETE", `/api/agent/uploads/${id}`).catch(() => {});
  let fh;
  try {
    fh = await fs.promises.open(p, "r");
    const buf = Buffer.allocUnsafe(chunkSize);
    for (let i = 0; i < chunkCount; i++) {
      const want = Math.min(chunkSize, size - i * chunkSize);
      const { bytesRead } = await fh.read(buf, 0, want, i * chunkSize);
      if (bytesRead !== want) {
        await abort();
        return { ok: false, text: "Dosya yüklenirken değişti; yükleme iptal edildi" };
      }
      let last;
      for (let attempt = 0; attempt < CHUNK_RETRIES; attempt++) {
        last = await api("PUT", `/api/agent/uploads/${id}/chunks/${i}`, buf.subarray(0, want), {
          headers: { "Content-Type": "application/octet-stream" },
          timeoutMs: 300_000,
        });
        if (!isRetriable(last)) break;
        await sleep(backoffDelay(attempt));
      }
      if (!last.ok) {
        await abort();
        return { ok: false, text: `Parça ${i + 1}/${chunkCount} yüklenemedi: ${last.text}` };
      }
    }
    const done = await api("POST", `/api/agent/uploads/${id}/complete`, undefined, { timeoutMs: 600_000 });
    if (!done.ok) await abort();
    return done;
  } catch (e) {
    await abort();
    return { ok: false, text: `Parçalı yükleme başarısız: ${e.message}` };
  } finally {
    await fh?.close().catch(() => {});
  }
}

// ---------- Durum ----------

/** Okuyup-değiştirip-yazar: eşzamanlı çalışan bir `link`/`unlink` komutunun değişikliğini ezmez. */
function updateLink(p, patch) {
  const state = loadState(STATE_FILE);
  const l = findLink(state, p);
  if (!l) return null;
  Object.assign(l, patch);
  saveState(STATE_FILE, state);
  return l;
}

function requireConfig() {
  if (!BASE || !TOKEN) {
    err("CDRIVE_URL ve CDRIVE_TOKEN ortam değişkenleri gerekli (bkz. --help).");
    process.exit(2);
  }
}

// ---------- Eşitleme çekirdeği ----------

// Bellek içi: son eşitlenen/bakılan (boyut+değişme zamanı) imzası → yedek tarama gereksiz yere yeniden özetlemesin;
// aynı hata için log tekrarını önleyen "bildirildi" işaretleri.
const sigCache = new Map();
const reported = new Map();
const inFlight = new Set();
const pending = new Set();

function reportOnce(key, kind, msg, level = warn) {
  if (reported.get(key) === kind) return;
  reported.set(key, kind);
  level(msg);
}

/** Boyut + değişme zamanı STABLE_MS boyunca değişmeyene kadar bekler (editör hâlâ yazıyor olabilir). false: kararlı olmadı. */
async function waitStable(p) {
  let prev = null;
  let since = Date.now();
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const st = await fs.promises.stat(p);
    const cur = `${st.size}:${st.mtimeMs}`;
    if (cur !== prev) {
      prev = cur;
      since = Date.now();
    } else if (Date.now() - since >= STABLE_MS) return st;
    await sleep(250);
  }
  return null;
}

/**
 * Tek bağlantıyı eşitler. Dönüş: "ok" | "unchanged" | "skipped" | "conflict" | "error".
 * Cdrive'daki hiçbir şey silinmez; çakışmada üzerine yazılmaz.
 */
async function syncLink(link, { maxAttempts = 6 } = {}) {
  const p = link.path;
  const key = pathKey(p);
  if (link.status === "conflict") {
    reportOnce(key, "conflict", `"${p}" çakışma durumunda; çözmek için: link "${p}" --file ${link.fileId}`);
    return "conflict";
  }
  let st;
  try {
    // Hızlı yol: imza son eşitlenenle aynıysa (yedek tarama) kararlılık beklemeye ve özete gerek yok.
    const quick = await fs.promises.stat(p);
    if (sigCache.get(key) === `${quick.size}:${quick.mtimeMs}`) return "unchanged";
    st = await waitStable(p);
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") {
      reportOnce(key, "missing", `Yerel dosya bulunamadı: ${p} (bağlantı korunuyor; Cdrive'daki dosyaya dokunulmadı)`);
      return "skipped";
    }
    err(`"${p}" okunamadı: ${e.message}`);
    return "error";
  }
  if (!st) {
    log(`"${p}" hâlâ değişiyor; bir sonraki taramada denenecek`);
    return "skipped";
  }
  const sig = `${st.size}:${st.mtimeMs}`;
  if (reported.get(key) === "missing") reported.delete(key);
  if (sigCache.get(key) === sig) return "unchanged";

  let hash;
  try {
    hash = await sha256File(p);
  } catch (e) {
    err(`"${p}" özeti hesaplanamadı: ${e.message}`);
    return "error";
  }
  if (hash === link.lastHash) {
    sigCache.set(key, sig);
    return "unchanged";
  }
  if (st.size === 0) {
    reportOnce(key, "empty:" + hash, `"${p}" boş; gönderilmedi`);
    return "skipped";
  }
  if (st.size > SINGLE_LIMIT) {
    reportOnce(key, "big:" + hash, `"${p}" 90 MB'tan büyük; sürüm yüklemesi tek istekle sınırlı olduğundan eşitlenemiyor`, err);
    return "error";
  }

  const name = path.basename(p);
  const buf = await fs.promises.readFile(p);
  const uploadedHash = sha256Buffer(buf); // okuma ile özet arasında değişmiş olabilir: gönderilen baytların özeti kaydedilir
  const r = await uploadVersion(link.fileId, buf, name, link.lastVersionId, maxAttempts);

  if (r.ok) {
    updateLink(p, { lastHash: uploadedHash, lastVersionId: r.data.versionId, lastSyncedAt: new Date().toISOString(), status: "ok" });
    sigCache.set(key, sig);
    reported.delete(key);
    log(`Eşitlendi: "${p}" → Cdrive yeni sürüm (${buf.length} bayt)`);
    return "ok";
  }
  if (r.status === 409) return handleConflict(link, buf, name, key, r.data?.currentVersionId, maxAttempts);
  if (r.status === 404) reportOnce(key, "404", `"${p}": Cdrive'daki dosya bulunamadı (silinmiş/çöpte olabilir). Bağlantı korunuyor; yeniden bağlamak için link --file kullan.`, err);
  else if (r.status === 403) reportOnce(key, "403", `"${p}": bu dosyayı değiştirme izniniz yok (${r.text})`, err);
  else reportOnce(key, "err:" + r.status + hash, `"${p}" gönderilemedi: ${r.text}`, err);
  return "error";
}

async function handleConflict(link, buf, name, key, currentVersionId, maxAttempts) {
  const p = link.path;
  const meta = await getMeta(link.fileId, maxAttempts);
  if (!meta.ok) {
    err(`"${p}": çakışma algılandı ama dosya bilgisi alınamadı (${meta.text}); çakışma kopyası yüklenemedi, sonra yeniden denenecek`);
    return "error";
  }
  const copyName = conflictName(meta.data.name);
  const up = await uploadNew(buf, copyName, meta.data.folderId, maxAttempts);
  if (!up.ok) {
    err(`"${p}": çakışma kopyası yüklenemedi (${up.text}); sonra yeniden denenecek`);
    return "error";
  }
  updateLink(p, { status: "conflict", conflictFileId: up.data.id, conflictAt: new Date().toISOString(), remoteVersionId: currentVersionId ?? meta.data.currentVersionId });
  reported.set(key, "conflict");
  warn(
    `ÇAKIŞMA: "${meta.data.name}" Cdrive'da sen son eşitledikten sonra değiştirilmiş. Üzerine yazılmadı; yerel içerik "${copyName}" adıyla yüklendi. ` +
      `Bu bağlantı çözülene kadar eşitlenmeyecek. Çözmek için (yerel dosya kazansın): link "${p}" --file ${link.fileId}`
  );
  return "conflict";
}

/** Aynı bağlantı için eşzamanlı çalışmayı önler; çalışırken yeni değişiklik gelirse bitince bir kez daha çalıştırır. */
async function runLink(p, opts) {
  const key = pathKey(p);
  if (inFlight.has(key)) {
    pending.add(key);
    return;
  }
  inFlight.add(key);
  try {
    // Her çalıştırmada taze durum: komut satırından yapılan link/unlink değişiklikleri görülür.
    const link = findLink(loadState(STATE_FILE), p);
    if (!link) return;
    await syncLink(link, opts);
  } catch (e) {
    err(`"${p}" eşitlenirken beklenmeyen hata: ${e.message}`);
  } finally {
    inFlight.delete(key);
    if (pending.delete(key)) setTimeout(() => runLink(p, opts), 0);
  }
}

// ---------- Komutlar ----------

async function cmdLink(positional, flags) {
  requireConfig();
  if (!positional[0]) throw new Error("Yerel dosya yolu gerekli: link <yerelYol>");
  const p = path.resolve(positional[0]);
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    throw new Error(`Dosya bulunamadı: ${p}`);
  }
  if (!st.isFile()) throw new Error(`Bu bir dosya değil: ${p}`);
  if (st.size === 0) throw new Error("Dosya boş; boş dosya bağlanamaz");

  const state = loadState(STATE_FILE);
  const existing = findLink(state, p);
  if (existing && !flags.file) {
    throw new Error(`Bu dosya zaten bağlı (Cdrive dosyası ${existing.fileId}). Yeniden bağlamak için --file kullan veya önce unlink.`);
  }
  const hash = await sha256File(p);
  const name = flags.name?.trim() || path.basename(p);
  let link;

  if (flags.file) {
    const meta = await getMeta(flags.file);
    if (!meta.ok) throw new Error(`Cdrive dosyası alınamadı: ${meta.text}`);
    const sameOk = existing && existing.fileId === flags.file && existing.status !== "conflict" && existing.lastHash === hash;
    let versionId = meta.data.currentVersionId;
    if (!sameOk) {
      if (st.size > SINGLE_LIMIT) throw new Error("Dosya 90 MB'tan büyük; sürüm yüklemesi tek istekle sınırlı olduğundan mevcut dosyaya bağlanamaz");
      const buf = await fs.promises.readFile(p);
      const r = await uploadVersion(flags.file, buf, path.basename(p), meta.data.currentVersionId, 5);
      if (!r.ok) throw new Error(`Yeni sürüm yüklenemedi: ${r.text}`);
      versionId = r.data.versionId;
      log(`"${p}" → "${meta.data.name}" için yeni sürüm yüklendi`);
    }
    link = { path: p, fileId: flags.file, lastHash: hash, lastVersionId: versionId, lastSyncedAt: new Date().toISOString(), status: "ok" };
  } else {
    let r;
    if (st.size > SINGLE_LIMIT) {
      warn("Dosya 90 MB'tan büyük: ilk yükleme parçalı yapılır, ancak sonraki değişiklikler (tek istekli sürüm yolu) eşitlenemez.");
      r = await uploadChunked(p, st.size, name, flags.folder);
    } else {
      r = await uploadNew(await fs.promises.readFile(p), name, flags.folder, 5);
    }
    if (!r.ok) throw new Error(`Yüklenemedi: ${r.text}`);
    let versionId = r.data.versionId ?? null;
    if (!versionId) {
      const meta = await getMeta(r.data.id); // eski sunucu: sürüm kimliği yanıtta yok
      if (!meta.ok || !meta.data.currentVersionId) throw new Error("Yüklendi ama güncel sürüm kimliği alınamadı; sunucuyu güncelleyin");
      versionId = meta.data.currentVersionId;
    }
    link = { path: p, fileId: r.data.id, lastHash: hash, lastVersionId: versionId, lastSyncedAt: new Date().toISOString(), status: "ok" };
    log(`${r.data.versioned ? "Aynı adlı dosyanın yeni sürümü olarak yüklendi" : "Yüklendi"}: "${r.data.name}" (${r.data.size} bayt)`);
  }

  const fresh = loadState(STATE_FILE);
  fresh.links = fresh.links.filter((l) => pathKey(l.path) !== pathKey(p));
  fresh.links.push(link);
  saveState(STATE_FILE, fresh);
  log(`Bağlandı: "${p}" ↔ Cdrive dosyası ${link.fileId}. Otomatik eşitleme için: node cdrive-sync.mjs watch`);
}

function cmdUnlink(positional) {
  if (!positional[0]) throw new Error("Yerel dosya yolu gerekli: unlink <yerelYol>");
  const p = path.resolve(positional[0]);
  const state = loadState(STATE_FILE);
  if (!findLink(state, p)) throw new Error(`Bu dosya bağlı değil: ${p}`);
  state.links = state.links.filter((l) => pathKey(l.path) !== pathKey(p));
  saveState(STATE_FILE, state);
  log(`Bağlantı kaldırıldı: "${p}" (Cdrive'daki dosya silinmedi)`);
}

function cmdList() {
  const { links } = loadState(STATE_FILE);
  if (links.length === 0) {
    console.log("Bağlı dosya yok. Eklemek için: node cdrive-sync.mjs link <yerelYol>");
    return;
  }
  for (const l of links) {
    let state = "";
    try {
      const st = fs.statSync(l.path);
      state = st.isFile() ? "" : " [dosya değil]";
    } catch {
      state = " [yerel dosya yok]";
    }
    const status = l.status === "conflict" ? `ÇAKIŞMA (kopya: ${l.conflictFileId ?? "?"})` : "tamam";
    console.log(`${l.path}${state}\n  Cdrive dosyası: ${l.fileId} · durum: ${status} · son eşitleme: ${l.lastSyncedAt ?? "—"}`);
  }
}

async function cmdSync() {
  requireConfig();
  const { links } = loadState(STATE_FILE);
  if (links.length === 0) {
    log("Bağlı dosya yok.");
    return 0;
  }
  let failed = 0;
  for (const l of links) {
    const fresh = findLink(loadState(STATE_FILE), l.path) ?? l;
    const r = await syncLink(fresh, { maxAttempts: 5 });
    if (r === "error" || r === "conflict") failed++;
    else if (r === "unchanged") log(`Değişiklik yok: "${l.path}"`);
  }
  return failed ? 1 : 0;
}

async function cmdWatch() {
  requireConfig();
  log(`İzleme başladı (durum dosyası: ${STATE_FILE}). Durdurmak için Ctrl+C.`);
  const watchers = new Map(); // dizin anahtarı → { w, dir }
  const timers = new Map();

  const schedule = (p, delay = DEBOUNCE_MS) => {
    const key = pathKey(p);
    clearTimeout(timers.get(key));
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        void runLink(p, { maxAttempts: 8 });
      }, delay)
    );
  };

  const refreshWatchers = () => {
    let links;
    try {
      links = loadState(STATE_FILE).links;
    } catch (e) {
      err(e.message);
      return [];
    }
    const dirs = new Map();
    for (const l of links) {
      const dir = path.dirname(l.path);
      dirs.set(pathKey(dir), dir);
    }
    for (const [k, v] of watchers) {
      if (!dirs.has(k)) {
        v.w.close();
        watchers.delete(k);
      }
    }
    for (const [k, dir] of dirs) {
      if (watchers.has(k)) continue;
      try {
        // Editörler çoğu zaman geçici dosya yazıp yeniden adlandırır (dosya kimliği değişir): bu yüzden dosyanın kendisi değil
        // ÜST DİZİN izlenir ve olaylar dosya adına göre süzülür.
        const w = fs.watch(dir, { persistent: true }, (_evt, filename) => {
          let cur;
          try {
            cur = loadState(STATE_FILE).links;
          } catch (e) {
            err(e.message);
            return;
          }
          for (const l of cur) {
            if (pathKey(path.dirname(l.path)) !== k) continue;
            if (filename && pathKey(path.join(dir, filename.toString())) !== pathKey(l.path)) continue;
            schedule(l.path); // filename null ise (bazı platformlar) dizindeki tüm bağlantılar kontrol edilir
          }
        });
        w.on("error", (e) => {
          warn(`"${dir}" izlenemiyor (${e.message}); yeniden denenecek`);
          try {
            w.close();
          } catch {}
          watchers.delete(k);
        });
        watchers.set(k, { w, dir });
        log(`İzleniyor: ${dir}`);
      } catch (e) {
        reportOnce("watch:" + k, "fail", `"${dir}" izlenemedi: ${e.message} (yedek tarama sürecek)`);
      }
    }
    return links;
  };

  const rescan = () => {
    for (const l of refreshWatchers()) schedule(l.path, 0);
  };
  rescan();
  const iv = setInterval(rescan, RESCAN_MS);

  process.on("unhandledRejection", (e) => err(`Beklenmeyen hata: ${e?.message ?? e}`));
  process.on("uncaughtException", (e) => err(`Beklenmeyen hata: ${e?.message ?? e}`));
  const stop = () => {
    clearInterval(iv);
    for (const { w } of watchers.values()) w.close();
    log("İzleme durduruldu.");
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await new Promise(() => {});
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(HELP);
    return 0;
  }
  const { positional, flags } = parseArgs(rest);
  if (flags.help) {
    console.log(HELP);
    return 0;
  }
  switch (cmd) {
    case "link":
      await cmdLink(positional, flags);
      return 0;
    case "unlink":
      cmdUnlink(positional);
      return 0;
    case "list":
      cmdList();
      return 0;
    case "sync":
      return cmdSync();
    case "watch":
      return cmdWatch();
    default:
      console.error(`Bilinmeyen komut: ${cmd}\n`);
      console.log(HELP);
      return 2;
  }
}

main().then(
  (code) => process.exit(code ?? 0),
  (e) => {
    err(e.message);
    process.exit(1);
  }
);
