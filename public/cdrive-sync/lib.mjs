// Cdrive masaüstü eşitleme — saf yardımcılar (ağ/izleme yok; testlenebilir). Sıfır bağımlılık, Node 18+.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_MAX_MS = 60_000;

/** Yeniden deneme bekleme süresi: deneme 0 → 1 sn, 1 → 2 sn, 2 → 4 sn … en çok 60 sn. */
export function backoffDelay(attempt) {
  const n = Math.max(0, Math.floor(Number(attempt) || 0));
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.min(n, 20), BACKOFF_MAX_MS);
}

/** Yeniden denenmesi anlamlı mı: ağ hatası, 429 ve 5xx. (401/403/404/409/413 vb. denenmez.) */
export function isRetriable(r) {
  return Boolean(r && !r.ok && (r.network || r.status === 429 || (r.status !== undefined && r.status >= 500)));
}

const pad = (n, w = 2) => String(n).padStart(w, "0");

/** Yerel saatle "YYYY-MM-DD HHmm". */
export function stamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/** Çakışma kopyasının adı: "<gövde> (çakışma YYYY-MM-DD HHmm)<uzantı>". Baştaki nokta (".env") uzantı sayılmaz. */
export function conflictName(name, d = new Date()) {
  const i = name.lastIndexOf(".");
  const stem = i > 0 ? name.slice(0, i) : name;
  const ext = i > 0 ? name.slice(i) : "";
  return `${stem} (çakışma ${stamp(d)})${ext}`;
}

/** Yol karşılaştırma anahtarı: mutlak yol; Windows'ta büyük/küçük harf duyarsız. */
export function pathKey(p, platform = process.platform) {
  const r = path.resolve(p);
  return platform === "win32" ? r.toLowerCase() : r;
}

export function defaultStatePath(env = process.env) {
  return (env.CDRIVE_SYNC_STATE || "").trim() || path.join(os.homedir(), ".cdrive-sync.json");
}

/** Durum dosyasını okur. Yoksa boş durum; bozuksa hata (üzerine yazılmasın diye sessizce sıfırlanmaz). */
export function loadState(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { links: [] };
    throw e;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Durum dosyası okunamadı (bozuk JSON): ${file}. Düzeltin veya silin.`);
  }
  const links = Array.isArray(data?.links) ? data.links.filter((l) => l && typeof l.path === "string" && typeof l.fileId === "string") : [];
  return { links };
}

/** Atomik yazma: geçici dosyaya yaz, sonra yeniden adlandır (yarım yazılmış durum dosyası kalmaz). */
export function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ links: state.links }, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw e;
  }
}

export function findLink(state, p) {
  const k = pathKey(p);
  return state.links.find((l) => pathKey(l.path) === k);
}

/** Dosyanın SHA-256 özeti (akışlı; belleğe topluca alınmaz). */
export function sha256File(p) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    const s = fs.createReadStream(p);
    s.on("error", reject);
    s.on("data", (c) => h.update(c));
    s.on("end", () => resolve(h.digest("hex")));
  });
}

export function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/** Komut satırı: { positional: string[], flags: {folder?, name?, file?, help?} }. Bilinmeyen bayrak hata. */
export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  const valued = new Set(["folder", "name", "file"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") flags.help = true;
    else if (a.startsWith("--")) {
      const key = a.slice(2);
      if (!valued.has(key)) throw new Error(`Bilinmeyen seçenek: ${a}`);
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} için bir değer gerekli`);
      flags[key] = v;
    } else positional.push(a);
  }
  return { positional, flags };
}

export const MIME = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pdf: "application/pdf",
  csv: "text/csv",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  html: "text/html",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  zip: "application/zip",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
};

export function mimeFor(name) {
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  return MIME[ext] || "application/octet-stream";
}
