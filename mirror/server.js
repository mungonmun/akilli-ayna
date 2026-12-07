#!/usr/bin/env node
/**
 * Akıllı Ayna sunucusu — sıfır bağımlılık (sadece Node.js çekirdek modülleri).
 *
 *   /                  → mirror-dashboard.html (ayna ekranı)
 *   /admin             → admin.html (yönetim paneli)
 *   GET  /api/config   → config.json
 *   POST /api/config   → config.json'a yaz + tüm aynalara SSE ile anında yayınla
 *   GET  /api/events   → SSE akışı (config değişince "config" eventi gelir)
 *   GET  /api/system   → gerçek CPU/RAM yüzdesi (os modülü)
 *
 * Çalıştırma: node server.js   (port: PORT env değişkeni veya 3001)
 */
"use strict";

const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const os = require("os");
const net = require("net");
const dnsNode = require("dns");
try { dnsNode.setDefaultResultOrder("ipv4first"); } catch (_) {}
const dns = dnsNode.promises;
const crypto = require("crypto");

const PORT = parseInt(process.env.PORT, 10) || 3001;
const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, "config.json");
const SECRETS_PATH = path.join(ROOT, "secrets.json");

// Sunucu tarafı sırlar (TomTom anahtarı vb.) — tarayıcıya ASLA gönderilmez
let SECRETS = {};
try {
  SECRETS = JSON.parse(fs.readFileSync(SECRETS_PATH, "utf8"));
  try { fs.chmodSync(SECRETS_PATH, 0o600); } catch {}
} catch {
  console.warn("secrets.json yok/okunamadı — TomTom rota devre dışı (OSRM'e düşülür)");
}

function saveSecrets(secrets) {
  const tmp = SECRETS_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(secrets, null, 2), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, SECRETS_PATH);
  fs.chmodSync(SECRETS_PATH, 0o600);
}

// Eski sürümlerde NosyAPI anahtarı genel config'e yazılıyordu. İlk açılışta
// sunucu tarafındaki sır dosyasına taşı ve config'ten çıkar.
try {
  const legacyConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  const legacyKey = legacyConfig.settings && legacyConfig.settings.pharmacy && legacyConfig.settings.pharmacy.apiKey;
  if (legacyKey) {
    const nextSecrets = SECRETS.pharmacy_api_key ? SECRETS : { ...SECRETS, pharmacy_api_key: legacyKey };
    delete legacyConfig.settings.pharmacy.apiKey;
    saveSecrets(nextSecrets);
    SECRETS = nextSecrets;
    fs.writeFileSync(CONFIG_PATH + ".tmp", JSON.stringify(legacyConfig, null, 2));
    fs.renameSync(CONFIG_PATH + ".tmp", CONFIG_PATH);
    SECRETS = JSON.parse(fs.readFileSync(SECRETS_PATH, "utf8"));
  }
} catch (e) {
  console.error("Eski eczane anahtarı taşınamadı:", e.message);
}

let ADMIN_TOKEN = process.env.ADMIN_TOKEN || SECRETS.admin_token;
if (!ADMIN_TOKEN) {
  ADMIN_TOKEN = crypto.randomBytes(32).toString("hex");
  SECRETS.admin_token = ADMIN_TOKEN;
  try { saveSecrets(SECRETS); }
  catch (e) { console.error("Admin anahtarı güvenli kaydedilemedi:", e.message); process.exit(1); }
  console.warn("Yönetici anahtarı oluşturuldu. Anahtarı almak için mirror dizininde: node -p \"require('./secrets.json').admin_token\"");
}

// Kaba kuvvet koruması: IP başına 15 dakikada en fazla 10 hatalı deneme
const authFailures = new Map(); // ip -> { count, resetAt }
const AUTH_MAX_FAILS = 10;
const AUTH_WINDOW_MS = 15 * 60 * 1000;

function isAuthorizedAdmin(req) {
  const ip = clientIp(req);
  const now = Date.now();
  const rec = authFailures.get(ip);
  if (rec && rec.resetAt <= now) authFailures.delete(ip);
  else if (rec && rec.count >= AUTH_MAX_FAILS) return false;

  const currentToken = String(process.env.ADMIN_TOKEN || SECRETS.admin_token || ADMIN_TOKEN || "").trim();
  const rawProvided = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
  if (!rawProvided) return false;
  const a = Buffer.from(rawProvided), b = Buffer.from(currentToken);
  if (currentToken && a.length === b.length && crypto.timingSafeEqual(a, b)) {
    authFailures.delete(ip);
    return true;
  }
  const cur = authFailures.get(ip) || { count: 0, resetAt: now + AUTH_WINDOW_MS };
  cur.count++;
  authFailures.set(ip, cur);
  if (cur.count === AUTH_MAX_FAILS) console.warn(`[Auth] ${ip} çok fazla hatalı deneme — 15 dk kilitlendi`);
  return false;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml",
  ".ico": "image/x-icon", ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

/* ---------- SSE istemcileri ---------- */
const sseClients = new Set();

function broadcastConfig(json) {
  const payload = `event: config\ndata: ${json}\n\n`;
  for (const res of sseClients) res.write(payload);
}

setInterval(() => {
  for (const res of sseClients) res.write(":ping\n\n");
}, 25000);

/* ---------- CPU / RAM ölçümü ---------- */
let lastCpus = os.cpus();

function cpuPercent() {
  const cpus = os.cpus();
  let idle = 0, total = 0;
  for (let i = 0; i < cpus.length; i++) {
    const c = cpus[i].times, l = lastCpus[i].times;
    const dIdle = c.idle - l.idle;
    const dTotal = (c.user - l.user) + (c.nice - l.nice) + (c.sys - l.sys) + (c.irq - l.irq) + dIdle;
    idle += dIdle; total += dTotal;
  }
  lastCpus = cpus;
  return total > 0 ? Math.max(0, Math.min(100, Math.round(100 * (1 - idle / total)))) : 0;
}

// Kullanılabilir bellek (bayt): Linux'ta MemAvailable (cache'i sayar), yoksa os.freemem()
function availableMemBytes() {
  try {
    const info = fs.readFileSync("/proc/meminfo", "utf8");
    return parseInt(info.match(/MemAvailable:\s+(\d+)/)[1], 10) * 1024;
  } catch {
    // macOS (geliştirme): ramPercent ile aynı vm_stat hesabı
    if (process.platform === "darwin") return os.totalmem() * (1 - ramPercent() / 100);
    return os.freemem();
  }
}

function ramPercent() {
  // Linux'ta os.freemem() cache'i saymaz; /proc/meminfo MemAvailable daha doğru
  try {
    const info = fs.readFileSync("/proc/meminfo", "utf8");
    const total = parseInt(info.match(/MemTotal:\s+(\d+)/)[1], 10);
    const avail = parseInt(info.match(/MemAvailable:\s+(\d+)/)[1], 10);
    return Math.round(100 * (1 - avail / total));
  } catch {
    // macOS (geliştirme ortamı): vm_stat ile kullanılabilir belleği hesapla
    if (process.platform === "darwin") {
      try {
        const out = require("child_process").execSync("vm_stat", { encoding: "utf8" });
        const pageSize = parseInt(out.match(/page size of (\d+)/)[1], 10);
        const pages = (label) => {
          const m = out.match(new RegExp(label + ":\\s+(\\d+)"));
          return m ? parseInt(m[1], 10) : 0;
        };
        const availBytes = (pages("Pages free") + pages("Pages inactive") + pages("Pages speculative")) * pageSize;
        return Math.round(100 * (1 - availBytes / os.totalmem()));
      } catch { /* aşağıdaki genel yola düş */ }
    }
    return Math.round(100 * (1 - os.freemem() / os.totalmem()));
  }
}

/* ---------- Yardımcılar ---------- */
function send(res, code, body, type) {
  res.writeHead(code, { "Content-Type": type || "text/plain; charset=utf-8" });
  res.end(body);
}

// İstemci IP (IPv4-mapped IPv6 temizlenir)
function clientIp(req) { return String((req.socket && req.socket.remoteAddress) || "").replace(/^::ffff:/, ""); }
function isLocalReq(req) { const ip = clientIp(req); return ip === "127.0.0.1" || ip === "::1"; }
// Özel LAN (RFC1918, IPv6 ULA/link-local, Tailscale CGNAT) veya localhost — internete açılırsa (port-forward) dışarıyı engeller
function isPrivateReq(req) {
  const ip = clientIp(req);
  return !!ip && (isLocalReq(req) || isPrivateAddress(ip));
}

/* DNS-rebinding koruması: kötü niyetli bir site kendi alan adını ev ağı IP'sine çözümletip
   tarayıcı üzerinden bu sunucuya istek atabilir; o zaman Host başlığı o sitenin adı olur.
   Yalnız IP adresleri ve ev/Tailscale adlarına izin verilir. Ek adlar: secrets.json "allowed_hosts". */
const HOST_SUFFIXES = [".localhost", ".local", ".lan", ".home.arpa", ".internal", ".ts.net"];
function isAllowedHost(req) {
  const raw = String(req.headers.host || "").trim().toLowerCase();
  if (!raw) return true; // Host'suz istek tarayıcıdan gelmez
  let host = raw;
  if (host.startsWith("[")) host = host.slice(1, host.indexOf("]"));
  else host = host.replace(/:\d+$/, "");
  host = host.replace(/\.$/, "");
  if (net.isIP(host)) return true;
  const own = os.hostname().toLowerCase().replace(/\.local$/, "");
  const extra = Array.isArray(SECRETS.allowed_hosts) ? SECRETS.allowed_hosts.map((h) => String(h).toLowerCase()) : [];
  if (host === "localhost" || host === own || host === "akilli-ayna" || extra.includes(host)) return true;
  if (!host.includes(".")) return true; // tek parçalı yerel ad (mDNS/NetBIOS) — genel alan adı olamaz
  return HOST_SUFFIXES.some((sfx) => host.endsWith(sfx));
}

// Yerel tarih (YYYY-MM-DD) — toISOString UTC verir, TR'de 00:00-03:00 arası dünü gösterirdi
function localDateStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function escapeXml(s) {
  return String(s).replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]));
}

function readRequestBody(req, maxBytes, callback) {
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  let finished = false;
  const done = (err, body) => { if (!finished) { finished = true; callback(err, body); } };
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > maxBytes) { tooLarge = true; chunks.length = 0; return; }
    if (!tooLarge) chunks.push(chunk);
  });
  req.on("end", () => {
    if (tooLarge) return done(new Error("BODY_TOO_LARGE"));
    done(null, Buffer.concat(chunks).toString("utf8"));
  });
  req.on("error", (err) => done(err));
}

function isPrivateAddress(address) {
  const ip = String(address || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/^::ffff:/, "");
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||          // CGNAT / Tailscale
      (a === 169 && b === 254) ||                    // link-local (bulut metadata)
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && c === 0) ||           // IETF özel
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||       // benchmark
      a >= 224;                                      // multicast + rezerve
  }
  if (net.isIPv6(ip)) {
    if (ip === "::1" || ip === "::") return true;
    if (/^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || ip.startsWith("ff")) return true; // ULA, link-local, multicast
    if (ip.startsWith("64:ff9b:")) return true;      // NAT64 (iç IPv4'e köprü olabilir)
    if (ip.startsWith("fd7a:115c:a1e0:")) return true; // Tailscale IPv6
    return false;
  }
  return true; // tanınmayan biçim: güvenli tarafta kal
}

async function validatePublicHttpsUrl(value) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error("Geçerli bir URL girin"); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new Error("Adres kimlik bilgisi içermeyen HTTPS URL olmalı");
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) throw new Error("Yerel ağ adreslerine izin verilmiyor");
  if (net.isIP(hostname)) {
    if (isPrivateAddress(hostname)) throw new Error("Yerel ağ adreslerine izin verilmiyor");
  } else {
    const addresses = await dns.lookup(hostname, { all: true });
    if (!addresses.length || addresses.some((entry) => isPrivateAddress(entry.address))) throw new Error("URL yerel veya özel bir adrese çözümleniyor");
  }
  return parsed.toString();
}

/* Kullanıcının verdiği URL'ler (RSS, ICS) için güvenli GET.
   DNS çözümlemesi bağlantı anında yapılır ve her adres yeniden denetlenir; böylece
   "önce doğrula, sonra fetch tekrar çözümlesin" arasındaki DNS-rebinding açığı kapanır.
   Yönlendirmeler elle izlenir, her adım aynı denetimden geçer. */
function safeLookup(hostname, options, cb) {
  dnsNode.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return cb(err);
    const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: options.family || 4 }];
    if (!list.length || list.some((a) => isPrivateAddress(a.address))) {
      return cb(Object.assign(new Error("URL yerel veya özel bir adrese çözümleniyor"), { code: "EPRIVATE" }));
    }
    if (options.all) return cb(null, list);
    cb(null, list[0].address, list[0].family);
  });
}

async function safeFetchText(rawUrl, { maxBytes = 2 * 1024 * 1024, timeoutMs = 12000, maxRedirects = 3, headers = {} } = {}) {
  let target = await validatePublicHttpsUrl(rawUrl);
  for (let hop = 0; ; hop++) {
    const result = await new Promise((resolve, reject) => {
      const req = https.get(target, { headers: { ...UA, ...headers }, lookup: safeLookup, timeout: timeoutMs }, (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          return resolve({ redirect: new URL(res.headers.location, target).toString(), status });
        }
        const declared = Number(res.headers["content-length"]);
        if (Number.isFinite(declared) && declared > maxBytes) { res.destroy(); return reject(new Error("Yanıt çok büyük")); }
        const chunks = []; let size = 0;
        res.on("data", (c) => {
          size += c.length;
          if (size > maxBytes) { res.destroy(); reject(new Error("Yanıt çok büyük")); return; }
          chunks.push(c);
        });
        res.on("end", () => resolve({ status, text: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
        res.on("error", reject);
      });
      req.on("timeout", () => req.destroy(new Error("Zaman aşımı")));
      req.on("error", reject);
    });
    if (!result.redirect) return result;
    if (hop >= maxRedirects) throw new Error("Çok fazla yönlendirme");
    target = await validatePublicHttpsUrl(result.redirect);
  }
}

async function readResponseTextLimited(response, maxBytes) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error("Yanıt çok büyük");
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("Yanıt çok büyük");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

// Dosya imzasından görsel türü (önbellekteki .jpg uzantılı dosyalar aslında png/webp olabilir)
function sniffImageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.slice(0, 4).toString("latin1") === "RIFF" && buf.slice(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (buf.slice(0, 6).toString("latin1").startsWith("GIF8")) return "image/gif";
  if (buf.slice(4, 12).toString("latin1").startsWith("ftypavif")) return "image/avif";
  return null;
}
function sniffFileType(file) {
  try {
    const fd = fs.openSync(file, "r"); const b = Buffer.alloc(16);
    fs.readSync(fd, b, 0, 16, 0); fs.closeSync(fd);
    return sniffImageType(b);
  } catch { return null; }
}

function serveFile(res, filePath, isHead = false, cacheControl = null) {
  fs.readFile(filePath, (err, data) => {
    if (err) return send(res, 404, "Bulunamadı");
    const type = MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream";
    res.writeHead(200, cacheControl ? {
      "Content-Type": type,
      "Content-Length": Buffer.byteLength(data),
      "Cache-Control": cacheControl
    } : {
      "Content-Type": type,
      "Content-Length": Buffer.byteLength(data),
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0",
      "Pragma": "no-cache",
      "Expires": "0"
    });
    if (isHead) return res.end();
    res.end(data);
  });
}

/* ---------- Dış API proxy + basit cache ---------- */
const cache = new Map(); // key -> { exp, data }
const CACHE_MAX_ENTRIES = 250;
function cacheSet(key, value) {
  if (cache.size >= CACHE_MAX_ENTRIES && !cache.has(key)) {
    const now = Date.now();
    for (const [cacheKey, entry] of cache) if (entry.exp <= now) cache.delete(cacheKey);
    while (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value);
  }
  cache.set(key, value);
}

// Harita karoları (ttile) için ayrı önbellek — metin/API önbelleğini ezmemesi için
const tileCache = new Map();
const TILE_CACHE_MAX = 400;
function tileCacheSet(key, value) {
  if (tileCache.size >= TILE_CACHE_MAX && !tileCache.has(key)) {
    const now = Date.now();
    for (const [k, entry] of tileCache) if (entry.exp <= now) tileCache.delete(k);
    while (tileCache.size >= TILE_CACHE_MAX) tileCache.delete(tileCache.keys().next().value);
  }
  tileCache.set(key, value);
}
const UA = { "User-Agent": "AkilliAyna/1.0 (smart-mirror)" };

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    return { response, clear: () => clearTimeout(timer) };
  } catch (e) { clearTimeout(timer); throw e; }
}

async function getJson(url, headers) {
  const request = await fetchWithTimeout(url, { headers: { ...UA, ...(headers || {}) } });
  try {
    if (!request.response.ok) throw new Error("HTTP " + request.response.status);
    return await request.response.json();
  } finally { request.clear(); }
}

function sendJson(res, code, obj) { send(res, code, JSON.stringify(obj), MIME[".json"]); }

/* ---------- ICS (takvim) ayrıştırma — kütüphanesiz ----------
   Destek: TZID (Intl ile gerçek saat dilimi), tüm gün, DTEND/DURATION (süren etkinlik),
   RRULE (DAILY/WEEKLY/MONTHLY/YEARLY; INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY),
   EXDATE, RECURRENCE-ID (tek tekrarın değiştirilmesi), STATUS:CANCELLED. */
const ICS_WINDOW_DAYS = 90;
const ICS_DAY = 86400000;
const ICS_WD = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

function tzOffsetMs(utcTs, tz) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(utcTs)).reduce((o, p) => (o[p.type] = p.value, o), {});
    return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second) - utcTs;
  } catch { return null; }
}
// "Duvar saati" (civil, UTC epoch olarak tutulur) → gerçek zaman damgası
function civilToTs(civil, zone) {
  if (zone === "UTC") return civil;
  const d = new Date(civil);
  if (zone === "local" || !zone) return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()).getTime();
  let off = tzOffsetMs(civil, zone);
  if (off == null) return civilToTs(civil, "local"); // tanınmayan TZID (ör. Windows adı): yerel say
  let ts = civil - off;
  const off2 = tzOffsetMs(ts, zone); // yaz saati geçişinde düzelt
  if (off2 != null && off2 !== off) ts = civil - off2;
  return ts;
}
// "DTSTART;TZID=Europe/Istanbul:20260315T090000" satırı → { civil, zone, allDay }
function parseICSValue(line) {
  if (!line) return null;
  const idx = line.indexOf(":");
  const params = line.slice(0, idx), val = line.slice(idx + 1).trim();
  const tzm = params.match(/TZID=([^;:]+)/i);
  return val.split(",").map((v) => {
    const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?/);
    if (!m) return null;
    const [, Y, Mo, D, h, mi, sec, z] = m;
    const allDay = h === undefined || /VALUE=DATE(?!-)/i.test(params);
    const civil = Date.UTC(+Y, +Mo - 1, +D, allDay ? 0 : +h, allDay ? 0 : +mi, allDay ? 0 : +(sec || 0));
    const zone = allDay ? "local" : z === "Z" ? "UTC" : tzm ? tzm[1].replace(/^"|"$/g, "") : "local";
    return { civil, zone, allDay, ts: civilToTs(civil, zone) };
  }).filter(Boolean);
}

function parseDurationMs(v) {
  const m = String(v || "").match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return null;
  const ms = (+(m[2] || 0) * 7 + +(m[3] || 0)) * ICS_DAY + (+(m[4] || 0) * 3600 + +(m[5] || 0) * 60 + +(m[6] || 0)) * 1000;
  return m[1] === "-" ? -ms : ms;
}

// RRULE açılımı: civil zaman üzerinde yürür, her adayı kendi saat dilimiyle gerçek zamana çevirir
function expandRRule(start, rruleStr, windowStart, windowEnd) {
  const r = {};
  for (const part of rruleStr.split(";")) { const [k, v] = part.split("="); if (k && v) r[k.toUpperCase()] = v; }
  const freq = r.FREQ, interval = Math.max(1, parseInt(r.INTERVAL, 10) || 1);
  const count = r.COUNT ? parseInt(r.COUNT, 10) : Infinity;
  const until = r.UNTIL ? (parseICSValue("X:" + r.UNTIL) || [])[0] : null;
  const untilTs = until ? (until.allDay ? until.ts + ICS_DAY - 1 : until.ts) : Infinity;
  const byday = r.BYDAY ? r.BYDAY.split(",").map((x) => { const m = x.match(/^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/i); return m ? { n: m[1] ? +m[1] : 0, wd: ICS_WD[m[2].toUpperCase()] } : null; }).filter(Boolean) : [];
  const bymd = r.BYMONTHDAY ? r.BYMONTHDAY.split(",").map(Number).filter(Boolean) : [];
  const out = [];
  if (!["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(freq)) return [start.ts];
  const s0 = new Date(start.civil);
  const tod = start.civil - Date.UTC(s0.getUTCFullYear(), s0.getUTCMonth(), s0.getUTCDate());
  let emitted = 0;
  const emit = (civil) => {
    if (civil < start.civil) return true;
    const ts = civilToTs(civil, start.zone);
    if (ts > untilTs || emitted >= count) return false;
    emitted++;
    if (ts >= windowStart && ts <= windowEnd) out.push(ts);
    return ts <= windowEnd;
  };
  const dayCivil = (y, m, d) => Date.UTC(y, m, d) + tod;
  const daysInMonth = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const nthWeekdays = (y, m, rule) => {
    const days = [];
    for (let d = 1; d <= daysInMonth(y, m); d++) if (new Date(Date.UTC(y, m, d)).getUTCDay() === rule.wd) days.push(d);
    if (!rule.n) return days;
    const pick = rule.n > 0 ? days[rule.n - 1] : days[days.length + rule.n];
    return pick ? [pick] : [];
  };
  for (let i = 0, guard = 0; guard < 5000; i++, guard++) {
    let cands = [];
    if (freq === "DAILY") cands = [start.civil + i * interval * ICS_DAY];
    else if (freq === "WEEKLY") {
      const wd0 = s0.getUTCDay();
      const weekStart = Date.UTC(s0.getUTCFullYear(), s0.getUTCMonth(), s0.getUTCDate()) - ((wd0 + 6) % 7) * ICS_DAY + i * interval * 7 * ICS_DAY;
      const wds = byday.length ? byday.map((b) => b.wd) : [wd0];
      cands = wds.map((wd) => weekStart + ((wd + 6) % 7) * ICS_DAY + tod).sort((a, b) => a - b);
    } else if (freq === "MONTHLY") {
      const total = s0.getUTCMonth() + i * interval, y = s0.getUTCFullYear() + Math.floor(total / 12), m = total % 12;
      let days = [];
      if (byday.length) days = byday.flatMap((b) => nthWeekdays(y, m, b));
      else if (bymd.length) days = bymd.map((d) => (d < 0 ? daysInMonth(y, m) + d + 1 : d));
      else days = [s0.getUTCDate()];
      cands = [...new Set(days)].filter((d) => d >= 1 && d <= daysInMonth(y, m)).sort((a, b) => a - b).map((d) => dayCivil(y, m, d));
    } else if (freq === "YEARLY") {
      const y = s0.getUTCFullYear() + i * interval, m = s0.getUTCMonth(), d = s0.getUTCDate();
      cands = d <= daysInMonth(y, m) ? [dayCivil(y, m, d)] : []; // 29 Şubat yalnız artık yıllarda
    }
    let cont = true;
    for (const c of cands) { if (!emit(c)) { cont = false; break; } }
    if (!cont) break;
  }
  return out;
}

function parseICS(text, limit) {
  text = text.replace(/\r?\n[ \t]/g, ""); // satır katlamayı aç (RFC5545)
  const t = new Date(); t.setHours(0, 0, 0, 0);
  const since = t.getTime(); // bugünün başı: tüm-gün etkinlikler öğleden sonra da görünür
  const until = since + ICS_WINDOW_DAYS * ICS_DAY;
  const unesc = (v) => String(v || "").trim().replace(/\\([,;\\])/g, "$1").replace(/\\n/gi, " ");
  const prop = (body, name) => { const m = body.match(new RegExp(`(?:^|\\n)(${name}(?:;[^:\\n]*)?:[^\\n]*)`, "i")); return m ? m[1] : null; };
  const props = (body, name) => [...body.matchAll(new RegExp(`(?:^|\\n)(${name}(?:;[^:\\n]*)?:[^\\n]*)`, "gi"))].map((m) => m[1]);

  const events = [], overrides = new Set();
  for (const b of text.split("BEGIN:VEVENT").slice(1)) {
    const body = b.split("END:VEVENT")[0];
    if (/(?:^|\n)STATUS:CANCELLED/i.test(body)) {
      const rid = prop(body, "RECURRENCE-ID"), uid = (prop(body, "UID") || "").split(":").slice(1).join(":").trim();
      if (rid && uid) { const r = parseICSValue(rid); if (r && r[0]) overrides.add(uid + "@" + r[0].ts); }
      continue;
    }
    const startArr = parseICSValue(prop(body, "DTSTART"));
    if (!startArr || !startArr[0]) continue;
    const start = startArr[0];
    const endArr = parseICSValue(prop(body, "DTEND"));
    const durLine = prop(body, "DURATION");
    let dur = endArr && endArr[0] ? endArr[0].ts - start.ts : durLine ? parseDurationMs(durLine.split(":").slice(1).join(":")) : (start.allDay ? ICS_DAY : 0);
    if (!(dur >= 0)) dur = 0;
    const uid = (prop(body, "UID") || "").split(":").slice(1).join(":").trim();
    const ridLine = prop(body, "RECURRENCE-ID");
    if (ridLine && uid) { const r = parseICSValue(ridLine); if (r && r[0]) overrides.add(uid + "@" + r[0].ts); }
    const sumLine = prop(body, "SUMMARY");
    events.push({
      uid, start, dur, isOverride: !!ridLine,
      title: unesc(sumLine ? sumLine.slice(sumLine.indexOf(":") + 1) : "") || "(başlıksız)",
      rrule: (prop(body, "RRULE") || "").split(":").slice(1).join(":").trim(),
      exdates: new Set(props(body, "EXDATE").flatMap((l) => (parseICSValue(l) || []).map((x) => x.ts)))
    });
  }

  const out = [];
  for (const ev of events) {
    // Süren etkinlikler (dün başlayıp bugün devam eden) de görünsün: başlangıç penceresi süre kadar geri çekilir
    const winStart = since - ev.dur;
    const starts = ev.rrule && !ev.isOverride ? expandRRule(ev.start, ev.rrule, winStart, until) : [ev.start.ts];
    for (const ts of starts) {
      if (ev.exdates.has(ts)) continue;
      if (!ev.isOverride && ev.rrule && overrides.has(ev.uid + "@" + ts)) continue;
      const end = ts + ev.dur;
      if (ts > until) continue;
      if (ev.dur > 0 ? end <= since : ts < since) continue; // bitmiş etkinlik (DTEND hariç tutulur)
      out.push({ title: ev.title, ts, end: ev.dur ? end : undefined, allDay: ev.start.allDay, ongoing: ts < since || undefined });
    }
  }
  return out.sort((a, b) => a.ts - b.ts).slice(0, limit || 8);
}

// /api/finance: kalem bazında son başarılı değerler (anlık kaynak kesintisinde "—" göstermemek için)
const lastGoodFinance = {};

const proxyRefreshing = new Set();
const proxyInflight = new Map();
async function apiProxy(res, key, ttlMs, producer, opts = {}) {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return sendJson(res, 200, hit.data);
  // swr: süresi geçmiş veriyi hemen ver, yenisini arka planda üret (yavaş kaynaklarda istemci zaman aşımına düşmesin)
  if (opts.swr && hit) {
    sendJson(res, 200, hit.data);
    if (!proxyRefreshing.has(key)) {
      proxyRefreshing.add(key);
      producer()
        .then((data) => cacheSet(key, { exp: Date.now() + ttlMs, data }))
        .catch(() => {})
        .finally(() => proxyRefreshing.delete(key));
    }
    return;
  }
  try {
    // Aynı anahtar için zaten üretim sürüyorsa ona katıl (sayfa yenilemelerinde kaynaklara paralel yüklenme olmasın)
    let job = proxyInflight.get(key);
    if (!job) {
      job = producer().then((data) => { cacheSet(key, { exp: Date.now() + ttlMs, data }); return data; })
        .finally(() => proxyInflight.delete(key));
      proxyInflight.set(key, job);
    }
    const data = await job;
    sendJson(res, 200, data);
  } catch (e) {
    // Süresi geçmiş cache varsa onu ver (dış API geçici düşse bile ekran boş kalmasın)
    if (hit) return sendJson(res, 200, hit.data);
    sendJson(res, 502, { error: String((e && e.message) || e) });
  }
}

/* ---------- Değer cache (apiProxy gibi ama HTTP yanıtı değil değer döndürür) ---------- */
async function cachedValue(key, ttlMs, producer) {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.data;
  const data = await producer();
  cacheSet(key, { exp: Date.now() + ttlMs, data });
  return data;
}

/* ---------- İETT SOAP yardımcıları ---------- */
async function soapPost(url, action, innerXml) {
  const body = `<?xml version="1.0" encoding="utf-8"?>` +
    `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">` +
    `<soap:Body>${innerXml}</soap:Body></soap:Envelope>`;
  const request = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "text/xml; charset=utf-8", "SOAPAction": `"${action}"` },
    body,
  });
  try {
    const r = request.response;
    if (!r.ok) throw new Error("SOAP HTTP " + r.status);
    return await r.text();
  } finally { request.clear(); }
}

function unescapeXml(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

// XML içine gömülü _json sonucunu ayıkla
function soapJsonResult(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  if (!m) throw new Error("SOAP sonucu yok: " + tag);
  return JSON.parse(unescapeXml(m[1]));
}

// DurakDetay_GYY XML DataSet → sıralı durak listesi
function parseDurakDetay(xml) {
  const stops = [];
  const re = /<Table\b[^>]*>([\s\S]*?)<\/Table>/g;
  let m;
  while ((m = re.exec(xml))) {
    const t = m[1];
    const g = (tag) => { const mm = t.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)); return mm ? unescapeXml(mm[1]) : null; };
    const lat = parseFloat(g("YKOORDINATI")), lon = parseFloat(g("XKOORDINATI"));
    stops.push({
      yon: g("YON"),
      sira: parseInt(g("SIRANO"), 10),
      code: String(g("DURAKKODU")),
      name: g("DURAKADI"),
      lat: isNaN(lat) ? null : lat,
      lon: isNaN(lon) ? null : lon,
    });
  }
  return stops;
}

function agoMinutes(s) {
  const t = new Date(String(s).replace(" ", "T"));
  const m = Math.round((Date.now() - t) / 60000);
  return isNaN(m) ? null : m;
}

// Tek hat için: kullanıcı durağına en yakın yaklaşan otobüsün kaç durak uzakta olduğu
async function busInfo(line, homeLat, homeLon) {
  const stops = await cachedValue(`durak:${line}`, 24 * 60 * 60 * 1000, async () => {
    const xml = await soapPost(
      "https://api.ibb.gov.tr/iett/ibb/ibb.asmx",
      "http://tempuri.org/DurakDetay_GYY",
      `<DurakDetay_GYY xmlns="http://tempuri.org/"><hat_kodu>${escapeXml(line)}</hat_kodu></DurakDetay_GYY>`
    );
    return parseDurakDetay(xml);
  });
  if (!stops.length) return { line, name: line, userStop: null, nearest: null };

  // ev koordinatına en yakın durak → yön + sıra (uIdx)
  let userStop = null, best = Infinity;
  for (const s of stops) {
    if (s.lat == null) continue;
    const d = Math.hypot(s.lat - homeLat, (s.lon - homeLon) * Math.cos((homeLat * Math.PI) / 180));
    if (d < best) { best = d; userStop = s; }
  }
  if (!userStop) return { line, name: line, userStop: null, nearest: null };

  const dirStops = stops.filter((s) => s.yon === userStop.yon);
  const siraByCode = {};
  for (const s of dirStops) siraByCode[s.code] = s.sira;
  const uIdx = userStop.sira;

  const buses = await cachedValue(`konum:${line}`, 30 * 1000, async () => {
    const xml = await soapPost(
      "https://api.ibb.gov.tr/iett/FiloDurum/SeferGerceklesme.asmx",
      "http://tempuri.org/GetHatOtoKonum_json",
      `<GetHatOtoKonum_json xmlns="http://tempuri.org/"><HatKodu>${escapeXml(line)}</HatKodu></GetHatOtoKonum_json>`
    );
    return soapJsonResult(xml, "GetHatOtoKonum_jsonResult");
  });

  const name = (buses[0] && buses[0].hatad) || line;
  let nearest = null;
  for (const b of buses) {
    const dir = String(b.guzergahkodu || "").split("_")[1]; // D / G
    if (dir !== userStop.yon) continue;
    const bIdx = siraByCode[String(b.yakinDurakKodu)];
    if (bIdx == null) continue;
    const away = uIdx - bIdx;
    if (away < 0) continue; // durağı geçmiş
    if (!nearest || away < nearest.stopsAway) {
      const cur = dirStops.find((s) => s.code === String(b.yakinDurakKodu));
      const estMinutes = Math.max(1, Math.round(away * 2.5));
      nearest = { stopsAway: away, estMinutes, currentStopName: (cur && cur.name) || "?", agoMin: agoMinutes(b.son_konum_zamani) };
    }
  }
  return { line, name, userStop: { name: userStop.name }, nearest };
}

/* ---------- Sunucu sağlığı (disk / uptime / IP) ---------- */
function localIp() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const ni of ifaces[name]) {
      if (ni.family === "IPv4" && !ni.internal) return ni.address;
    }
  }
  return "—";
}

// CPU sıcaklığı (°C) — Linux'ta /sys/class/thermal'dan, sıfır bağımlılık. macOS'ta null.
function cpuTemp() {
  try {
    const dir = "/sys/class/thermal";
    const zones = fs.readdirSync(dir).filter((z) => /^thermal_zone\d+$/.test(z));
    let best = null, fallbackMax = null;
    for (const z of zones) {
      let type = "", milli = NaN;
      try { type = fs.readFileSync(path.join(dir, z, "type"), "utf8").trim(); } catch {}
      try { milli = parseInt(fs.readFileSync(path.join(dir, z, "temp"), "utf8"), 10); } catch {}
      if (isNaN(milli)) continue;
      const c = Math.round(milli / 1000);
      if (c <= 0 || c > 150) continue; // saçma değerleri ele
      if (/pkg|core|cpu/i.test(type) && best == null) best = c; // gerçek CPU zonu tercih
      if (fallbackMax == null || c > fallbackMax) fallbackMax = c;
    }
    return best != null ? best : fallbackMax;
  } catch {
    return null; // macOS / thermal yok
  }
}

// Sırayla denenir. "-latest" takma adları Google model emekliye ayırınca da çalışmaya devam eder
// (gemini-2.0-flash / 2.5-flash artık 404 veriyordu). secrets.json "gemini_model" ile öne eklenebilir.
/* Çeyrek altın: 1,75 gr × 22 ayar (0,916) = ~1,603 gr saf altın. Bu sayı has değerdir;
   kuyumcu satışında işçilik payı eklenir (secrets/config ile ayarlanamaz, arayüzde "Has değer" yazar). */
const QUARTER_GOLD_GRAMS = 1.75 * 0.916;

const GEMINI_MODELS = [SECRETS.gemini_model, "gemini-flash-latest", "gemini-flash-lite-latest", "gemini-3.5-flash"].filter(Boolean);

/* Gemini çağrısı: anahtar URL yerine başlıkta gider (loglara düşmez).
   Hesap seviyesindeki hatalarda (401/402/403/429) diğer modeller denenmez ve
   1 saat boyunca Gemini'ye hiç gidilmez; aksi halde her istek 3 boşa çağrı yapıyordu. */
const GEMINI_COOLDOWN_MS = 60 * 60 * 1000;
let geminiCooldownUntil = 0;
let geminiLastError = null;

async function callGeminiJson(prompt, { temperature = 0.7, timeoutMs = 15000, tag = "Gemini", force = false } = {}) {
  const apiKey = SECRETS.gemini;
  if (!apiKey) return null;
  if (!force && Date.now() < geminiCooldownUntil) return null;
  for (const model of GEMINI_MODELS) {
    let fetchRes = null;
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      fetchRes = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature, maxOutputTokens: 2048, responseMimeType: "application/json" }
        })
      }, timeoutMs);
      const status = fetchRes.response.status;
      if (!fetchRes.response.ok) {
        if ([401, 402, 403, 429].includes(status)) {
          geminiCooldownUntil = Date.now() + GEMINI_COOLDOWN_MS;
          geminiLastError = { status, model, at: new Date().toISOString() };
          console.warn(`[${tag}] Gemini HTTP ${status} (hesap/kota) — 1 saat beklemeye alındı`);
          return null;
        }
        throw new Error(`Gemini HTTP ${status}`);
      }
      const json = await fetchRes.response.json();
      const rawText = json.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) continue;
      let clean = rawText.trim();
      const m = clean.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
      if (m) clean = m[1].trim();
      geminiLastError = null;
      return JSON.parse(clean);
    } catch (err) {
      geminiLastError = { error: err.message, model, at: new Date().toISOString() };
      console.warn(`[${tag}] Gemini ${model} hatası:`, err.message);
    } finally {
      if (fetchRes) fetchRes.clear();
    }
  }
  // Tüm modeller geçici hatayla düştü: 10 dk bekle, her istekte tekrar deneme
  geminiCooldownUntil = Math.max(geminiCooldownUntil, Date.now() + 10 * 60 * 1000);
  return null;
}

/* ---------- Günün Menüsü (Gemini AI Mevsimsel Akşam Yemeği) ---------- */
let cachedMenuData = null;
let cachedMenuDateStr = null;
let menuInflight = null;

function getSeasonName(month) {
  if (month >= 2 && month <= 4) return "İlkbahar";
  if (month >= 5 && month <= 7) return "Yaz";
  if (month >= 8 && month <= 10) return "Sonbahar";
  return "Kış";
}

async function fetchGeminiDailyMenu(forceRefresh = false) {
  const now = new Date();
  const dateStr = localDateStr(now);
  const season = getSeasonName(now.getMonth());

  if (!forceRefresh && cachedMenuData && cachedMenuDateStr === dateStr) {
    return cachedMenuData;
  }

  const apiKey = SECRETS.gemini;
  if (!apiKey) {
    return {
      date: dateStr,
      season: season,
      soup: "Köz Domates Çorbası",
      main: "Fırında Sebzeli Tavuk",
      side: "Tereyağlı Pirinç Pilavı & Mevsim Salata",
      dessert: "Fırın Sütlaç",
      tip: "secrets.json dosyasına 'gemini' API anahtarı ekleyerek yapay zeka önerilerini etkinleştirebilirsiniz.",
      source: "fallback"
    };
  }

  const prompt = `Günün tarihi: ${dateStr}, Mevsim: ${season}.
Sen usta bir Türk aşçısısın. Akşam yemeği için ${season} mevsimine uygun, birbiriyle lezzet ve besin olarak tam uyumlu 4 parçalı dengeli bir Türk mutfağı akşam yemeği menüsü hazırla.
Sadece geçerli bir JSON nesnesi döndür (markdown kod bloğu veya ekstra açıklama olmadan, sadece saf JSON):
{
  "season": "${season}",
  "soup": "Çorba adı",
  "main": "Ana yemek adı",
  "side": "Eşlikçi (Pilav, Makarna, Salata veya Meze)",
  "dessert": "Tatlı veya Meyve",
  "tip": "Bu menünün hazırlanışı veya lezzetiyle ilgili tek cümlelik kısa ve samimi bir şef püf noktası."
}`;

  const parsed = await callGeminiJson(prompt, { temperature: 0.7, timeoutMs: 15000, tag: "Menu", force: forceRefresh });
  if (parsed && parsed.main && parsed.soup) {
    cachedMenuData = {
      date: dateStr,
      season: parsed.season || season,
      soup: parsed.soup,
      main: parsed.main,
      side: parsed.side || "",
      dessert: parsed.dessert || "",
      tip: parsed.tip || "",
      source: "gemini"
    };
    cachedMenuDateStr = dateStr;
    return cachedMenuData;
  }

  // Bugünün Gemini menüsü varsa onu koru; yoksa yedek menü (Gemini beklemedeyken tekrar denenmez)
  if (cachedMenuData && cachedMenuDateStr === dateStr) return cachedMenuData;

  return {
    date: dateStr,
    season: season,
    soup: "Köz Domates Çorbası",
    main: "Karnıyarık",
    side: "Şehriyeli Pirinç Pilavı & Cacık",
    dessert: "Fırında Ayva Tatlısı",
    tip: "Patlıcanları tuzlu suda 15 dakika bekletirseniz acılığı tamamen gider.",
    source: "fallback"
  };
}

/* ---------- Google Fotoğraflar Albüm Ayrıştırıcı ---------- */
const gphotosCache = new Map();

function curlFollowAsync(url) {
  return new Promise((resolve, reject) => {
    const { execFile } = require("child_process");
    // --proto: yalnız https (file:// vb. engellenir); "--" sonrası URL seçenek olarak yorumlanamaz
    execFile("curl", ["-sL", "--max-time", "15", "--proto", "=https", "--proto-redir", "=https", "--", url], { maxBuffer: 25 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout ? stdout.toString() : "");
    });
  });
}

// Yalnız Google Fotoğraflar paylaşım linkleri (rastgele adreslere istek atılmasın)
const GPHOTOS_HOSTS = new Set(["photos.app.goo.gl", "photos.google.com", "goo.gl"]);
function isGooglePhotosUrl(value) {
  try {
    const u = new URL(String(value).trim());
    return u.protocol === "https:" && !u.username && !u.password && GPHOTOS_HOSTS.has(u.hostname.toLowerCase());
  } catch { return false; }
}

async function fetchGooglePhotosAlbum(albumUrl) {
  if (!albumUrl || typeof albumUrl !== "string" || !isGooglePhotosUrl(albumUrl)) return [];
  const cleanUrl = albumUrl.trim();
  const cached = gphotosCache.get(cleanUrl);
  if (cached && Date.now() - cached.ts < 30 * 60 * 1000) {
    return cached.photos;
  }
  try {
    let html = "";
    // curl -sL yönlendirmeleri (özellikle photos.app.goo.gl kısa linklerini) asenkron takip eder (ana sunucuyu dondurmaz)
    try {
      html = await curlFollowAsync(cleanUrl);
    } catch {
      const req = await fetchWithTimeout(cleanUrl, { redirect: "follow" }, 15000);
      try {
        if (req.response.ok) html = await req.response.text();
      } finally { req.clear(); }
    }

    if (!html) return cached ? cached.photos : [];

    // Modern Google Photos /pw/ ve klasik bağlantıları yakala
    const regex = /https:\/\/lh3\.googleusercontent\.com\/(?:pw\/)?[a-zA-Z0-9_\-]+/g;
    const matches = html.match(regex) || [];
    const unique = new Set();
    const list = [];
    for (const u of matches) {
      if (u.includes("default-user") || u.endsWith("/pw")) continue;
      const key = u.split("?")[0];
      const id = key.replace(/https:\/\/lh3\.googleusercontent\.com\/(?:pw\/)?/, "");
      if (id.length >= 35 && !unique.has(id)) {
        unique.add(id);
        const sizedUrl = key + "=w1080-h1080-no";
        list.push("/api/gphoto?u=" + encodeURIComponent(sizedUrl));
      }
    }
    if (list.length > 0) {
      if (gphotosCache.size >= 15 && !gphotosCache.has(cleanUrl)) {
        gphotosCache.delete(gphotosCache.keys().next().value);
      }
      gphotosCache.set(cleanUrl, { ts: Date.now(), photos: list });
    }
    return list;
  } catch (e) {
    console.warn("[GPhotos] Albüm okunamadı:", e.message);
    if (cached) return cached.photos;
    return [];
  }
}

/* ---------- Kişiselleştirilmiş Günlük Astroloji & Enerji (AI) ---------- */
const ZODIAC_SIGNS = {
  koc:     { name: "Koç",     symbol: "♈", dates: "21 Mar - 19 Nis", element: "Ateş", planet: "Mars" },
  boga:    { name: "Boğa",    symbol: "♉", dates: "20 Nis - 20 May", element: "Toprak", planet: "Venüs" },
  ikizler: { name: "İkizler", symbol: "♊", dates: "21 May - 20 Haz", element: "Hava", planet: "Merkür" },
  yengec:  { name: "Yengeç",  symbol: "♋", dates: "21 Haz - 22 Tem", element: "Su", planet: "Ay" },
  aslan:   { name: "Aslan",   symbol: "♌", dates: "23 Tem - 22 Ağu", element: "Ateş", planet: "Güneş" },
  basak:   { name: "Başak",   symbol: "♍", dates: "23 Ağu - 22 Eyl", element: "Toprak", planet: "Merkür" },
  terazi:  { name: "Terazi",  symbol: "♎", dates: "23 Eyl - 22 Eki", element: "Hava", planet: "Venüs" },
  akrep:   { name: "Akrep",   symbol: "♏", dates: "23 Eki - 21 Kas", element: "Su", planet: "Plüton" },
  yay:     { name: "Yay",     symbol: "♐", dates: "22 Kas - 21 Ara", element: "Ateş", planet: "Jüpiter" },
  oglak:   { name: "Oğlak",   symbol: "♑", dates: "22 Ara - 19 Oca", element: "Toprak", planet: "Satürn" },
  kova:    { name: "Kova",    symbol: "♒", dates: "20 Oca - 18 Şub", element: "Hava", planet: "Uranüs" },
  balik:   { name: "Balık",   symbol: "♓", dates: "19 Şub - 20 Mar", element: "Su", planet: "Neptün" }
};

const astrologyCache = new Map();

async function fetchGeminiAstrology(signKey, userName = "", forceRefresh = false) {
  const normSign = (signKey || "koc").toLowerCase().trim();
  const info = ZODIAC_SIGNS[normSign] || ZODIAC_SIGNS.koc;
  const now = new Date();
  const dateStr = localDateStr(now);
  const cacheKey = `${normSign}:${userName}:${dateStr}`;

  // Eski günlere ait astroloji kayıtlarını temizle (hafıza şişmesini önle)
  for (const k of astrologyCache.keys()) {
    if (!k.endsWith(":" + dateStr)) astrologyCache.delete(k);
  }

  if (!forceRefresh && astrologyCache.has(cacheKey)) {
    return astrologyCache.get(cacheKey);
  }
  if (astrologyCache.size >= 24) astrologyCache.delete(astrologyCache.keys().next().value);

  const apiKey = SECRETS.gemini;
  const nameGreeting = userName ? ` Kullanıcı adı: ${userName}.` : "";
  const prompt = `Günün tarihi: ${dateStr}. Burç: ${info.name} (${info.symbol}, Element: ${info.element}).${nameGreeting}
Sen bilge, modern ve pozitif bir astrologsun. Bu burç için günün samimi, ilham verici astroloji yorumunu ve kozmik enerji analizini hazırla.
Sadece geçerli bir JSON nesnesi döndür (markdown kod bloğu veya ekstra metin olmadan, sadece saf JSON):
{
  "energy": 88,
  "vibe": "Yaratıcı & Kararlı",
  "summary": "Günün özeti 2-3 samimi, akıcı ve motive edici cümle.",
  "love": "Aşk ve ilişkiler için tek cümlelik kısa tavsiye.",
  "career": "İş, para ve hedefler için tek cümlelik kısa tavsiye.",
  "luckyNumber": 7,
  "luckyColor": "Koyu Mavi",
  "cosmicTip": "Günün kozmik püf noktası."
}`;

  const parsed = apiKey ? await callGeminiJson(prompt, { temperature: 0.8, timeoutMs: 12000, tag: "Astrology", force: forceRefresh }) : null;
  if (parsed) {
    const result = {
      date: dateStr,
      sign: normSign,
      signName: info.name,
      symbol: info.symbol,
      dates: info.dates,
      element: info.element,
      planet: info.planet,
      energy: parsed.energy || 85,
      vibe: parsed.vibe || "Pozitif & Dengeli",
      summary: parsed.summary || "Bugün enerjin yüksek ve sezgilerin güçlü.",
      love: parsed.love || "İçten bir konuşma aranızdaki bağı güçlendirecek.",
      career: parsed.career || "Odağını koruduğunda verimli sonuçlar alacaksın.",
      luckyNumber: parsed.luckyNumber || 7,
      luckyColor: parsed.luckyColor || "Gece Mavisi",
      cosmicTip: parsed.cosmicTip || "Bugün kendine biraz sessiz zaman ayır.",
      source: "gemini"
    };
    astrologyCache.set(cacheKey, result);
    return result;
  }

  // Fallback
  const fallback = {
    date: dateStr,
    sign: normSign,
    signName: info.name,
    symbol: info.symbol,
    dates: info.dates,
    element: info.element,
    planet: info.planet,
    energy: 88,
    vibe: "İlham Verici & Üretken",
    summary: `${info.name} burcu için gökyüzü bugün yeni başlangıçları ve yaratıcı fikirleri destekliyor. Çevrendekilerle kuracağın sıcak diyaloglar sana sürpriz fırsatlar getirebilir.`,
    love: "Duygularını açıkça ifade etmek için harika bir gün.",
    career: "Yarım kalan işleri tamamlayarak hafifleme zamanı.",
    luckyNumber: 8,
    luckyColor: "Zümrüt Yeşili",
    cosmicTip: "Sezgilerine güven ve acele karar vermekten kaçın.",
    source: "fallback"
  };
  // Yedek önbelleğe alınmaz: Gemini düzelince aynı gün gerçek yorum gelsin (bekleme süresi tekrar denemeyi zaten sınırlar)
  return fallback;
}

/* ---------- Günün Sanat Eseri Veritabanı ---------- */
/* Yalnızca DİKEY tablolar tutulur (ayna dikey; tam ekran kaplanır). Her eserin sabit bir id'si vardır:
   sabitleme (settings.art.pinned) ve kaldırma (settings.art.hidden) bu id ile yapılır, sıra değişse de bozulmaz.
   fav: true → "Sevdiklerim" filtresi (klasik çıplak figür tabloları). Kaldırmayı kullanıcı admin'den kendisi yapar. */
const ARTWORKS = [
  {
    id: "mona-lisa",
    title: "Mona Lisa",
    artist: "Leonardo da Vinci",
    year: "1503",
    fact: "1911'de Louvre'dan çalındı ve iki yıl sonra İtalya'da bulundu. Bu olay onu dünya çapında ünlü yapan olaylardan biridir.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/6a/Mona_Lisa.jpg/1280px-Mona_Lisa.jpg"
  },
  {
    id: "pearl-earring",
    title: "İnci Küpeli Kız (Girl with a Pearl Earring)",
    artist: "Johannes Vermeer",
    year: "1665",
    fact: "Bu bir portre değil, 'tronie' yani yüz ifadesi çalışmasıdır. Modelin kim olduğu bugün hâlâ bilinmiyor.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/0/0f/1665_Girl_with_a_Pearl_Earring.jpg/1280px-1665_Girl_with_a_Pearl_Earring.jpg"
  },
  {
    id: "the-scream",
    title: "Çığlık (The Scream)",
    artist: "Edvard Munch",
    year: "1893",
    fact: "Munch bu sahneyi, Oslo yakınlarında gün batımında 'doğadan geçen sonsuz bir çığlık' hissettiği anı anlatarak resmetti. Eserin birkaç versiyonu vardır.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/c5/Edvard_Munch%2C_1893%2C_The_Scream%2C_oil%2C_tempera_and_pastel_on_cardboard%2C_91_x_73_cm%2C_National_Gallery_of_Norway.jpg/1280px-Edvard_Munch%2C_1893%2C_The_Scream%2C_oil%2C_tempera_and_pastel_on_cardboard%2C_91_x_73_cm%2C_National_Gallery_of_Norway.jpg"
  },
  {
    id: "tortoise-trainer",
    title: "Kaplumbağa Terbiyecisi",
    artist: "Osman Hamdi Bey",
    year: "1906",
    fact: "2004'te yaklaşık 3,5 milyon dolara satılarak Türk resminin rekorunu kırdı. Bugün İstanbul'daki Pera Müzesi'nde.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/4a/Osman_Hamdi_Bey_-_The_Tortoise_Trainer_-_Google_Art_Project.jpg/1280px-Osman_Hamdi_Bey_-_The_Tortoise_Trainer_-_Google_Art_Project.jpg"
  },
  {
    id: "wanderer",
    title: "Bulutların Üstünde Gezgin (Wanderer above the Sea of Fog)",
    artist: "Caspar David Friedrich",
    year: "1818",
    fact: "Romantizmin simgesidir. Sırtı dönük figür, izleyiciyi manzaranın içine çeker.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b9/Caspar_David_Friedrich_-_Wanderer_above_the_sea_of_fog.jpg/1920px-Caspar_David_Friedrich_-_Wanderer_above_the_sea_of_fog.jpg"
  },
  {
    id: "american-gothic",
    title: "Amerikan Gotiği (American Gothic)",
    artist: "Grant Wood",
    year: "1930",
    fact: "Modeller ressamın kız kardeşi ile dişçisidir. Çift karı-koca değil, baba ve kız olarak tasarlandı.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/cc/Grant_Wood_-_American_Gothic_-_Google_Art_Project.jpg/1920px-Grant_Wood_-_American_Gothic_-_Google_Art_Project.jpg"
  },
  {
    id: "munch-madonna",
    title: "Madonna",
    artist: "Edvard Munch",
    year: "1895",
    fact: "2004'te Munch Müzesi'nden Çığlık ile birlikte çalındı ve 2006'da bulundu.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/5/5f/Edvard_Munch_-_Madonna_-_Google_Art_Project.jpg/1920px-Edvard_Munch_-_Madonna_-_Google_Art_Project.jpg"
  },
  {
    id: "woman-parasol",
    title: "Şemsiyeli Kadın (Woman with a Parasol)",
    artist: "Claude Monet",
    year: "1875",
    fact: "Monet'nin eşi Camille ile oğlu Jean'ı gösterir. Figürler alttan bakılarak resmedildiği için gökyüzüne karışır.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/1/1b/Claude_Monet_-_Woman_with_a_Parasol_-_Madame_Monet_and_Her_Son_-_Google_Art_Project.jpg/1920px-Claude_Monet_-_Woman_with_a_Parasol_-_Madame_Monet_and_Her_Son_-_Google_Art_Project.jpg"
  },
  {
    id: "dr-gachet",
    title: "Doktor Paul Gachet'nin Portresi",
    artist: "Vincent van Gogh",
    year: "1890",
    fact: "Van Gogh bu portreyi ölümünden birkaç hafta önce Auvers-sur-Oise'da yaptı. Tablonun iki versiyonu vardır.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/3/3c/Vincent_van_Gogh_-_Dr_Paul_Gachet_-_Google_Art_Project.jpg/1920px-Vincent_van_Gogh_-_Dr_Paul_Gachet_-_Google_Art_Project.jpg"
  },
  {
    id: "two-musician-girls",
    title: "İki Müzisyen Kız (Two Musician Girls)",
    artist: "Osman Hamdi Bey",
    year: "1880–1910 arası",
    fact: "Osman Hamdi Bey, Sanayi-i Nefise Mektebi'ni (bugünkü Mimar Sinan Güzel Sanatlar Üniversitesi) 1883'te kurdu.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/87/Osman_Hamdi_Bey_-_Two_Musician_Girls_-_Google_Art_Project.jpg/1920px-Osman_Hamdi_Bey_-_Two_Musician_Girls_-_Google_Art_Project.jpg"
  },
  {
    id: "public-scribe",
    title: "Arzuhalci (Public Scribe)",
    artist: "Osman Hamdi Bey",
    year: "1880–1910 arası",
    fact: "Arzuhalci, okuma yazma bilmeyenlerin dilekçelerini yazan kişidir. Bu meslek yakın zamana kadar yaşadı.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/45/Osman_Hamdi_Bey_-_Arzuhalci_%2C_Public_Scribe_-_Google_Art_Project.jpg/1920px-Osman_Hamdi_Bey_-_Arzuhalci_%2C_Public_Scribe_-_Google_Art_Project.jpg"
  },
  {
    id: "naile-hanim",
    title: "Naile Hanım Portresi",
    artist: "Osman Hamdi Bey",
    year: "1880–1910 arası",
    fact: "Osman Hamdi Bey aynı zamanda arkeologdu: 1887'de Sayda'da İskender Lahdi'ni bulan kazıyı yönetti.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/5/55/Osman_Hamdi_Bey_-_Naile_Han%C4%B1m_Portresi_%2C_Portrait_of_Naile_Han%C4%B1m_-_Google_Art_Project.jpg/1920px-Osman_Hamdi_Bey_-_Naile_Han%C4%B1m_Portresi_%2C_Portrait_of_Naile_Han%C4%B1m_-_Google_Art_Project.jpg"
  },
  {
    id: "reciting-quran",
    title: "Kur'an Tilaveti (Reciting the Quran)",
    artist: "Osman Hamdi Bey",
    year: "1880–1910 arası",
    fact: "Osman Hamdi Bey Paris'te Gérôme gibi ustalardan eğitim aldı, ama Doğu'yu dışarıdan bir bakışla değil içeriden resmetti.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/61/Osman_Hamdi_Bey_-_Kur%E2%80%99an_Tilaveti_%2C_Reciting_the_Quran_-_Google_Art_Project.jpg/1920px-Osman_Hamdi_Bey_-_Kur%E2%80%99an_Tilaveti_%2C_Reciting_the_Quran_-_Google_Art_Project.jpg"
  },
  {
    id: "van-gogh-self-portrait",
    title: "Otoportre (Self-Portrait)",
    artist: "Vincent van Gogh",
    year: "1887",
    fact: "Van Gogh, Paris'te kaldığı iki yılda yirmiden fazla otoportre yaptı. Model tutacak parası yoktu.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/4c/Vincent_van_Gogh_-_Self-Portrait_-_Google_Art_Project_%28454045%29.jpg/1920px-Vincent_van_Gogh_-_Self-Portrait_-_Google_Art_Project_%28454045%29.jpg"
  },
  {
    id: "sunflowers",
    title: "Ayçiçekleri (Sunflowers)",
    artist: "Vincent van Gogh",
    year: "1888",
    fact: "Arles'teki Sarı Ev'i, Gauguin'i karşılamak için bu ayçiçeği serisiyle süslemeyi planlamıştı.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/46/Vincent_Willem_van_Gogh_127.jpg/1920px-Vincent_Willem_van_Gogh_127.jpg"
  },
  {
    id: "rembrandt-self-portrait",
    title: "Otoportre (Self-Portrait)",
    artist: "Rembrandt van Rijn",
    year: "1633",
    fact: "Rembrandt ömrü boyunca resim, gravür ve çizim olarak yüze yakın otoportre yaptı.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/95/Rembrandt_Harmensz._van_Rijn_-_Self-Portrait_-_Google_Art_Project.jpg/1920px-Rembrandt_Harmensz._van_Rijn_-_Self-Portrait_-_Google_Art_Project.jpg"
  },
  {
    id: "blue-boy",
    title: "Mavi Çocuk (The Blue Boy)",
    artist: "Thomas Gainsborough",
    year: "1770",
    fact: "Rakibi Joshua Reynolds'ın 'baskın renk mavi olmamalı' görüşüne bir yanıt olduğu söylenir.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/bf/Thomas_Gainsborough_-_The_Blue_Boy_%281770%29.jpg/1920px-Thomas_Gainsborough_-_The_Blue_Boy_%281770%29.jpg"
  },
  {
    id: "girl-reading-letter",
    title: "Mektup Okuyan Kız (Girl Reading a Letter at an Open Window)",
    artist: "Johannes Vermeer",
    year: "1657",
    fact: "Restorasyonda arkadaki duvarın altından, sonradan üstü boyanmış bir Eros figürü çıktı.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/ef/Johannes_Vermeer_-_Girl_Reading_a_Letter_by_an_Open_Window_-_Google_Art_Project.jpg/1920px-Johannes_Vermeer_-_Girl_Reading_a_Letter_by_an_Open_Window_-_Google_Art_Project.jpg"
  },
  {
    id: "art-of-painting",
    title: "Resim Sanatı (The Art of Painting)",
    artist: "Johannes Vermeer",
    year: "1668",
    fact: "Vermeer'in kendi atölyesini resmettiği iddialı eser. 1940'ta Hitler'in koleksiyonuna girdi, bugün Viyana'da.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/5/5e/Jan_Vermeer_-_The_Art_of_Painting_-_Google_Art_Project.jpg/1920px-Jan_Vermeer_-_The_Art_of_Painting_-_Google_Art_Project.jpg"
  },
  {
    id: "mussorgsky",
    title: "Mussorgsky'nin Portresi",
    artist: "Ilya Repin",
    year: "1881",
    fact: "Repin bu portreyi Mussorgsky'nin ölümünden birkaç gün önce, hastanede, yaklaşık dört günde yaptı.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/43/Ilya_Repin_-_%D0%9F%D0%BE%D1%80%D1%82%D1%80%D0%B5%D1%82_%D0%BA%D0%BE%D0%BC%D0%BF%D0%BE%D0%B7%D0%B8%D1%82%D0%BE%D1%80%D0%B0_%D0%9C.%D0%9F.%D0%9C%D1%83%D1%81%D0%BE%D1%80%D0%B3%D1%81%D0%BA%D0%BE%D0%B3%D0%BE_-_Google_Art_Project.jpg/1920px-Ilya_Repin_-_%D0%9F%D0%BE%D1%80%D1%82%D1%80%D0%B5%D1%82_%D0%BA%D0%BE%D0%BC%D0%BF%D0%BE%D0%B7%D0%B8%D1%82%D0%BE%D1%80%D0%B0_%D0%9C.%D0%9F.%D0%9C%D1%83%D1%81%D0%BE%D1%80%D0%B3%D1%81%D0%BA%D0%BE%D0%B3%D0%BE_-_Google_Art_Project.jpg"
  },
  {
    id: "la-source",
    title: "Kaynak (La Source)",
    artist: "Jean-Auguste-Dominique Ingres",
    year: "1856",
    fact: "Ingres bu tabloya 1820'de başladı ve ancak 1856'da bitirdi. Klasik güzellik anlayışının simgelerinden biridir.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/5/53/Jean_Auguste_Dominique_Ingres_-_The_Spring_-_Google_Art_Project.jpg/1920px-Jean_Auguste_Dominique_Ingres_-_The_Spring_-_Google_Art_Project.jpg"
  },
  {
    id: "valpincon-bather",
    title: "Valpinçon'un Yıkanan Kadını (The Valpinçon Bather)",
    artist: "Jean-Auguste-Dominique Ingres",
    year: "1808",
    fact: "Ingres 1808'de Roma'dayken yaptığı bu arkadan görülen figürü, yıllar sonra Türk Hamamı gibi eserlerinde yeniden kullandı.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/ed/Ingres_-_Die_Badende_von_Valpincon.jpeg/1920px-Ingres_-_Die_Badende_von_Valpincon.jpeg"
  },
  {
    id: "bouguereau-venus",
    title: "Venüs'ün Doğuşu (La Naissance de Vénus)",
    artist: "William-Adolphe Bouguereau",
    year: "1879",
    fact: "1879 Paris Salonu'nda sergilendi ve akademik resmin en bilinen örneklerinden biri oldu. Bugün Orsay Müzesi'nde.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/bb/William-Adolphe_Bouguereau_%281825-1905%29_-_The_Birth_of_Venus_%281879%29.jpg/1920px-William-Adolphe_Bouguereau_%281825-1905%29_-_The_Birth_of_Venus_%281879%29.jpg"
  },
  {
    id: "blonde-bather",
    title: "Sarışın Yıkanan Kadın (Blonde Bather)",
    artist: "Pierre-Auguste Renoir",
    year: "1881",
    fact: "Renoir, 1881'deki İtalya gezisinde Raffaello'dan etkilenerek daha net çizgili bir üsluba yöneldi.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/1/1e/Pierre-Auguste_Renoir_-_Baigneuse_blonde.jpg/1920px-Pierre-Auguste_Renoir_-_Baigneuse_blonde.jpg"
  },
  {
    id: "three-graces",
    title: "Üç Güzeller (The Three Graces)",
    artist: "Peter Paul Rubens",
    year: "1630–1635",
    fact: "Rubens bu tabloyu ölene kadar kendinde sakladı. Figürlerden birinin ikinci eşi Helena Fourment'e benzediği düşünülür.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a5/Peter_Paul_Rubens_-_De_drie_Grati%C3%ABn_%28Prado%2C_Madrid%29.jpg/1920px-Peter_Paul_Rubens_-_De_drie_Grati%C3%ABn_%28Prado%2C_Madrid%29.jpg"
  },
  {
    id: "venus-mirror",
    title: "Aynalı Venüs (Venus with a Mirror)",
    artist: "Titian",
    year: "1555",
    fact: "Titian bu kompozisyonu defalarca tekrarladı. Venüs'ün aynaya bakışı sonraki yüzyıllarda sayısız ressama ilham verdi.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/64/Titian_-_Venus_with_a_Mirror_-_Google_Art_Project.jpg/1920px-Titian_-_Venus_with_a_Mirror_-_Google_Art_Project.jpg"
  },
  {
    id: "pygmalion",
    title: "Pygmalion ve Galatea",
    artist: "Jean-Léon Gérôme",
    year: "1890",
    fact: "Efsaneye göre heykeltıraş Pygmalion, yaptığı heykele âşık olur ve tanrılar onu canlandırır. Tablo canlanma anını gösterir.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/e4/Gerome_pygmalion-galatee.jpg/1920px-Gerome_pygmalion-galatee.jpg"
  },
  {
    id: "nymphs-satyr",
    title: "Nympheler ve Satir (Nymphs and Satyr)",
    artist: "William-Adolphe Bouguereau",
    year: "1873",
    fact: "Bouguereau'nun akademik ustalığının zirve örneklerinden biridir. Tuval yaklaşık 2,6 metre yüksekliğinde.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/8d/William-Adolphe_Bouguereau_%281825-1905%29_-_Nymphs_and_Satyr_%281873%29_HQ.jpg/1920px-William-Adolphe_Bouguereau_%281825-1905%29_-_Nymphs_and_Satyr_%281873%29_HQ.jpg"
  },
  {
    id: "titian-flora",
    title: "Flora",
    artist: "Titian",
    year: "1515–1517",
    fact: "Flora, Roma mitolojisinde çiçeklerin ve baharın tanrıçasıdır. Titian'ın kadın güzelliği idealini yansıtan eser, Floransa'daki Uffizi'dedir.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/d/d5/Tiziano_-_Flora_-_Google_Art_Project.jpg/1920px-Tiziano_-_Flora_-_Google_Art_Project.jpg"
  },
  {
    id: "penitent-magdalene",
    title: "Tövbekâr Magdalene (Penitent Magdalene)",
    artist: "Titian",
    year: "1533",
    fact: "Titian bu konuyu defalarca işledi. Magdalene'in uzun saçları vücudunu örter, bu motif dönemin en sevilen yorumlarından biriydi.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/89/Titian_-_Penitent_Magdalene_%28Galleria_Palatina%29.jpg/1920px-Titian_-_Penitent_Magdalene_%28Galleria_Palatina%29.jpg"
  },
  {
    id: "la-fornarina",
    title: "La Fornarina",
    artist: "Raphael",
    year: "1518–1519",
    fact: "Model, Raphael'in sevgilisi olduğu söylenen fırıncı kızı Margherita Luti'dir. Koldaki bantta ressamın adı yazılıdır.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/d/d4/La_Fornarina_by_Raffaello.jpg/1920px-La_Fornarina_by_Raffaello.jpg"
  },
  {
    id: "moreau-apparition",
    title: "Hayalet (L'Apparition)",
    artist: "Gustave Moreau",
    year: "1876",
    fact: "Salome'nin, Vaftizci Yahya'nın havada beliren kesik başını gördüğü an. Moreau'nun sembolist üslubunun simgesidir.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/2/23/Gustave_Moreau_-_The_Apparition_-_Google_Art_Project.jpg/1920px-Gustave_Moreau_-_The_Apparition_-_Google_Art_Project.jpg"
  },
  {
    id: "proserpine",
    title: "Proserpina (Proserpine)",
    artist: "Dante Gabriel Rossetti",
    year: "1882",
    fact: "Rossetti bu temayı birkaç versiyon hâlinde resmetti. Model Jane Morris'tir, elindeki nar yeraltı dünyasında geçirilen mevsimi simgeler.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/97/Dante_Gabriel_Rossetti_-_Proserpine_-_Google_Art_Project_%28JQFW5c2ZLfpmbw%29.jpg/1920px-Dante_Gabriel_Rossetti_-_Proserpine_-_Google_Art_Project_%28JQFW5c2ZLfpmbw%29.jpg"
  },
  {
    id: "golden-stairs",
    title: "Altın Merdiven (The Golden Stairs)",
    artist: "Edward Burne-Jones",
    year: "1880",
    fact: "Merdivenden inen çok sayıda genç kadın, müzik aletleri taşır. Tablo, Pre-Raphaelite akımın güzellik ve uyum arayışını yansıtır.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/2/20/Edward_coley_burne-jones%2C_the_golden_stairs%2C_1880.jpg/1920px-Edward_coley_burne-jones%2C_the_golden_stairs%2C_1880.jpg"
  },
  {
    id: "white-girl",
    title: "Beyaz Senfoni No. 1 (Symphony in White No. 1)",
    artist: "James McNeill Whistler",
    year: "1862",
    fact: "Whistler tabloya müzikal bir ad vererek hikâyeden çok renk uyumunu öne çıkardı. Eser 1863'te Paris'te Reddedilenler Salonu'nda sergilendi.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/60/Symphony_in_White_No._1_%28The_White_Girl%29.jpg/1920px-Symphony_in_White_No._1_%28The_White_Girl%29.jpg"
  },
  {
    id: "girl-pink-cap",
    title: "Pembe Şapkalı Kız (Girl with Pink Cap)",
    artist: "Osman Hamdi Bey",
    year: "1904",
    fact: "Yaklaşık 50×40 cm boyutundaki bu küçük portre 1904'te yapıldı. Bugün İstanbul'daki Pera Müzesi'nde.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/91/Osman_Hamdi_Bey_Girl_with_Pink_Cap.jpg/1920px-Osman_Hamdi_Bey_Girl_with_Pink_Cap.jpg"
  },
  {
    id: "kokenoglu-riza",
    title: "Kökenoğlu Rıza Efendi",
    artist: "Osman Hamdi Bey",
    year: "1871",
    fact: "Ressamın Paris'ten döndükten kısa süre sonraki erken dönem portrelerindendir. Bugün Pera Müzesi'nde.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/99/Osman_Hamdi_Bey_K%C3%B6keno%C4%9Flu_Riza_Efendi.jpg/1920px-Osman_Hamdi_Bey_K%C3%B6keno%C4%9Flu_Riza_Efendi.jpg"
  },
  {
    id: "madame-x",
    title: "Madam X (Madame X)",
    artist: "John Singer Sargent",
    year: "1884",
    fact: "Sargent'in bu portresi 1884 Paris Salonu'nda skandal yarattı. Omzundan düşmüş askı, ressam tarafından sonradan yukarı çekilerek yeniden boyandı.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/0/06/Madame_X_%28Madame_Pierre_Gautreau%29_MET_DT278076.jpg/1920px-Madame_X_%28Madame_Pierre_Gautreau%29_MET_DT278076.jpg"
  },
  {
    id: "pere-tanguy",
    title: "Père Tanguy'nin Portresi",
    artist: "Vincent van Gogh",
    year: "1887",
    fact: "Tanguy, Paris'te ressamlara boya satan bir esnaftı. Arkasındaki Japon baskıları, Van Gogh'un ukiyo-e hayranlığını gösterir.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/d/df/Van_Gogh_-_Bildnis_P%C3%A9re_Tanguy.jpeg/1920px-Van_Gogh_-_Bildnis_P%C3%A9re_Tanguy.jpeg"
  },
  {
    id: "la-mousme",
    title: "La Mousmé",
    artist: "Vincent van Gogh",
    year: "1888",
    fact: "Mousmé, Japonca'da genç kız demektir. Van Gogh bu sözcüğü Pierre Loti'nin Japonya romanından öğrenmişti.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/48/Vincent_van_Gogh%2C_La_Mousm%C3%A9%2C_1888%2C_NGA_46626.jpg/1920px-Vincent_van_Gogh%2C_La_Mousm%C3%A9%2C_1888%2C_NGA_46626.jpg"
  },
  {
    id: "durer-1500",
    title: "Kürklü Otoportre (Self-Portrait)",
    artist: "Albrecht Dürer",
    year: "1500",
    fact: "Dürer kendini, o dönemde Mesih tasvirlerinde görülen cepheden ve simetrik bir duruşla resmetti. Bu çok cesur bir tercihti.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/d/dc/Albrecht_D%C3%BCrer_-_1500_self-portrait_%28High_resolution_and_detail%29.jpg/1920px-Albrecht_D%C3%BCrer_-_1500_self-portrait_%28High_resolution_and_detail%29.jpg"
  },
  {
    id: "sistine-madonna",
    title: "Sistina Madonnası (Sistine Madonna)",
    artist: "Raphael",
    year: "1512–1513",
    fact: "Tablonun altındaki iki küçük melek, sanat tarihinin en çok çoğaltılan figürlerinden biri oldu.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/1/19/Raffael-sixtinische-madonna.jpg/1920px-Raffael-sixtinische-madonna.jpg"
  },
  {
    id: "arnolfini",
    title: "Arnolfini Portresi (The Arnolfini Portrait)",
    artist: "Jan van Eyck",
    year: "1434",
    fact: "Duvarda 'Jan van Eyck buradaydı' yazar. Arkadaki aynanın yansımasında ressamın kendisinin de olduğu düşünülür.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/3/33/Van_Eyck_-_Arnolfini_Portrait.jpg/1920px-Van_Eyck_-_Arnolfini_Portrait.jpg"
  },
  {
    id: "vigee-straw-hat",
    title: "Hasır Şapkalı Otoportre (Self-Portrait in a Straw Hat)",
    artist: "Élisabeth Vigée Le Brun",
    year: "1782",
    fact: "Vigée Le Brun, kendini şapkalı ve çiçekli gösterdiği bu portrede Rubens'in bir eserinden esinlendi.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/d/dc/Self-portrait_in_a_Straw_Hat_by_Elisabeth-Louise_Vig%C3%A9e-Lebrun_%282%29.jpg/1920px-Self-portrait_in_a_Straw_Hat_by_Elisabeth-Louise_Vig%C3%A9e-Lebrun_%282%29.jpg"
  },
  {
    id: "degas-after-bath",
    title: "Banyodan Sonra, Kurulanan Kadın (After the Bath, Woman Drying Herself)",
    artist: "Edgar Degas",
    year: "1884–1886",
    fact: "Degas bu çıplakları, kendi deyişiyle 'anahtar deliğinden bakılmış gibi', kadınlar kimse görmüyormuş sanırken resmetti.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/0/0a/Edgar_Degas_-_After_the_bath%2C_woman_drying_herself_-_Google_Art_Project.jpg/1920px-Edgar_Degas_-_After_the_bath%2C_woman_drying_herself_-_Google_Art_Project.jpg"
  },
  {
    id: "renoir-watering-can",
    title: "Sulama Kovalı Kız (A Girl with a Watering Can)",
    artist: "Pierre-Auguste Renoir",
    year: "1876",
    fact: "Renoir bu tabloda bahçedeki çocuğu, parlak renk lekeleriyle ışığın içinde dağılıyormuş gibi resmetti. Eser Washington'daki Ulusal Sanat Galerisi'nde.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/3/3f/Auguste_Renoir_-_A_Girl_with_a_Watering_Can_-_Google_Art_Project.jpg/1920px-Auguste_Renoir_-_A_Girl_with_a_Watering_Can_-_Google_Art_Project.jpg"
  },
  {
    id: "manet-young-lady",
    title: "1866'da Genç Kadın (Young Lady in 1866)",
    artist: "Édouard Manet",
    year: "1866",
    fact: "Model, Manet'nin Olympia'daki modeliyle aynı kişi olan Victorine Meurent'tir.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/87/%C3%89douard_Manet_-_Young_Lady_in_1866_-_Google_Art_Project.jpg/1920px-%C3%89douard_Manet_-_Young_Lady_in_1866_-_Google_Art_Project.jpg"
  },
  {
    id: "monet-camille",
    title: "Camille (Yeşil Elbiseli Kadın)",
    artist: "Claude Monet",
    year: "1866",
    fact: "Model, Monet'nin ilk eşi Camille'dir. Tablo 1866 Salonu'nda büyük beğeni topladı ve Monet'ye ilk önemli başarısını getirdi.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/e8/Claude_Monet_-_Camille.JPG/1920px-Claude_Monet_-_Camille.JPG"
  },
  {
    id: "munch-puberty",
    title: "Ergenlik (Puberty)",
    artist: "Edvard Munch",
    year: "1894–1895",
    fact: "Munch, çıplak kızın arkasındaki büyüyen gölgeyi korku ve belirsizliğin simgesi olarak kullandı.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/1/1e/Puberty_%281894-95%29_by_Edvard_Munch.jpg/1920px-Puberty_%281894-95%29_by_Edvard_Munch.jpg"
  },
  {
    id: "waterhouse-lamia",
    title: "Lamia",
    artist: "John William Waterhouse",
    year: "1905",
    fact: "Lamia, Yunan mitolojisinde yılan kadındır. Waterhouse bu tabloda Keats'in aynı adlı şiirinden esinlendi.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/e4/John_Waterhouse_-_Lamia_-_Google_Art_Project.jpg/1920px-John_Waterhouse_-_Lamia_-_Google_Art_Project.jpg"
  },
  {
    id: "favourite-custom",
    title: "Sevilen Alışkanlık (A Favourite Custom)",
    artist: "Lawrence Alma-Tadema",
    year: "1909",
    fact: "Alma-Tadema, antik Roma banyolarını arkeolojik titizlikle resmetmesiyle tanınır. Eser Londra'daki Tate Britain'de.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a6/Alma-Tadema_A_Favourite_Custom_1909_Tate_Britain.jpg/1920px-Alma-Tadema_A_Favourite_Custom_1909_Tate_Britain.jpg"
  },
  {
    id: "mucha-job",
    title: "Job",
    artist: "Alphonse Mucha",
    year: "1896",
    fact: "Job bir sigara kâğıdı markasıdır. Mucha'nın bu afişi Art Nouveau akımının simgelerinden biri oldu.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/2/2a/Alphonse_Mucha_-_Job_-_Google_Art_Project.jpg/1920px-Alphonse_Mucha_-_Job_-_Google_Art_Project.jpg"
  },
  {
    id: "ducreux-yawning",
    title: "Esneyen Otoportre (Self-Portrait, Yawning)",
    artist: "Joseph Ducreux",
    year: "1783",
    fact: "Ducreux, dönemin ciddi portre geleneğine karşı esneme gibi sıradan bir anı resmetti. Bugün hâlâ internette mizah konusudur.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/46/Joseph_Ducreux_%28French%29_-_Self-Portrait%2C_Yawning_-_Google_Art_Project.jpg/1920px-Joseph_Ducreux_%28French%29_-_Self-Portrait%2C_Yawning_-_Google_Art_Project.jpg"
  },
  {
    id: "fritza-riedler",
    title: "Fritza Riedler'in Portresi",
    artist: "Gustav Klimt",
    year: "1906",
    fact: "Model, Viyanalı mühendis Alois Riedler'in eşidir. Portre, Klimt'in süslemeli 'altın dönemine' geçişteki en önemli eserlerinden biridir.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/7/79/Gustav_Klimt_-_Fritza_Riedler_-_3379_-_%C3%96sterreichische_Galerie_Belvedere.jpg/1920px-Gustav_Klimt_-_Fritza_Riedler_-_3379_-_%C3%96sterreichische_Galerie_Belvedere.jpg"
  },
  {
    id: "modigliani-jeanne",
    title: "Jeanne Hébuterne",
    artist: "Amedeo Modigliani",
    year: "1919",
    fact: "Model, Modigliani'nin son yıllardaki sevgilisi Jeanne Hébuterne'dir. Uzamış boyun ve badem gözler Modigliani'nin imzası sayılır.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/f/fa/Amedeo_Modigliani%2C_1919%2C_Jeanne_H%C3%A9buterne%2C_oil_on_canvas%2C_91.4_x_73_cm%2C_Metropolitan_Museum_of_Art.jpg/1920px-Amedeo_Modigliani%2C_1919%2C_Jeanne_H%C3%A9buterne%2C_oil_on_canvas%2C_91.4_x_73_cm%2C_Metropolitan_Museum_of_Art.jpg"
  },
  {
    id: "cezanne-red-vest",
    title: "Kırmızı Yelekli Çocuk (Boy in a Red Waistcoat)",
    artist: "Paul Cézanne",
    year: "1888–1890",
    fact: "Cézanne bu kırmızı yelekli genci birkaç versiyon olarak resmetti. Bilerek uzatılmış kolu, tablonun en tanınan ayrıntısıdır.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/9d/Le_Gar%C3%A7on_au_gilet_rouge%2C_par_Paul_C%C3%A9zanne%2C_National_Gallery_of_Art.jpg/1920px-Le_Gar%C3%A7on_au_gilet_rouge%2C_par_Paul_C%C3%A9zanne%2C_National_Gallery_of_Art.jpg"
  },
  {
    id: "vitruvian-man",
    title: "Vitruvius Adamı (Vitruvian Man)",
    artist: "Leonardo da Vinci",
    year: "1490",
    fact: "İdeal insan oranlarını gösteren bu çizim, Romalı mimar Vitruvius'un yazılarından esinlenmiştir. Kâğıt çok hassas olduğundan Venedik'te yalnızca nadiren sergilenir.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/f/f1/Vitruvian_Man_by_Leonardo_da_Vinci.jpg/1920px-Vitruvian_Man_by_Leonardo_da_Vinci.jpg"
  },
  {
    id: "castiglione",
    title: "Baldassare Castiglione'nin Portresi",
    artist: "Raphael",
    year: "1514–1515",
    fact: "Model, Rönesans'ın 'Saray Adamı' kitabının yazarıdır. Rembrandt bu tabloyu Amsterdam'da görüp çizdi ve kendi portresinde bu duruşu kullandı.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/63/Balthazar_Castiglione%2C_by_Raffaello_Sanzio%2C_from_C2RMF.jpg/1920px-Balthazar_Castiglione%2C_by_Raffaello_Sanzio%2C_from_C2RMF.jpg"
  },
  {
    id: "innocent-x",
    title: "Papa X. Innocentius'un Portresi",
    artist: "Diego Velázquez",
    year: "1650",
    fact: "Papa'nın portreye bakıp 'fazla gerçek' dediği söylenir. Francis Bacon bu tablodan esinlenip ünlü bir seri yaptı.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/7/7f/Retrato_del_Papa_Inocencio_X._Roma%2C_by_Diego_Vel%C3%A1zquez.jpg/1920px-Retrato_del_Papa_Inocencio_X._Roma%2C_by_Diego_Vel%C3%A1zquez.jpg"
  },
  {
    id: "death-of-marat",
    title: "Marat'nın Ölümü (La Mort de Marat)",
    artist: "Jacques-Louis David",
    year: "1793",
    fact: "Marat 1793'te banyosunda Charlotte Corday tarafından öldürüldü. David onu, bir şehit gibi sakin ve ışık altında resmetti.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/aa/Death_of_Marat_by_David.jpg/1920px-Death_of_Marat_by_David.jpg"
  },
  {
    id: "prodigal-son",
    title: "Savurgan Oğul'un Dönüşü (The Return of the Prodigal Son)",
    artist: "Rembrandt van Rijn",
    year: "1668",
    fact: "Rembrandt'ın ölümünden kısa süre önce yaptığı son büyük eserlerinden biridir. Bugün St. Petersburg'daki Ermitaj Müzesi'nde.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/91/Rembrandt_Harmensz._van_Rijn_-_The_Return_of_the_Prodigal_Son.jpg/1920px-Rembrandt_Harmensz._van_Rijn_-_The_Return_of_the_Prodigal_Son.jpg"
  },
  {
    id: "arlesienne",
    title: "Arlesli Kadın (L'Arlésienne, Madame Ginoux)",
    artist: "Vincent van Gogh",
    year: "1890",
    fact: "Van Gogh bu portreyi, Saint-Rémy'de hastanedeyken Gauguin'in bir çizimine dayanarak yaptı.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/1/1b/Van_Gogh_-_L%27_Arlesienne_%28Madame_Ginoux%29.jpeg/1920px-Van_Gogh_-_L%27_Arlesienne_%28Madame_Ginoux%29.jpeg"
  },
  {
    id: "postman-roulin",
    title: "Postacı Joseph Roulin'in Portresi",
    artist: "Vincent van Gogh",
    year: "1888",
    fact: "Postacı Roulin, Van Gogh'un Arles'teki en yakın dostlarındandı. Van Gogh onun ailesinin tamamını birkaç kez resmetti.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/2/27/Portrait_of_the_Postman_Joseph_Roulin_%281888%29_van_Gogh_Getty.jpg/1920px-Portrait_of_the_Postman_Joseph_Roulin_%281888%29_van_Gogh_Getty.jpg"
  },
  {
    id: "bronzino-venus",
    title: "Venüs, Eros, Aptallık ve Zaman (Venus, Cupid, Folly and Time)",
    artist: "Bronzino",
    year: "1545",
    fact: "Alegorik bir tablodur. Floransa'dan Fransa Kralı I. François'ya hediye edilmek üzere gönderildiği bilinir.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/83/Angelo_Bronzino_-_Venus%2C_Cupid%2C_Folly_and_Time_-_National_Gallery%2C_London.jpg/1920px-Angelo_Bronzino_-_Venus%2C_Cupid%2C_Folly_and_Time_-_National_Gallery%2C_London.jpg"
  },
  {
    id: "courbet-woman-waves",
    title: "Dalgalardaki Kadın (La Femme dans les vagues)",
    artist: "Gustave Courbet",
    year: "1868",
    fact: "Courbet gerçekçiliğin öncüsüdür. Bu tabloda kadın bedenini idealize etmeden, deniz kıyısında olduğu gibi resmetti.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/8d/Gustave_Courbet_-_La_Femme_dans_les_vagues_%281868%29.jpg/1920px-Gustave_Courbet_-_La_Femme_dans_les_vagues_%281868%29.jpg"
  },
  {
    id: "pallas-centaur",
    title: "Pallas ve Centaur (Pallas and the Centaur)",
    artist: "Sandro Botticelli",
    year: "1482",
    fact: "Pallas Athena'nın elbisesindeki iç içe halkaların, Medici ailesinin simgesine gönderme yaptığı düşünülür.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a6/Sandro_Botticelli_-_Pallade_e_il_centauro_-_Google_Art_Project.jpg/1920px-Sandro_Botticelli_-_Pallade_e_il_centauro_-_Google_Art_Project.jpg"
  },
  {
    id: "madame-moitessier",
    title: "Madame Moitessier",
    artist: "Jean-Auguste-Dominique Ingres",
    year: "1856",
    fact: "Ingres bu portreye yaklaşık on iki yıl boyunca ara vererek yeniden döndü. Tablo bugün Londra'daki Ulusal Galeri'de.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/f/f9/Dominique_Ingres_-_Mme_Moitessier.jpg/1920px-Dominique_Ingres_-_Mme_Moitessier.jpg"
  },
  {
    id: "henry-viii",
    title: "Kral VIII. Henry'nin Portresi",
    artist: "Hans Holbein",
    year: "1537",
    fact: "Holbein'ın bu geniş omuzlu ve karşıdan duran portresi, Henry'nin imajını belirledi. Sonraki yüzyıllarda sayısız kopyası yapıldı.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/c7/Hans_Holbein%2C_the_Younger%2C_Around_1497-1543_-_Portrait_of_Henry_VIII_of_England_-_Google_Art_Project.jpg/1920px-Hans_Holbein%2C_the_Younger%2C_Around_1497-1543_-_Portrait_of_Henry_VIII_of_England_-_Google_Art_Project.jpg"
  },
  {
    id: "divan-japonais",
    title: "Divan Japonais",
    artist: "Henri de Toulouse-Lautrec",
    year: "1893",
    fact: "Paris'teki aynı adlı kabarenin afişidir. Sahnedeki şarkıcı Yvette Guilbert'in başı, bilerek kadraj dışında bırakılmıştır.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a6/Divan_Japonais_MET_DT224360.jpg/1920px-Divan_Japonais_MET_DT224360.jpg"
  },
  {
    id: "marie-antoinette-children",
    title: "Marie Antoinette ve Çocukları",
    artist: "Élisabeth Vigée Le Brun",
    year: "1787",
    fact: "Kraliçe'nin halk gözündeki imajını yumuşatmak için sipariş edildi. Soldaki boş beşik, 1787'de ölen küçük kızı Sophie'yi anar.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b3/Marie_Antoinette_and_her_Children_by_%C3%89lisabeth_Vig%C3%A9e-Lebrun.jpg/1920px-Marie_Antoinette_and_her_Children_by_%C3%89lisabeth_Vig%C3%A9e-Lebrun.jpg"
  },
  {
    id: "seurat-powdering",
    title: "Pudralanan Genç Kadın (Young Woman Powdering Herself)",
    artist: "Georges Seurat",
    year: "1889",
    fact: "Model, Seurat'nın sevgilisi Madeleine Knobloch'tur. Aynadaki çiçek vazosu, ressamın başta kendi portresini koyduğu yerdir.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/3/38/Young_Woman_Powdering_Herself_Georges_Seurat.jpg/1920px-Young_Woman_Powdering_Herself_Georges_Seurat.jpg"
  },
  {
    id: "la-velata",
    title: "Peçeli Kadın (La Velata)",
    artist: "Raphael",
    year: "1515",
    fact: "Modelin, Raphael'in sevgilisi olarak anılan 'La Fornarina' ile aynı kişi olup olmadığı yüzyıllardır tartışılır.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/d/d6/Raffaello_Sanzio_-_La_Donna_Velata.jpg/1920px-Raffaello_Sanzio_-_La_Donna_Velata.jpg"
  },
  {
    id: "rembrandt-bathing-woman",
    title: "Dereye Girmiş Kadın (A Woman Bathing in a Stream)",
    artist: "Rembrandt van Rijn",
    year: "1654",
    fact: "Modelin, Rembrandt'ın hayat arkadaşı Hendrickje Stoffels olduğu düşünülür. Küçük tabloda yalnızca ince bir gömlek ve ışık vardır.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/c2/Rembrandt_baadster.jpg/1920px-Rembrandt_baadster.jpg"
  },
  {
    id: "rubens-fur-robe",
    title: "Kürklü Helena Fourment (Het Pelsken)",
    artist: "Peter Paul Rubens",
    year: "1636–1638",
    fact: "Rubens genç eşi Helena Fourment'i antik Venüs heykelleri gibi resmetti. Tabloyu ölene kadar kendinde sakladı.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/86/Peter_Paul_Rubens_-_Helena_Fourment_in_a_Fur_Robe_-_Google_Art_Project.jpg/1920px-Peter_Paul_Rubens_-_Helena_Fourment_in_a_Fur_Robe_-_Google_Art_Project.jpg"
  },
  {
    id: "laughing-cavalier",
    title: "Gülen Süvari (The Laughing Cavalier)",
    artist: "Frans Hals",
    year: "1624",
    fact: "Tablodaki ifade aslında hafif bir tebessümdür. 'Gülen Süvari' adı tabloya ancak 19. yüzyılda verildi.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/97/Cavalier_soldier_Hals-1624x.jpg/1920px-Cavalier_soldier_Hals-1624x.jpg"
  },
  {
    id: "golden-helmet",
    title: "Altın Miğferli Adam (The Man with the Golden Helmet)",
    artist: "Rembrandt çevresi",
    year: "1650",
    fact: "Uzun yıllar Rembrandt'a atfedilen bu eser, sonradan 'Rembrandt çevresi' olarak yeniden sınıflandırıldı. Yine de dünyanın en tanınan portrelerinden biridir.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/5/55/Rembrandt_%28circle%29_-_The_Man_with_the_Golden_Helmet_-_Google_Art_Project.jpg/1920px-Rembrandt_%28circle%29_-_The_Man_with_the_Golden_Helmet_-_Google_Art_Project.jpg"
  },
  {
    id: "titian-quilted-sleeve",
    title: "Kapitone Kollu Adam (Man with a Quilted Sleeve)",
    artist: "Titian",
    year: "1510",
    fact: "Yarı dönük duruşu ve kapitone kolun parlak dokusu, portreye çok canlı bir hareket verir. Eser Londra'daki Ulusal Galeri'de.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/c5/Titian_-_Portrait_of_a_man_with_a_quilted_sleeve.jpg/1920px-Titian_-_Portrait_of_a_man_with_a_quilted_sleeve.jpg"
  },
  {
    id: "little-street",
    title: "Küçük Sokak (Het Straatje)",
    artist: "Johannes Vermeer",
    year: "1658",
    fact: "Vermeer'in günümüze ulaşan iki şehir manzarasından biridir. Evin Delft'te gerçekte nerede olduğu uzun süre tartışıldı.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/2/2b/Johannes_Vermeer_-_Gezicht_op_huizen_in_Delft%2C_bekend_als_%27Het_straatje%27_-_Google_Art_Project.jpg/1920px-Johannes_Vermeer_-_Gezicht_op_huizen_in_Delft%2C_bekend_als_%27Het_straatje%27_-_Google_Art_Project.jpg"
  },
  {
    id: "dance-bougival",
    title: "Bougival'de Dans (Dance at Bougival)",
    artist: "Pierre-Auguste Renoir",
    year: "1883",
    fact: "Dansçı kadının modeli, ressam Maurice Utrillo'nun annesi Suzanne Valadon'dur.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/f/f2/Dance-At-Bougival.jpg/1920px-Dance-At-Bougival.jpg"
  },
  {
    id: "cranach-adam-eve",
    title: "Adem ve Havva (Adam and Eve)",
    artist: "Lucas Cranach",
    year: "1526",
    fact: "Cranach bu konuyu onlarca kez resmetti. İnce, zarif bedenleriyle tanınan bu versiyon Londra'daki Courtauld Galerisi'ndedir.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/45/Lucas_Cranach_d._%C3%84._001.jpg/1920px-Lucas_Cranach_d._%C3%84._001.jpg"
  },
  {
    id: "gauguin-ea-haere",
    title: "Nereye Gidiyorsun? (Ea haere ia oe)",
    artist: "Paul Gauguin",
    year: "1893",
    fact: "Başlık, Tahiti dilinde 'Nereye gidiyorsun?' anlamına gelir. Eser bugün St. Petersburg'daki Ermitaj Müzesi'nde.",
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/f/f1/Paul_Gauguin_128.jpg/1920px-Paul_Gauguin_128.jpg"
  },
  {
    id: "bouguereau-the-bather",
    title: "Yıkanan Kadın (The Bather)",
    artist: "William-Adolphe Bouguereau",
    year: "1879",
    fact: "Fransızca adı 'Baigneuse assise'dir. Bouguereau aynı yıl Venüs'ün Doğuşu'nu da Salon'da sergiledi.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/0/02/WilliamBouguereau-TheBather-%281879%29.jpg/1920px-WilliamBouguereau-TheBather-%281879%29.jpg"
  },
  {
    id: "bouguereau-baigneuse-1864",
    title: "Yıkanan Kadın (Baigneuse)",
    artist: "William-Adolphe Bouguereau",
    year: "1864",
    fact: "Bouguereau'nun erken olgunluk dönemindeki akademik çıplaklarından biridir. Commons kaydında tarihi 1864 olarak geçer.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/e3/Bouguereau_-_Baigneuse.jpg/1920px-Bouguereau_-_Baigneuse.jpg"
  },
  {
    id: "renoir-bather-hair",
    title: "Saçını Toplayan Yıkanan Kadın (Bather Arranging Her Hair)",
    artist: "Pierre-Auguste Renoir",
    year: "1893",
    fact: "Renoir 1880'lerde Ingres ve Rönesans'tan etkilenip daha klasik bir çizgiye döndü; yıkanan kadın temasını ömür boyu işledi. Eser Washington'daki National Gallery of Art'tadır.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/2/2c/Auguste_Renoir%2C_Bather_Arranging_Her_Hair%2C_1893%2C_NGA_46679.jpg/1920px-Auguste_Renoir%2C_Bather_Arranging_Her_Hair%2C_1893%2C_NGA_46679.jpg"
  },
  {
    id: "degas-femme-essuyant",
    title: "Saçını Kurulayan Kadın (Femme s'essuyant les cheveux)",
    artist: "Edgar Degas",
    year: "1897",
    fact: "Degas, yıkanan kadınları 'anahtar deliğinden bakılmış gibi', poz vermeden kendi hallerinde göstermek istediğini söylemişti.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/96/Edgar_Degas_-_Femme_s%27essuyant_les_cheveux.jpg/1920px-Edgar_Degas_-_Femme_s%27essuyant_les_cheveux.jpg"
  },
  {
    id: "modigliani-seated-nude-1917",
    title: "Oturan Çıplak (Sitzender Akt)",
    artist: "Amedeo Modigliani",
    year: "1917",
    fact: "Modigliani'nin çıplakları, 1917'de Paris'te Berthe Weill Galerisi'ndeki tek kişilik sergisinde polis müdahalesine yol açtı ve sergi kapatıldı. Eser Anvers Güzel Sanatlar Müzesi'ndedir.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/be/Zittend_naakt%2C_Amedeo_Modigliani%2C_%281917%29%2C_Koninklijk_Museum_voor_Schone_Kunsten_Antwerpen%2C_2060.jpg/1920px-Zittend_naakt%2C_Amedeo_Modigliani%2C_%281917%29%2C_Koninklijk_Museum_voor_Schone_Kunsten_Antwerpen%2C_2060.jpg"
  },
  {
    id: "gauguin-vahine-miti",
    title: "Denizdeki Kadın (Vahine no te miti)",
    artist: "Paul Gauguin",
    year: "1892",
    fact: "Başlık Tahiti dilinde 'denizin kadını' anlamına gelir. Eser Buenos Aires'teki Museo Nacional de Bellas Artes'tedir.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/2/2b/Gauguin%2C_Paul_-_Vahine_no_te_miti_%28Femme_a_la_mer%29_%28Mujer_del_mar%29._-_Google_Art_Project.jpg/1920px-Gauguin%2C_Paul_-_Vahine_no_te_miti_%28Femme_a_la_mer%29_%28Mujer_del_mar%29._-_Google_Art_Project.jpg"
  },
  {
    id: "cezanne-grand-baigneur",
    title: "Büyük Yıkanan Adam (Le Grand Baigneur)",
    artist: "Paul Cézanne",
    year: "1885",
    fact: "Cézanne 'yıkananlar' konusuna ömrü boyunca döndü. Eser New York'taki Modern Sanat Müzesi'ndedir (MoMA).",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/e3/Paul_C%C3%A9zanne_-_Le_Grand_Baigneur_-_Google_Art_Project.jpg/1920px-Paul_C%C3%A9zanne_-_Le_Grand_Baigneur_-_Google_Art_Project.jpg"
  },
  {
    id: "moreau-galatea",
    title: "Galatea (Galatée)",
    artist: "Gustave Moreau",
    year: "1880",
    fact: "Konu, devler Polyphemus'un âşık olduğu deniz perisi Galatea'dır. Moreau mitolojik sahneleri mücevher gibi işlenmiş, hayalî yüzeylerle resmetmesiyle bilinir.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/ac/Gustave_Moreau_-_Galat%C3%A9e.jpg/1920px-Gustave_Moreau_-_Galat%C3%A9e.jpg"
  },
  {
    id: "hayez-venere-colombe",
    title: "Güvercinlerle Oynayan Venüs (Venere che scherza con due colombe)",
    artist: "Francesco Hayez",
    year: "1830",
    fact: "Tablo, balerin Carlotta Chabert'in portresi olarak da anılır. Hayez, İtalyan Romantizminin önde gelen ressamlarındandır.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b1/Venere_che_scherza_con_due_colombe-Francesco_Hayez.jpg/1920px-Venere_che_scherza_con_due_colombe-Francesco_Hayez.jpg"
  },
  {
    id: "bryullov-bathsheba",
    title: "Bathsheba (Вирсавия)",
    artist: "Karl Bryullov",
    year: "1832",
    fact: "Bryullov bu tabloyu, 1823–1835 arasında yaşadığı İtalya'da yaptı; Pompeii'nin Son Günü ile aynı yıllara denk gelir.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/44/Karl_Bryullov_%28Bryullo%29_-_%D0%92%D0%B8%D1%80%D1%81%D0%B0%D0%B2%D0%B8%D1%8F_-_Google_Art_Project.jpg/1920px-Karl_Bryullov_%28Bryullo%29_-_%D0%92%D0%B8%D1%80%D1%81%D0%B0%D0%B2%D0%B8%D1%8F_-_Google_Art_Project.jpg"
  },
  {
    id: "durer-adam-eve-prado",
    title: "Adem ve Havva (Prado)",
    artist: "Albrecht Dürer",
    year: "1507",
    fact: "Dürer'in bu iki panosu, Alman sanatında yaşam boyutundaki çıplakların ilk örneklerinden biri sayılır. Eser Madrid'deki Prado Müzesi'ndedir.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/89/Albrecht_D%C3%BCrer_-_Adam_and_Eve_%28Prado%29.jpg/1920px-Albrecht_D%C3%BCrer_-_Adam_and_Eve_%28Prado%29.jpg"
  },
  {
    id: "cranach-cupid-venus",
    title: "Venüs ve Eros (Cupid Complaining to Venus)",
    artist: "Lucas Cranach",
    year: "1526–1527",
    fact: "Konu, bal çalarken arılar tarafından sokulan Eros'un annesi Venüs'e şikâyet etmesidir. Eser Londra'daki Ulusal Galeri'dedir.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/9c/Lucas_Cranach_%28I%29_-_Venus_and_Cupid_%28National_Gallery%2C_London%29.jpg/1920px-Lucas_Cranach_%28I%29_-_Venus_and_Cupid_%28National_Gallery%2C_London%29.jpg"
  },
  {
    id: "titian-venus-anadyomene",
    title: "Denizden Doğan Venüs (Venus Anadyomene)",
    artist: "Titian",
    year: "1520",
    fact: "Venüs saçlarını sıkarak denizden çıkar. Eser Edinburgh'daki İskoçya Ulusal Galerileri'ndedir.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/5/55/TITIAN_-_Venus_Anadyomene_%28National_Galleries_of_Scotland%2C_c._1520._Oil_on_canvas%2C_75.8_x_57.6_cm%29.jpg/1920px-TITIAN_-_Venus_Anadyomene_%28National_Galleries_of_Scotland%2C_c._1520._Oil_on_canvas%2C_75.8_x_57.6_cm%29.jpg"
  },
  {
    id: "rubens-toilet-venus",
    title: "Venüs'ün Tuvaleti (The Toilet of Venus)",
    artist: "Peter Paul Rubens",
    year: "1614–1615",
    fact: "Venüs'ün aynaya bakması, Tiziano'dan beri Venüs resimlerinin klasik motifidir. Eser Liechtenstein Prensliği koleksiyonundadır.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/46/Peter_Paul_Rubens_-_The_toilet_of_Venus.jpg/1920px-Peter_Paul_Rubens_-_The_toilet_of_Venus.jpg"
  },
  {
    id: "gerome-baigneuses",
    title: "Yıkanan Kadınlar (Baigneuses)",
    artist: "Jean-Léon Gérôme",
    year: "1889",
    fact: "Gérôme, Doğu hamamı ve havuz sahneleriyle de ünlüdür.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a5/Gerome_baigneuses.jpg/1920px-Gerome_baigneuses.jpg"
  },
  {
    id: "bouguereau-seated-nude",
    title: "Oturan Çıplak (Seated Nude)",
    artist: "William-Adolphe Bouguereau",
    year: "1884",
    fact: "Bouguereau figürlerin tenini neredeyse görünmez fırça izleriyle, porselen pürüzsüzlüğünde işlemesiyle ünlüdür. Eser 'Baigneuse accroupie' adıyla da anılır.",
    fav: true,
    portrait: true,
    url: "https://upload.wikimedia.org/wikipedia/commons/a/ad/William-Adolphe_Bouguereau_%281825-1905%29_-_Seated_Nude_%281884%29.jpg"
  },
  {
    id: "bouguereau-deux-baigneuses",
    title: "İki Yıkanan Kadın (Les Deux Baigneuses)",
    artist: "William-Adolphe Bouguereau",
    year: "1884",
    fact: "Başlık Fransızcada 'iki yıkanan kadın' demektir. Bouguereau yıkanan kadın konusunu yıllar boyunca farklı kompozisyonlarla yeniden işledi.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/5/5a/William-Adolphe_Bouguereau_%281825-1905%29_-_Les_Deux_Baigneuses_%281884%29.jpg/1280px-William-Adolphe_Bouguereau_%281825-1905%29_-_Les_Deux_Baigneuses_%281884%29.jpg"
  },
  {
    id: "modigliani-seated-nude-1918",
    title: "Oturan Çıplak (Seated Nude)",
    artist: "Amedeo Modigliani",
    year: "1918",
    fact: "Modigliani 1920'de 35 yaşında öldü; çıplaklarının çoğunu 1916–1919 arasında yaptı.",
    fav: true,
    portrait: true,
    url: "https://upload.wikimedia.org/wikipedia/commons/9/91/Amedeo_Modigliani_%281884-1920%29_-_Seated_Nude%2C_1918.jpg"
  },
  {
    id: "gauguin-ondine",
    title: "Dalgalarda (Ondine)",
    artist: "Paul Gauguin",
    year: "1889",
    fact: "Gauguin bu tabloyu Bretanya'da çalıştığı dönemde yaptı. Eser bugün Cleveland Sanat Müzesi'ndedir.",
    fav: true,
    portrait: true,
    url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b5/Paul_Gauguin_-_%22In_the_waves%22_or_%22Ondine%22_-_1889.jpg/1280px-Paul_Gauguin_-_%22In_the_waves%22_or_%22Ondine%22_-_1889.jpg"
  },
  {
    id: "cranach-venus-landscape",
    title: "Manzarada Ayakta Venüs (Venus Standing in a Landscape)",
    artist: "Lucas Cranach",
    year: "1529",
    fact: "Geniş şapkası ve ince zinciriyle Cranach'ın Venüs'ü, onun imzası sayılan bir tiptir. Eser Paris'teki Louvre'dadır.",
    fav: true,
    portrait: true,
    url: "https://upload.wikimedia.org/wikipedia/commons/0/05/Lucas_Cranach_d._%C3%84._-_Venus_Standing_in_a_Landscape_-_WGA05640.jpg"
  },
  {
    id: "chasseriau-venus-anadyomene",
    title: "Denizden Doğan Venüs (Vénus anadyomène)",
    artist: "Théodore Chassériau",
    year: "1838",
    fact: "Chassériau, Ingres'in öğrencisiydi ve bu tabloyu henüz 19 yaşındayken yaptı.",
    fav: true,
    portrait: true,
    url: "https://upload.wikimedia.org/wikipedia/commons/2/2f/1838_Th%C3%A9odore_Chasseriau_-_Venus_Anadyomene.jpg"
  },
  {
    id: "gerome-venus-1890",
    title: "Denizden Çıkan Venüs (Vénus sortant des eaux)",
    artist: "Jean-Léon Gérôme",
    year: "1890",
    fact: "Gérôme aynı yıl Pygmalion ve Galatea'yı da yaptı; mermer gibi pürüzsüz yüzeyleriyle tanınır.",
    fav: true,
    portrait: true,
    url: "https://upload.wikimedia.org/wikipedia/commons/7/7a/Gerome_venus.jpg"
  }
];

/* Karışık sıra: tohumdan (tur numarası) her zaman aynı permütasyon. Tur içinde tekrar yok, tur sınırında aynı eser arka arkaya gelmez.
   mirror-dashboard.html'deki artShuffledIndex ile AYNI algoritma (fotoğraf kaynağı istemcide karıştırılır). */
function seededPerm(n, cycle) {
  let s = (Math.imul(cycle + 1, 2654435761) + 1013904223) >>> 0;
  const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const a = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function shuffledIndex(idx, n) {
  if (n < 2) return 0;
  const cycle = Math.floor(idx / n), k = ((idx % n) + n) % n;
  const p = seededPerm(n, cycle);
  if (cycle > 0 && p[0] === seededPerm(n, cycle - 1)[n - 1]) [p[0], p[1]] = [p[1], p[0]];
  return p[k];
}

// Negatif/büyük idx değerlerini listeye sar
function artIndex(idx) {
  const n = ARTWORKS.length;
  return ((idx % n) + n) % n;
}

function getDayOfYear() {
  const now = new Date();
  const start = new Date(now.getFullYear(), 0, 0);
  const diff = now - start;
  const oneDay = 1000 * 60 * 60 * 24;
  return Math.floor(diff / oneDay);
}

function trToEn(str) {
  return String(str || "")
    .replace(/İ/g, "i")
    .replace(/I/g, "i")
    .replace(/ı/g, "i")
    .replace(/Ğ/g, "g")
    .replace(/ğ/g, "g")
    .replace(/Ü/g, "u")
    .replace(/ü/g, "u")
    .replace(/Ş/g, "s")
    .replace(/ş/g, "s")
    .replace(/Ö/g, "o")
    .replace(/ö/g, "o")
    .replace(/Ç/g, "c")
    .replace(/ç/g, "c")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function formatTrTitle(str) {
  if (!str) return "";
  return String(str).split(/\s+/).map(w => {
    if (!w) return "";
    const lower = w
      .replace(/İ/g, "i")
      .replace(/I/g, "ı")
      .toLowerCase();
    const firstChar = (w[0] === "i" || w[0] === "İ") ? "İ" :
                      (w[0] === "ı" || w[0] === "I") ? "I" :
                      w[0].toLocaleUpperCase("tr-TR");
    return firstChar + lower.slice(1);
  }).join(" ");
}

function formatTrPhone(raw) {
  let p = String(raw || "").replace(/\D/g, "");
  if (p.startsWith("90")) p = p.slice(2);
  if (p.startsWith("0")) p = p.slice(1);
  if (p.length === 10) {
    return `0${p.slice(0, 3)} ${p.slice(3, 6)} ${p.slice(6, 8)} ${p.slice(8)}`;
  }
  return raw || "";
}

const CANONICAL_DISTRICTS = [
  "Adalar", "Arnavutköy", "Ataşehir", "Avcılar", "Bağcılar", "Bahçelievler", "Bakırköy", 
  "Başakşehir", "Bayrampaşa", "Beşiktaş", "Beykoz", "Beylikdüzü", "Beyoğlu", "Büyükçekmece", 
  "Çatalca", "Çekmeköy", "Esenler", "Esenyurt", "Eyüpsultan", "Fatih", "Gaziosmanpaşa", 
  "Güngören", "Kadıköy", "Kağıthane", "Kartal", "Küçükçekmece", "Maltepe", "Pendik", 
  "Sancaktepe", "Sarıyer", "Silivri", "Sultanbeyli", "Sultangazi", "Şile", "Şişli", 
  "Tuzla", "Ümraniye", "Üsküdar", "Zeytinburnu",
  "Yalova", "Altınova", "Armutlu", "Çınarcık", "Çiftlikköy", "Termal"
];

function normalizeDistrict(name) {
  const norm = trToEn(name);
  const found = CANONICAL_DISTRICTS.find(d => trToEn(d) === norm);
  return found || name;
}

function calcDistance(lat1, lon1, lat2, lon2) {
  const R = 6371e3; // Earth's radius in meters
  const phi1 = lat1 * Math.PI / 180;
  const phi2 = lat2 * Math.PI / 180;
  const deltaPhi = (lat2 - lat1) * Math.PI / 180;
  const deltaLambda = (lon2 - lon1) * Math.PI / 180;

  const a = Math.sin(deltaPhi / 2) * Math.sin(deltaPhi / 2) +
            Math.cos(phi1) * Math.cos(phi2) *
            Math.sin(deltaLambda / 2) * Math.sin(deltaLambda / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c; // in meters
}

function formatDistance(m) {
  if (m < 1000) {
    return Math.round(m) + "m";
  }
  return (m / 1000).toFixed(1) + " km";
}

/* ---------- İstanbul Eczacı Odası nöbetçi eczane kaynağı ---------- */
const IEO_BASE = "https://www.istanbuleczaciodasi.org.tr";
const IEO_UA = { "User-Agent": "AkilliAyna/1.0 (ev aynasi; saatte en fazla birkac istek)", "Accept": "application/json" };

async function fetchIeoPharmacies(homeLat, homeLon, ilceName) {
  const page = await fetchWithTimeout(`${IEO_BASE}/nobetci-eczane/`, { headers: IEO_UA }, 10000);
  let html;
  try {
    if (!page.response.ok) throw new Error("İEO sayfa HTTP " + page.response.status);
    html = await readResponseTextLimited(page.response, 2 * 1024 * 1024);
  } finally { page.clear(); }
  const m = html.match(/id="boot"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error("İEO sayfa yapısı değişmiş (boot yok)");
  const boot = JSON.parse(m[1]);
  if (!boot.token || !boot.gateUrl) throw new Error("İEO jetonu yok");

  const call = async (action, params, body) => {
    const u = new URL(boot.gateUrl, IEO_BASE);
    u.search = new URLSearchParams({ action, ...(params || {}) }).toString();
    const r = await fetchWithTimeout(u.toString(), {
      method: body ? "POST" : "GET",
      headers: { ...IEO_UA, "X-Web-Token": boot.token, "Referer": `${IEO_BASE}/nobetci-eczane/`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }, 10000);
    try {
      const j = await r.response.json();
      if (!j || !j.success) throw new Error("İEO " + action + ": " + ((j && j.error && j.error.message) || r.response.status));
      return Array.isArray(j.data) ? j.data : [];
    } finally { r.clear(); }
  };

  let list = [];
  if (Number.isFinite(homeLat) && Number.isFinite(homeLon)) {
    try { list = await call("nearby", null, { lat: homeLat, lng: homeLon, radiusKm: 3 }); }
    catch (e) { console.warn("[Pharmacy] İEO yakın sorgusu:", e.message); }
  }
  if (!list.length) {
    const d = (boot.districts || []).find((x) => trToEn(x.ilceAd) === trToEn(ilceName));
    if (d) list = await call("district", { id: d.ilceId });
  }
  return list.map((e) => ({
    name: e.ad,
    phone: "",
    address: e.adres || [e.mahalle, e.caddeSokak, e.binaKapi].filter(Boolean).join(", "),
    tarif: e.tarif,
    lat: e.lat,
    lon: e.lng,
    hours: e.nobetBaslangic && e.nobetBitis ? `${e.nobetBaslangic}–${e.nobetBitis}` : "",
  }));
}

/* ---------- Ekran Güç Kontrolü & Zamanlama ---------- */
let screenStateInMemory = true;
let manualScreenOff = false;    // kullanıcı manuel olarak ekranı kapattıysa zamanlayıcı onu yanlışlıkla uyandırmasın
let screenScheduleInterval = null;
let cachedOutput = null;        // xrandr çıkış adı (eDP-1 vb.)
let lastBrightnessApplied = null;
let manualBrightnessOverride = null;
let lastNightWindowState = null;
let currentActiveCfg = null;

// Bağlı ekran çıkışını bul (cache'li)
function getOutput(cb) {
  if (cachedOutput) return cb(cachedOutput);
  const xauth = path.join(os.homedir(), ".Xauthority");
  require("child_process").exec("xrandr --query", { env: { ...process.env, DISPLAY: ":0", XAUTHORITY: xauth } }, (err, out) => {
    const m = out && out.match(/^(\S+) connected/m);
    cachedOutput = m ? m[1] : "eDP-1";
    cb(cachedOutput);
  });
}

// Ekran parlaklığını ayarla (donanımsal backlight + xrandr yazılımsal, %10–100)
function setBrightness(pct) {
  const p = (pct == null || isNaN(Number(pct))) ? 100 : Math.round(Number(pct));
  const v = Math.max(0.15, Math.min(1.06, (p / 100) * 1.06));
  if (process.platform === "darwin") {
    console.log(`[Brightness] macOS Mock: parlaklık %${p} (${v.toFixed(2)})`);
    lastBrightnessApplied = p;
    return;
  }
  const xauth = path.join(os.homedir(), ".Xauthority");
  // Komut gönderilirken kaydedilir: geç biten eski bir komutun geri çağrısı yeni hedefi ezmesin
  lastBrightnessApplied = p;
  getOutput((o) => {
    // Donanımsal arka ışık (brightnessctl) ayarlanabiliyorsa parlaklığı yalnız o belirler, xrandr sabit
    // kalır (ikisi birlikte çarpılınca %15 gece modu ~%2'ye düşüyordu). Ayarlanamıyorsa xrandr ile karart.
    const full = "1.060"; // gündüz değeriyle aynı hafif parlaklık artışı
    const cmd = `if brightnessctl set ${Math.max(5, p)}% >/dev/null 2>&1; then echo BACKLIGHT_OK; ` +
      `xrandr --output ${o} --gamma 0.90:0.90:0.90 --brightness ${full}; ` +
      `else xrandr --output ${o} --gamma 0.90:0.90:0.90 --brightness ${v.toFixed(3)}; fi`;
    require("child_process").exec(cmd,
      { env: { ...process.env, DISPLAY: ":0", XAUTHORITY: xauth } },
      (error, stdout, stderr) => {
        if (error) {
          console.error("[Brightness] Hata:", stderr || error.message);
          if (lastBrightnessApplied === p) lastBrightnessApplied = null; // bir sonraki kontrolde tekrar denensin
          // Fallback: yalnızca temel xrandr uygula
          require("child_process").exec(`xrandr --output ${o} --brightness ${v.toFixed(3)}`,
            { env: { ...process.env, DISPLAY: ":0", XAUTHORITY: xauth } }, () => {});
        } else {
          if (String(stdout).includes("BACKLIGHT_OK")) backlightControlled = true;
          console.log(`[Brightness] %${p} uygulandı (${o}, xrandr=${v.toFixed(2)})`);
        }
      });
  });
}

// Donanımsal arka ışığın gerçek yüzdesi (/sys/class/backlight). Okunamazsa null.
let backlightControlled = false; // brightnessctl en az bir kez başarıyla çalıştı mı
function readBacklightPercent() {
  try {
    const dir = "/sys/class/backlight";
    const dev = fs.readdirSync(dir)[0];
    if (!dev) return null;
    const cur = parseInt(fs.readFileSync(path.join(dir, dev, "brightness"), "utf8"), 10);
    const max = parseInt(fs.readFileSync(path.join(dir, dev, "max_brightness"), "utf8"), 10);
    return max > 0 ? Math.round((cur / max) * 100) : null;
  } catch { return null; }
}

// "HH:MM" şu an pencerede mi (gece aşırı geçişi destekler)
function inTimeWindow(start, end) {
  const now = new Date();
  const t = String(now.getHours()).padStart(2, "0") + ":" + String(now.getMinutes()).padStart(2, "0");
  if (!start || !end) return false;
  return (start <= end) ? (t >= start && t < end) : (t >= start || t < end);
}

// Aktif hedef parlaklık: gece modu penceresindeyse gece, değilse gündüz
function targetBrightness(cfg) {
  const s = (cfg && cfg.settings) || {};
  const day = s.brightness != null ? Number(s.brightness) : 100;
  const nm = s.nightMode;
  const inNight = !!(nm && nm.enabled && inTimeWindow(nm.start, nm.end));
  if (lastNightWindowState !== null && inNight !== lastNightWindowState) {
    manualBrightnessOverride = null;
  }
  lastNightWindowState = inNight;
  if (manualBrightnessOverride != null) return manualBrightnessOverride;
  if (inNight) {
    return nm.brightness != null ? Number(nm.brightness) : 30;
  }
  return day;
}

// Hedef parlaklığı uygula (değişmişse)
function applyBrightness(cfg) {
  if (!screenStateInMemory || manualScreenOff) return;
  const target = targetBrightness(cfg);
  if (target !== lastBrightnessApplied) return setBrightness(target);
  // Kendi kendini onarma: arka ışık hedeften farklıysa (başka bir komut/güç yöneticisi değiştirdiyse,
  // ya da açılıştaki komut yarışı gece değerinde bıraktıysa) yeniden uygula. 30 sn'de bir kontrol edilir.
  if (backlightControlled && process.platform === "linux") {
    const actual = readBacklightPercent();
    if (actual != null && Math.abs(actual - Math.max(5, target)) > 2) {
      console.warn(`[Brightness] Arka ışık %${actual}, hedef %${target} — yeniden uygulanıyor`);
      setBrightness(target);
    }
  }
}

function getScreenState() {
  return new Promise((resolve) => {
    // Manuel olarak veya zamanlayıcıyla kapatıldıysa kesinlikle KAPALI dön
    if (manualScreenOff || !screenStateInMemory) {
      resolve(false);
      return;
    }
    if (process.platform === "darwin") {
      resolve(screenStateInMemory);
      return;
    }
    const xauth = path.join(os.homedir(), ".Xauthority");
    require("child_process").exec("xset q", { env: { ...process.env, DISPLAY: ":0", XAUTHORITY: xauth } }, (error, stdout) => {
      if (error || !stdout) {
        resolve(screenStateInMemory);
        return;
      }
      if (stdout.includes("Monitor is Off")) {
        screenStateInMemory = false;
        resolve(false);
      } else {
        resolve(screenStateInMemory);
      }
    });
  });
}

function setScreenState(active, quiet) {
  return new Promise((resolve) => {
    screenStateInMemory = active;
    const payload = `event: screen\ndata: ${JSON.stringify({ active })}\n\n`;
    for (const c of sseClients) {
      try { c.write(payload); } catch {}
    }
    if (process.platform === "darwin") {
      if (!quiet) console.log(`[Screen] macOS Mock: Ekran ${active ? "AÇILDI" : "KAPATILDI"}`);
      resolve(true);
      return;
    }
    const state = active ? "on" : "off";
    const xauth = path.join(os.homedir(), ".Xauthority");
    // Ekran kapatılırken donanımsal backlight sıfırlanır (ışık tamamen söner).
    // Ekran açılırken yalnız DPMS açılır; parlaklık geri çağrıda o anki hedefe (gündüz/gece) göre verilir.
    // (Eskiden burada "son uygulanan" değer yazılıyordu: sabah açılışta gecenin %15'i, aynı anda
    // gönderilen %100 komutunu ezip ekranı gün boyu karanlık bırakıyordu.)
    const cmd = active
      ? `xset dpms force on && xset s off && xset dpms 0 0 0`
      : `brightnessctl set 0 2>/dev/null || true; xset +dpms && xset dpms force off`;
    require("child_process").exec(cmd, { env: { ...process.env, DISPLAY: ":0", XAUTHORITY: xauth } }, (error, stdout, stderr) => {
      if (error) {
        console.error(`[Screen] Hata (${state}):`, stderr || error.message);
        resolve(false);
      } else {
        if (!quiet) console.log(`[Screen] Başarılı (${state})`);
        if (active) {
          lastBrightnessApplied = null; // kapalıyken arka ışık 0'a çekildi: hedefi kesin yeniden uygula
          applyBrightness(currentActiveCfg);
        }
        resolve(true);
      }
    });
  });
}

let lastDesiredOn = null; // en son istenen ekran durumu (komutu sadece durum değişince çalıştır)
let lastAway = null;      // "Ev dışındayım" modunun son görülen değeri
let presenceAway = false; // telefon ev ağında görünmediği için otomatik ev dışı
let presenceLastSeen = Date.now(); // açılışta yanlış alarm olmasın diye "şimdi" ile başlar

// Telefon varlığı. iPhone uykudayken ICMP ping'e cevap vermez ama Wi-Fi çipi ARP'ye cevap verir:
// önce ping atılır (ARP çözümlemesini de tetikler), cevap yoksa birkaç saniye sonra çekirdeğin
// komşu tablosuna (Linux: ip neigh, macOS: arp) bakılır. REACHABLE ise telefon evde sayılır.
const execFileP = (cmd, args, timeout = 5000) => new Promise((resolve) => {
  require("child_process").execFile(cmd, args, { timeout }, (err, stdout) => resolve({ ok: !err, out: String(stdout || "") }));
});
async function neighborPresent(ip) {
  if (process.platform === "linux") {
    const r = await execFileP("ip", ["neigh", "show", ip]);
    return r.ok && /\b(REACHABLE|PERMANENT)\b/.test(r.out) && /lladdr/.test(r.out);
  }
  if (process.platform === "darwin") {
    const r = await execFileP("arp", ["-n", ip]);
    return r.ok && /\bat [0-9a-f]{1,2}(:[0-9a-f]{1,2}){5}\b/i.test(r.out);
  }
  return false;
}
let presenceChecking = false;
async function checkPresence() {
  const p = currentActiveCfg && currentActiveCfg.settings && currentActiveCfg.settings.presence;
  if (!p || !p.enabled || !net.isIPv4(String(p.ip || ""))) {
    if (presenceAway) { presenceAway = false; checkScreenSchedule(currentActiveCfg); }
    presenceLastSeen = Date.now();
    return;
  }
  if (presenceChecking) return;
  presenceChecking = true;
  try {
    const graceMs = Math.max(1, Math.min(120, Number(p.graceMin) || 10)) * 60000;
    const args = process.platform === "darwin" ? ["-c", "1", "-t", "2", p.ip] : ["-c", "1", "-W", "2", p.ip];
    let seen = (await execFileP("ping", args)).ok;
    if (!seen) {
      // Ayrıcalıksız UDP paketi de çekirdeğe ARP sorgusu yaptırır (ping yetkisi olmasa bile çalışır)
      try {
        const sock = require("dgram").createSocket("udp4");
        sock.on("error", () => { try { sock.close(); } catch (_) {} });
        sock.send(Buffer.from([0]), 9, p.ip, () => { try { sock.close(); } catch (_) {} });
      } catch (_) {}
      // ARP isteği çekirdek tarafından birkaç saniye içinde tamamlanır (DELAY → PROBE → REACHABLE/FAILED)
      await new Promise((r) => setTimeout(r, 4000));
      seen = await neighborPresent(p.ip);
    }
    if (seen) presenceLastSeen = Date.now();
    const shouldBeAway = Date.now() - presenceLastSeen > graceMs;
    if (shouldBeAway !== presenceAway) {
      presenceAway = shouldBeAway;
      console.log(`[Presence] Telefon ${p.ip} ${shouldBeAway ? "yok" : "geri geldi"} — otomatik ev dışı ${shouldBeAway ? "AÇIK" : "KAPALI"}`);
      checkScreenSchedule(currentActiveCfg);
    }
  } finally { presenceChecking = false; }
}
setInterval(() => { checkPresence().catch((e) => console.warn("[Presence]", e.message)); }, 30000);
function checkScreenSchedule(cfg) {
  currentActiveCfg = cfg;
  const screenCfg = cfg && cfg.settings && cfg.settings.screen;
  const scheduleOn = !!(screenCfg && screenCfg.scheduleEnabled);
  // İstenen durum: zamanlama kapalıysa hep AÇIK; açıksa off-penceresi [turnOffTime, turnOnTime) dışındaysa AÇIK.
  const desiredOn = !scheduleOn || !inTimeWindow(screenCfg.turnOffTime, screenCfg.turnOnTime);

  // Ev dışındayım modu: ekran kapalı tutulur, zamanlama ve parlaklık devre dışı kalır.
  const away = !!(cfg && cfg.settings && cfg.settings.away) || presenceAway;
  if (away !== lastAway) {
    const prevAway = lastAway;
    lastAway = away;
    if (away) {
      console.log("[Away] Ev dışı modu AÇIK — ekran kapatılıyor");
      manualScreenOff = true;
      lastDesiredOn = null;
      setScreenState(false, false);
    } else if (prevAway !== null) {
      // Eve dönüldü: zamanlamanın istediği duruma getir
      console.log(`[Away] Ev dışı modu KAPALI — ekran ${desiredOn ? "açılıyor" : "zamanlama gereği kapalı kalıyor"}`);
      manualScreenOff = !desiredOn;
      lastDesiredOn = scheduleOn ? desiredOn : null;
      setScreenState(desiredOn, false);
    }
  }
  if (away) return;

  let turningOn = false; // bu turda ekran açılıyorsa parlaklığı setScreenState'in geri çağrısı verir
  if (scheduleOn) {
    const changed = desiredOn !== lastDesiredOn;
    if (changed) {
      // Gerçek bir zaman sınırı geçildiyse (örn. sabah açılış saati geldiyse) manuel kilidi kaldır
      if (lastDesiredOn !== null) {
        manualScreenOff = !desiredOn;
      }
      lastDesiredOn = desiredOn;
      if (!manualScreenOff || !desiredOn) {
        console.log(`[Schedule] Ekran ${desiredOn ? "AÇIK" : "KAPALI"} olmalı — uygulanıyor`);
        turningOn = desiredOn;
        setScreenState(desiredOn, false);
      }
    }
  } else {
    // Zamanlama, ekran zamanlayıcıyla kapalıyken devre dışı bırakıldıysa ekranı geri aç
    // (zamanlayıcının kapattığı ekranda manualScreenOff da true olur; ikisi ayırt edilemediği için birlikte sıfırlanır)
    if (lastDesiredOn === false) {
      console.log("[Schedule] Zamanlama kapatıldı — ekran açılıyor");
      manualScreenOff = false;
      turningOn = true;
      setScreenState(true, false);
    }
    lastDesiredOn = null;
  }

  // Ekran KAPALI ise parlaklık (xrandr) uygulama — xrandr ekranı uyandırır.
  if (desiredOn && screenStateInMemory && !manualScreenOff && !turningOn) {
    applyBrightness(cfg);
  }
}

function updateScreenSchedule(cfg) {
  currentActiveCfg = cfg;
  if (screenScheduleInterval) { clearInterval(screenScheduleInterval); screenScheduleInterval = null; }
  checkScreenSchedule(cfg);              // başlangıçta hemen doğru durumu uygula (parlaklık + ekran)
  // Dakikada iki kez kontrol: sadece durum değiştiğinde komut gönderir (gereksiz işlemci yükü yapmaz)
  screenScheduleInterval = setInterval(() => checkScreenSchedule(currentActiveCfg), 30000);
}

// Sunucu başlangıcında config'den zamanlamayı yükle
try {
  if (fs.existsSync(CONFIG_PATH)) {
    const initialCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    updateScreenSchedule(initialCfg);
  }
} catch (e) {
  console.error("Zamanlama başlangıç hatası:", e);
}

/* ---------- Sunucu ---------- */
function handleRequest(req, res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cache-Control", "no-store");
  let url;
  try { url = new URL(req.url, "http://localhost"); } catch { return send(res, 400, "Geçersiz istek"); }
  const p = url.pathname;

  // Sunucu yalnız ev ağına hizmet verir (port yönlendirme açılsa bile dışarıya veri/anahtar sızmaz)
  if (!isPrivateReq(req)) return send(res, 403, "Yasak");
  if (!isAllowedHost(req)) return send(res, 421, "Bilinmeyen Host");

  // --- API ---
  // Ayna sayfasının kalp atışı (donmuş/beyaz sayfa tespiti için)
  if (p === "/api/heartbeat" && req.method === "POST") {
    readRequestBody(req, 2000, (err, body) => {
      let info = {};
      try { info = JSON.parse(body || "{}") || {}; } catch (_) {}
      pageHeartbeat = {
        at: Date.now(),
        uptimeSec: Number(info.uptimeSec) || 0,
        jsErrors: Number(info.jsErrors) || 0,
        visible: info.visible !== false,
        ip: clientIp(req)
      };
      sendJson(res, 200, { ok: true });
    });
    return;
  }

  // Sağlık özeti: kiosk-watchdog.sh ve Uptime Kuma kullanır
  if (p === "/api/health" && req.method === "GET") {
    return sendJson(res, 200, healthSnapshot());
  }

  if (p === "/api/config" && req.method === "GET") {
    try {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      if (cfg.settings && cfg.settings.pharmacy) delete cfg.settings.pharmacy.apiKey;
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
      return sendJson(res, 200, cfg);
    } catch { return sendJson(res, 500, { error: "Yapılandırma okunamadı" }); }
  }

  if (p === "/api/config" && req.method === "POST") {
    if (!isAuthorizedAdmin(req)) return sendJson(res, 401, { error: "Yönetici anahtarı gerekli" });
    readRequestBody(req, 1e6, (bodyError, body) => {
      if (bodyError) return sendJson(res, bodyError.message === "BODY_TOO_LARGE" ? 413 : 400, { error: bodyError.message === "BODY_TOO_LARGE" ? "İstek çok büyük" : "İstek okunamadı" });
      try {
        const cfg = JSON.parse(body);
        if (!cfg || typeof cfg.layouts !== "object") {
          return send(res, 400, JSON.stringify({ error: "Geçersiz config yapısı" }), MIME[".json"]);
        }
        if (!cfg.weekPlan || typeof cfg.weekPlan !== "object") {
          cfg.weekPlan = {};
        }
        const pharmacy = cfg.settings && cfg.settings.pharmacy;
        if (pharmacy) {
          if (typeof pharmacy.apiKey === "string" && pharmacy.apiKey.trim()) {
            const nextSecrets = { ...SECRETS, pharmacy_api_key: pharmacy.apiKey.trim() };
            saveSecrets(nextSecrets);
            SECRETS = nextSecrets;
          }
          delete pharmacy.apiKey;
        }
        const prevSettings = (currentActiveCfg && currentActiveCfg.settings) || {};
        const nextSettings = cfg.settings || {};
        const prevNmJson = JSON.stringify(prevSettings.nightMode || {});
        const nextNmJson = JSON.stringify(nextSettings.nightMode || {});
        if (prevNmJson !== nextNmJson) {
          manualBrightnessOverride = null;
          lastBrightnessApplied = null;
        } else if (nextSettings.brightness != null && nextSettings.brightness !== prevSettings.brightness) {
          manualBrightnessOverride = Number(nextSettings.brightness);
          lastBrightnessApplied = null;
        }
        const json = JSON.stringify(cfg, null, 2);
        snapshotConfig(json);                 // önceki sürüm geçmişe (admin → Geri al)
        const tmp = CONFIG_PATH + ".tmp";
        fs.writeFileSync(tmp, json);          // atomik yazma: önce tmp,
        fs.renameSync(tmp, CONFIG_PATH);      // sonra yerine taşı
        for (const key of cache.keys()) {
          if (key.startsWith("pharmacy:") || key.startsWith("finance") || key.startsWith("gold")) {
            cache.delete(key);
          }
        }
        broadcastConfig(JSON.stringify(cfg));
        updateScreenSchedule(cfg);
        send(res, 200, JSON.stringify({ ok: true, clients: sseClients.size }), MIME[".json"]);
      } catch (e) {
        send(res, 400, JSON.stringify({ error: "JSON ayrıştırılamadı" }), MIME[".json"]);
      }
    });
    return;
  }

  // Ayar geçmişi: her kayıttan önceki son 20 sürüm
  if (p === "/api/config/history" && req.method === "GET") {
    return sendJson(res, 200, { items: listConfigHistory() });
  }

  if (p === "/api/config/restore" && req.method === "POST") {
    if (!isAuthorizedAdmin(req)) return sendJson(res, 401, { error: "Yönetici anahtarı gerekli" });
    readRequestBody(req, 2000, (bodyError, body) => {
      if (bodyError) return sendJson(res, 400, { error: "İstek okunamadı" });
      try {
        const id = String(JSON.parse(body).id || "");
        if (!/^[0-9TZ-]{15,30}\.json$/.test(id)) return sendJson(res, 400, { error: "Geçersiz sürüm" });
        const file = path.join(CONFIG_HISTORY_DIR, id);
        if (!fs.existsSync(file)) return sendJson(res, 404, { error: "Sürüm bulunamadı" });
        const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!cfg || typeof cfg.layouts !== "object") return sendJson(res, 400, { error: "Sürüm bozuk" });
        const json = JSON.stringify(cfg, null, 2);
        snapshotConfig(json); // geri almayı da geri alabilmek için şimdiki hâli sakla
        const tmp = CONFIG_PATH + ".tmp";
        fs.writeFileSync(tmp, json);
        fs.renameSync(tmp, CONFIG_PATH);
        broadcastConfig(JSON.stringify(cfg));
        updateScreenSchedule(cfg);
        sendJson(res, 200, { ok: true, restored: id, clients: sseClients.size });
      } catch (e) {
        sendJson(res, 400, { error: "Geri yüklenemedi" });
      }
    });
    return;
  }

  if (p === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
    });
    res.write(":connected\n\n");
    res.write(`event: screen\ndata: ${JSON.stringify({ active: screenStateInMemory })}\n\n`);
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

  if (p === "/api/system") {
    const temp = cpuTemp();

    let diskFreeGB = null, diskTotalGB = null, diskPct = null;
    try {
      if (typeof fs.statfsSync === "function") {
        const st = fs.statfsSync("/");
        diskTotalGB = Math.round((st.blocks * st.bsize) / (1024 * 1024 * 1024));
        diskFreeGB = Math.round((st.bavail * st.bsize) / (1024 * 1024 * 1024));
        if (diskTotalGB > 0) {
          diskPct = Math.round(((diskTotalGB - diskFreeGB) / diskTotalGB) * 100);
        }
      }
    } catch (_) {}

    const ipAddr = localIp();

    const availBytes = availableMemBytes();
    const totalMem = Math.round(os.totalmem() / 1048576);
    const freeMem = Math.round(availBytes / 1048576);
    const usedMem = totalMem - freeMem;
    const totalMemGB = (os.totalmem() / (1024 * 1024 * 1024)).toFixed(1);
    const freeMemGB = (availBytes / (1024 * 1024 * 1024)).toFixed(1);
    const usedMemGB = (parseFloat(totalMemGB) - parseFloat(freeMemGB)).toFixed(1);

    const upSec = Math.round(os.uptime());
    const upDays = Math.floor(upSec / 86400);
    const upHours = Math.floor((upSec % 86400) / 3600);
    const upMins = Math.floor((upSec % 3600) / 60);
    let uptimeStr = "";
    if (upDays > 0) uptimeStr = `${upDays}g ${upHours}sa`;
    else if (upHours > 0) uptimeStr = `${upHours}sa ${upMins}dk`;
    else uptimeStr = `${upMins}dk`;

    return send(res, 200, JSON.stringify({
      cpu: cpuPercent(),
      cores: os.cpus().length,
      temp: temp,
      ram: ramPercent(),
      usedMem: usedMem,
      totalMem: totalMem,
      usedMemGB: usedMemGB,
      totalMemGB: totalMemGB,
      freeMemGB: freeMemGB,
      diskPct: diskPct,
      diskFreeGB: diskFreeGB,
      diskTotalGB: diskTotalGB,
      uptime: upSec,
      uptimeStr: uptimeStr,
      ip: ipAddr,
      load: os.loadavg()[0].toFixed(2),
      diskHealth: diskHealthCached()
    }), MIME[".json"]);
  }

  // Ayna tarayıcısını yeniden yüklet (SSE üzerinden reload komutu gönderir)
  if (p === "/api/system/reload" && req.method === "POST") {
    if (!isAuthorizedAdmin(req)) return sendJson(res, 401, { error: "Yönetici anahtarı gerekli" });
    const payload = `event: reload\ndata: reload\n\n`;
    for (const r of sseClients) r.write(payload);
    sendJson(res, 200, { ok: true, clients: sseClients.size });
    return;
  }

  // Ayna tarayıcısının kendi durumunu (ör. WebGL / Liquid Glass) günlüğe yazması için küçük bildirim noktası.
  // Yalnızca yerel ağdan, yalnızca günlüğe yazar (disk/ayar değişmez), gövde 2 KB ile sınırlı.
  if (p === "/api/client-info" && req.method === "POST") {
    readRequestBody(req, 2048, (err, body) => {
      if (!err) console.log("[ClientInfo]", String(body).replace(/[\r\n]+/g, " ").slice(0, 400));
      res.writeHead(204); res.end();
    });
    return;
  }

  // --- EKRAN DURUMU ---
  if (p === "/api/system/screen" && req.method === "GET") {
    getScreenState().then((active) => {
      sendJson(res, 200, { active });
    });
    return;
  }

  if (p === "/api/system/screen" && req.method === "POST") {
    if (!isAuthorizedAdmin(req)) return sendJson(res, 401, { error: "Yönetici anahtarı gerekli" });
    readRequestBody(req, 1000, (bodyError, body) => {
      if (bodyError) return sendJson(res, bodyError.message === "BODY_TOO_LARGE" ? 413 : 400, { error: bodyError.message === "BODY_TOO_LARGE" ? "İstek çok büyük" : "İstek okunamadı" });
      try {
        const data = JSON.parse(body);
        const active = !!data.active;
        manualScreenOff = !active;
        setScreenState(active).then((success) => {
          sendJson(res, 200, { ok: success, active });
        });
      } catch (e) {
        sendJson(res, 400, { error: "Geçersiz veri" });
      }
    });
    return;
  }

  // Aynaya kod gönder — yalnızca cihazın kendisinden (localhost); bash çalıştırır
  if (p === "/api/system/deploy" && req.method === "POST") {
    if (!isLocalReq(req)) return sendJson(res, 403, { error: "Sadece localhost" });
    if (!isAuthorizedAdmin(req)) return sendJson(res, 401, { error: "Yönetici anahtarı gerekli" });
    const { exec } = require("child_process");
    const scriptPath = path.join(ROOT, "..", "deploy", "deploy-to-lenovo.sh");
    console.log(`[Deploy] Executing deployment script: ${scriptPath}`);
    exec(`bash "${scriptPath}"`, (error, stdout, stderr) => {
      if (error) {
        console.error("[Deploy] Error executing script:", error);
        return sendJson(res, 500, { ok: false, error: error.message, stderr });
      }
      console.log("[Deploy] Script stdout:", stdout);
      sendJson(res, 200, { ok: true, stdout });
    });
    return;
  }

  // Birleşik Finans Verisi (USD, EUR, GBP, Altın, Kripto + Sparkline Grafikleri)
  if (p === "/api/finance") {
    return apiProxy(res, "finance", 3 * 60 * 1000, async () => {
      let gRes = null, fxRes = null, eurRes = null, gbpRes = null, btcRes = null;
      try {
        // Yahoo ara sıra tek bir sembolde hata/hız sınırı döndürür; bir kez yeniden dene
        const yahoo = (sym) => getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${sym}?interval=15m&range=1d`)
          .catch(() => new Promise((r) => setTimeout(r, 1500)).then(() => getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${sym}?interval=15m&range=1d`)));
        const [g, fx, eur, gbp, btc] = await Promise.allSettled(
          ["GC=F", "USDTRY=X", "EURTRY=X", "GBPTRY=X", "BTC-USD"].map(yahoo));
        if (g.status === "rejected") console.warn("[Finance] Altın (GC=F) alınamadı:", g.reason && g.reason.message);
        if (g.status === "fulfilled") gRes = g.value?.chart?.result?.[0];
        if (fx.status === "fulfilled") fxRes = fx.value?.chart?.result?.[0];
        if (eur.status === "fulfilled") eurRes = eur.value?.chart?.result?.[0];
        if (gbp.status === "fulfilled") gbpRes = gbp.value?.chart?.result?.[0];
        if (btc.status === "fulfilled") btcRes = btc.value?.chart?.result?.[0];
      } catch (_) {}

      const extractSpark = (resObj, curVal) => {
        const raw = (resObj?.indicators?.quote?.[0]?.close || []).filter(v => v != null && !isNaN(v));
        if (raw.length < 2) return []; // veri yoksa uydurma eğri üretme
        const out = [];
        const step = Math.max(1, Math.floor(raw.length / 16));
        for (let i = 0; i < raw.length; i += step) {
          out.push(Math.round(raw[i] * 1000) / 1000);
        }
        if (curVal) out.push(Math.round(curVal * 1000) / 1000);
        return out;
      };

      let ounceUsd = gRes?.meta?.regularMarketPrice || null;
      let usdtry = fxRes?.meta?.regularMarketPrice || null;
      let eurtry = eurRes?.meta?.regularMarketPrice || null;
      let gbptry = gbpRes?.meta?.regularMarketPrice || null;

      // Frankfurter yedeği
      if (!usdtry || !eurtry || !gbptry) {
        try {
          const frankfurter = await getJson("https://api.frankfurter.dev/v1/latest?base=TRY&symbols=USD,EUR,GBP");
          if (frankfurter?.rates) {
            if (!usdtry && frankfurter.rates.USD) usdtry = 1 / frankfurter.rates.USD;
            if (!eurtry && frankfurter.rates.EUR) eurtry = 1 / frankfurter.rates.EUR;
            if (!gbptry && frankfurter.rates.GBP) gbptry = 1 / frankfurter.rates.GBP;
          }
        } catch (_) {}
      }

      let gramTry = null, quarterTry = null, changePct = 0, sparkline = [];
      if (ounceUsd && usdtry) {
        gramTry = (ounceUsd / 31.1035) * usdtry;
        quarterTry = gramTry * QUARTER_GOLD_GRAMS;
        const gPrev = gRes?.meta?.previousClose || ounceUsd;
        const fxPrev = fxRes?.meta?.previousClose || usdtry;
        const gramPrev = (gPrev / 31.1035) * fxPrev;
        changePct = gramPrev ? ((gramTry - gramPrev) / gramPrev) * 100 : 0;

        // Altın (COMEX) ve USDTRY farklı saatlerde işlem görür: dizi sırasıyla değil,
        // zaman damgasına göre eşlenir (her altın noktası için o ana kadarki son kur).
        // Yeni seans başında 1 günlük veride 2-3 nokta olur: son 24 saati 2 günlük veriden al
        let gSpark = gRes, fxSpark = fxRes;
        if ((gRes?.timestamp || []).length < 12) {
          try {
            const [g2, f2] = await Promise.all(["GC=F", "USDTRY=X"].map((sym) =>
              getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${sym}?interval=30m&range=2d`)));
            const cut = Date.now() / 1000 - 24 * 3600;
            const trim = (r) => {
              const x = r?.chart?.result?.[0]; if (!x || !x.timestamp) return null;
              const idx = x.timestamp.map((t, i) => (t >= cut ? i : -1)).filter((i) => i >= 0);
              return { timestamp: idx.map((i) => x.timestamp[i]), indicators: { quote: [{ close: idx.map((i) => x.indicators.quote[0].close[i]) }] } };
            };
            gSpark = trim(g2) || gRes; fxSpark = trim(f2) || fxRes;
          } catch (_) {}
        }
        const gTs = gSpark?.timestamp || [], gQ = gSpark?.indicators?.quote?.[0]?.close || [];
        const fTs = fxSpark?.timestamp || [], fQ = fxSpark?.indicators?.quote?.[0]?.close || [];
        const fxSeries = fTs.map((t, i) => [t, fQ[i]]).filter(([, v]) => v != null && !isNaN(v));
        const joined = [];
        let j = 0, lastFx = fxSeries.length ? null : usdtry;
        for (let i = 0; i < gTs.length; i++) {
          const gv = gQ[i];
          if (gv == null || isNaN(gv)) continue;
          while (j < fxSeries.length && fxSeries[j][0] <= gTs[i]) lastFx = fxSeries[j++][1];
          const fx = lastFx != null ? lastFx : (fxSeries[0] ? fxSeries[0][1] : usdtry);
          if (fx) joined.push((gv / 31.1035) * fx);
        }
        const stepG = Math.max(1, Math.floor(joined.length / 16));
        for (let i = 0; i < joined.length; i += stepG) sparkline.push(Math.round(joined[i] * 10) / 10);
        if (!sparkline.includes(Math.round(gramTry * 10) / 10)) sparkline.push(Math.round(gramTry * 10) / 10);
      }

      let cryptoQuotes = {};
      try {
        const binanceCoins = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "AVAXUSDT", "BNBUSDT", "DOGEUSDT", "ADAUSDT", "DOTUSDT", "LINKUSDT", "TONUSDT"];
        const bData = await getJson(`https://api.binance.com/api/v3/ticker/24hr?symbols=${encodeURIComponent(JSON.stringify(binanceCoins))}`);
        if (Array.isArray(bData)) {
          const symbolMap = {
            BTCUSDT: { id: "bitcoin", name: "Bitcoin", symbol: "BTC" },
            ETHUSDT: { id: "ethereum", name: "Ethereum", symbol: "ETH" },
            SOLUSDT: { id: "solana", name: "Solana", symbol: "SOL" },
            XRPUSDT: { id: "ripple", name: "XRP (Ripple)", symbol: "XRP" },
            AVAXUSDT: { id: "avalanche-2", name: "Avalanche", symbol: "AVAX" },
            BNBUSDT: { id: "binancecoin", name: "BNB", symbol: "BNB" },
            DOGEUSDT: { id: "dogecoin", name: "Dogecoin", symbol: "DOGE" },
            ADAUSDT: { id: "cardano", name: "Cardano", symbol: "ADA" },
            DOTUSDT: { id: "polkadot", name: "Polkadot", symbol: "DOT" },
            LINKUSDT: { id: "chainlink", name: "Chainlink", symbol: "LINK" },
            TONUSDT: { id: "toncoin", name: "Toncoin", symbol: "TON" }
          };
          for (const item of bData) {
            const meta = symbolMap[item.symbol];
            if (meta) {
              const p = parseFloat(item.lastPrice);
              const chg = parseFloat(item.priceChangePercent);
              cryptoQuotes[meta.id] = {
                usd: p,
                usd_24h_change: chg,
                name: meta.name,
                symbol: meta.symbol
              };
            }
          }
          // Gerçek 24 saatlik trend çizgisi (saatlik kapanışlar)
          await Promise.allSettled(Object.entries(symbolMap).map(async ([sym, meta]) => {
            if (!cryptoQuotes[meta.id]) return;
            const k = await getJson(`https://api.binance.com/api/v3/klines?symbol=${sym}&interval=1h&limit=24`);
            const closes = Array.isArray(k) ? k.map((row) => parseFloat(row[4])).filter(Number.isFinite) : [];
            if (closes.length > 1) cryptoQuotes[meta.id].sparkline = closes;
          }));
        }
      } catch (_) {}

      try {
        const cg = await getJson("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,solana,ripple,avalanche-2,binancecoin,dogecoin,cardano,polkadot,chainlink,toncoin&vs_currencies=usd&include_24hr_change=true");
        if (cg) {
          for (const [k, v] of Object.entries(cg)) {
            if (!cryptoQuotes[k]) cryptoQuotes[k] = v;
          }
        }
      } catch (_) {}

      if (btcRes?.meta?.regularMarketPrice) {
        const btcPrice = btcRes.meta.regularMarketPrice;
        const btcPrev = btcRes.meta.previousClose || btcPrice;
        const btcChg = btcPrev ? ((btcPrice - btcPrev) / btcPrev) * 100 : 0;
        if (!cryptoQuotes.bitcoin) cryptoQuotes.bitcoin = { usd: btcPrice, usd_24h_change: btcChg };
        if (!cryptoQuotes.bitcoin.sparkline) cryptoQuotes.bitcoin.sparkline = extractSpark(btcRes, btcPrice);
      }

      let usdChange = 0;
      if (usdtry && fxRes?.meta?.previousClose) {
        usdChange = Math.round(((usdtry - fxRes.meta.previousClose) / fxRes.meta.previousClose) * 10000) / 100;
      }
      let eurChange = 0;
      if (eurtry && eurRes?.meta?.previousClose) {
        eurChange = Math.round(((eurtry - eurRes.meta.previousClose) / eurRes.meta.previousClose) * 10000) / 100;
      }
      let gbpChange = 0;
      if (gbptry && gbpRes?.meta?.previousClose) {
        gbpChange = Math.round(((gbptry - gbpRes.meta.previousClose) / gbpRes.meta.previousClose) * 10000) / 100;
      }

      const fresh = {
        usd: usdtry ? { rate: Math.round(usdtry * 100) / 100, changePct: usdChange, sparkline: extractSpark(fxRes, usdtry) } : null,
        eur: eurtry ? { rate: Math.round(eurtry * 100) / 100, changePct: eurChange, sparkline: extractSpark(eurRes, eurtry) } : null,
        gbp: gbptry ? { rate: Math.round(gbptry * 100) / 100, changePct: gbpChange, sparkline: extractSpark(gbpRes, gbptry) } : null,
        gold_gram: gramTry ? {
          rate: Math.round(gramTry),
          changePct: Math.round(changePct * 100) / 100,
          sparkline
        } : null,
        gold_quarter: quarterTry ? {
          rate: Math.round(quarterTry),
          changePct: Math.round(changePct * 100) / 100,
          sparkline: sparkline.map(v => Math.round(v * QUARTER_GOLD_GRAMS * 10) / 10)
        } : null,
        crypto: cryptoQuotes
      };
      // Bir kaynak anlık düşerse (ağ kesintisi, Yahoo hız sınırı) o kalem null gelir ve 3 dk boyunca
      // aynada "—" kalırdı. Son başarılı değer 6 saate kadar korunur; hiçbiri yoksa hata atılır
      // ki apiProxy süresi geçmiş cache'i versin.
      const now = Date.now();
      for (const k of ["usd", "eur", "gbp", "gold_gram", "gold_quarter"]) {
        if (fresh[k]) lastGoodFinance[k] = { at: now, v: fresh[k] };
        else if (lastGoodFinance[k] && now - lastGoodFinance[k].at < 6 * 3600 * 1000) fresh[k] = lastGoodFinance[k].v;
      }
      if (Object.keys(fresh.crypto).length) lastGoodFinance.crypto = { at: now, v: fresh.crypto };
      else if (lastGoodFinance.crypto && now - lastGoodFinance.crypto.at < 6 * 3600 * 1000) fresh.crypto = lastGoodFinance.crypto.v;
      if (!fresh.usd && !fresh.gold_gram && !Object.keys(fresh.crypto).length) throw new Error("Finans kaynaklarına ulaşılamadı");
      return fresh;
    }, { swr: true });
  }

  // Ortak hava durumu: tüm widget'lar (hava, giysi önerisi, gün doğumu, brif) tek Open-Meteo çağrısını paylaşır.
  // Yanıt Open-Meteo biçimindedir (istemci kodu aynı alanları okur); 10 dk önbellek, kaynak düşerse eski veri.
  if (p === "/api/weather") {
    const lat = Number(url.searchParams.get("lat")), lon = Number(url.searchParams.get("lon"));
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      return sendJson(res, 400, { error: "Geçersiz konum" });
    }
    const unitF = url.searchParams.get("unit") === "f";
    const la = lat.toFixed(3), lo = lon.toFixed(3);
    return apiProxy(res, `weather:${la},${lo}:${unitF ? "f" : "c"}`, 10 * 60 * 1000, async () => {
      const q = `https://api.open-meteo.com/v1/forecast?latitude=${la}&longitude=${lo}` +
        `&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m,is_day,precipitation` +
        `&hourly=temperature_2m,weather_code,precipitation_probability,precipitation,is_day` +
        `&daily=temperature_2m_max,temperature_2m_min,weather_code,precipitation_probability_max,sunrise,sunset` +
        `&timezone=auto&forecast_days=6` + (unitF ? "&temperature_unit=fahrenheit&wind_speed_unit=mph" : "");
      const d = await getJson(q);
      if (!d || !d.current || !d.daily) throw new Error("Open-Meteo yanıtı eksik");
      return d;
    }, { swr: true });
  }

  // Yerel RSS Haber ayrıştırıcı (rss2json proxy bağımlılığını kaldırır)
  if (p === "/api/news") {
    const feed = url.searchParams.get("feed") || "https://feeds.bbci.co.uk/turkce/rss.xml";
    return apiProxy(res, `news:${feed}`, 10 * 60 * 1000, async () => {
      // Yerel ağ adreslerine (AdGuard, modem vb.) istek atılmasın — yalnız genel https adresleri
      // Yönlendirmeler elle izlenir: her adımdaki adres de yeniden doğrulanır (en fazla 3 adım)
      const resXml = await safeFetchText(feed, { maxBytes: 3 * 1024 * 1024 });
      if (resXml.status < 200 || resXml.status >= 300) throw new Error("RSS HTTP " + resXml.status);
      const text = resXml.text;
      const items = [];
      const itemBlocks = text.split(/<item[\s>]/i).slice(1);
      for (const block of itemBlocks) {
        const itemContent = block.split(/<\/item>/i)[0];
        const titleMatch = itemContent.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
        if (titleMatch) {
          const title = unescapeXml(titleMatch[1]).trim();
          if (title && !items.includes(title)) items.push(title);
        }
        if (items.length >= 10) break;
      }
      return { items };
    });
  }

  // AdGuard Home Canlı İstatistikler (Reklam Kalkanı)
  if (p === "/api/adguard/stats") {
    return apiProxy(res, "adguard_stats", 15 * 1000, async () => {
      try {
        // Kimlik bilgileri secrets.json'da: "adguard_user", "adguard_pass" (ve isteğe bağlı "adguard_url")
        const user = SECRETS.adguard_user, pass = SECRETS.adguard_pass;
        if (!user || !pass) throw new Error("secrets.json içinde adguard_user / adguard_pass yok");
        const base = SECRETS.adguard_url || "http://127.0.0.1:3000";
        const authHeader = "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");
        const r = await fetchWithTimeout(`${base}/control/stats`, {
          headers: { "Authorization": authHeader, ...UA }
        }, 3000);
        let data;
        try {
          if (!r.response.ok) throw new Error("AdGuard HTTP " + r.response.status);
          data = await r.response.json();
        } finally { r.clear(); }
        const queries = data.num_dns_queries || 0;
        const blocked = data.num_blocked_filtering || 0;
        const pct = queries > 0 ? (blocked / queries * 100).toFixed(1) : "0.0";
        const clientsCount = Array.isArray(data.top_clients) ? data.top_clients.length : 0;
        return {
          ok: true,
          queries,
          blocked,
          blockPercentage: pct,
          clientsCount,
          processingTimeMs: Math.round((data.avg_processing_time || 0) * 1000)
        };
      } catch (err) {
        return { ok: false, error: err.message, queries: 0, blocked: 0, blockPercentage: "0.0", clientsCount: 0 };
      }
    });
  }

  // Son depremler: Kandilli/AFAD (orhanaydogdu API)
  if (p === "/api/quake") {
    return apiProxy(res, "quake", 5 * 60 * 1000, async () => {
      const d = await getJson("https://api.orhanaydogdu.com.tr/deprem/kandilli/live");
      const list = (d.result || []).slice(0, 5).map((x) => ({
        mag: x.mag, title: x.title, date: x.date_time, depth: x.depth,
      }));
      return { list };
    });
  }

  // Tarihte bugün: Wikipedia (TR/EN) onthisday
  if (p === "/api/today") {
    const lang = url.searchParams.get("lang") === "en" ? "en" : "tr";
    const mm = String(new Date().getMonth() + 1).padStart(2, "0");
    const dd = String(new Date().getDate()).padStart(2, "0");
    return apiProxy(res, `today-${lang}-${mm}-${dd}`, 6 * 60 * 60 * 1000, async () => {
      const d = await getJson(
        `https://api.wikimedia.org/feed/v1/wikipedia/${lang}/onthisday/events/${mm}/${dd}`
      );
      const list = (d.events || []).slice(0, 8).map((e) => ({ year: e.year, text: e.text }));
      return { list };
    });
  }

  // Rota: TomTom trafikli rota/süre (anahtar sunucuda kalır). from/to query'den gelir.
  if (p === "/api/route") {
    const rawCoords = ["fromLat", "fromLon", "toLat", "toLon"].map((key) => url.searchParams.get(key));
    const [fromLat, fromLon, toLat, toLon] = rawCoords.map(Number);
    const mode = url.searchParams.get("mode") === "pedestrian" ? "pedestrian" : "car";
    if (rawCoords.some((value) => value == null || value.trim() === "") || ![fromLat, fromLon, toLat, toLon].every(Number.isFinite) ||
        Math.abs(fromLat) > 90 || Math.abs(toLat) > 90 || Math.abs(fromLon) > 180 || Math.abs(toLon) > 180) {
      return sendJson(res, 400, { error: "geçersiz koordinat" });
    }
    if (!SECRETS.tomtom) return sendJson(res, 503, { error: "TomTom anahtarı yok" });
    const key = `route:${mode}:${fromLat},${fromLon}:${toLat},${toLon}`;
    return apiProxy(res, key, 2 * 60 * 1000, async () => {
      const u = `https://api.tomtom.com/routing/1/calculateRoute/${fromLat},${fromLon}:${toLat},${toLon}/json` +
        `?key=${SECRETS.tomtom}&traffic=true&travelMode=${mode}&computeTravelTimeFor=all`;
      const d = await getJson(u);
      if (!d || !Array.isArray(d.routes) || !d.routes.length) throw new Error("Rota bulunamadı");
      const r = d.routes[0], s = r.summary;
      const points = [];
      for (const leg of r.legs) for (const pt of leg.points) points.push([pt.latitude, pt.longitude]);
      return {
        durationSec: s.travelTimeInSeconds,
        noTrafficSec: s.noTrafficTravelTimeInSeconds,
        delaySec: s.trafficDelayInSeconds || 0,
        lengthM: s.lengthInMeters,
        points,
      };
    });
  }

  // TomTom trafik akış karosu proxy'si — anahtar sunucuda kalır, tarayıcıya sızmaz.
  // Leaflet /api/ttile?z=..&x=..&y=.. çağırır; 5 dk cache (trafik tazeliği yeterli, kota dostu).
  if (p === "/api/ttile") {
    const z = parseInt(url.searchParams.get("z"), 10);
    const x = parseInt(url.searchParams.get("x"), 10);
    const y = parseInt(url.searchParams.get("y"), 10);
    if (!SECRETS.tomtom) return send(res, 404, "yok");
    if (isNaN(z) || isNaN(x) || isNaN(y) || z < 7 || z > 17 || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) return send(res, 400, "geçersiz karo");
    const key = `ttile:${z}/${x}/${y}`;
    const hit = tileCache.get(key);
    if (hit && hit.exp > Date.now()) {
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "max-age=300" });
      return res.end(hit.data);
    }
    (async () => {
      let request;
      try {
        const u = `https://api.tomtom.com/traffic/map/4/tile/flow/relative0/${z}/${x}/${y}.png?key=${SECRETS.tomtom}`;
        request = await fetchWithTimeout(u);
        const r = request.response;
        if (!r.ok) throw new Error("HTTP " + r.status);
        const buf = Buffer.from(await r.arrayBuffer());
        tileCacheSet(key, { exp: Date.now() + 5 * 60 * 1000, data: buf });
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "max-age=300" });
        res.end(buf);
      } catch (e) {
        send(res, 502, "karo alınamadı");
      } finally { if (request) request.clear(); }
    })();
    return;
  }

  // Google Fotoğraflar Akıllı Küçültme & Yerel Önbellek Vekili
  if (p === "/api/gphoto") {
    const rawUrl = url.searchParams.get("u") || "";
    if (!rawUrl.startsWith("https://lh3.googleusercontent.com/")) {
      return sendJson(res, 400, { error: "Geçersiz Google Fotoğraf adresi" });
    }
    const cacheDir = path.join(ROOT, "photos", "gphoto_cache");
    try { fs.mkdirSync(cacheDir, { recursive: true }); } catch {}
    const safeHash = crypto.createHash("md5").update(rawUrl).digest("hex");
    const cachedFile = path.join(cacheDir, `${safeHash}.jpg`);

    if (fs.existsSync(cachedFile)) {
      try {
        const stat = fs.statSync(cachedFile);
        if (stat.size > 2000) {
          res.setHeader("Content-Type", sniffFileType(cachedFile) || "image/jpeg");
          res.setHeader("Cache-Control", "public, max-age=86400");
          return fs.createReadStream(cachedFile).pipe(res);
        }
      } catch {}
    }

    (async () => {
      let fetchRes = null;
      try {
        fetchRes = await fetchWithTimeout(rawUrl, {
          headers: {
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0",
            "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8"
          }
        }, 12000);
        if (fetchRes.response.ok) {
          const buf = Buffer.from(await fetchRes.response.arrayBuffer());
          try {
            const existing = fs.readdirSync(cacheDir);
            if (existing.length >= 60) {
              try { fs.unlinkSync(path.join(cacheDir, existing[0])); } catch {}
            }
            fs.writeFileSync(cachedFile, buf);
          } catch {}
          res.setHeader("Content-Type", sniffImageType(buf) || fetchRes.response.headers.get("content-type") || "image/jpeg");
          res.setHeader("Cache-Control", "public, max-age=86400");
          res.end(buf);
          return;
        }
        throw new Error("HTTP " + fetchRes.response.status);
      } catch (err) {
        if (res.headersSent) return res.end();
        res.writeHead(302, { Location: rawUrl });
        res.end();
      } finally {
        if (fetchRes) fetchRes.clear();
      }
    })();
    return;
  }

  // Foto slaytı: ~/mirror/photos klasöründeki görselleri ve Google Fotoğraflar albümünü listele
  if (p === "/api/photos") {
    const googleUrlParam = url.searchParams.get("googleUrl") || "";
    let googleUrl = googleUrlParam;
    if (!googleUrl) {
      try {
        const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
        for (const l of Object.values(cfg.layouts || {})) {
          if (l.widgets && l.widgets.photos && l.widgets.photos.googlePhotosUrl) {
            googleUrl = l.widgets.photos.googlePhotosUrl;
            break;
          }
        }
      } catch {}
    }

    (async () => {
      let localPhotos = [];
      try {
        const files = await fs.promises.readdir(path.join(ROOT, "photos"));
        localPhotos = files
          .filter((f) => /\.(jpe?g|png|webp|gif)$/i.test(f))
          .sort()
          .map((f) => "photos/" + f);
      } catch {}

      let googlePhotos = [];
      if (googleUrl) {
        try {
          googlePhotos = await fetchGooglePhotosAlbum(googleUrl);
        } catch (err) {
          console.warn("[Photos] Google Photos hatası:", err.message);
        }
      }

      const all = [...googlePhotos, ...localPhotos];
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      sendJson(res, 200, {
        photos: all,
        local: localPhotos,
        google: googlePhotos,
        localCount: localPhotos.length,
        googleCount: googlePhotos.length
      });
    })();
    return;
  }

  // Foto yükleme: POST /api/photos/upload?name=dosya.jpg (body: raw binary)
  if (p === "/api/photos/upload" && req.method === "POST") {
    if (!isAuthorizedAdmin(req)) return sendJson(res, 401, { error: "Yönetici anahtarı gerekli" });
    const raw = url.searchParams.get("name") || "photo.jpg";
    const ext = path.extname(raw).toLowerCase();
    if (![".jpg", ".jpeg", ".png", ".webp", ".gif"].includes(ext)) {
      return sendJson(res, 400, { error: "Desteklenmeyen format (jpg/png/webp/gif)" });
    }
    const base = path.basename(raw, ext)
      .replace(/[^\w\u00C0-\u024F\u0100-\u017F-]/g, "_")
      .replace(/_+/g, "_").slice(0, 60) || "photo";
    const safeName = Date.now() + "_" + base + ext;
    const photosDir = path.join(ROOT, "photos");
    try { fs.mkdirSync(photosDir, { recursive: true }); } catch {}
    const target = path.join(photosDir, safeName);
    const output = fs.createWriteStream(target, { flags: "wx", mode: 0o600 });
    const MAX_UPLOAD = 20 * 1024 * 1024;
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD) {
      output.destroy(); fs.unlink(target, () => {});
      res.setHeader("Connection", "close");
      sendJson(res, 413, { error: "Dosya çok büyük (max 20 MB)" });
      return req.destroy();
    }
    let size = 0;
    let finished = false;
    const fail = (code, msg) => {
      if (finished) return;
      finished = true;
      output.destroy();
      fs.unlink(target, () => {});
      res.setHeader("Connection", "close");
      sendJson(res, code, { error: msg });
      req.destroy(); // kalan gövdeyi okumaya devam etme
    };
    output.on("error", () => fail(500, "Dosya kaydedilemedi"));
    output.on("drain", () => req.resume());
    req.on("data", (chunk) => {
      if (finished) return;
      size += chunk.length;
      if (size > MAX_UPLOAD) return fail(413, "Dosya çok büyük (max 20 MB)");
      if (!output.write(chunk)) req.pause(); // disk yavaşsa belleğe yığma (backpressure)
    });
    req.on("aborted", () => { finished = true; output.destroy(); fs.unlink(target, () => {}); });
    req.on("end", () => {
      if (finished) return;
      output.end(() => {
        if (finished) return;
        // Uzantı değil içerik belirleyici: görsel olmayan dosya kabul edilmez
        if (!sniffFileType(target)) return fail(400, "Dosya geçerli bir görsel değil");
        finished = true;
        for (const c of sseClients) c.write("event: photos\ndata: updated\n\n");
        sendJson(res, 200, { ok: true, name: safeName });
      });
    });
    return;
  }

  // Foto silme: POST /api/photos/delete?name=dosya.jpg
  if (p === "/api/photos/delete" && req.method === "POST") {
    if (!isAuthorizedAdmin(req)) return sendJson(res, 401, { error: "Yönetici anahtarı gerekli" });
    const name = path.basename(url.searchParams.get("name") || "");
    if (!name) return sendJson(res, 400, { error: "Dosya adı gerekli" });
    const target = path.resolve(path.join(ROOT, "photos", name));
    if (!target.startsWith(path.resolve(ROOT, "photos"))) return sendJson(res, 403, { error: "Yasak" });
    try {
      fs.unlinkSync(target);
      for (const c of sseClients) c.write("event: photos\ndata: updated\n\n");
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 404, { error: "Dosya bulunamadı" });
    }
    return;
  }

  // Unsplash koleksiyon fotoğrafları — anahtar secrets.json'dan, tarayıcıya inmez
  // Ajanda: ICS takvim URL'si secrets.json'da (tarayıcıya inmez), yalnız etkinlikler döner
  if (p === "/api/agenda" && req.method === "GET") {
    const icsUrl = SECRETS.agenda_ics;
    if (!icsUrl) return sendJson(res, 200, { events: [], error: "secrets.json içinde 'agenda_ics' yok" });
    apiProxy(res, "agenda", 15 * 60 * 1000, async () => {
      const r = await safeFetchText(icsUrl, { maxBytes: 2 * 1024 * 1024 });
      if (r.status < 200 || r.status >= 300) throw new Error("ICS HTTP " + r.status);
      return { events: parseICS(r.text, 8) };
    });
    return;
  }

  // Ajanda URL'sini kaydet — ev ağı + yönetici anahtarı gerekir; secrets.json'a yazar, tarayıcıya inmez.
  // URL genel HTTPS olarak doğrulanır (yerel/özel adreslere izin yok).
  if (p === "/api/agenda/seturl" && req.method === "POST") {
    if (!isAuthorizedAdmin(req)) return sendJson(res, 401, { error: "Yönetici anahtarı gerekli" });
    readRequestBody(req, 4000, async (bodyError, body) => {
      if (bodyError) return sendJson(res, bodyError.message === "BODY_TOO_LARGE" ? 413 : 400, { error: bodyError.message === "BODY_TOO_LARGE" ? "İstek çok büyük" : "İstek okunamadı" });
      try {
        const value = JSON.parse(body).url;
        if (value != null && typeof value !== "string") return sendJson(res, 400, { error: "Geçersiz URL" });
        const u = value ? await validatePublicHttpsUrl(value.trim()) : "";
        const sec = { ...SECRETS };
        if (u) sec.agenda_ics = u; else delete sec.agenda_ics;
        saveSecrets(sec);
        SECRETS = sec;
        cache.delete("agenda");
        sendJson(res, 200, { ok: true, set: !!u });
      } catch (e) {
        sendJson(res, 400, { error: "Geçersiz veri" });
      }
    });
    return;
  }

  if (p === "/api/secrets/pharmacy" && req.method === "GET") {
    return sendJson(res, 200, { configured: !!SECRETS.pharmacy_api_key });
  }

  if (p === "/api/secrets/pharmacy" && req.method === "POST") {
    if (!isAuthorizedAdmin(req)) return sendJson(res, 401, { error: "Yönetici anahtarı gerekli" });
    readRequestBody(req, 4096, (bodyError, body) => {
      if (bodyError) return sendJson(res, bodyError.message === "BODY_TOO_LARGE" ? 413 : 400, { error: "Geçersiz istek" });
      try {
        const data = JSON.parse(body);
        if (!data || typeof data.key !== "string" || data.key.length > 2048) return sendJson(res, 400, { error: "Geçersiz anahtar" });
        const nextSecrets = { ...SECRETS, pharmacy_api_key: data.key.trim() };
        saveSecrets(nextSecrets);
        SECRETS = nextSecrets;
        for (const key of cache.keys()) if (key.startsWith("pharmacy:")) cache.delete(key);
        sendJson(res, 200, { ok: true, configured: !!SECRETS.pharmacy_api_key });
      } catch { sendJson(res, 400, { error: "Geçersiz veri" }); }
    });
    return;
  }

  if (p === "/api/secrets/pharmacy" && req.method === "DELETE") {
    if (!isAuthorizedAdmin(req)) return sendJson(res, 401, { error: "Yönetici anahtarı gerekli" });
    const nextSecrets = { ...SECRETS };
    delete nextSecrets.pharmacy_api_key;
    try { saveSecrets(nextSecrets); } catch { return sendJson(res, 500, { error: "Anahtar silinemedi" }); }
    SECRETS = nextSecrets;
    for (const key of cache.keys()) if (key.startsWith("pharmacy:")) cache.delete(key);
    return sendJson(res, 200, { ok: true, configured: false });
  }

  if (p === "/api/unsplash-photos") {
    const collectionId = url.searchParams.get("collectionId");
    if (!collectionId) return sendJson(res, 200, { photos: [] });
    const key = SECRETS.unsplash || SECRETS.unsplash_key; // 'unsplash' (tomtom ile aynı konvansiyon)
    if (!key)
      return sendJson(res, 200, { photos: [], error: "secrets.json içinde 'unsplash' anahtarı yok" });
    apiProxy(res, `unsplash:${collectionId}`, 30 * 60 * 1000, async () => {
      // Koleksiyonun fotoğrafları (sayısal veya harfli id desteklenir).
      // Yön filtresi YOK — object-fit:cover her oranı kutuya oturtur; filtre boş sonuç riskli.
      const d = await getJson(
        `https://api.unsplash.com/collections/${encodeURIComponent(collectionId)}/photos?per_page=30`,
        { Authorization: `Client-ID ${key}` }
      );
      return { photos: (Array.isArray(d) ? d : []).map((p) => p.urls.regular).filter(Boolean) };
    });
    return;
  }

  // İstanbul raylı sistem hizmet durumu (Metro İstanbul açık veri)
  if (p === "/api/transit") {
    const filter = (url.searchParams.get("lines") || "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
    apiProxy(res, "transit:" + (filter.join(",") || "all"), 3 * 60 * 1000, async () => {
      const j = await getJson("https://api.ibb.gov.tr/MetroIstanbul/api/MetroMobile/V2/GetServiceStatuses");
      let items = (Array.isArray(j && j.Data) ? j.Data : [])
        .filter((d) => d && d.IsActive)
        .map((d) => ({
          line: String(d.LineName || "").trim(),
          text: String(d.Description || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
          updated: d.UpdateDate || null,
          fault: /fault|arıza|kapalı/i.test(String(d.ServiceStatuImage || "") + " " + String(d.Description || "")),
        }))
        .filter((d) => d.line && d.text);
      if (filter.length) items = items.filter((d) => filter.some((f) => d.line.toUpperCase().includes(f)));
      return { ok: true, items, count: items.length, source: "metro.istanbul", updatedAt: Date.now() };
    }, { swr: true });
    return;
  }

  // Otobüs takip: takip edilen hatlar için canlı "kaç durak kaldı"
  if (p === "/api/bus") {
    const lines = (url.searchParams.get("lines") || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 6);
    const homeLat = parseFloat(url.searchParams.get("homeLat"));
    const homeLon = parseFloat(url.searchParams.get("homeLon"));
    if (!lines.length || isNaN(homeLat) || isNaN(homeLon)) return sendJson(res, 200, { lines: [] });
    (async () => {
      try {
        const out = [];
        for (const line of lines) {
          try { out.push(await busInfo(line, homeLat, homeLon)); }
          catch (e) { out.push({ line, name: line, userStop: null, nearest: null, error: true }); }
        }
        sendJson(res, 200, { lines: out });
      } catch (e) {
        sendJson(res, 502, { error: String((e && e.message) || e) });
      }
    })();
    return;
  }

  // --- GÜNÜN SANAT ESERİ GÖRSELİ (ÖNBELLEKLİ & GÜVENLİ VEKİL) ---
  if (p === "/api/artwork/image") {
    const day = getDayOfYear();
    const idxParam = url.searchParams.get("idx");
    const idx = (idxParam !== null && !isNaN(parseInt(idxParam, 10)))
      ? parseInt(idxParam, 10)
      : (day % ARTWORKS.length);
    // ?id=<eser kimliği> tercih edilir: adres eserin kimliğine bağlı olduğu için liste sırası değişse de tarayıcı önbelleği karışmaz
    const imgId = url.searchParams.get("id");
    const art = imgId ? ARTWORKS.find((a) => a.id === imgId) : ARTWORKS[artIndex(idx)];
    if (!art || !art.url) return sendJson(res, 404, { error: "Sanat eseri bulunamadı" });
    // ?w=330|500|960: Wikimedia küçük resim boyutu (admin galerisi için); diğer kaynaklarda tam boyut
    let artUrl = art.url;
    const thumbW = parseInt(url.searchParams.get("w"), 10);
    if ([330, 500, 960].includes(thumbW)) artUrl = artUrl.replace(/\/\d+px-([^/]+)$/, `/${thumbW}px-$1`);

    const cacheDir = path.join(ROOT, "photos", "art_cache");
    try { fs.mkdirSync(cacheDir, { recursive: true }); } catch {}
    const safeHash = crypto.createHash("md5").update(artUrl).digest("hex");
    const cachedFile = path.join(cacheDir, `${safeHash}.jpg`);

    if (fs.existsSync(cachedFile)) {
      try {
        const stat = fs.statSync(cachedFile);
        if (stat.size > 5000) {
          res.setHeader("Content-Type", sniffFileType(cachedFile) || "image/jpeg");
          res.setHeader("Cache-Control", "public, max-age=86400");
          return fs.createReadStream(cachedFile).pipe(res);
        }
      } catch {}
    }

    (async () => {
      let fetchRes = null;
      try {
        fetchRes = await fetchWithTimeout(artUrl, {
          headers: {
            "User-Agent": "SmartMirror/1.0 (https://github.com/mungonmun/akilli-ayna)",
            "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8"
          }
        }, 12000);

        if (fetchRes.response.ok) {
          const declared = Number(fetchRes.response.headers.get("content-length"));
          if (Number.isFinite(declared) && declared > 25 * 1024 * 1024) throw new Error("Görsel çok büyük");
          const buf = Buffer.from(await fetchRes.response.arrayBuffer());
          const type = sniffImageType(buf);
          if (!type) throw new Error("Görsel değil");
          try { fs.writeFileSync(cachedFile, buf); } catch {}
          res.setHeader("Content-Type", type);
          res.setHeader("Cache-Control", "public, max-age=86400");
          res.end(buf);
          return;
        }
        throw new Error("HTTP " + fetchRes.response.status);
      } catch (err) {
        console.warn("[Artwork] Görsel indirme hatası:", err.message);
        if (!res.headersSent) { res.writeHead(302, { Location: artUrl }); res.end(); }
      } finally {
        if (fetchRes) fetchRes.clear();
      }
    })();
    return;
  }

  // --- GÜNÜN SANAT ESERİ VERİSİ ---
  if (p === "/api/artwork") {
    const day = getDayOfYear();
    const idxParam = url.searchParams.get("idx");
    const byId = url.searchParams.get("id");
    // ?id=<eser kimliği>: sabitlenmiş tablo, havuzdan bağımsız
    if (byId) {
      const at = ARTWORKS.findIndex((a) => a.id === byId);
      if (at < 0) return sendJson(res, 404, { error: "Sanat eseri bulunamadı" });
      return sendJson(res, 200, { ...ARTWORKS[at], index: at, total: ARTWORKS.length, imageUrl: `/api/artwork/image?id=${encodeURIComponent(ARTWORKS[at].id)}&v=${day}` });
    }
    // Havuz: ?fav=1 yalnızca "sevdiklerim"; ?exclude=id1,id2 kullanıcının kaldırdıkları (admin → galeri → ×)
    // ?portrait=1 geriye uyumluluk için kabul edilir (artık tüm eserler dikey). Tümü elenirse boş kalmasın diye tam liste kullanılır.
    const excl = new Set((url.searchParams.get("exclude") || "").split(",").map((s) => s.trim()).filter(Boolean));
    const wantFav = url.searchParams.get("fav") === "1";
    // ?favs=id1,id2: kullanıcının admin'de kalple seçtikleri; verilirse eserlerin yerleşik fav işaretinin yerine geçer
    const favSet = url.searchParams.has("favs") ? new Set(url.searchParams.get("favs").split(",").map((s) => s.trim()).filter(Boolean)) : null;
    const isFav = (a) => (favSet ? favSet.has(a.id) : !!a.fav);
    const poolAll = url.searchParams.has("portrait") || url.searchParams.has("fav") || url.searchParams.has("exclude");
    let pool = null;
    if (poolAll) {
      pool = ARTWORKS.map((a, i) => i).filter((i) => !excl.has(ARTWORKS[i].id) && (!wantFav || isFav(ARTWORKS[i])));
      if (!pool.length) pool = ARTWORKS.map((a, i) => i);
    }
    const n = (pool || ARTWORKS).length;
    const idx = (idxParam !== null && !isNaN(parseInt(idxParam, 10)))
      ? parseInt(idxParam, 10)
      : (day % n);
    // ?shuffle=1 (yalnızca havuzla): sıra karışık gelir
    const slotIdx = pool && url.searchParams.get("shuffle") === "1" ? shuffledIndex(idx, n) : ((idx % n) + n) % n;
    const real = pool ? pool[slotIdx] : artIndex(idx);
    const art = ARTWORKS[real];
    return sendJson(res, 200, {
      ...art,
      index: real,
      total: n,
      imageUrl: `/api/artwork/image?id=${encodeURIComponent(art.id)}&v=${day}`
    });
  }

  // --- TABLO GALERİSİ: admin'de önizleme + sabitleme için tüm eserler ---
  if (p === "/api/artwork/list") {
    const day = getDayOfYear();
    return sendJson(res, 200, ARTWORKS.map((a, i) => ({
      index: i,
      id: a.id,
      fav: !!a.fav,
      title: a.title,
      artist: a.artist,
      year: a.year,
      portrait: !!a.portrait,
      fact: a.fact || "",
      imageUrl: `/api/artwork/image?id=${encodeURIComponent(a.id)}&v=${day}`,
      thumbUrl: `/api/artwork/image?id=${encodeURIComponent(a.id)}&v=${day}&w=500`
    })));
  }

  // --- GÜNÜN MENÜSÜ (AI DESTEKLİ MEVSİMSEL AKŞAM YEMEĞİ) ---
  if (p === "/api/menu") {
    const forceRefresh = url.searchParams.get("refresh") === "true";
    // Yenileme Gemini kotası harcar: yalnız yönetici
    if (forceRefresh && !isAuthorizedAdmin(req)) return sendJson(res, 401, { error: "Yönetici anahtarı gerekli" });
    (async () => {
      try {
        // Aynı anda gelen istekler (ayna + admin önizlemeleri) tek bir Gemini çağrısını paylaşır
        if (!menuInflight) menuInflight = fetchGeminiDailyMenu(forceRefresh).finally(() => { menuInflight = null; });
        const menu = await menuInflight;
        sendJson(res, 200, menu);
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
    })();
    return;
  }

  // --- KİŞİSELLEŞTİRİLMİŞ GÜNLÜK ASTROLOJİ & ENERJİ (AI) ---
  if (p === "/api/astrology") {
    let sign = url.searchParams.get("sign");
    let name = (url.searchParams.get("name") || "").slice(0, 40);
    const forceRefresh = url.searchParams.get("refresh") === "true";
    const isAdmin = isAuthorizedAdmin(req);
    if (forceRefresh && !isAdmin) return sendJson(res, 401, { error: "Yönetici anahtarı gerekli" });
    // Ayarlı burç/isim çiftleri; yönetici değilse yalnız bunlar için Gemini çağrılır
    // (aksi halde her farklı ?name= yeni bir Gemini çağrısı ve önbellek kaydı açardı)
    const configured = [];
    try {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      for (const l of Object.values(cfg.layouts || {})) {
        for (const [wid, w] of Object.entries(l.widgets || {})) {
          if ((wid === "astrology" || wid.startsWith("astrology")) && w) configured.push({ sign: w.sign || "aslan", name: w.userName || "" });
        }
      }
    } catch {}
    const match = configured.find((c) => (!sign || c.sign === sign) && (url.searchParams.get("name") == null || c.name === name));
    if (!isAdmin || !sign) {
      const pick = match || configured[0] || { sign: "aslan", name: "" };
      sign = pick.sign; name = pick.name;
    }
    (async () => {
      try {
        const data = await fetchGeminiAstrology(sign || "aslan", name || "", forceRefresh);
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
        sendJson(res, 200, data);
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
    })();
    return;
  }

  // --- NÖBETÇİ ECZANE ---
  if (p === "/api/pharmacy") {
    let cfg;
    try { cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")); }
    catch (e) { return sendJson(res, 200, { isDemo: true, list: [] }); }

    const ph = cfg.settings && cfg.settings.pharmacy;
    const il = (ph && ph.il) || "İstanbul";
    const ilce = (ph && ph.ilce) || "Ümraniye";
    const mahalle = (ph && ph.mahalle) || "";
    const apiKey = SECRETS.pharmacy_api_key || "";

    let homeLat = ph && ph.lat ? parseFloat(ph.lat) : null;
    let homeLon = ph && ph.lon ? parseFloat(ph.lon) : null;

    // Ev koordinatları girilmemişse Weather veya Route widget'ından otomatik oku
    if (homeLat === null || homeLon === null) {
      for (const lName of Object.keys(cfg.layouts || {})) {
        const l = cfg.layouts[lName];
        const w = l.widgets && l.widgets.weather;
        if (w && w.lat && w.lon) {
          homeLat = parseFloat(w.lat);
          homeLon = parseFloat(w.lon);
          break;
        }
        const r = l.widgets && l.widgets.route;
        if (r && r.from && r.from.lat && r.from.lon) {
          homeLat = parseFloat(r.from.lat);
          homeLon = parseFloat(r.from.lon);
          break;
        }
      }
    }
    if (homeLat === null || homeLon === null) {
      homeLat = 41.0300;
      homeLon = 29.1000;
    }

    const reqCount = url.searchParams.get("count");
    const count = Math.max(1, Math.min(10, parseInt(reqCount || (ph && ph.count) || 1, 10) || 1));
    // Nöbet listesi güne bağlıdır: anahtar gün + nöbet değişimi (~09:00) ile değişir ki
    // servis düştüğünde dünün listesi "bugünkü" gibi gösterilmesin.
    const nowD = new Date();
    const shift = `${localDateStr(nowD)}:${nowD.getHours() < 9 ? "gece" : "gunduz"}`;
    const cacheKey = `pharmacy:${il}:${ilce}:${mahalle}:${homeLat}:${homeLon}:${count}:${shift}`;
    return apiProxy(res, cacheKey, 30 * 60 * 1000, async () => {
      let rawList = [];
      let isFallback = false;
      const isIstanbulOrYalova = trToEn(il).includes("istanbul") || trToEn(il).includes("yalova") ||
                                 CANONICAL_DISTRICTS.some(d => trToEn(d) === trToEn(ilce));

      // 1. İstanbul ve Yalova: İstanbul Eczacı Odası'nın nöbetçi eczane sayfası (ücretsiz, resmi).
      //    Sayfa kabuğu (boot JSON) bir web jetonu ve veri kapısı adresi verir; sayfanın kendisi gibi
      //    önce eve en yakın nöbetçileri, yoksa ilçenin listesini ister. Telefonlar site tarafından
      //    ayrı bir korumanın arkasında tutulduğu için alınmaz (adres + tarif + mesafe gösterilir).
      if (isIstanbulOrYalova) {
        try {
          rawList = await fetchIeoPharmacies(homeLat, homeLon, normalizeDistrict(ilce || "Ümraniye"));
        } catch (e) {
          console.warn("[Pharmacy] İEO servisi hatası:", e.message);
        }
      }

      // 2. NosyAPI (apiv2): ev konumuna en yakın 20 nöbetçi eczane (ilçe sınırı fark etmez, 1 kredi).
      //    Konum sorgusu boş dönerse il/ilçe sorgusu denenir. Belge: https://www.nosyapi.com/api/nobetci-eczane
      if (rawList.length === 0 && apiKey) {
        const mapNosy = (d) => (d && Array.isArray(d.data) ? d.data : []).map(e => ({
          name: e.pharmacyName,
          phone: e.phone || e.phone2,
          address: e.address,
          tarif: e.directions,
          lat: e.latitude,
          lon: e.longitude
        })).filter(e => e.name);
        const nosyBase = "https://www.nosyapi.com/apiv2/service/pharmacies-on-duty";
        const auth = { "Authorization": `Bearer ${apiKey}` };
        try {
          rawList = mapNosy(await getJson(`${nosyBase}/locations?latitude=${homeLat}&longitude=${homeLon}`, auth));
        } catch (e) {
          console.warn("[Pharmacy] NosyAPI konum sorgusu hatası:", e.message);
        }
        if (rawList.length === 0) {
          try {
            rawList = mapNosy(await getJson(`${nosyBase}?city=${encodeURIComponent(trToEn(il))}&district=${encodeURIComponent(trToEn(ilce))}`, auth));
          } catch (e) {
            console.warn("[Pharmacy] NosyAPI ilçe sorgusu hatası:", e.message);
          }
        }
      }

      // 3. İki servis de yanıt vermezse uydurma eczane GÖSTERME (gece kapalı eczaneye gidilmesin).
      //    Hata fırlatılır: apiProxy varsa son geçerli listeyi verir, yoksa ayna "alınamadı" yazar.
      if (rawList.length === 0) {
        isFallback = true;
        throw new Error("Nöbetçi eczane servisine ulaşılamadı");
      }

      let list = rawList.map(x => {
        const titledName = formatTrTitle(x.name || "");
        const cleanName = titledName.replace(/\s*eczanes[iı]\s*$/i, "").trim();
        const rawAddr = (x.address || "")
          .replace(/<[^>]*>/g, " ")
          .replace(/^\s*Adres:\s*/i, "")
          .replace(/\s+/g, " ")
          .trim();
        const rawTarif = (x.tarif || "")
          .replace(/<[^>]*>/g, " ")
          .replace(/^\s*Tarif:\s*/i, "")
          .replace(/\s+/g, " ")
          .trim();

        const phone = formatTrPhone(x.phone);

        const pLat = parseFloat(x.lat);
        const pLon = parseFloat(x.lon);
        let distanceVal = Infinity;
        let distanceStr = "";

        if (homeLat !== null && homeLon !== null && !isNaN(pLat) && !isNaN(pLon)) {
          distanceVal = calcDistance(homeLat, homeLon, pLat, pLon);
          distanceStr = formatDistance(distanceVal);
        }

        let mahalleMatch = false;
        if (mahalle && (
          rawAddr.toLowerCase().includes(mahalle.toLowerCase()) ||
          trToEn(rawAddr).includes(trToEn(mahalle))
        )) {
          mahalleMatch = true;
        }

        return {
          name: cleanName,
          phone: phone,
          address: rawAddr,
          tarif: rawTarif,
          hours: x.hours || "",
          distance: distanceStr,
          distanceVal: distanceVal,
          mahalleMatch: mahalleMatch
        };
      });

      list.sort((a, b) => {
        if (a.mahalleMatch && !b.mahalleMatch) return -1;
        if (!a.mahalleMatch && b.mahalleMatch) return 1;
        return a.distanceVal - b.distanceVal;
      });

      return { isDemo: isFallback, list: list.slice(0, count) };
    });
  }


  // --- Statik sayfalar ---
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Yöntem desteklenmiyor");

  if (p === "/favicon.ico") {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="48" fill="#09090b" stroke="#38bdf8" stroke-width="4"/><text x="50" y="65" font-size="46" text-anchor="middle" fill="#38bdf8">🪞</text></svg>`;
    res.setHeader("Content-Type", "image/svg+xml");
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.end(svg);
  }

  let file;
  if (p === "/" || p === "/index.html") file = "mirror-dashboard.html";
  else if (p === "/admin" || p === "/admin/") file = "admin.html";
  else { try { file = decodeURIComponent(p.slice(1)); } catch { return send(res, 400, "Geçersiz yol"); } }

  if (path.basename(file).toLowerCase() === "secrets.json") return send(res, 403, "Yasak");
  const isPage = file === "mirror-dashboard.html" || file === "admin.html";
  if (file === "admin.webmanifest") return serveFile(res, path.join(ROOT, file), req.method === "HEAD", "public, max-age=3600");
  // Yerel kütüphaneler/yazı tipleri (sürümlü, değişmez → uzun önbellek)
  if (/^vendor\/[a-z0-9_.\/-]+\.(js|css|woff2|png|svg)$/i.test(file) && !file.includes("..")) {
    const vf = path.resolve(ROOT, file);
    if (!vf.startsWith(path.join(ROOT, "vendor") + path.sep)) return send(res, 403, "Yasak");
    return serveFile(res, vf, req.method === "HEAD", "public, max-age=2592000, immutable");
  }
  const isPhoto = file.startsWith("photos/") && !file.slice("photos/".length).includes("/") &&
    /\.(jpe?g|png|webp|gif)$/i.test(file);
  if (!isPage && !isPhoto) return send(res, 404, "Bulunamadı");
  const resolved = path.resolve(ROOT, file);
  if (!resolved.startsWith(ROOT + path.sep)) return send(res, 403, "Yasak");
  serveFile(res, resolved, req.method === "HEAD");
}

/* ---------- Ayar geçmişi ---------- */
const CONFIG_HISTORY_DIR = path.join(ROOT, "config-history");
const CONFIG_HISTORY_MAX = 20;
function snapshotConfig(nextJson) {
  try {
    const current = fs.readFileSync(CONFIG_PATH, "utf8");
    if (current === nextJson) return; // değişiklik yok
    fs.mkdirSync(CONFIG_HISTORY_DIR, { recursive: true });
    const id = new Date().toISOString().replace(/[:.]/g, "-") + ".json";
    fs.writeFileSync(path.join(CONFIG_HISTORY_DIR, id), current, { mode: 0o600 });
    const files = fs.readdirSync(CONFIG_HISTORY_DIR).filter((f) => f.endsWith(".json")).sort();
    for (const f of files.slice(0, Math.max(0, files.length - CONFIG_HISTORY_MAX))) {
      try { fs.unlinkSync(path.join(CONFIG_HISTORY_DIR, f)); } catch (_) {}
    }
  } catch (e) {
    if (e.code !== "ENOENT") console.warn("[Config] geçmiş kaydı yazılamadı:", e.message);
  }
}
function listConfigHistory() {
  try {
    return fs.readdirSync(CONFIG_HISTORY_DIR).filter((f) => /\.json$/.test(f)).sort().reverse().map((f) => {
      const st = fs.statSync(path.join(CONFIG_HISTORY_DIR, f));
      // 2026-11-24T05-30-12-345Z.json → ISO
      const iso = f.replace(/\.json$/, "").replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, "T$1:$2:$3.$4Z");
      return { id: f, at: iso, size: st.size };
    });
  } catch { return []; }
}

/* ---------- Disk sağlığı (Scrutiny) ----------
   Scrutiny (:8080) SMART özetini okur; 10 dk'da bir arka planda yenilenir, /api/system içinde döner.
   device_status bitleri: 1 = SMART başarısız, 2 = Scrutiny istatistiksel eşik (ör. attr 187 > 0). */
let diskHealth = null, diskHealthAt = 0, diskHealthBusy = false;
function diskHealthCached() {
  if (!diskHealthBusy && Date.now() - diskHealthAt > 10 * 60 * 1000) {
    diskHealthBusy = true;
    refreshDiskHealth().catch(() => {}).finally(() => { diskHealthBusy = false; diskHealthAt = Date.now(); });
  }
  return diskHealth;
}
async function refreshDiskHealth() {
  const base = String(SECRETS.scrutiny_url || "http://127.0.0.1:8080").replace(/\/+$/, "");
  let d;
  try { d = await getJson(base + "/api/summary"); } catch (e) { diskHealth = null; return; }
  const devices = Object.values((d && d.data && d.data.summary) || {});
  if (!devices.length) { diskHealth = null; return; }
  const list = devices.map((x) => {
    const st = Number(x.device && x.device.device_status) || 0;
    return {
      name: (x.device && x.device.device_name) || "?",
      model: (x.device && x.device.model_name) || "",
      status: st & 1 ? "fail" : st & 2 ? "warn" : "ok",
      tempC: x.smart && Number.isFinite(x.smart.temp) ? x.smart.temp : null,
      powerOnHours: x.smart && x.smart.power_on_hours != null ? x.smart.power_on_hours : null
    };
  });
  const rank = { ok: 0, warn: 1, fail: 2 };
  const worst = list.reduce((a, b) => (rank[b.status] > rank[a.status] ? b : a), list[0]);
  if (diskHealth && diskHealth.status !== worst.status) {
    console.warn(`[Disk] SMART durumu değişti: ${diskHealth.status} → ${worst.status} (${worst.name})`);
  }
  diskHealth = { status: worst.status, label: { ok: "SMART iyi", warn: "SMART izle", fail: "SMART HATA" }[worst.status], devices: list };
}

/* ---------- Sağlık / kalp atışı ---------- */
let pageHeartbeat = { at: 0 };
const SERVER_STARTED = Date.now();
function healthSnapshot() {
  const now = Date.now();
  const hbAge = pageHeartbeat.at ? Math.round((now - pageHeartbeat.at) / 1000) : null;
  const mem = process.memoryUsage();
  return {
    ok: hbAge != null && hbAge < 180,
    serverUptimeSec: Math.round((now - SERVER_STARTED) / 1000),
    heartbeatAgeSec: hbAge,
    page: pageHeartbeat.at ? { uptimeSec: pageHeartbeat.uptimeSec, jsErrors: pageHeartbeat.jsErrors, visible: pageHeartbeat.visible } : null,
    sseClients: sseClients.size,
    rssMB: Math.round(mem.rss / 1048576),
    gemini: geminiCooldownUntil > now ? { cooldownMin: Math.ceil((geminiCooldownUntil - now) / 60000), last: geminiLastError } : { ok: true }
  };
}

// Uptime Kuma "Push" izleyicisi: secrets.json "kuma_push_url" (ör. http://127.0.0.1:3003/api/push/XXXX)
// Sayfa canlıysa dakikada bir "up" gönderilir; atış kesilirse gönderim durur ve Kuma alarm verir.
setInterval(async () => {
  const pushUrl = SECRETS.kuma_push_url;
  if (!pushUrl || !/^https?:\/\//i.test(pushUrl)) return;
  const h = healthSnapshot();
  if (!h.ok) return;
  let r = null;
  try {
    const u = new URL(pushUrl);
    u.searchParams.set("status", "up");
    u.searchParams.set("msg", `sayfa ${Math.round(h.page.uptimeSec / 60)} dk, js hata ${h.page.jsErrors}`);
    u.searchParams.set("ping", String(h.heartbeatAgeSec));
    r = await fetchWithTimeout(u.toString(), {}, 8000);
  } catch (e) {
    console.warn("[Kuma] push başarısız:", e.message);
  } finally { if (r) r.clear(); }
}, 60 * 1000);

// Tek bir uçtaki senkron hata (ör. beklenmedik config biçimi) tüm sunucuyu düşürmesin
const server = http.createServer((req, res) => {
  try {
    handleRequest(req, res);
  } catch (err) {
    console.error(`[Sunucu] ${req.method} ${req.url} işlenirken hata:`, err && err.stack ? err.stack : err);
    try {
      if (!res.headersSent) sendJson(res, 500, { error: "Sunucu hatası" });
      else res.end();
    } catch (_) {}
  }
});

// Yakalanmamış bir promise hatası tüm sunucuyu (ve aynayı) düşürmesin
process.on("unhandledRejection", (err) => {
  console.error("[Sunucu] Yakalanmamış hata:", err && err.stack ? err.stack : err);
});

// Geri çağrılardaki (callback) senkron hatalar try/catch'e takılmaz: logla ve devam et.
// Kısa sürede çok fazla olursa durum bozulmuş olabilir; çık, systemd temiz başlatsın.
let uncaughtTimes = [];
process.on("uncaughtException", (err) => {
  console.error("[Sunucu] Yakalanmamış istisna:", err && err.stack ? err.stack : err);
  const now = Date.now();
  uncaughtTimes = uncaughtTimes.filter((t) => now - t < 60000).concat(now);
  if (uncaughtTimes.length > 10 || (err && err.code === "EADDRINUSE")) process.exit(1);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Akıllı Ayna sunucusu çalışıyor:`);
  console.log(`  Ayna  : http://localhost:${PORT}/`);
  console.log(`  Admin : http://localhost:${PORT}/admin`);
});
