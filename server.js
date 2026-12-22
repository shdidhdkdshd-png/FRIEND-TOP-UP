const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const GOOGLE_CLIENT_ID = (process.env['GOOGLE-CLIENT-ID'] || process.env.GOOGLE_CLIENT_ID || '').trim();
const GOOGLE_CLIENT_SECRET = (process.env['GOOGLE-CLIENT-SECRET'] || process.env.GOOGLE_CLIENT_SECRET || '').trim();

// ===== UddoktaPay (Add Money) =====
const UDDOKTAPAY_API_KEY = (process.env.UDDOKTAPAY_API_KEY || '').trim();
const UDDOKTAPAY_BASE_URL = (process.env.UDDOKTAPAY_BASE_URL || 'https://friendtopup.paymently.io').trim().replace(/\/$/, '');
const SITE_URL = (process.env.SITE_URL || 'https://friendtopup.cv').trim().replace(/\/$/, '');
// ===== Manager Bot (Telegram + WhatsApp) — secret শুধু Render env-এ =====
const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TELEGRAM_WEBHOOK_SECRET = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
const TELEGRAM_API_BASE = (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').trim().replace(/\/$/, '');
const WHATSAPP_ACCESS_TOKEN = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
const WHATSAPP_PHONE_NUMBER_ID = (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
const WHATSAPP_VERIFY_TOKEN = (process.env.WHATSAPP_VERIFY_TOKEN || '').trim();
const WHATSAPP_APP_SECRET = (process.env.WHATSAPP_APP_SECRET || '').trim();
const WHATSAPP_API_BASE = (process.env.WHATSAPP_API_BASE || 'https://graph.facebook.com/v21.0').trim().replace(/\/$/, '');
const CALLMEBOT_PHONE = (process.env.CALLMEBOT_PHONE || '').trim();
const CALLMEBOT_APIKEY = (process.env.CALLMEBOT_APIKEY || '').trim();
const CALLMEBOT_API_BASE = (process.env.CALLMEBOT_API_BASE || 'https://api.callmebot.com').trim().replace(/\/$/, '');
const AM_MIN = 10;
const AM_MAX = 100000;

const GH_TOKEN = process.env['FFX-G'] || process.env.FFX_G || '';
const GH_REPO = (process.env['FFX-REPO'] || process.env.FFX_REPO || process.env.RENDER_GIT_REPO_SLUG || '').trim();
const GH_BRANCH = (process.env['FFX-BRANCH'] || process.env.FFX_BRANCH || 'ffx-data').trim();
const GH_API = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
const GH_DIR = 'ffx-data';
const USE_GH = !!GH_TOKEN;

const PORT = process.env.PORT || 3000;
const ROOT_DIR = __dirname;

const ADMIN_PASSWORD = process.env['FFX-PASS'] || process.env.FFX_PASS || '';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT_DIR, 'data'));
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const SESSION_MS = 12 * 60 * 60 * 1000;
const GOOGLE_SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
const MANAGER_FILE = path.join(DATA_DIR, 'manager.json');
const MANAGER_ALERT_TYPES = ['new_order', 'order_completed', 'auto_failed', 'payment_pending', 'stuck', 'health', 'daily'];
let manager = null;
const mgrSessions = new Map();
const mgrConfirms = new Map();
const mgrWaOptions = new Map();

// ===== Speed: keep-alive API client (Telegram/WhatsApp/GitHub) =====
// Node fetch-এর default keep-alive খুব ছোট; কয়েক সেকেন্ড পরপর command এলে
// প্রতিবার নতুন TLS handshake লাগতো। এই agent connection ধরে রাখে।
const apiHttpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: 8, timeout: 60000 });
const apiHttpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: 8, timeout: 60000 });
function apiRequest(urlStr, opt) {
  opt = opt || {};
  return new Promise(function (resolve, reject) {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(e); }
    const lib = u.protocol === 'http:' ? http : https;
    const body = opt.body == null ? null : (Buffer.isBuffer(opt.body) ? opt.body : Buffer.from(String(opt.body)));
    const headers = Object.assign({}, opt.headers || {});
    if (body && headers['Content-Length'] == null && headers['content-length'] == null) headers['Content-Length'] = body.length;
    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || undefined,
      path: u.pathname + u.search, method: opt.method || 'GET', headers: headers,
      agent: u.protocol === 'http:' ? apiHttpAgent : apiHttpsAgent
    }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        const buf = Buffer.concat(chunks);
        resolve({
          status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, buf: buf,
          json: function () { return Promise.resolve().then(function () { return JSON.parse(buf.toString('utf8')); }); },
          arrayBuffer: function () { return Promise.resolve(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)); }
        });
      });
    });
    req.setTimeout(opt.timeoutMs || 20000, function () { req.destroy(new Error('api timeout')); });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon'
};

const BLOCKED_NAMES = new Set(['server.js', 'package.json', 'package-lock.json', 'admin.html']);

// ===== Speed: compression helpers (Node built-ins only) =====
function pickEncoding(req) {
  const ae = (req && req.headers && req.headers['accept-encoding']) || '';
  if (/\bbr\b/.test(ae)) return 'br';
  if (/\bgzip\b/.test(ae)) return 'gzip';
  return null;
}
function compressBuf(buf, enc, quality) {
  try {
    if (enc === 'br') return zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality || 5 } });
    if (enc === 'gzip') return zlib.gzipSync(buf, { level: 6 });
  } catch (e) { return null; }
  return null;
}
const TEXT_EXTS = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt', '.xml']);

const DEFAULT_PACKAGES = [
  { label: '200 FF LIKE- প্রতিদিন ১ আইডিতে ১বার', name: '200 FF LIKE', price: 30 },
  { label: '3000 FF LIKE- 15 দিন এ পাবেন', name: '3000 FF LIKE', price: 450 },
  { label: '6000 FF LIKE- 30 দিন এ পাবেন', name: '6000 FF LIKE', price: 900 },
  { label: '12000 FF LIKE- 60 দিন এ পাবেন', name: '12000 FF LIKE', price: 1800 }
];

const DEFAULT_BANNERS = ['default:Banner 1.jpg', 'default:Banner 2.jpg', 'default:Banner 3.jpg'];
const DEFAULT_QUICK = [
  { label: 'Telegram', url: '' },
  { label: 'Join Group', url: '' },
  { label: 'YouTube', url: '' }
];
const MAX_BANNERS = 10;

const PRODUCTS = [
  { key: 'ff',  view: 'ffView',  hash: 'ff-likes',         grid: 'pkGrid',    img: 'ffBanner' },
  { key: 'uid', view: 'uidView', hash: 'uid-topup',        grid: 'uidPkGrid', img: 'uid' },
  { key: 'wm',  view: 'wmView',  hash: 'weekly-monthly',   grid: 'wmPkGrid',  img: 'wm' },
  { key: 'wl',  view: 'wlView',  hash: 'weekly-lite',      grid: 'wlPkGrid',  img: 'wl' },
  { key: 'lu',  view: 'luView',  hash: 'level-up-pass',    grid: 'luPkGrid',  img: 'lu' },
  { key: 'in',  view: 'inView',  hash: 'indonesia-server', grid: 'inPkGrid',  img: 'in' },
  { key: 'uc',  view: 'ucView',  hash: 'uid-checker',      grid: null,        img: 'uc' },
  { key: 'ef',  view: 'efView',  hash: 'e-football',       grid: 'efPkGrid',  img: 'ef' },
  { key: 'tk',  view: 'tkView',  hash: 'tiktok-coin',      grid: 'tkPkGrid',  img: 'tk' },
  { key: 'imo', view: 'imoView', hash: 'imo-diamonds',      grid: 'imoPkGrid', img: 'imo' },
  { key: 'ms', view: 'msView', hash: 'malwisa-shell', grid: 'msPkGrid', img: 'ms' },
  { key: 'up', view: 'upView', hash: 'unipin', grid: 'upPkGrid', img: 'up' },
  { key: 'is', view: 'isView', hash: 'indonesia-shell', grid: 'isPkGrid', img: 'is' },
  { key: 'ss', view: 'ssView', hash: 'singapore-shell', grid: 'ssPkGrid', img: 'ss' },
  { key: 'cod', view: 'codView', hash: 'call-of-duty', grid: 'codPkGrid', img: 'cod' },
  { key: 'fc', view: 'fcView', hash: 'fc-mobile', grid: 'fcPkGrid', img: 'fc' },
  { key: 'df', view: 'dfView', hash: 'delta-force', grid: 'dfPkGrid', img: 'df' },
  { key: 'cn', view: 'cnView', hash: 'canva-pro', grid: 'cnPkGrid', img: 'cn' },
  { key: 'cp', view: 'cpView', hash: 'capcut-premium', grid: 'cpPkGrid', img: 'cp' },
  { key: 'vb', view: 'vbView', hash: 'verified-badge', grid: 'vbPkGrid', img: 'vb' },
  { key: 'wn', view: 'wnView', hash: 'windows', grid: 'wnPkGrid', img: 'wn' },
  { key: 'az', view: 'azView', hash: 'amazon-prime', grid: 'azPkGrid', img: 'az' },
  { key: 'yp', view: 'ypView', hash: 'youtube-premium', grid: 'ypPkGrid', img: 'yp' },
  { key: 'cr', view: 'crView', hash: 'crunchyroll', grid: 'crPkGrid', img: 'cr' },
  { key: 'ad', view: 'adView', hash: 'adobe-creative-cloud', grid: 'adPkGrid', img: 'ad' },
  { key: 'cg', view: 'cgView', hash: 'chatgpt-plus', grid: 'cgPkGrid', img: 'cg' },
  { key: 'ub', view: 'ubView', hash: 'usdt-buy', grid: 'ubPkGrid', img: 'ub' },
  { key: 'us', view: 'usView', hash: 'usdt-sell', grid: 'usPkGrid', img: 'us' },
  { key: 'mc', view: 'mcView', hash: 'mastercard', grid: 'mcPkGrid', img: 'mc' },
  { key: 'pm', view: 'pmView', hash: 'pubg-mobile', grid: 'pmPkGrid', img: 'pm' },
];

const IMAGES = {
  logo:     { file: 'Main logo.jpg',          prefix: 'logo' },
  ffBanner: { file: 'FF LIKES.jpg',           prefix: 'ff-banner' },
  uid:      { file: 'UID TOPUP (BD).jpg',     prefix: 'img-uid' },
  wm:       { file: 'WEEKLYMONTHLY.jpg',      prefix: 'img-wm' },
  wl:       { file: 'WEEKLY LITE.jpg',        prefix: 'img-wl' },
  lu:       { file: 'LEVEL UP PASS.jpg',      prefix: 'img-lu' },
  in:       { file: 'INDONESIA SERVER.jpg',   prefix: 'img-in' },
  uc:       { file: 'uid checker.jpg',        prefix: 'img-uc' },
  ef:       { file: 'E FOOTBALL.jpg',         prefix: 'img-ef' },
  tk:       { file: 'TIKTOK COIN.jpg',        prefix: 'img-tk' },
  imo:      { file: 'IMO DIAMONDS.jpg',       prefix: 'img-imo' },
  ms:       { file: 'MALWISA SHELL.jpg',  prefix: 'img-ms' },
  up:       { file: 'UNIPIN.jpg',         prefix: 'img-up' },
  is:       { file: 'INDONESIA SHELL.jpg',  prefix: 'img-is' },
  ss:       { file: 'SINGAPORE SHELL.jpg',  prefix: 'img-ss' },
  cod:      { file: 'CALL OF DUTY.jpg',   prefix: 'img-cod' },
  fc:       { file: 'FC MOBILE.jpg',      prefix: 'img-fc' },
  df:       { file: 'DELTA FORCE.jpg',    prefix: 'img-df' },
  cn:       { file: 'CANVA PRO.jpg',      prefix: 'img-cn' },
  cp:       { file: 'CAPCUT PREMIUM.jpg',  prefix: 'img-cp' },
  vb:       { file: 'VERIFIED BADGE.jpg',  prefix: 'img-vb' },
  wn:       { file: 'WINDOWS.jpg',        prefix: 'img-wn' },
  az:       { file: 'AMAZON PRIME.jpg',   prefix: 'img-az' },
  yp:       { file: 'YOUTUBE PREMIUM.jpg',  prefix: 'img-yp' },
  cr:       { file: 'CRUNCHYROLL.jpg',    prefix: 'img-cr' },
  ad:       { file: 'ADOBE CREATIVE CLOUD.jpg',  prefix: 'img-ad' },
  cg:       { file: 'CHATGPT PLUS.jpg',   prefix: 'img-cg' },
  ub:       { file: 'USDT BUY.jpg',       prefix: 'img-ub' },
  us:       { file: 'USDT SELL.jpg',      prefix: 'img-us' },
  mc:       { file: 'MASTERCARD.jpg',     prefix: 'img-mc' },
  pm:       { file: 'PUBG MOBILE.jpg',    prefix: 'img-pm' },
  pop:      { file: 'Notification.jpg',       prefix: 'img-pop' }
};
const IMG_KEYS = Object.keys(IMAGES);

const TEXTS = [
  { id: 'siteName', label: 'Website name', def: 'Nickname', max: 40 },
  { id: 'sec1', label: 'Home section title (top)', def: 'FREE FIRE TOPUP', max: 60, wrap: ['<em>', '</em>'] },
  { id: 'sec2', label: 'Home section title (UID Checker)', def: 'UID CHECKER', max: 60, wrap: ['<em>', '</em>'] },
  { id: 'pop', label: 'Popup message', def: 'সবথেকে কম দামে টপ করার জন্য সেরা ওয়েবসাইট\n১০০% বিশ্বস্ত ও দ্রুত ডেলিভারিতে\nঅর্ডার করুন নিশ্চিন্তে 🥰', max: 400, multi: true },
  { id: 'hours', label: 'Support hours', def: 'সকাল ৮টা থেকে রাত ১২টা', max: 60 },
  { id: 'warn', label: 'Footer warning', def: '১৮ বছরের নিচে অভিভাবকের অনুমতি ছাড়া অর্ডার করা সম্পূর্ণ নিষিদ্ধ।', max: 300, multi: true },
  { id: 'dlTitle', label: 'App download title', def: 'DOWNLOAD OUR MOBILE APP', max: 60 },
  { id: 'playUrl', label: 'Google Play link', def: '', max: 300, url: true }
];

function emptyCfg() { return { logo: null, ffBanner: null, banners: null, quick: null, images: null, prod: null, texts: null, paymentMethods: null, dynamicProducts: null }; }
let config = emptyCfg();
function imgGet(c, k) { return (k === 'logo' || k === 'ffBanner') ? c[k] : ((c.images && c.images[k]) || null); }
function imgSet(next, k, v) {
  if (k === 'logo' || k === 'ffBanner') { next[k] = v; return; }
  const m = Object.assign({}, next.images || {});
  if (v) m[k] = v; else delete m[k];
  next.images = Object.keys(m).length ? m : null;
}
function uploadedFiles(c) {
  const out = [c.logo, c.ffBanner].concat(Array.isArray(c.banners) ? c.banners : []);
  if (c.images && typeof c.images === 'object') Object.keys(c.images).forEach(function (k) { out.push(c.images[k]); });
  if (Array.isArray(c.dynamicProducts)) c.dynamicProducts.forEach(function (d) { if (d && d.image) out.push(d.image); });
  return out.filter(isUploaded);
}
let renderCache = null;
let cfgVersion = 0;

const SAFE_FILE = /^[a-z0-9._-]+$/i;

function sanitizePackages(list) {
  if (!Array.isArray(list)) throw new Error('প্যাকেজ লিস্ট ঠিক নেই');
  if (list.length < 1) throw new Error('কমপক্ষে ১টি প্যাকেজ রাখতে হবে');
  if (list.length > 40) throw new Error('সর্বোচ্চ ৪০টি প্যাকেজ রাখা যাবে');
  return list.map(function (p, i) {
    const label = String((p && p.label) || '').trim().slice(0, 140);
    let name = String((p && p.name) || '').trim().slice(0, 100);
    const price = Number(p && p.price);
    if (!label) throw new Error('প্যাকেজ ' + (i + 1) + ': নাম/বিবরণ ফাঁকা');
    if (!Number.isFinite(price) || price < 0 || price > 10000000) throw new Error('প্যাকেজ ' + (i + 1) + ': প্রাইস ঠিক নেই');
    if (!name) name = label;
    return { label: label, name: name, price: Math.round(price * 100) / 100 };
  });
}

function sanitizeProd(c) {
  const o = {};
  if (!c || typeof c !== 'object') return o;
  ['name', 'title', 'pill'].forEach(function (k) { if (typeof c[k] === 'string' && c[k].trim()) o[k] = c[k].trim().slice(0, 80); });
  if (c.packages) o.packages = sanitizePackages(c.packages);
  if (Array.isArray(c.rules)) o.rules = c.rules.map(function (x) { return String(x == null ? '' : x).trim().slice(0, 300); }).filter(Boolean).slice(0, 20);
  if (c.enabled === false) o.enabled = false;
  return o;
}
// Bot/admin দিয়ে যোগ করা নতুন প্রোডাক্ট (manual delivery) — config-এ থাকে, code লাগে না
function sanitizeDynamicProduct(d) {
  if (!d || typeof d !== 'object') throw new Error('প্রোডাক্টের তথ্য ঠিক নেই');
  const key = String(d.key || '').trim().toLowerCase();
  if (!/^dyn-[a-z0-9][a-z0-9-]{0,50}$/.test(key)) throw new Error('প্রোডাক্ট key ঠিক নেই');
  const name = String(d.name || '').trim().slice(0, 80);
  if (!name) throw new Error('প্রোডাক্টের নাম দিন');
  return {
    key: key,
    hash: key,
    name: name,
    title: String(d.title || name).trim().slice(0, 80) || name,
    category: String(d.category || 'MORE PRODUCTS').trim().slice(0, 60) || 'MORE PRODUCTS',
    fieldLabel: String(d.fieldLabel || 'Player ID / WhatsApp Number').trim().slice(0, 80),
    packages: sanitizePackages(d.packages),
    rules: Array.isArray(d.rules) ? d.rules.map(function (x) { return String(x == null ? '' : x).trim().slice(0, 300); }).filter(Boolean).slice(0, 20) : [],
    image: (typeof d.image === 'string' && SAFE_FILE.test(d.image)) ? d.image : '',
    enabled: d.enabled !== false,
    created_at: Number(d.created_at) || Date.now()
  };
}
function dynamicProducts() {
  return (Array.isArray(config.dynamicProducts) ? config.dynamicProducts : []).filter(function (d) { return d && d.key; });
}
function findDynamic(key) {
  return dynamicProducts().filter(function (d) { return d.key === key; })[0] || null;
}
function productEnabled(key) {
  const dyn = findDynamic(key);
  if (dyn) return dyn.enabled !== false;
  const c = (config.prod || {})[key] || {};
  return c.enabled !== false;
}

function sanitizeBanners(list) {
  if (!Array.isArray(list)) throw new Error('ব্যানার লিস্ট ঠিক নেই');
  if (list.length < 1) throw new Error('কমপক্ষে ১টি ব্যানার রাখতে হবে');
  if (list.length > MAX_BANNERS) throw new Error('সর্বোচ্চ ' + MAX_BANNERS + 'টি ব্যানার রাখা যাবে');
  return list.map(function (e) {
    e = String(e);
    if (DEFAULT_BANNERS.indexOf(e) !== -1 || SAFE_FILE.test(e)) return e;
    throw new Error('ব্যানারের নাম ঠিক নেই');
  });
}

function cleanUrl(u) {
  u = String(u == null ? '' : u).trim().slice(0, 300);
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  if (!/^https?:\/\/[^\s<>"']+$/i.test(u)) throw new Error('লিংক ঠিক নেই');
  return u;
}

function sanitizeQuick(list) {
  if (!Array.isArray(list) || list.length !== 3) throw new Error('বাটনের তথ্য ঠিক নেই');
  return list.map(function (q, i) {
    return {
      label: String((q && q.label) || '').trim().slice(0, 30) || DEFAULT_QUICK[i].label,
      url: cleanUrl(q && q.url)
    };
  });
}

function bannerSrc(e) {
  return e.indexOf('default:') === 0 ? '/' + encodeURI(e.slice(8)) : '/uploads/' + e;
}
function bannerList() { return config.banners || DEFAULT_BANNERS; }
function isUploaded(e) { return typeof e === 'string' && e.indexOf('default:') !== 0 && SAFE_FILE.test(e); }

function loadLocal() {
  config = emptyCfg();
  try {
    const j = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (typeof j.logo === 'string' && SAFE_FILE.test(j.logo) && fs.existsSync(path.join(UPLOAD_DIR, j.logo))) config.logo = j.logo;
    if (typeof j.ffBanner === 'string' && SAFE_FILE.test(j.ffBanner) && fs.existsSync(path.join(UPLOAD_DIR, j.ffBanner))) config.ffBanner = j.ffBanner;
    if (j.images && typeof j.images === 'object') {
      const im = {};
      IMG_KEYS.forEach(function (k) {
        const n = j.images[k];
        if (k !== 'logo' && k !== 'ffBanner' && typeof n === 'string' && SAFE_FILE.test(n) && fs.existsSync(path.join(UPLOAD_DIR, n))) im[k] = n;
      });
      if (Object.keys(im).length) config.images = im;
    }
    const pr = {};
    if (j.prod && typeof j.prod === 'object') {
      PRODUCTS.forEach(function (p) {
        if (!j.prod[p.key]) return;
        try { const c = sanitizeProd(j.prod[p.key]); if (Object.keys(c).length) pr[p.key] = c; } catch (e) {}
      });
    }
    if (j.ffPackages) { try { pr.ff = Object.assign({}, pr.ff, { packages: sanitizePackages(j.ffPackages) }); } catch (e) {} }
    if (Object.keys(pr).length) config.prod = pr;
    if (j.texts && typeof j.texts === 'object') {
      const tx = {};
      TEXTS.forEach(function (t) { if (typeof j.texts[t.id] === 'string' && j.texts[t.id].trim()) tx[t.id] = j.texts[t.id].trim().slice(0, t.max); });
      if (Object.keys(tx).length) config.texts = tx;
    }
    if (j.banners) {
      const b = sanitizeBanners(j.banners).filter(function (e) { return !isUploaded(e) || fs.existsSync(path.join(UPLOAD_DIR, e)); });
      config.banners = b.length ? b : null;
    }
    if (j.quick) config.quick = sanitizeQuick(j.quick);
    if (Array.isArray(j.paymentMethods)) {
      const pm = sanitizePaymentMethods(j.paymentMethods);
      if (pm) config.paymentMethods = pm;
    }
    if (Array.isArray(j.dynamicProducts)) {
      const dyn = [];
      j.dynamicProducts.slice(0, 100).forEach(function (d) {
        try { const c = sanitizeDynamicProduct(d); if (!dyn.some(function (x) { return x.key === c.key; })) dyn.push(c); } catch (e) {}
      });
      if (dyn.length) config.dynamicProducts = dyn;
    }
  } catch (e) {}
  cfgVersion++;
  renderCache = null;
}

function writeLocalConfig(obj) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, CONFIG_FILE);
}

// ===== Google লগইন করা ইউজারদের রেকর্ড (অ্যাডমিনে দেখানোর জন্য) =====
const USERS_FILE = path.join(DATA_DIR, 'users.json');
let users = [];
function loadUsers() {
  users = [];
  try {
    const j = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    if (Array.isArray(j.users)) users = j.users.filter(function (u) { return u && typeof u.sub === 'string'; }).slice(0, 500);
  } catch (e) {}
}
function saveUsersLocal() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(USERS_FILE + '.tmp', JSON.stringify({ users: users }, null, 2));
    fs.renameSync(USERS_FILE + '.tmp', USERS_FILE);
  } catch (e) {}
}
function recordUser(info) {
  if (!info || !info.sub) return;
  const now = Date.now();
  let u = users.filter(function (x) { return x.sub === info.sub; })[0];
  if (!u && info.email) u = users.filter(function (x) { return (x.email || '').toLowerCase() === String(info.email).toLowerCase(); })[0];
  if (u) {
    if (!u.sub) u.sub = info.sub;
    u.name = info.name || u.name; u.email = info.email || u.email; u.picture = info.picture || u.picture;
    u.lastSeen = now; u.logins = (u.logins || 0) + 1;
  } else {
    users.unshift({ sub: info.sub, name: info.name || '', email: info.email || '', picture: info.picture || '', firstSeen: now, lastSeen: now, logins: 1 });
    if (users.length > 500) users.length = 500;
  }
  saveUsersLocal();
  if (USE_GH && storage.ok) {
    enqueueCoalesced('users.json', function () { return ghPut(GH_DIR + '/users.json', Buffer.from(JSON.stringify({ users: users }, null, 2)), 'Update users'); }).catch(function () {});
  }
}
function saveUsersRemote() {
  if (USE_GH && storage.ok) {
    enqueueCoalesced('users.json', function () { return ghPut(GH_DIR + '/users.json', Buffer.from(JSON.stringify({ users: users }, null, 2)), 'Update users'); }).catch(function () {});
  }
}

// ===== Add Money পেমেন্টের লেজার (UddoktaPay) =====
const PAYMENTS_FILE = path.join(DATA_DIR, 'payments.json');
let payments = [];
function loadPayments() {
  payments = [];
  try {
    const j = JSON.parse(fs.readFileSync(PAYMENTS_FILE, 'utf8'));
    if (Array.isArray(j.payments)) payments = j.payments.filter(function (p) { return p && typeof p.invoice_id === 'string'; }).slice(0, 1000);
  } catch (e) {}
}
function savePaymentsLocal() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(PAYMENTS_FILE + '.tmp', JSON.stringify({ payments: payments }, null, 2));
    fs.renameSync(PAYMENTS_FILE + '.tmp', PAYMENTS_FILE);
  } catch (e) {}
}
function savePaymentsRemote() {
  if (USE_GH && storage.ok) {
    enqueueCoalesced('payments.json', function () { return ghPut(GH_DIR + '/payments.json', Buffer.from(JSON.stringify({ payments: payments }, null, 2)), 'Update payments'); }).catch(function () {});
  }
}
function savePayments() { savePaymentsLocal(); savePaymentsRemote(); }
function findUserBySub(sub) {
  if (!sub) return null;
  return users.filter(function (x) { return x.sub === sub; })[0] || null;
}
function findUserByEmail(email) {
  if (!email) return null;
  return users.filter(function (x) { return (x.email || '').toLowerCase() === String(email).toLowerCase(); })[0] || null;
}
function userBalance(u) {
  if (!u) return 0;
  const b = Number(u.balance);
  return Number.isFinite(b) && b > 0 ? b : 0;
}
function publicPayment(p) {
  return {
    invoice_id: p.invoice_id || '', transaction_id: p.transaction_id || '',
    amount: p.amount || 0, method: p.method || '', method_id: p.method_id || '',
    source: p.source || 'uddoktapay', sender_number: p.sender_number || '',
    status: p.status || 'PENDING', date: p.date || 0,
    name: p.name || '', email: p.email || ''
  };
}

// ===== অর্ডার সিস্টেম (Wallet Pay / Instant Pay) =====
// স্ট্যাটাস: AWAITING_PAYMENT (Instant Pay, টাকা বাকি) -> PROCESSING (টাকা পাওয়া গেছে,
// ম্যানুয়াল ডেলিভারি চলছে) -> COMPLETED / REJECTED।
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
let orders = [];
function loadOrders() {
  orders = [];
  try {
    const j = JSON.parse(fs.readFileSync(ORDERS_FILE, 'utf8'));
    if (Array.isArray(j.orders)) orders = j.orders.filter(function (o) { return o && typeof o.id === 'string'; }).slice(0, 1000);
  } catch (e) {}
}
function saveOrdersLocal() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(ORDERS_FILE + '.tmp', JSON.stringify({ orders: orders }, null, 2));
    fs.renameSync(ORDERS_FILE + '.tmp', ORDERS_FILE);
  } catch (e) {}
}
function saveOrdersRemote() {
  if (USE_GH && storage.ok) {
    enqueueCoalesced('orders.json', function () { return ghPut(GH_DIR + '/orders.json', Buffer.from(JSON.stringify({ orders: orders }, null, 2)), 'Update orders'); }).catch(function () {});
  }
}
function saveOrders() { saveOrdersLocal(); saveOrdersRemote(); }

// সংবেদনশীল ফিল্ড (পাসওয়ার্ড / ব্যাকআপ কোড) AES-256-GCM দিয়ে এনক্রিপ্ট করে রাখা হয়।
// চাবি সার্ভারের নিজের secret env থেকে তৈরি — কোডে কোনো secret লেখা নেই, মান লগ হয় না।
function orderFieldKey() {
  const base = process.env['FFX-USER-SECRET'] || process.env.FFX_USER_SECRET || ADMIN_PASSWORD || '';
  return crypto.createHash('sha256').update('ffx-order-field-secret:' + base).digest();
}
function isSensitiveField(id, label) {
  const t = String(id || '') + ' ' + String(label || '');
  // 'codEm' (Gmail) যেন ভুলে 'code' মিলে না যায়, তাই শব্দের সীমানা দেখা হয়
  return /password|backup|secret|otp/i.test(t) ||
    /(^|[^a-z])pass([^a-z]|$)/i.test(t) ||
    /(^|[^a-z])code([^a-z]|$)/i.test(t) ||
    /(pw|bc\d)$/i.test(String(id || ''));
}
function encryptFieldValue(v) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', orderFieldKey(), iv);
  const enc = Buffer.concat([c.update(String(v), 'utf8'), c.final()]);
  return 'v1:' + iv.toString('base64') + ':' + c.getAuthTag().toString('base64') + ':' + enc.toString('base64');
}
function decryptFieldValue(v) {
  try {
    const parts = String(v || '').split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') return '';
    const d = crypto.createDecipheriv('aes-256-gcm', orderFieldKey(), Buffer.from(parts[1], 'base64'));
    d.setAuthTag(Buffer.from(parts[2], 'base64'));
    return Buffer.concat([d.update(Buffer.from(parts[3], 'base64')), d.final()]).toString('utf8');
  } catch (e) { return ''; }
}
// ক্লায়েন্টের পাঠানো ফর্ম ফিল্ড যাচাই + সংবেদনশীলগুলো এনক্রিপ্ট (plaintext কখনো ডিস্কে/GitHub-এ যায় না)
function sanitizeOrderFields(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 10).map(function (f) {
    const id = String((f && f.id) || '').trim().slice(0, 60);
    const label = String((f && f.label) || id).trim().slice(0, 80);
    const value = String((f && f.value) == null ? '' : f.value).slice(0, 500);
    if (!id && !label) return null;
    if (isSensitiveField(id, label)) return { id: id, label: label, enc: encryptFieldValue(value) };
    return { id: id, label: label, value: value };
  }).filter(Boolean);
}
function orderThumb(o) {
  const dyn = findDynamic(o.product_key);
  if (dyn) return dyn.image ? '/uploads/' + dyn.image : '/icon-512.jpg';
  const prod = PRODUCTS.filter(function (x) { return x.key === o.product_key; })[0];
  if (!prod || !IMAGES[prod.img]) return '';
  const f = imgGet(config, prod.img);
  return f ? '/uploads/' + f : '/' + IMAGES[prod.img].file;
}
function publicOrder(o, forAdmin) {
  const prod = PRODUCTS.filter(function (x) { return x.key === o.product_key; })[0];
  const dyn = findDynamic(o.product_key);
  return {
    id: o.id, product_key: o.product_key || '', product: o.product || '',
    hash: prod ? prod.hash : (dyn ? dyn.hash : ''), thumb: orderThumb(o),
    history: Array.isArray(o.history) ? o.history : [{ status: 'placed', at: o.created_at || 0 }],
    package: o.package || '', price: o.price || 0, pay_method: o.pay_method || '',
    fields: (o.fields || []).map(function (f) {
      if (f.enc) return { id: f.id || '', label: f.label || '', value: forAdmin ? (decryptFieldValue(f.enc) || '(ডিক্রিপ্ট করা যায়নি)') : '••••••' };
      return { id: f.id || '', label: f.label || '', value: f.value || '' };
    }),
    status: o.status || 'PROCESSING', invoice_id: o.invoice_id || '',
    transaction_id: o.transaction_id || '',
    name: o.name || '', email: o.email || '', username: o.username || '',
    refunded: !!o.refunded,
    created_at: o.created_at || 0, updated_at: o.updated_at || o.created_at || 0,
    paid_at: o.paid_at || 0, completed_at: o.completed_at || 0,
    fft_status: o.fft_status || '', vertex_status: o.vertex_status || '', auto_supplier: o.auto_supplier || '', auto_note: forAdmin ? (o.auto_note || '') : ''
  };
}
// কার্যকর ক্যাটালগ: FFX.html-এর ডিফল্ট প্যাকেজ + অ্যাডমিনের বদলানো দাম (config.prod)
function effectiveProduct(key) {
  const dyn = findDynamic(key);
  if (dyn) return { key: key, title: dyn.title || dyn.name, packages: dyn.packages || [], enabled: dyn.enabled !== false, dynamic: true };
  const prod = PRODUCTS.filter(function (x) { return x.key === key; })[0];
  if (!prod) return null;
  const d = getDefaults()[key] || { name: '', title: '', packages: [] };
  const c = (config.prod || {})[key] || {};
  return {
    key: key,
    title: c.title || d.title || c.name || d.name || key,
    packages: fftMergedPackages(key, d.packages || []),
    enabled: c.enabled !== false
  };
}
function parseMetadata(v) {
  if (!v || !v.metadata) return {};
  if (typeof v.metadata === 'string') { try { return JSON.parse(v.metadata) || {}; } catch (e) { return {}; } }
  return v.metadata || {};
}
// Instant Pay-এর টাকা এলে অর্ডারকে PROCESSING করা (ওয়ালেটে ক্রেডিট নয়), idempotent।
// explicit=true শুধু /order/success রিটার্নে — তখন metadata না থাকলে ইউজার+অ্যামাউন্ট মিলিয়ে খোঁজা হয়।
function markOrderPaid(v, sess, explicit) {
  if (!v || !v.invoice_id) return null;
  const inv = String(v.invoice_id);
  const md = parseMetadata(v);
  let o = null;
  if (md.order_id) o = orders.filter(function (x) { return x.id === String(md.order_id); })[0] || null;
  if (!o) o = orders.filter(function (x) { return x.invoice_id && x.invoice_id === inv; })[0] || null;
  if (!o && explicit) {
    const amt = Number(v.amount);
    const sub = (sess && sess.sub) || md.sub || '';
    const email = String((sess && sess.email) || md.email || '').toLowerCase();
    o = orders.filter(function (x) {
      return x.status === 'AWAITING_PAYMENT' && Math.round(Number(x.price) || 0) === Math.round(amt || 0) &&
        ((sub && x.sub === sub) || (email && String(x.email || '').toLowerCase() === email)) &&
        Date.now() - (x.created_at || 0) < 24 * 60 * 60 * 1000;
    }).sort(function (a, b) { return b.created_at - a.created_at; })[0] || null;
  }
  if (!o) return null;
  if (o.status === 'PROCESSING' || o.status === 'COMPLETED') {
    if (!o.invoice_id) { o.invoice_id = inv; o.updated_at = Date.now(); saveOrders(); }
    if (o.status === 'PROCESSING') autoDeliver(o);
    return o; // আগেই paid — দ্বিতীয়বার কিছু হবে না
  }
  if (o.status !== 'AWAITING_PAYMENT') return o;
  const amt = Number(v.amount);
  if (Number.isFinite(amt) && amt > 0 && Math.round(amt) < Math.round(Number(o.price) || 0)) return null; // কম টাকা এলে paid নয়
  const tx = String(v.transaction_id || '');
  if (tx && (orders.some(function (x) { return x !== o && x.transaction_id === tx && (x.status === 'PROCESSING' || x.status === 'COMPLETED'); }) ||
      payments.some(function (x) { return x.status === 'COMPLETED' && String(x.transaction_id || '') === tx; }))) return o;
  o.status = 'PROCESSING';
  o.history = (Array.isArray(o.history) ? o.history : []).concat([{ status: 'paid', at: Date.now() }]);
  o.invoice_id = inv;
  o.transaction_id = tx;
  o.paid_at = Date.now();
  o.updated_at = Date.now();
  saveOrders();
  if (typeof managerAlert === 'function') managerAlert('new_order', '🛒 নতুন paid order (Instant Pay)\n' + o.id + ' · ' + (o.product || '') + ' — ' + (o.package || '') + ' · ৳' + o.price + '\nCustomer: ' + (o.name || o.username || ''), 'paid:' + o.id);
  autoDeliver(o);
  return o;
}
function maskName(n) {
  const t = String(n || '').trim();
  if (!t) return 'কাস্টমার';
  if (t.length === 1) return t + '***';
  return t.slice(0, 1) + '***' + t.slice(-1);
}
function newOrderId() {
  for (let i = 0; i < 50; i++) {
    const id = 'ORD-' + String(100000 + Math.floor(Math.random() * 900000));
    if (!orders.some(function (x) { return x.id === id; })) return id;
  }
  return 'ORD-' + Date.now().toString().slice(-6);
}

// ===== FreFireTopup Reseller API অটো ডেলিভারি =====
// Key শুধু Render Environment-এ (FREFIRETOPUP_API_KEY); কোডে/লগে/অর্ডারে কখনো নয়।
// Key না থাকলে অটো ডেলিভারি বন্ধ — আগের মতোই ম্যানুয়াল ডেলিভারি চলবে।
const FREFIRETOPUP_API_KEY = (process.env.FREFIRETOPUP_API_KEY || '').trim();
const FREFIRETOPUP_API_BASE = (process.env.FREFIRETOPUP_API_BASE || 'https://frefiretopup.com/api/v1').trim().replace(/\/$/, '');
const FFT_POLL_MS = Math.max(50, Number(process.env.FREFIRETOPUP_POLL_MS) || 15000);
const FFT_POLL_MAX_MS = 5 * 60 * 1000;
const FFT_PRODUCTS = { uid: true, wm: true, wl: true, lu: true };
let fftProductsCache = { at: 0, list: null };
const fftInFlight = new Set();
const fftPolling = new Set();

function fftLog(orderId, msg) {
  console.log('[FreFireTopup ' + orderId + '] ' + msg);
}
async function fftApi(method, apiPath, payload, timeoutMs) {
  const r = await fetch(FREFIRETOPUP_API_BASE + apiPath, {
    method: method,
    headers: {
      'Authorization': 'Bearer ' + FREFIRETOPUP_API_KEY,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: payload ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(timeoutMs || 30000)
  });
  let j = null;
  try { j = await r.json(); } catch (e) { j = null; }
  if (!r.ok || !j || j.ok !== true) {
    const code = (j && j.error && j.error.code) || ('http_' + r.status);
    const err = new Error('FreFireTopup API error: ' + code);
    err.code = code;
    throw err;
  }
  return j.data;
}
async function fftGetProducts() {
  if (fftProductsCache.list && Date.now() - fftProductsCache.at < 10 * 60 * 1000) return fftProductsCache.list;
  const data = await fftApi('GET', '/products');
  const list = Array.isArray(data) ? data : [];
  fftProductsCache = { at: Date.now(), list: list };
  return list;
}
function fftNorm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
// সাইটের প্যাকেজ নাম থেকে API প্যাকেজ মেলানো (নাম/amount দেখে; মিল না হলে null = ম্যানুয়াল)
function fftMatchPackage(order, list) {
  const name = fftNorm(order.package);
  const usable = list.filter(function (p) { return p && p.package_id && p.in_stock !== false; });
  function apiName(p) { return fftNorm((p.product_name || '') + ' ' + (p.name || '') + ' ' + (p.product || '')); }
  function multiplier(s) {
    const m = s.match(/(?:^| )(\d+) ?x(?: |$)/);
    return m ? Number(m[1]) : 1;
  }
  // Level Up Pass (Full / Level N)
  if (/level up/.test(name)) {
    const lvl = name.match(/level (\d+)/);
    return usable.filter(function (p) {
      const an = apiName(p);
      if (!/level up/.test(an)) return false;
      if (/full/.test(name)) return /full/.test(an);
      const al = an.match(/level (\d+)/);
      return !!(lvl && al && Number(al[1]) === Number(lvl[1]));
    })[0] || null;
  }
  // Weekly Lite (1X/2X/...)
  if (/weekly lite/.test(name)) {
    const want = multiplier(name);
    return usable.filter(function (p) {
      const an = apiName(p);
      return /weekly lite/.test(an) && multiplier(an) === want;
    })[0] || null;
  }
  // Weekly / Monthly (কম্বো হলে শুধু হুবহু কম্বো প্যাকেজ থাকলেই)
  if (/weekly|monthly/.test(name)) {
    const w = (name.match(/(\d+) ?x weekly/) || [])[1];
    const mo = (name.match(/(\d+) ?x monthly/) || [])[1];
    const wantW = /weekly/.test(name) ? Number(w || 1) : 0;
    const wantM = /monthly/.test(name) ? Number(mo || 1) : 0;
    return usable.filter(function (p) {
      const an = apiName(p);
      if (/weekly lite|level up|diamond/.test(an)) return false;
      const aw = (an.match(/(\d+) ?x weekly/) || [])[1];
      const am = (an.match(/(\d+) ?x monthly/) || [])[1];
      const gotW = /weekly/.test(an) ? Number(aw || 1) : 0;
      const gotM = /monthly/.test(an) ? Number(am || 1) : 0;
      return gotW === wantW && gotM === wantM && (gotW > 0 || gotM > 0);
    })[0] || null;
  }
  // Diamond প্যাক (amount মিলিয়ে)
  const dm = name.match(/(\d+) diamond/);
  if (dm) {
    const want = Number(dm[1]);
    return usable.filter(function (p) {
      const an = apiName(p);
      if (/level up|weekly|monthly/.test(an)) return false;
      if (Number(p.amount) === want) return true;
      const am = an.match(/(\d+) diamond/);
      return !!(am && Number(am[1]) === want);
    })[0] || null;
  }
  return null;
}
function fftPlayerId(order) {
  const fields = Array.isArray(order.fields) ? order.fields : [];
  for (const f of fields) {
    if (!f || f.enc) continue;
    const id = String(f.id || '');
    const label = String(f.label || '');
    const value = String(f.value || '').trim();
    if (!/^[A-Za-z0-9]{4,32}$/.test(value)) continue;
    if (/^(uidInp|wmInp|wlInp|luInp)$/.test(id) || /player|uid|গেমের আইডি/i.test(id + ' ' + label)) return value;
  }
  return '';
}
function fftNote(order, note, historyStatus) {
  if (order.auto_note === note) return;
  if (historyStatus === 'auto_failed' && typeof managerAlert === 'function') {
    managerAlert('auto_failed', '⚠️ Auto delivery সমস্যা\n' + order.id + ' · ' + (order.product || '') + ' — ' + (order.package || '') + ' · ৳' + order.price + '\n' + note, 'autofail:' + order.id + ':' + note);
  }
  order.auto_note = note;
  if (historyStatus) {
    order.history = (Array.isArray(order.history) ? order.history : []).concat([{ status: historyStatus, at: Date.now() }]);
  }
  order.updated_at = Date.now();
  saveOrders();
}
function fftApplyStatus(order, data) {
  if (!data) return false;
  if (data.order_no && !order.fft_order_no) order.fft_order_no = String(data.order_no);
  const st = String(data.status || '').toLowerCase();
  if (st) order.fft_status = st;
  if (st === 'completed') {
    if (order.status === 'PROCESSING') {
      order.status = 'COMPLETED';
      order.completed_at = Date.now();
      order.auto_note = '';
      order.history = (Array.isArray(order.history) ? order.history : []).concat([{ status: 'completed', at: Date.now() }]);
      fftLog(order.id, 'auto-delivery completed');
    }
    order.updated_at = Date.now();
    saveOrders();
    return true;
  }
  if (st === 'failed' || st === 'refunded' || st === 'partial' || st === 'partial_refunded') {
    // কাস্টমারকে অটো রিফান্ড নয় — ম্যানুয়াল দেখার জন্য PROCESSING-এই থাকবে
    fftNote(order, 'FreFireTopup অটো ডেলিভারি ' + st + ' — ম্যানুয়ালি দেখুন', 'auto_failed');
    fftLog(order.id, 'auto-delivery ' + st + ' (manual handling)');
    return true;
  }
  order.updated_at = Date.now();
  saveOrders();
  return false;
}
function fftPoll(order, startedAt) {
  if (!FREFIRETOPUP_API_KEY || !order.fft_order_no || fftPolling.has(order.id)) return;
  fftPolling.add(order.id);
  const start = startedAt || Date.now();
  const tick = async function () {
    try {
      const data = await fftApi('GET', '/orders/' + encodeURIComponent(order.fft_order_no));
      if (fftApplyStatus(order, data)) { fftPolling.delete(order.id); return; }
    } catch (e) {
      fftLog(order.id, 'poll error ' + ((e && e.code) || 'network'));
    }
    if (order.status !== 'PROCESSING' || Date.now() - start > FFT_POLL_MAX_MS) {
      fftPolling.delete(order.id);
      return;
    }
    const t = setTimeout(tick, FFT_POLL_MS);
    if (t.unref) t.unref();
  };
  const t = setTimeout(tick, FFT_POLL_MS);
  if (t.unref) t.unref();
}
// পেমেন্ট পাওয়া অর্ডারে অটো ডেলিভারি চেষ্টা (async, HTTP রেসপন্স আটকায় না)
function fftAutoDeliver(order) {
  if (!FREFIRETOPUP_API_KEY || !order || order.status !== 'PROCESSING') return;
  if (!FFT_PRODUCTS[order.product_key]) return;
  if (order.fft_order_no) { fftPoll(order); return; }
  if (fftInFlight.has(order.id)) return;
  const playerId = fftPlayerId(order);
  if (!playerId) return;
  fftInFlight.add(order.id);
  (async function () {
    try {
      const list = await fftGetProducts();
      const pkg = fftMatchPackage(order, list);
      if (!pkg) {
        fftNote(order, 'FreFireTopup API-তে এই প্যাকেজ মেলেনি — ম্যানুয়াল ডেলিভারি', 'auto_skipped');
        fftLog(order.id, 'no matching API package (manual)');
        return;
      }
      const apiPrice = Number(pkg.price);
      if (!Number.isFinite(apiPrice) || apiPrice > Number(order.price)) {
        // লসে বিক্রি নয় — ম্যানুয়াল হাতে থাকবে
        fftNote(order, 'FreFireTopup অটো ডেলিভারি লসে পড়বে — ম্যানুয়ালি দেখুন', 'auto_skipped');
        fftLog(order.id, 'API price above site price (manual)');
        return;
      }
      const data = await fftApi('POST', '/orders', {
        package_id: pkg.package_id,
        player_id: playerId,
        reference: order.id
      });
      order.fft_price = apiPrice;
      order.auto_supplier = 'FreFireTopup';
      fftLog(order.id, 'API order placed, status ' + String((data && data.status) || 'processing'));
      if (!fftApplyStatus(order, data)) fftPoll(order);
    } catch (e) {
      const code = (e && e.code) || 'network';
      fftNote(order, 'FreFireTopup অটো ডেলিভারি হয়নি (' + code + ') — ম্যানুয়ালি দেখুন', 'auto_failed');
      fftLog(order.id, 'auto-delivery error ' + code);
    } finally {
      fftInFlight.delete(order.id);
    }
  })();
}
// সার্ভার চালুর পর অর্ধেক ডেলিভারির পোলিং আবার শুরু
function fftResumePolling() {
  if (!FREFIRETOPUP_API_KEY) return;
  orders.forEach(function (o) {
    if (o && o.status === 'PROCESSING' && o.fft_order_no) fftPoll(o);
  });
}


// ===== Vertex Bazaar Reseller API (দ্বিতীয়/সস্তা সাপ্লায়ার) =====
// Key শুধু Render Environment-এ (VERTEX_API_KEY); কোডে/লগে/ক্লায়েন্টে কখনো নয়।
// সস্তা হলে Vertex আগে; নিশ্চিত ব্যর্থ হলে FreFireTopup ফলব্যাক। Vertex
// processing থাকলে FreFireTopup অর্ডার নয় — ডাবল ডেলিভারি হবে না।
const VERTEX_API_KEY = (process.env.VERTEX_API_KEY || '').trim();
const VERTEX_API_BASE = (process.env.VERTEX_API_BASE || 'https://vertexbazaar.com').trim().replace(/\/$/, '');
const VERTEX_POLL_MS = Math.max(50, Number(process.env.VERTEX_POLL_MS) || FFT_POLL_MS);
let vertexCache = { at: 0, product: null, variations: null, rate: 0 };
const vertexPolling = new Set();
const autoInFlight = new Set();

function vertexLog(orderId, msg) { console.log('[Vertex ' + orderId + '] ' + msg); }
async function vertexApi(method, apiPath, payload, timeoutMs) {
  const r = await fetch(VERTEX_API_BASE + apiPath, {
    method: method,
    headers: { 'X-Api-Key': VERTEX_API_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(timeoutMs || 30000)
  });
  let j = null;
  try { j = await r.json(); } catch (e) { j = null; }
  if (!r.ok || !j || j.ok !== true) {
    const code = (j && j.error && j.error.code) || ('http_' + r.status);
    const err = new Error('Vertex API error: ' + code);
    err.code = code;
    err.definite = !!(j && j.error && j.error.code); // সার্ভার স্পষ্ট refuse করেছে
    throw err;
  }
  return j.data;
}
function vertexList(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  for (const k of ['products', 'items', 'results', 'data']) if (Array.isArray(data[k])) return data[k];
  return [];
}
// Free Fire BD প্রোডাক্ট ডাইনামিকভাবে খোঁজা (ID হার্ডকোড নয়)
async function vertexGetCatalog() {
  if (vertexCache.product && Date.now() - vertexCache.at < 10 * 60 * 1000) return vertexCache;
  const data = await vertexApi('GET', '/api/v1/reseller/products?group=top_up&per_page=100&page=1');
  const list = vertexList(data);
  let best = null, bestScore = -1;
  for (const prod of list) {
    const n = fftNorm((prod.name || '') + ' ' + (prod.slug || ''));
    if (!/free fire/.test(n)) continue;
    if (/indo|indonesia|shell|unipin|like|voucher|pin/.test(n)) continue;
    let score = 0;
    if (/\bbd\b|bangladesh/.test(n)) score += 4;
    if (/diamond|uid|top up|topup/.test(n)) score += 2;
    if (prod.in_stock !== false) score += 1;
    if (score > bestScore) { bestScore = score; best = prod; }
  }
  if (!best) throw Object.assign(new Error('Vertex Free Fire product not found'), { code: 'PRODUCT_NOT_FOUND', definite: true });
  const detail = await vertexApi('GET', '/api/v1/reseller/products/' + encodeURIComponent(best.id));
  const d = (detail && detail.product) || detail || {};
  const variations = d.variations || d.packages || best.variations || [];
  let rate = Number(d.usdt_rate || (detail && detail.usdt_rate) || 0);
  if (!rate) {
    try { const w = await vertexApi('GET', '/api/v1/reseller/wallet'); rate = Number((w && w.usdt_rate) || 0); } catch (e) {}
  }
  vertexCache = { at: Date.now(), product: best, variations: variations, rate: rate };
  return vertexCache;
}
// অর্ডারের জন্য Vertex variation + BDT খরচ (মিল/rate না হলে null)
async function vertexQuote(order) {
  const cat = await vertexGetCatalog();
  if (!cat.rate) return null;
  const synthetic = (cat.variations || []).filter(function (v) { return v && v.in_stock !== false; }).map(function (v) {
    const label = String(v.label || v.name || '');
    const dm = fftNorm(label).match(/(\d+) diamond/);
    return { package_id: v.id, name: label, product_name: '', product: '', amount: dm ? Number(dm[1]) : 0, _v: v };
  });
  const hit = fftMatchPackage(order, synthetic);
  if (!hit) return null;
  const usdt = Number(hit._v.reseller_price_usdt != null ? hit._v.reseller_price_usdt : hit._v.price_usdt);
  if (!Number.isFinite(usdt) || usdt <= 0) return null;
  return { product_id: cat.product.id, variation_id: hit._v.id, costBdt: usdt * cat.rate };
}
function vertexApplyStatus(order, data) {
  const o = (data && data.order) || data || {};
  if (o.id && !order.vertex_order_id) order.vertex_order_id = String(o.id);
  const st = String(o.status || '').toLowerCase();
  if (st) order.vertex_status = st;
  if (st === 'completed' || st === 'complete' || st === 'delivered' || st === 'success') {
    if (order.status === 'PROCESSING') {
      order.status = 'COMPLETED';
      order.completed_at = Date.now();
      order.auto_note = '';
      order.history = (Array.isArray(order.history) ? order.history : []).concat([{ status: 'completed', at: Date.now() }]);
      vertexLog(order.id, 'auto-delivery completed');
    }
    order.updated_at = Date.now(); saveOrders();
    return 'completed';
  }
  if (st === 'failed' || st === 'refunded' || st === 'cancelled' || st === 'canceled' || st === 'rejected') {
    order.updated_at = Date.now(); saveOrders();
    vertexLog(order.id, 'auto-delivery ' + st + ' (fallback/manual)');
    return 'failed';
  }
  if (st === 'partial' || st === 'partial_refunded') {
    // আংশিক ডেলিভারি — ফলব্যাক নয়, ম্যানুয়াল
    fftNote(order, 'Vertex Bazaar অটো ডেলিভারি ' + st + ' — ম্যানুয়ালি দেখুন', 'auto_failed');
    return 'partial';
  }
  order.updated_at = Date.now(); saveOrders();
  return '';
}
function vertexPoll(order, startedAt) {
  if (!VERTEX_API_KEY || !order.vertex_order_id || vertexPolling.has(order.id)) return;
  vertexPolling.add(order.id);
  const start = startedAt || Date.now();
  const tick = async function () {
    try {
      const data = await vertexApi('GET', '/api/v1/reseller/orders/' + encodeURIComponent(order.vertex_order_id));
      const r = vertexApplyStatus(order, data);
      if (r === 'completed' || r === 'partial') { vertexPolling.delete(order.id); return; }
      if (r === 'failed') {
        vertexPolling.delete(order.id);
        if (order.status === 'PROCESSING' && !order.fft_order_no) fftAutoDeliver(order); // নিশ্চিত ব্যর্থ — ফলব্যাক
        return;
      }
    } catch (e) {
      vertexLog(order.id, 'poll error ' + ((e && e.code) || 'network'));
    }
    if (order.status !== 'PROCESSING' || Date.now() - start > FFT_POLL_MAX_MS) { vertexPolling.delete(order.id); return; }
    const t = setTimeout(tick, VERTEX_POLL_MS);
    if (t.unref) t.unref();
  };
  const t = setTimeout(tick, VERTEX_POLL_MS);
  if (t.unref) t.unref();
}
// true = Vertex অর্ডার তৈরি হয়েছে (processing/completed); false = নিশ্চিত হয়নি, ফলব্যাক চলবে
async function vertexTryDeliver(order, playerId, quote) {
  try {
    const data = await vertexApi('POST', '/api/v1/reseller/orders', {
      product_id: quote.product_id,
      variation_id: quote.variation_id,
      quantity: 1,
      client_ref: order.id,
      fields: { player_id: playerId }
    });
    order.auto_supplier = 'Vertex Bazaar';
    const r = vertexApplyStatus(order, data);
    vertexLog(order.id, 'API order placed, status ' + String(order.vertex_status || 'processing'));
    if (r === 'failed') return false;
    if (!r) vertexPoll(order);
    return true;
  } catch (e) {
    const code = (e && e.code) || 'network';
    vertexLog(order.id, 'auto-delivery error ' + code);
    if (e && e.definite) return false; // INSUFFICIENT_WALLET ইত্যাদি — চার্জ হয়নি
    // অস্পষ্ট (timeout/network): অর্ডার তৈরি হয়ে থাকতে পারে — ডাবল ডেলিভারি এড়াতে ফলব্যাক নয়
    fftNote(order, 'Vertex Bazaar অটো ডেলিভারির অবস্থা অস্পষ্ট (' + code + ') — ম্যানুয়ালি দেখুন', 'auto_failed');
    return true;
  }
}
// ===== সাপ্লায়ার বাছাই: সস্তা আগে, ব্যর্থ হলে ফলব্যাক =====
function autoDeliver(order) {
  if (!order || order.status !== 'PROCESSING') return;
  if (!FFT_PRODUCTS[order.product_key]) return;
  if (order.vertex_order_id && order.vertex_status !== 'failed' && order.vertex_status !== 'refunded') { vertexPoll(order); return; }
  if (order.fft_order_no) { fftPoll(order); return; }
  if (autoInFlight.has(order.id)) return;
  const playerId = fftPlayerId(order);
  if (!playerId) return;
  if (!VERTEX_API_KEY) { fftAutoDeliver(order); return; }
  autoInFlight.add(order.id);
  (async function () {
    try {
      let quote = null;
      try { quote = await vertexQuote(order); } catch (e) { vertexLog(order.id, 'quote error ' + ((e && e.code) || 'network')); }
      if (!quote || quote.costBdt > Number(order.price)) { fftAutoDeliver(order); return; }
      // FreFireTopup খরচের সাথে তুলনা (না পেলে Vertex-ই)
      let fftCost = null;
      if (FREFIRETOPUP_API_KEY) {
        try {
          const pkg = fftMatchPackage(order, await fftGetProducts());
          if (pkg && Number.isFinite(Number(pkg.price))) fftCost = Number(pkg.price);
        } catch (e) {}
      }
      if (fftCost != null && fftCost <= quote.costBdt && fftCost <= Number(order.price)) { fftAutoDeliver(order); return; }
      const placed = await vertexTryDeliver(order, playerId, quote);
      if (!placed && order.status === 'PROCESSING' && !order.fft_order_no) fftAutoDeliver(order);
    } finally {
      autoInFlight.delete(order.id);
    }
  })();
}
function vertexResumePolling() {
  if (!VERTEX_API_KEY) return;
  orders.forEach(function (o) {
    if (o && o.status === 'PROCESSING' && o.vertex_order_id &&
        o.vertex_status !== 'failed' && o.vertex_status !== 'refunded') vertexPoll(o);
  });
}

// ===== FreFireTopup প্যাকেজ/দাম অটো-সিঙ্ক =====
// API-তে নতুন প্যাকেজ এলে সাইটে নিজে নিজে দেখাবে; দাম = API দাম + মার্জিন,
// তবে অনুমোদিত দামের নিচে কখনো নয়। API কেনা দাম/key ক্লায়েন্টে যায় না —
// শুধু সাইটের বিক্রির দাম। Admin config-এ প্যাকেজ সেভ থাকলে সেটাই জিতবে।
const FFT_SYNC_FILE = path.join(DATA_DIR, 'fft-sync.json');
const FFT_SYNC_TTL_MS = 10 * 60 * 1000;
const FFT_PRICE_FLOOR = {
  '25 Diamond': 22, '50 Diamond': 40, '115 Diamond': 85, '240 Diamond': 165,
  '355 Diamond': 245, '480 Diamond': 325, '610 Diamond': 410, '1240 Diamond': 815,
  '2530 Diamond': 1600, '5060 Diamond': 3160, '10120 Diamond': 6280,
  'WEEKLY': 165, 'MONTHLY': 800, '1X Weekly Lite': 45
};
let fftSync = null;          // {at, ok, error, added, updated, removed, unavailable, packages:{uid:[...],...}}
let fftSyncLoaded = false;
let fftSyncInFlight = null;

function loadFftSync() {
  if (fftSyncLoaded) return;
  fftSyncLoaded = true;
  try {
    const j = JSON.parse(fs.readFileSync(FFT_SYNC_FILE, 'utf8'));
    if (j && typeof j === 'object' && j.packages) fftSync = j;
  } catch (e) {}
}
function saveFftSync() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FFT_SYNC_FILE + '.tmp', JSON.stringify(fftSync, null, 2));
    fs.renameSync(FFT_SYNC_FILE + '.tmp', FFT_SYNC_FILE);
  } catch (e) {}
  if (USE_GH && typeof storage !== 'undefined' && storage.ok) {
    enqueueCoalesced('fft-sync.json', function () { return ghPut(GH_DIR + '/fft-sync.json', Buffer.from(JSON.stringify(fftSync, null, 2)), 'Update FreFireTopup sync status'); }).catch(function () {});
  }
}
function fftSitePrice(apiPrice, name, staticPrice) {
  const floor = Math.max(FFT_PRICE_FLOOR[name] || 0, Number(staticPrice) || 0);
  // জানা প্যাকেজে অনুমোদিত দামই থাকবে (খরচ বেড়ে গেলে অন্তত ৳২ লাভ);
  // নতুন প্যাকেজে API দাম + max(৳২, ~৬%) মার্জিন।
  if (floor) return Math.max(floor, Math.ceil(apiPrice) + 2);
  return Math.ceil(apiPrice + Math.max(2, Math.ceil(apiPrice * 0.06)));
}
// API প্যাকেজ -> সাইটের প্রোডাক্ট + ক্যানোনিকাল নাম (অটো ডেলিভারির ম্যাচার যেন মেলাতে পারে)
function fftClassify(p) {
  const an = fftNorm((p.product_name || '') + ' ' + (p.name || '') + ' ' + (p.product || ''));
  if (/indo|shell|unipin|voucher|like/.test(an)) return null;
  if (Array.isArray(p.requires) && p.requires.length && p.requires.indexOf('player_id') < 0) return null;
  function mult(word) {
    const a = an.match(new RegExp('(\\d+) ?x ' + word));
    const b = an.match(new RegExp(word + ' ?x ?(\\d+)'));
    return Number((a && a[1]) || (b && b[1]) || 1);
  }
  if (/level up/.test(an)) {
    if (/full/.test(an)) return [{ key: 'lu', name: 'Full Level Up (1270 Diamond)' }];
    const lvl = an.match(/level (\d+)/);
    if (lvl) return [{ key: 'lu', name: 'Level Up Package - Level ' + lvl[1] }];
    return null;
  }
  if (/weekly lite/.test(an)) return [{ key: 'wl', name: mult('weekly lite') + 'X Weekly Lite' }];
  if (/weekly|monthly/.test(an)) {
    const w = /weekly/.test(an) ? mult('weekly') : 0;
    const mo = /monthly/.test(an) ? mult('monthly') : 0;
    let name;
    if (w && mo) name = w + 'X WEEKLY+' + mo + 'X MONTHLY';
    else if (w) name = w > 1 ? w + 'X WEEKLY' : 'WEEKLY';
    else name = mo > 1 ? mo + 'X MONTHLY' : 'MONTHLY';
    const out = [{ key: 'wm', name: name }];
    if ((w === 1 && !mo) || (mo === 1 && !w)) out.push({ key: 'uid', name: name });
    return out;
  }
  const dm = an.match(/(\d+) diamond/);
  const amount = Number(p.amount) || (dm ? Number(dm[1]) : 0);
  if (amount > 0 && (/diamond/.test(an) || /uid|topup|top up/.test(an))) {
    return [{ key: 'uid', name: amount + ' Diamond' }];
  }
  return null;
}
function fftBuildSynced(list) {
  const defs = getDefaults();
  const packages = { uid: [], wm: [], wl: [], lu: [] };
  const unavailable = [];
  const seen = {};
  (Array.isArray(list) ? list : []).forEach(function (p) {
    if (!p || !p.package_id) return;
    const targets = fftClassify(p);
    if (!targets) return;
    const apiPrice = Number(p.price);
    if (!Number.isFinite(apiPrice) || apiPrice <= 0) return;
    targets.forEach(function (t) {
      const id = t.key + '|' + t.name;
      if (seen[id]) return;
      seen[id] = true;
      if (p.in_stock === false) { unavailable.push({ product: t.key, name: t.name }); return; }
      const stat = ((defs[t.key] || {}).packages || []).filter(function (x) { return x.name === t.name; })[0];
      packages[t.key].push({ name: t.name, label: t.name, price: fftSitePrice(apiPrice, t.name, stat && stat.price) });
    });
  });
  return { packages: packages, unavailable: unavailable };
}
async function fftDoSync() {
  loadFftSync();
  const prev = fftSync;
  try {
    const data = await fftApi('GET', '/products', null, 8000);
    const list = Array.isArray(data) ? data : [];
    fftProductsCache = { at: Date.now(), list: list };
    const built = fftBuildSynced(list);
    const defs = getDefaults();
    const added = [], updated = [], removed = [];
    Object.keys(built.packages).forEach(function (key) {
      const prevMap = {};
      ((prev && prev.packages && prev.packages[key]) || []).forEach(function (x) { prevMap[x.name] = x.price; });
      const staticMap = {};
      ((defs[key] || {}).packages || []).forEach(function (x) { staticMap[x.name] = x.price; });
      const nowNames = {};
      built.packages[key].forEach(function (x) {
        nowNames[x.name] = true;
        if (!(x.name in prevMap) && !(x.name in staticMap)) added.push({ product: key, name: x.name, price: x.price });
        else if ((x.name in prevMap) && prevMap[x.name] !== x.price) updated.push({ product: key, name: x.name, price: x.price, from: prevMap[x.name] });
        else if (!(x.name in prevMap) && (x.name in staticMap) && staticMap[x.name] !== x.price) updated.push({ product: key, name: x.name, price: x.price, from: staticMap[x.name] });
      });
      Object.keys(prevMap).forEach(function (name) {
        if (!nowNames[name]) removed.push({ product: key, name: name, price: prevMap[name] });
      });
    });
    const goneMap = {};
    ((prev && prev.gone) || []).concat(removed).forEach(function (x) { goneMap[x.product + '|' + x.name] = x; });
    Object.keys(built.packages).forEach(function (key) {
      built.packages[key].forEach(function (x) { delete goneMap[key + '|' + x.name]; });
    });
    fftSync = { at: Date.now(), ok: true, error: '', added: added, updated: updated, removed: removed, gone: Object.values(goneMap), unavailable: built.unavailable, packages: built.packages };
    saveFftSync();
    console.log('[FreFireTopup sync] ok, +' + added.length + ' added, ' + updated.length + ' updated, ' + removed.length + ' removed');
  } catch (e) {
    const code = (e && e.code) || 'network';
    fftSync = {
      at: Date.now(), ok: false, error: code, added: [], updated: [], removed: [],
      gone: (prev && prev.gone) || [],
      unavailable: (prev && prev.unavailable) || [],
      packages: (prev && prev.packages) || { uid: [], wm: [], wl: [], lu: [] }
    };
    saveFftSync();
    console.log('[FreFireTopup sync] failed: ' + code);
  }
  return fftSync;
}
// ক্যাশ ১০ মিনিট; মেয়াদ শেষ হলে নতুন সিঙ্ক (একসাথে একটাই)
function fftEnsureSync(force) {
  loadFftSync();
  if (!FREFIRETOPUP_API_KEY) return Promise.resolve(null);
  if (!force && fftSync && fftSync.ok && Date.now() - fftSync.at < FFT_SYNC_TTL_MS) return Promise.resolve(fftSync);
  if (!force && fftSync && !fftSync.ok && Date.now() - fftSync.at < 60 * 1000) return Promise.resolve(fftSync);
  if (!fftSyncInFlight) fftSyncInFlight = fftDoSync().finally(function () { fftSyncInFlight = null; });
  return fftSyncInFlight;
}
// কার্যকর প্যাকেজ: admin override > static + synced (synced দাম/নতুন প্যাকেজ জেতে,
// আগে synced ছিল কিন্তু এখন নেই এমন প্যাকেজ বাদ; static কম্বো/কম্পোজিট থাকে)
function fftMergedPackages(key, staticPackages) {
  const c = (config.prod || {})[key] || {};
  if (c.packages && c.packages.length) return c.packages;
  loadFftSync();
  const synced = (fftSync && fftSync.packages && fftSync.packages[key]) || [];
  if (!FFT_PRODUCTS[key] || !synced.length) return staticPackages;
  const syncedMap = {};
  synced.forEach(function (x) { syncedMap[x.name] = x; });
  const removedNames = {};
  ((fftSync && (fftSync.gone || fftSync.removed)) || []).forEach(function (x) { if (x.product === key) removedNames[x.name] = true; });
  const out = [];
  const used = {};
  (staticPackages || []).forEach(function (x) {
    if (removedNames[x.name] && !syncedMap[x.name]) return;
    if (syncedMap[x.name]) { out.push(syncedMap[x.name]); used[x.name] = true; }
    else out.push(x);
  });
  synced.forEach(function (x) { if (!used[x.name] && !out.some(function (y) { return y.name === x.name; })) out.push(x); });
  return out;
}
function fftSyncStatusView() {
  loadFftSync();
  if (!FREFIRETOPUP_API_KEY) return { configured: false, ok: false, error: 'no_api_key', at: 0, added: [], updated: [], removed: [], unavailable: [], counts: {} };
  if (!fftSync) return { configured: true, ok: false, error: 'not_synced_yet', at: 0, added: [], updated: [], removed: [], unavailable: [], counts: {} };
  const counts = {};
  Object.keys(fftSync.packages || {}).forEach(function (k) { counts[k] = (fftSync.packages[k] || []).length; });
  return {
    configured: true, ok: !!fftSync.ok, error: fftSync.error || '', at: fftSync.at || 0,
    added: fftSync.added || [], updated: fftSync.updated || [],
    removed: fftSync.removed || [], unavailable: fftSync.unavailable || [], counts: counts
  };
}

// ===== Admin দিয়ে বদলানো যায় এমন পেমেন্ট মাধ্যম =====
// Add Money পেজে আলাদা মাধ্যমের কার্ড দেখানো হয় না (AmsYt-এর মতো ডিপোজিট ফ্লো):
// UddoktaPay মাধ্যম (bKash/Nagad/Rocket/Upay) একসাথে একটাই "UddoktaPay" গেটওয়ে
// কার্ড হয় — কাস্টমার টাকা লিখে Add Money চাপলে চেকআউট-v2 দিয়ে পেমেন্ট পেজে
// যায়, আর মেথড সিলেকশন ওই চেকআউটেই হয়; চেকআউটে কোন গেটওয়ে দেখাবে সেটা
// UddoktaPay ড্যাশবোর্ডে ঠিক হয়। Manual মাধ্যম (Binance USDT) নিজের আলাদা
// গেটওয়ে কার্ড পায়: কাস্টমার TrxID দেয়, অ্যাডমিন যাচাই করে Approve করে।
// প্রতিটি মাধ্যমের আসল লোগো ছবি repo-তেই থাকে (bkash.png, nagad.png, rocket.png, upay.png, binance.png)।
const METHOD_LABELS = { bkash: 'bKash Live Payment', nagad: 'Nagad Personal', rocket: 'Rocket Personal', upay: 'Upay Personal', binance: 'Binance Payment' };
const METHOD_LOGOS = { bkash: '/bkash.png', nagad: '/nagad.png', rocket: '/rocket.png', upay: '/upay.png', binance: '/binance.png' };
const DEFAULT_PAYMENT_METHODS = [
  { id: 'bkash', name: 'bKash', label: 'bKash Live Payment', type: 'uddoktapay', enabled: true, details: '', instructions: 'bKash দিয়ে পেমেন্ট করুন', logo: '/bkash.png' },
  { id: 'nagad', name: 'Nagad', label: 'Nagad Personal', type: 'uddoktapay', enabled: true, details: '', instructions: 'Nagad দিয়ে পেমেন্ট করুন', logo: '/nagad.png' },
  { id: 'rocket', name: 'Rocket', label: 'Rocket Personal', type: 'uddoktapay', enabled: true, details: '', instructions: 'Rocket দিয়ে পেমেন্ট করুন', logo: '/rocket.png' },
  { id: 'upay', name: 'Upay', label: 'Upay Personal', type: 'uddoktapay', enabled: true, details: '', instructions: 'Upay দিয়ে পেমেন্ট করুন', logo: '/upay.png' },
  { id: 'binance', name: 'Binance', label: 'Binance Payment', type: 'manual', enabled: true, details: '', instructions: 'Binance থেকে USDT পাঠান, তারপর Transaction Hash দিন', logo: '/binance.png' }
];
const MAX_PAYMENT_METHODS = 20;
function getPaymentMethods() {
  if (Array.isArray(config.paymentMethods)) return config.paymentMethods;
  return DEFAULT_PAYMENT_METHODS.map(function (m) { return Object.assign({}, m); });
}
function slugMethodId(name, taken) {
  let base = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'method';
  let id = base, n = 2;
  while (taken.indexOf(id) !== -1) { id = base + '-' + (n++); }
  return id;
}
function cleanPaymentMethod(m) {
  if (!m || typeof m !== 'object') throw new Error('পেমেন্ট মাধ্যমের তথ্য ঠিক নেই');
  const name = String(m.name || '').trim().slice(0, 60);
  if (!name) throw new Error('মাধ্যমের নাম দিন');
  const type = m.type === 'uddoktapay' ? 'uddoktapay' : m.type === 'manual' ? 'manual' : null;
  if (!type) throw new Error('ধরন ঠিক নেই (uddoktapay / manual)');
  const id = String(m.id || '').trim().toLowerCase();
  if (id && !/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) throw new Error('আইডি ঠিক নেই');
  const logo = String(m.logo || '').trim();
  const label = String(m.label || '').trim().slice(0, 80) || name;
  return {
    id: id || null,
    name: name,
    label: label,
    type: type,
    enabled: m.enabled !== false,
    details: String(m.details || '').trim().slice(0, 500),
    instructions: String(m.instructions || '').trim().slice(0, 1000),
    logo: /^\/[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp|svg)$/.test(logo) ? logo : ''
  };
}
// ডিসপ্লে লেবেল/লোগো যোগ করে (পুরনো সেভ করা তালিকাতেও নতুন লেবেল/লোগো দেখায়)
function withMethodDisplay(m) {
  const out = Object.assign({}, m);
  out.label = out.label || METHOD_LABELS[out.id] || out.name;
  out.logo = out.logo || METHOD_LOGOS[out.id] || '';
  return out;
}
function sanitizePaymentMethods(list) {
  if (!Array.isArray(list)) return null;
  const out = [], seen = {};
  list.slice(0, MAX_PAYMENT_METHODS).forEach(function (m) {
    try {
      const c = cleanPaymentMethod(m);
      if (!c.id) c.id = slugMethodId(c.name, Object.keys(seen));
      if (seen[c.id]) return;
      seen[c.id] = 1;
      out.push(c);
    } catch (e) {}
  });
  return out;
}
function uddoktaHeaders() {
  return {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'RT-UDDOKTAPAY-API-KEY': UDDOKTAPAY_API_KEY
  };
}
// UddoktaPay API-র ভুল শুধু Render লগে লেখে (HTTP status + ছোট message); API key বা header কোনোদিন লগ হয় না
function logUddoktaError(where, status, snippet) {
  try {
    var s = String(snippet || '').replace(/\s+/g, ' ').slice(0, 300);
    console.log('[UddoktaPay ' + where + '] HTTP ' + status + (s ? ': ' + s : ''));
  } catch (e) {}
}
async function uddoktaPost(path, payload, where) {
  var r;
  try {
    r = await fetch(UDDOKTAPAY_BASE_URL + path, {
      method: 'POST', headers: uddoktaHeaders(), body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30000)
    });
  } catch (e) {
    logUddoktaError(where, 'fetch-error', (e && e.message) || e);
    throw e;
  }
  var txt = '';
  try { txt = await r.text(); } catch (e) { txt = ''; }
  var j = null;
  try { j = txt ? JSON.parse(txt) : null; } catch (e) { j = null; }
  if (!r.ok || !j || typeof j !== 'object') {
    logUddoktaError(where, r.status, txt);
    throw new Error(where + ' failed: ' + r.status);
  }
  return j;
}
async function uddoktaCheckout(payload) {
  return uddoktaPost('/api/checkout-v2', payload, 'checkout');
}
async function uddoktaVerify(invoiceId) {
  return uddoktaPost('/api/verify-payment', { invoice_id: invoiceId }, 'verify');
}
// verify করা COMPLETED পেমেন্ট ওয়ালেটে যোগ করে (invoice_id + transaction_id দিয়ে idempotent)
function creditPayment(v, sess) {
  if (!v || !v.invoice_id) return null;
  // Instant Pay অর্ডারের পেমেন্ট হলে ওয়ালেটে টাকা যোগ হবে না — অর্ডার PROCESSING হবে
  const md0 = parseMetadata(v);
  if (md0.purpose === 'order' || md0.order_id || orders.some(function (x) { return x.invoice_id && x.invoice_id === String(v.invoice_id); })) {
    return markOrderPaid(v, sess, false);
  }
  const inv = String(v.invoice_id);
  let p = payments.filter(function (x) { return x.invoice_id === inv; })[0];
  if (p && p.status === 'COMPLETED') return p;
  let u = null;
  if (p) u = findUserBySub(p.sub) || findUserByEmail(p.email);
  if (!u && sess) u = findUserBySub(sess.sub);
  if (!u && v.metadata) {
    const md = typeof v.metadata === 'string' ? (function () { try { return JSON.parse(v.metadata); } catch (e) { return {}; } })() : v.metadata;
    if (md && md.email) u = findUserByEmail(md.email);
    if (!u && md && md.sub) u = findUserBySub(md.sub);
  }
  if (!p) {
    if (!u) return null;
    p = { invoice_id: inv, transaction_id: '', amount: Number(v.amount) || 0, method: '', sender_number: '', status: 'PENDING', date: Date.now(), sub: u.sub, email: u.email || '', name: u.name || '' };
    payments.unshift(p);
  }
  const amt = Number(v.amount);
  const creditAmt = Number.isFinite(amt) && amt > 0 ? amt : (p.amount || 0);
  // একই transaction_id দিয়ে আগেই ক্রেডিট হয়ে থাকলে আর যোগ করবে না
  const tx = String(v.transaction_id || p.transaction_id || '');
  if (tx && payments.some(function (x) { return x !== p && x.status === 'COMPLETED' && String(x.transaction_id || '') === tx; })) {
    p.status = 'COMPLETED'; p.transaction_id = tx; savePayments();
    return p;
  }
  if (u && creditAmt > 0) {
    u.balance = Math.round((userBalance(u) + creditAmt) * 100) / 100;
    saveUsersLocal();
    saveUsersRemote();
  }
  p.status = 'COMPLETED';
  p.amount = creditAmt;
  p.transaction_id = tx;
  p.method = v.payment_method || p.method || '';
  p.sender_number = v.sender_number || p.sender_number || '';
  savePayments();
  return p;
}

const storage = { mode: USE_GH ? 'github' : 'local', ok: !USE_GH, error: null, repo: GH_REPO, branch: GH_BRANCH };
const shas = {};
let chain = Promise.resolve();
function enqueue(fn) { const run = chain.then(fn); chain = run.catch(function () {}); return run; }
// Speed: একই ledger-এর পুরনো snapshot put queue-তে জমে থাকলে শুধু সর্বশেষটাই
// পাঠানো হয় — নইলে confirm/commit ওই পুরনো put গুলোর পেছনে আটকে থাকতো।
// fn run হওয়ার সময়ের state পড়ে, তাই data হারায় না; fail হলে log হয়।
const coalescedPending = new Map();
function enqueueCoalesced(key, fn) {
  let entry = coalescedPending.get(key);
  if (entry && !entry.started) { entry.fn = fn; return entry.promise; }
  entry = { fn: fn, started: false, promise: null };
  entry.promise = enqueue(function () {
    entry.started = true;
    if (coalescedPending.get(key) === entry) coalescedPending.delete(key);
    return entry.fn();
  });
  coalescedPending.set(key, entry);
  entry.promise.catch(function (e) { console.log('[storage] ' + key + ' sync failed: ' + ((e && e.message) || e)); });
  return entry.promise;
}

function encPath(p) { return p.split('/').map(encodeURIComponent).join('/'); }
function contentsUrl(p) { return '/repos/' + GH_REPO + '/contents/' + encPath(p); }

async function gh(method, urlPath, body, accept) {
  const headers = {
    'Authorization': 'Bearer ' + GH_TOKEN,
    'Accept': accept || 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'ffx-admin'
  };
  if (body) headers['Content-Type'] = 'application/json';
  try {
    return await apiRequest(GH_API + urlPath, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined, timeoutMs: 20000 });
  } catch (e) {
    throw new Error('GitHub এর সাথে যোগাযোগ করা যাচ্ছে না, একটু পরে আবার চেষ্টা করুন');
  }
}

function ghErr(status) {
  if (status === 401) return new Error('GitHub টোকেন (FFX-G) ঠিক নেই বা মেয়াদ শেষ');
  if (status === 403) return new Error('GitHub: অনুমতি নেই বা রেট লিমিট। টোকেনে Contents → Read and write দিন');
  if (status === 404) return new Error('GitHub: repo (' + GH_REPO + ') পাওয়া যায়নি বা টোকেনের এই repo তে অ্যাক্সেস নেই');
  return new Error('GitHub সমস্যা (' + status + ')');
}

async function ensureBranch() {
  const b = await gh('GET', '/repos/' + GH_REPO + '/branches/' + encodeURIComponent(GH_BRANCH));
  if (b.ok) return;
  if (b.status !== 404) throw ghErr(b.status);

  const rp = await gh('GET', '/repos/' + GH_REPO);
  if (!rp.ok) throw ghErr(rp.status);
  const def = (await rp.json()).default_branch;
  const ref = await gh('GET', '/repos/' + GH_REPO + '/git/ref/heads/' + encodeURIComponent(def));
  if (!ref.ok) throw ghErr(ref.status);
  const sha = (await ref.json()).object.sha;
  const mk = await gh('POST', '/repos/' + GH_REPO + '/git/refs', { ref: 'refs/heads/' + GH_BRANCH, sha: sha });
  if (!mk.ok && mk.status !== 422) throw ghErr(mk.status);
}

async function ghPut(p, buf, msg) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const body = { message: msg, content: buf.toString('base64'), branch: GH_BRANCH };
    if (shas[p]) body.sha = shas[p];
    const r = await gh('PUT', contentsUrl(p), body);
    if (r.ok) { shas[p] = (await r.json()).content.sha; return; }
    if (attempt === 0 && (r.status === 409 || r.status === 422)) {
      const g = await gh('GET', contentsUrl(p) + '?ref=' + encodeURIComponent(GH_BRANCH));
      if (g.ok) shas[p] = (await g.json()).sha; else delete shas[p];
      continue;
    }
    throw ghErr(r.status);
  }
  throw new Error('GitHub এ সেভ করা যায়নি, আবার চেষ্টা করুন');
}

async function ghDelete(p, msg) {
  const g = await gh('GET', contentsUrl(p) + '?ref=' + encodeURIComponent(GH_BRANCH));
  if (g.status === 404) return;
  if (!g.ok) throw ghErr(g.status);
  const sha = (await g.json()).sha;
  const r = await gh('DELETE', contentsUrl(p), { message: msg, sha: sha, branch: GH_BRANCH });
  delete shas[p];
  if (!r.ok && r.status !== 404) throw ghErr(r.status);
}

async function ghDownload(p) {
  const r = await gh('GET', contentsUrl(p) + '?ref=' + encodeURIComponent(GH_BRANCH), null, 'application/vnd.github.raw+json');
  if (!r.ok) throw ghErr(r.status);
  return Buffer.from(await r.arrayBuffer());
}

let retryTimer = null;
async function initStorage() {
  loadLocal();
  loadUsers();
  loadPayments();
  loadOrders();
  loadFftSync();
  loadManager();
  if (!USE_GH) { fftResumePolling(); vertexResumePolling(); fftEnsureSync(); return; }
  if (!GH_REPO) {
    storage.ok = false;
    storage.error = 'repo নাম পাওয়া যায়নি। Render Environment এ FFX-REPO = username/repo দিন';
    return;
  }
  try {
    await ensureBranch();
    const r = await gh('GET', contentsUrl(GH_DIR + '/config.json') + '?ref=' + encodeURIComponent(GH_BRANCH));
    if (r.ok) {
      const j = await r.json();
      shas[GH_DIR + '/config.json'] = j.sha;
      const remote = JSON.parse(Buffer.from(j.content, 'base64').toString('utf8'));
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
      const remoteFiles = uploadedFiles(remote);
      // Speed: wake-up-এ file গুলো পরপর না এনে একসাথে আনা হয়
      await Promise.all(remoteFiles.map(async function (n) {
        if (typeof n === 'string' && SAFE_FILE.test(n) && !fs.existsSync(path.join(UPLOAD_DIR, n))) {
          fs.writeFileSync(path.join(UPLOAD_DIR, n), await ghDownload(GH_DIR + '/uploads/' + n));
        }
      }));
      writeLocalConfig(remote);
      loadLocal();
    } else if (r.status === 404) {

      if (Object.keys(config).some(function (k) { return config[k]; })) {
        await enqueue(async function () {
          const localFiles = uploadedFiles(config);
          for (const n of localFiles) {
            await ghPut(GH_DIR + '/uploads/' + n, fs.readFileSync(path.join(UPLOAD_DIR, n)), 'Initial sync');
          }
          await ghPut(GH_DIR + '/config.json', Buffer.from(JSON.stringify(config, null, 2)), 'Initial sync');
        });
      }
    } else {
      throw ghErr(r.status);
    }
    // Speed: ledger গুলো পরপর না এনে একসাথে — নইলে ঘুম থেকে ওঠার পর
    // প্রথম bot command/site request এই serial GitHub fetch গুলোর জন্য আটকে থাকতো।
    await Promise.all([
      (async function () { try {
        const ur = await gh('GET', contentsUrl(GH_DIR + '/users.json') + '?ref=' + encodeURIComponent(GH_BRANCH));
        if (ur.ok) {
          const uj = await ur.json();
          shas[GH_DIR + '/users.json'] = uj.sha;
          fs.writeFileSync(USERS_FILE, Buffer.from(uj.content, 'base64').toString('utf8'));
          loadUsers();
        }
      } catch (e) {} })(),
      (async function () { try {
        const pr = await gh('GET', contentsUrl(GH_DIR + '/payments.json') + '?ref=' + encodeURIComponent(GH_BRANCH));
        if (pr.ok) {
          const pj = await pr.json();
          shas[GH_DIR + '/payments.json'] = pj.sha;
          fs.writeFileSync(PAYMENTS_FILE, Buffer.from(pj.content, 'base64').toString('utf8'));
          loadPayments();
        }
      } catch (e) {} })(),
      (async function () { try {
        const orr = await gh('GET', contentsUrl(GH_DIR + '/orders.json') + '?ref=' + encodeURIComponent(GH_BRANCH));
        if (orr.ok) {
          const oj = await orr.json();
          shas[GH_DIR + '/orders.json'] = oj.sha;
          fs.writeFileSync(ORDERS_FILE, Buffer.from(oj.content, 'base64').toString('utf8'));
          loadOrders();
        }
      } catch (e) {} })(),
      (async function () { try {
        const mr = await gh('GET', contentsUrl(GH_DIR + '/manager.json') + '?ref=' + encodeURIComponent(GH_BRANCH));
        if (mr.ok) {
          const mj = await mr.json();
          shas[GH_DIR + '/manager.json'] = mj.sha;
          fs.writeFileSync(MANAGER_FILE, Buffer.from(mj.content, 'base64').toString('utf8'));
          loadManager();
        }
      } catch (e) {} })(),
      (async function () { try {
        const fr = await gh('GET', contentsUrl(GH_DIR + '/fft-sync.json') + '?ref=' + encodeURIComponent(GH_BRANCH));
        if (fr.ok) {
          const fj = await fr.json();
          shas[GH_DIR + '/fft-sync.json'] = fj.sha;
          fs.writeFileSync(FFT_SYNC_FILE, Buffer.from(fj.content, 'base64').toString('utf8'));
          fftSyncLoaded = false; loadFftSync();
        }
      } catch (e) {} })()
    ]);
    storage.ok = true;
    storage.error = null;
    fftResumePolling();
    vertexResumePolling();
    fftEnsureSync();
  } catch (e) {
    storage.ok = false;
    storage.error = e.message || 'GitHub সংযোগ হয়নি';
    console.log('GitHub init error:', storage.error);
    if (!retryTimer) {
      retryTimer = setTimeout(function () { retryTimer = null; ready = initStorage(); }, 30000);
      retryTimer.unref();
    }
  }
}

async function commit(next, msg, add, del) {
  if (USE_GH && !storage.ok) throw new Error('GitHub এর সাথে এখনো সংযোগ হয়নি। উপরের "আবার চেষ্টা করুন" চাপুন।');
  if (USE_GH) {
    await enqueue(async function () {
      const done = [];
      try {
        for (const f of add) { await ghPut(GH_DIR + '/uploads/' + f.name, f.buf, msg); done.push(f.name); }
        await ghPut(GH_DIR + '/config.json', Buffer.from(JSON.stringify(next, null, 2)), msg);
      } catch (e) {
        for (const n of done) { try { await ghDelete(GH_DIR + '/uploads/' + n, 'Rollback'); } catch (_) {} }
        throw e;
      }
    });
  }
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  add.forEach(function (f) { fs.writeFileSync(path.join(UPLOAD_DIR, f.name), f.buf); });
  writeLocalConfig(next);
  config = next;
  cfgVersion++;
  renderCache = null;
  del.forEach(function (n) {
    removeUpload(n);
    if (USE_GH) enqueue(function () { return ghDelete(GH_DIR + '/uploads/' + n, 'Remove old image'); }).catch(function () {});
  });
}

let ready = initStorage();

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function packagesHtml(list) {
  return list.map(function (p) {
    return '        <button type="button" class="pk" data-name="' + esc(p.name) + '" data-price="' + esc(p.price) +
      '"><span>' + esc(p.label) + '</span><b>BDT ' + esc(p.price) + pkIcon(p.name) + '</b></button>';
  }).join('\n');
}

// Small inline SVG shown beside the price of coin/diamond packages.
// Kept identical to the static markup in FFX.html so admin-regenerated
// grids look the same as the shipped ones.
const COIN_SVG = '<svg class="pk-ic coin" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="#fbbf24" stroke="#b45309" stroke-width="1"/><circle cx="12" cy="12" r="6.5" fill="none" stroke="#d97706" stroke-width="1.6"/><path d="M8 8.5 A 7.5 7.5 0 0 1 13 5.8" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" opacity=".8"/></svg>';
const GEM_SVG = '<svg class="pk-ic gem" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 L19 8 L12 22 L5 8 Z" fill="#60a5fa"/><path d="M12 2 L19 8 L12 8 Z" fill="#dbeafe"/><path d="M12 2 L5 8 L12 8 Z" fill="#93c5fd"/><path d="M12 8 L19 8 L12 22 Z" fill="#3b82f6"/><path d="M12 8 L5 8 L12 22 Z" fill="#2563eb"/></svg>';
function pkIcon(name) {
  if (/Coins/i.test(name || '')) return COIN_SVG;
  if (/Diamonds/i.test(name || '')) return GEM_SVG;
  return '';
}

function unesc(s) { return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&'); }
function stripTags(s) { return String(s).replace(/<[^>]+>/g, ''); }
function jsStr(s) { return JSON.stringify(String(s)).replace(/</g, '\\u003c'); }
function parseDefaults(html) {
  const out = {};
  PRODUCTS.forEach(function (p) {
    const d = { name: '', title: '', pill: '', packages: [], rules: [] };
    const cm = html.match(new RegExp('data-open="' + p.hash + '"[^>]*>[\\s\\S]*?<p>([\\s\\S]*?)</p>'));
    if (cm) d.name = unesc(stripTags(cm[1])).trim();
    const s = html.indexOf('<main class="wrap" id="' + p.view + '"');
    const e = s < 0 ? -1 : html.indexOf('</main>', s);
    if (s >= 0 && e > s) {
      const seg = html.slice(s, e);
      let m = seg.match(/<h1>([\s\S]*?)<\/h1>/); if (m) d.title = unesc(stripTags(m[1])).trim();
      m = seg.match(/<span class="pv-pill">(?:<svg[\s\S]*?<\/svg>)?([\s\S]*?)<\/span>/); if (m) d.pill = unesc(m[1]).trim();
      const gm = p.grid && seg.match(new RegExp('<div class="pk-grid" id="' + p.grid + '">([\\s\\S]*?)</div>'));
      if (gm) {
        const re = /<button[^>]*class="pk"[^>]*data-name="([^"]*)"[^>]*data-price="([^"]*)"[^>]*>\s*<span>([\s\S]*?)<\/span>/g; let b;
        while ((b = re.exec(gm[1]))) d.packages.push({ label: unesc(b[3]).trim(), name: unesc(b[1]), price: Number(b[2]) });
      }
      const rm = seg.match(/<ul class="rl">([\s\S]*?)<\/ul>/);
      if (rm) { const re = /<li>([\s\S]*?)<\/li>/g; let b; while ((b = re.exec(rm[1]))) d.rules.push(unesc(stripTags(b[1])).trim()); }
    }
    out[p.key] = d;
  });
  return out;
}
let defCache = { mtime: 0, v: null };
function getDefaults() {
  try {
    const f = path.join(ROOT_DIR, 'FFX.html');
    const st = fs.statSync(f);
    if (!defCache.v || defCache.mtime !== st.mtimeMs) defCache = { mtime: st.mtimeMs, v: parseDefaults(fs.readFileSync(f, 'utf8')) };
    return defCache.v;
  } catch (e) { return {}; }
}

function applyProducts(html) {
  const P = config.prod || {};
  PRODUCTS.forEach(function (p) {
    if ((P[p.key] || {}).enabled === false) {
      html = html.replace(new RegExp('<a class="card" href="#' + p.hash + '"[^>]*>[\\s\\S]*?</a>'), '');
    }
  });
  PRODUCTS.forEach(function (p) {
    const c = P[p.key];
    if (!c) return;
    if (c.name) html = html.replace(new RegExp('(data-open="' + p.hash + '"[^>]*>[\\s\\S]*?<p>)[\\s\\S]*?(</p>)'), function (m, a, b) { return a + esc(c.name) + b; });
    const s = html.indexOf('<main class="wrap" id="' + p.view + '"');
    const e = s < 0 ? -1 : html.indexOf('</main>', s);
    if (s < 0 || e < 0) return;
    let seg = html.slice(s, e);
    if (c.title) seg = seg.replace(/(<h1>)[\s\S]*?(<\/h1>)/, function (m, a, b) { return a + esc(c.title) + b; });
    if (c.pill) seg = seg.replace(/(<span class="pv-pill">(?:<svg[\s\S]*?<\/svg>)?)[\s\S]*?(<\/span>)/, function (m, a, b) { return a + esc(c.pill) + b; });
    if (c.packages && p.grid) seg = seg.replace(new RegExp('(<div class="pk-grid" id="' + p.grid + '">)[\\s\\S]*?(</div>)'), function (m, a, b) { return a + '\n' + packagesHtml(c.packages) + '\n      ' + b; });
    if (c.rules) seg = seg.replace(/(<ul class="rl">)[\s\S]*?(<\/ul>)/, function (m, a, b) { return a + '\n' + c.rules.map(function (r) { return '        <li>' + esc(r) + '</li>'; }).join('\n') + '\n      ' + b; });
    html = html.slice(0, s) + seg + html.slice(e);
  });
  return html;
}

function applyTexts(html, inj) {
  const T = config.texts || {};
  if (T.siteName) {
    const v = esc(T.siteName);
    html = html.split('<title>Nickname</title>').join('<title>' + v + '</title>')
      .split('data-site-name>Nickname<').join('data-site-name>' + v + '<')
      .split('alt="Nickname"').join('alt="' + v + '"')
      .split("(typeof website_name !== 'undefined'").join("(window.__SITE ? window.__SITE : typeof website_name !== 'undefined'");
    inj.push('window.__SITE = ' + jsStr(T.siteName) + ';');
  }
  if (T.pop) {
    html = html.split("(typeof notification_text !== 'undefined'").join("(window.__POP ? window.__POP : typeof notification_text !== 'undefined'");
    inj.push('window.__POP = ' + jsStr(T.pop) + ';');
    html = html.replace(/(<p id="popText">)[\s\S]*?(<\/p>)/, function (m, a, b) { return a + esc(T.pop).split(/\r?\n/).join('<br>') + b; });
  }
  TEXTS.forEach(function (t) {
    if (!T[t.id] || t.id === 'siteName' || t.id === 'pop' || t.id === 'playUrl') return;
    const w = t.wrap || ['>', '<'];
    html = html.split(w[0] + t.def + w[1]).join(w[0] + esc(T[t.id]) + w[1]);
  });
  if (T.hours) html = html.split(TEXTS.filter(function (t) { return t.id === 'hours'; })[0].def).join(esc(T.hours));
  if (T.playUrl) html = html.replace('<a class="play" href="#">', '<a class="play" href="' + esc(T.playUrl) + '" target="_blank" rel="noopener noreferrer">');
  return html;
}

function applySiteConfig(html) {
  const inj = [];

  if (config.banners) {
    const slides = config.banners.map(function (e, i) {
      return '      <div class="slide"><img src="' + esc(bannerSrc(e)) + '" alt="Banner ' + (i + 1) + '" draggable="false" decoding="async"></div>';
    }).join('\n');
    const dots = config.banners.map(function (e, i) { return '<i' + (i === 0 ? ' class="on"' : '') + '></i>'; }).join('');
    html = html.replace(/(<div class="track" id="track">)[\s\S]*?(<\/div>\s*<div class="dots" id="dots">)[\s\S]*?(<\/div>)/, function (m, a, b, c) {
      return a + '\n' + slides + '\n    ' + b + dots + c;
    });
  }

  if (config.quick) {
    const icons = ['tg', 'grp', 'yt'], keys = ['telegram-channel', 'telegram-group', 'youtube-channel'], small = ['Support', 'Group', 'Channel'];
    const items = config.quick.map(function (x, i) {
      return '    <a class="q" href="#" data-link="' + keys[i] + '"><span class="ic"><svg class="f"><use href="#' + icons[i] + '"/></svg></span><span><small>' + small[i] + '</small><b>' + esc(x.label) + '</b></span></a>';
    }).join('\n');
    html = html.replace(/(<div class="quick">)[\s\S]*?(<\/div>)/, function (m, a, b) { return a + '\n' + items + '\n  ' + b; });
    const L = { tgCh: config.quick[0].url, tgGrp: config.quick[1].url, yt: config.quick[2].url };
    if (L.tgCh || L.tgGrp || L.yt) {
      inj.push('window.__LINKS = ' + JSON.stringify(L).replace(/</g, '\\u003c') + ';');
      html = html.split("bindLinks('[data-link=\"telegram-channel\"]', validTgCh);").join("bindLinks('[data-link=\"telegram-channel\"]', (window.__LINKS && window.__LINKS.tgCh) || validTgCh);");
      html = html.split("bindLinks('[data-link=\"telegram-group\"]', validTgGrp);").join("bindLinks('[data-link=\"telegram-group\"]', (window.__LINKS && window.__LINKS.tgGrp) || validTgGrp);");
      html = html.split("bindLinks('[data-link=\"youtube-channel\"]', validYtCh);").join("bindLinks('[data-link=\"youtube-channel\"]', (window.__LINKS && window.__LINKS.yt) || validYtCh);");
    }
  }
  html = applyProducts(html);
  const dynOn = dynamicProducts().filter(function (d) { return d.enabled !== false; });
  inj.push('window.__DYN = ' + JSON.stringify(dynOn.map(function (d) {
    return { key: d.key, hash: d.hash, name: d.name, title: d.title, category: d.category, fieldLabel: d.fieldLabel, packages: d.packages, rules: d.rules, image: d.image ? '/uploads/' + d.image : '/icon-512.jpg' };
  })).replace(/</g, '\\u003c') + ';');
  if (dynOn.length) {
    const cats = [];
    dynOn.forEach(function (d) { if (cats.indexOf(d.category) === -1) cats.push(d.category); });
    const dynHtml = cats.map(function (cat) {
      const cards = dynOn.filter(function (d) { return d.category === cat; }).map(function (d) {
        return '<a class="card" href="#' + esc(d.hash) + '" data-open="' + esc(d.hash) + '"><div class="thumb ph"><img src="' + esc(d.image ? '/uploads/' + d.image : '/icon-512.jpg') + '" alt="' + esc(d.name) + '" loading="lazy" decoding="async"></div><p>' + esc(d.name) + '</p></a>';
      }).join('\n    ');
      return '<div class="sec"><h2><em>' + esc(cat) + '</em></h2></div>\n  <div class="grid">\n    ' + cards + '\n  </div>';
    }).join('\n  ');
    html = html.replace('<div id="dynSections"></div>', '<div id="dynSections">' + dynHtml + '</div>');
  }
  html = applyTexts(html, inj);
  if (inj.length) html = html.replace('window.ACCOUNT_CONFIG = window.ACCOUNT_CONFIG || {};', function (m) { return m + '\n' + inj.join('\n'); });
  return html;
}

// ===== SEO / Google indexing (friendtopup.cv) =====
// Fixed search title/meta, applied on every homepage render regardless of
// the admin siteName. The visible site name/logo in the page body (set by
// applyTexts from admin config) is intentionally left unchanged.
const SEO_TITLE = 'Friend Top-Up – Free Fire Diamond Top Up BD | friendtopup.cv';
const SEO_DESC = 'Free Fire diamond top up Bangladesh — UID topup, weekly/monthly, PUBG UC, TikTok coin, IMO diamonds at Friend Top-Up. বিকাশ/নগদ পেমেন্ট, দ্রুত ডেলিভারি।';
function seoLogoUrl() {
  return (config.logo && SAFE_FILE.test(config.logo))
    ? SITE_URL + '/uploads/' + config.logo
    : SITE_URL + '/Main%20logo.jpg';
}
function applySeo(html) {
  const logo = seoLogoUrl();
  // Strip any existing title/SEO tags so the served head has exactly one set.
  html = html
    .replace(/<title>[\s\S]*?<\/title>/i, '')
    .replace(/<meta\s+[^>]*(?:name|property)\s*=\s*"(?:description|robots|og:[^"]*|twitter:[^"]*)"[^>]*>/gi, '')
    .replace(/<link\s+[^>]*rel\s*=\s*"canonical"[^>]*>/gi, '')
    .replace(/<link\s+[^>]*rel\s*=\s*"(?:icon|shortcut icon)"[^>]*>/gi, '')
    .replace(/<script\s+[^>]*type\s*=\s*"application\/ld\+json"[^>]*>[\s\S]*?<\/script>/gi, '');
  const ld = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        name: 'Friend Top-Up',
        alternateName: 'friendtopup',
        url: SITE_URL + '/'
      },
      {
        '@type': 'Organization',
        name: 'Friend Top-Up',
        alternateName: 'friendtopup',
        url: SITE_URL + '/',
        logo: logo
      }
    ]
  };
  const block = [
    '<title>' + esc(SEO_TITLE) + '</title>',
    '<meta name="description" content="' + esc(SEO_DESC) + '">',
    '<meta name="robots" content="index, follow">',
    '<link rel="canonical" href="' + SITE_URL + '/">',
    // Google Search favicon must be square (multiple of 48px); the admin
    // header logo is wide (512x171) so Google ignores it. Use the square
    // 512x512 app icon for search/tab only; visible header logo unchanged.
    '<link rel="icon" type="image/jpeg" sizes="512x512" href="' + SITE_URL + '/icon-512.jpg">',
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="Friend Top-Up">',
    '<meta property="og:title" content="' + esc(SEO_TITLE) + '">',
    '<meta property="og:description" content="' + esc(SEO_DESC) + '">',
    '<meta property="og:url" content="' + SITE_URL + '/">',
    '<meta property="og:image" content="' + esc(logo) + '">',
    '<meta name="twitter:card" content="summary_large_image">',
    '<meta name="twitter:title" content="' + esc(SEO_TITLE) + '">',
    '<meta name="twitter:description" content="' + esc(SEO_DESC) + '">',
    '<meta name="twitter:image" content="' + esc(logo) + '">',
    '<script type="application/ld+json">' + JSON.stringify(ld).replace(/</g, '\\u003c') + '</script>'
  ].join('\n');
  if (/<meta charset="UTF-8">/i.test(html)) {
    html = html.replace(/<meta charset="UTF-8">/i, function (m) { return m + '\n' + block; });
  } else {
    html = html.replace(/<head>/i, function (m) { return m + '\n' + block; });
  }
  // Client JS otherwise overwrites the tab/search title with the admin
  // siteName after load; keep the SEO title (visible branding untouched).
  html = html.split('document.title = siteName;').join('document.title = ' + jsStr(SEO_TITLE) + ';');
  return html;
}

function sendSeoText(req, res, contentType, bodyText) {
  const raw = Buffer.from(bodyText, 'utf8');
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': 'public, max-age=3600',
    'Vary': 'Accept-Encoding'
  };
  let body = raw;
  const enc = pickEncoding(req);
  if (enc) {
    const comp = compressBuf(raw, enc, 6);
    if (comp && comp.length < raw.length) { headers['Content-Encoding'] = enc; body = comp; }
  }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  if (req && req.method === 'HEAD') return res.end();
  res.end(body);
}
function sendRobots(req, res) {
  sendSeoText(req, res, 'text/plain; charset=utf-8',
    'User-agent: *\n' +
    'Allow: /\n' +
    'Disallow: /admin\n' +
    'Disallow: /api/\n' +
    '\n' +
    'Sitemap: ' + SITE_URL + '/sitemap.xml\n');
}
function sendSitemap(req, res) {
  const lastmod = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' });
  sendSeoText(req, res, 'application/xml; charset=utf-8',
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    '  <url>\n' +
    '    <loc>' + SITE_URL + '/</loc>\n' +
    '    <lastmod>' + lastmod + '</lastmod>\n' +
    '    <changefreq>daily</changefreq>\n' +
    '    <priority>1.0</priority>\n' +
    '  </url>\n' +
    '</urlset>\n');
}

function getHomePage(cb) {
  const file = path.join(ROOT_DIR, 'FFX.html');
  fs.stat(file, function (err, st) {
    if (err || !st.isFile()) return cb(null);
    if (renderCache && renderCache.mtime === st.mtimeMs && renderCache.cfgVersion === cfgVersion) return cb(renderCache);
    fs.readFile(file, 'utf8', function (e2, html) {
      if (e2) return cb(null);
      IMG_KEYS.forEach(function (k) {
        const f = imgGet(config, k);
        if (f) html = html.split(IMAGES[k].file).join('/uploads/' + f);
      });
      html = applySeo(applySiteConfig(html));
      const raw = Buffer.from(html, 'utf8');
      zlib.gzip(raw, function (e3, gz) {
        renderCache = { mtime: st.mtimeMs, cfgVersion: cfgVersion, raw: raw, gz: e3 ? null : gz, br: compressBuf(raw, 'br', 9) };
        cb(renderCache);
      });
    });
  });
}

function sendHome(req, res) {
  const user = readUserSession(req);
  getHomePage(function (page) {
    if (!page) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    let raw = page.raw;
    let gz = page.gz;
    let br = page.br;
    if (user) {
      const u = findUserBySub(user.sub);
      const withBal = Object.assign({}, user, { balance: userBalance(u) });
      const s = raw.toString('utf8').split('window.__ffUser=null;').join('window.__ffUser=' + JSON.stringify(withBal).replace(/</g, '\\u003c') + ';');
      raw = Buffer.from(s, 'utf8');
      gz = null; br = null;
      const enc0 = pickEncoding(req);
      if (enc0 === 'br') br = compressBuf(raw, 'br', 5);
      else if (enc0 === 'gzip') gz = compressBuf(raw, 'gzip');
    }
    const headers = {
      'Content-Type': MIME_TYPES['.html'],
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
      'Vary': 'Accept-Encoding'
    };
    const enc = pickEncoding(req);
    let body = raw;
    if (enc === 'br' && br) { headers['Content-Encoding'] = 'br'; body = br; }
    else if (enc === 'gzip' && gz) { headers['Content-Encoding'] = 'gzip'; body = gz; }
    else if (enc === 'br' && gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) { headers['Content-Encoding'] = 'gzip'; body = gz; }
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    res.end(body);
  });
}

const SECRET = crypto.createHash('sha256').update('ffx-admin-secret:' + ADMIN_PASSWORD).digest();

function safeEq(a, b) {
  const A = crypto.createHash('sha256').update(String(a)).digest();
  const B = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(A, B);
}
function sign(exp) { return crypto.createHmac('sha256', SECRET).update(String(exp)).digest('hex'); }
function makeToken() { const exp = Date.now() + SESSION_MS; return { token: exp + '.' + sign(exp), expires: exp }; }

// ===== Google লগইন: ইউজার সেশন (স্বাক্ষরিত কুকি, 12 ঘণ্টা) =====
const USER_SECRET = crypto.createHash('sha256').update('ffx-user-secret:' + (process.env['FFX-USER-SECRET'] || process.env.FFX_USER_SECRET || ADMIN_PASSWORD)).digest();
function b64url(s) { return Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function unb64url(s) { s = String(s || '').replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Buffer.from(s, 'base64').toString('utf8'); }
function userSign(p) { return crypto.createHmac('sha256', USER_SECRET).update(p).digest('hex'); }
function makeUserSession(u, ms) {
  const p = JSON.stringify({ sub: u.sub, name: u.name || '', email: u.email || '', picture: u.picture || '', exp: Date.now() + (ms || SESSION_MS) });
  return { sess: b64url(p) + '.' + userSign(p), maxAge: Math.floor((ms || SESSION_MS) / 1000) };
}
function userCookie(req, sess, maxAge) {
  const secure = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? '; Secure' : '';
  return 'ffx_user=' + encodeURIComponent(sess) + '; HttpOnly; Path=/; Max-Age=' + maxAge + '; SameSite=Lax' + secure;
}
function hashPassword(pw, salt) { return crypto.scryptSync(pw, salt, 64).toString('hex'); }
function newSalt() { return crypto.randomBytes(16).toString('hex'); }
function getCookie(req, name) {
  const h = req.headers['cookie'] || '';
  const m = h.match(new RegExp('(?:^|;\\s*)' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([^;]*)'));
  return m ? decodeURIComponent(m[1]) : '';
}
function readUserSession(req) {
  try {
    const c = getCookie(req, 'ffx_user');
    if (!c) return null;
    const parts = c.split('.');
    if (parts.length !== 2) return null;
    const payload = unb64url(parts[0]);
    if (!safeEq(parts[1], userSign(payload))) return null;
    const u = JSON.parse(payload);
    if (!u.sub || !u.exp || u.exp < Date.now()) return null;
    return { sub: u.sub, name: u.name || '', email: u.email || '', picture: u.picture || '' };
  } catch (e) { return null; }
}
function googleRedirectUri(req) {
  const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim() || 'https';
  return proto + '://' + req.headers.host + '/auth/google/callback';
}
function httpsPostForm(urlStr, form) {
  return new Promise(function (resolve, reject) {
    const u = new URL(urlStr);
    const body = new URLSearchParams(form).toString();
    const r = https.request({ method: 'POST', hostname: u.hostname, path: u.pathname + u.search, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } }, function (res) {
      let d = '';
      res.on('data', function (c) { d += c; });
      res.on('end', function () { try { resolve(JSON.parse(d)); } catch (e) { reject(new Error('bad json')); } });
    });
    r.on('error', reject);
    r.write(body);
    r.end();
  });
}
function httpsGetJson(urlStr) {
  return new Promise(function (resolve, reject) {
    https.get(urlStr, function (res) {
      let d = '';
      res.on('data', function (c) { d += c; });
      res.on('end', function () { try { resolve(JSON.parse(d)); } catch (e) { reject(new Error('bad json')); } });
    }).on('error', reject);
  });
}
function checkToken(t) {
  if (!ADMIN_PASSWORD || typeof t !== 'string') return false;
  const parts = t.split('.');
  if (parts.length !== 2 || !/^\d+$/.test(parts[0])) return false;
  if (Number(parts[0]) < Date.now()) return false;
  return safeEq(parts[1], sign(parts[0]));
}
function isAuthed(req) {
  const h = req.headers['authorization'] || '';
  return checkToken(h.startsWith('Bearer ') ? h.slice(7).trim() : '');
}

const LOCK_MS = 15 * 60 * 1000;
const fails = new Map();
let globalFails = { n: 0, first: Date.now() };
function clientIp(req) {
  return ((req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || 'unknown';
}
function lockedFor(ip) {
  const now = Date.now();
  if (now - globalFails.first > LOCK_MS) globalFails = { n: 0, first: now };
  if (globalFails.n >= 40) return LOCK_MS - (now - globalFails.first);
  const f = fails.get(ip);
  if (!f) return 0;
  if (now - f.first > LOCK_MS) { fails.delete(ip); return 0; }
  return f.n >= 5 ? LOCK_MS - (now - f.first) : 0;
}
function recordFail(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.first > LOCK_MS) fails.set(ip, { n: 1, first: Date.now() });
  else f.n++;
  globalFails.n++;
}
setInterval(function () {
  const now = Date.now();
  fails.forEach(function (v, k) { if (now - v.first > LOCK_MS) fails.delete(k); });
}, 5 * 60 * 1000).unref();

function sendJson(res, code, obj, extraHeaders) {
  let body = Buffer.from(JSON.stringify(obj), 'utf8');
  const headers = Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Vary': 'Accept-Encoding' }, extraHeaders || {});
  if (body.length > 1024) {
    const enc = pickEncoding(res.req);
    const c = enc && compressBuf(body, enc, 5);
    if (c && c.length < body.length) { headers['Content-Encoding'] = enc; body = c; }
  }
  headers['Content-Length'] = body.length;
  res.writeHead(code, headers);
  res.end(body);
}

function readBody(req, limit) {
  return new Promise(function (resolve, reject) {
    let size = 0; const chunks = [];
    req.on('data', function (c) {
      size += c.length;
      if (size > limit) { reject(new Error('too_large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () { resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

async function readJson(req, limit) {
  const txt = await readBody(req, limit || 64 * 1024);
  try { return JSON.parse(txt || '{}'); } catch (e) { throw new Error('bad_json'); }
}

function currentView() {
  const defs = getDefaults();
  const images = {};
  IMG_KEYS.forEach(function (k) {
    const f = imgGet(config, k);
    images[k] = { src: f ? '/uploads/' + f : null, def: '/' + IMAGES[k].file, custom: !!f };
  });
  const P = config.prod || {}, T = config.texts || {};
  return {
    images: images,
    products: PRODUCTS.map(function (p) {
      const c = P[p.key] || {}, d = defs[p.key] || { name: '', title: '', pill: '', packages: [], rules: [] };
      return {
        key: p.key, img: p.img, hasGrid: !!p.grid, hasRules: d.rules.length > 0 || !!c.rules,
        name: c.name || d.name, title: c.title || d.title, pill: c.pill || d.pill,
        packages: c.packages || d.packages, rules: c.rules || d.rules,
        defaults: d, anyCustom: Object.keys(c).length > 0, enabled: c.enabled !== false,
        custom: { packages: !!c.packages, rules: !!c.rules }
      };
    }).concat(dynamicProducts().map(function (d) {
      return {
        key: d.key, img: null, imageSrc: d.image ? '/uploads/' + d.image : '/icon-512.jpg',
        hasGrid: true, hasRules: true, dynamic: true, category: d.category, fieldLabel: d.fieldLabel,
        name: d.name, title: d.title, pill: 'Manual Delivery',
        packages: d.packages, rules: d.rules,
        defaults: { name: d.name, title: d.title, pill: 'Manual Delivery', packages: d.packages, rules: d.rules },
        anyCustom: true, enabled: d.enabled !== false,
        custom: { packages: true, rules: true }
      };
    })),
    texts: TEXTS.map(function (t) {
      return { id: t.id, label: t.label, def: t.def, value: T[t.id] || t.def, custom: !!T[t.id], multi: !!t.multi, url: !!t.url, max: t.max };
    }),
    banners: bannerList().map(function (e) { return { id: e, src: bannerSrc(e), isDefault: !isUploaded(e) }; }),
    bannersCustom: !!config.banners,
    quick: config.quick || DEFAULT_QUICK,
    quickCustom: !!config.quick,
    paymentMethods: getPaymentMethods(),
    maxBanners: MAX_BANNERS,
    storage: { mode: storage.mode, ok: storage.ok, error: storage.error, repo: storage.repo, branch: storage.branch },
    persistent: USE_GH || !!process.env.DATA_DIR
  };
}

function detectImage(buf) {
  if (buf.length > 12 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'png';
  if (buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'jpg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

function removeUpload(name) {
  if (name && SAFE_FILE.test(name)) fs.unlink(path.join(UPLOAD_DIR, name), function () {});
}



// ===== Manager Bot: Telegram + WhatsApp দিয়ে পুরো admin control =====
// শুধু paired Telegram user / WhatsApp number command দিতে পারে।
// Risky কাজ preview + confirm ছাড়া হয় না। সব bot action audit log-এ থাকে।

function managerDefault() {
  const alerts = {};
  MANAGER_ALERT_TYPES.forEach(function (t) { alerts[t] = true; });
  return {
    telegramUserId: '', telegramChatId: '', whatsappNumber: '',
    pairHash: '', pairExpires: 0, pairAttempts: 0, alerts: alerts, dailyTime: '21:00',
    audit: [], alerted: {}, lastDaily: '', lastHealthAt: 0
  };
}
function loadManager() {
  manager = managerDefault();
  try {
    const j = JSON.parse(fs.readFileSync(MANAGER_FILE, 'utf8'));
    if (j && typeof j === 'object') {
      manager = Object.assign(managerDefault(), j);
      manager.alerts = Object.assign(managerDefault().alerts, j.alerts || {});
      if (!Array.isArray(manager.audit)) manager.audit = [];
      if (!manager.alerted || typeof manager.alerted !== 'object') manager.alerted = {};
    }
  } catch (e) {}
  return manager;
}
function saveManager() {
  if (!manager) loadManager();
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(MANAGER_FILE + '.tmp', JSON.stringify(manager, null, 2));
    fs.renameSync(MANAGER_FILE + '.tmp', MANAGER_FILE);
  } catch (e) { console.log('[storage] manager local save failed: ' + ((e && e.message) || e)); }
  if (USE_GH && typeof storage !== 'undefined' && storage.ok) {
    // Audit/alert পরপর save করলেও queue-তে একটাই সর্বশেষ snapshot যাবে (reply আটকাবে না)
    enqueueCoalesced('manager.json', function () {
      return ghPut(GH_DIR + '/manager.json', Buffer.from(JSON.stringify(manager, null, 2)), 'Update manager bot');
    }).catch(function () {});
  }
}
function mgrAudit(ctx, action, detail) {
  if (!manager) loadManager();
  manager.audit.unshift({
    at: Date.now(), channel: ctx ? ctx.channel : 'system',
    who: ctx ? String(ctx.userId || '') : '', action: String(action || '').slice(0, 80),
    detail: String(detail || '').slice(0, 300)
  });
  if (manager.audit.length > 300) manager.audit.length = 300;
  saveManager();
}
function mgrDigits(v) { return String(v || '').replace(/\D/g, ''); }
function mgrAuthorized(ctx) {
  if (!manager) loadManager();
  if (!ctx) return false;
  if (ctx.channel === 'telegram') return !!manager.telegramUserId && String(ctx.userId) === String(manager.telegramUserId);
  if (ctx.channel === 'whatsapp') return !!manager.whatsappNumber && mgrDigits(ctx.userId) === mgrDigits(manager.whatsappNumber);
  return false;
}
function mgrStatus() {
  if (!manager) loadManager();
  return {
    telegram: { configured: !!TELEGRAM_BOT_TOKEN, webhookSecret: !!TELEGRAM_WEBHOOK_SECRET, paired: !!manager.telegramUserId },
    whatsappCloud: {
      configured: !!(WHATSAPP_ACCESS_TOKEN && WHATSAPP_PHONE_NUMBER_ID && WHATSAPP_VERIFY_TOKEN),
      appSecret: !!WHATSAPP_APP_SECRET, paired: !!manager.whatsappNumber,
      webhookUrl: SITE_URL + '/api/manager/whatsapp'
    },
    callMeBot: { configured: !!(CALLMEBOT_PHONE && CALLMEBOT_APIKEY) },
    telegramWebhookUrl: SITE_URL + '/api/manager/telegram',
    alerts: manager.alerts, dailyTime: manager.dailyTime || '21:00',
    audit: (manager.audit || []).slice(0, 100)
  };
}

// ----- পাঠানো (Telegram / WhatsApp Cloud / CallMeBot) -----
async function mgrFetchJson(url, opt) {
  const r = await apiRequest(url, Object.assign({ timeoutMs: 20000 }, opt || {}));
  let j = null;
  try { j = JSON.parse(r.buf.toString('utf8')); } catch (e) {}
  if (!r.ok) throw new Error('send failed ' + r.status);
  return j;
}
// Screenshot-এর মতো chat-এর নিচে স্থায়ী বড় রঙিন button (ReplyKeyboardMarkup)
function mgrBottomKeyboard() {
  return {
    keyboard: [
      [{ text: '📊 আজকের অর্ডার', style: 'primary' }, { text: '🕐 গতকালের অর্ডার', style: 'primary' }],
      [{ text: '🛒 Pending অর্ডার', style: 'danger' }, { text: '📦 Product List', style: 'primary' }],
      [{ text: '➕ নতুন Product', style: 'success' }, { text: '💳 Pending Payment', style: 'primary' }],
      [{ text: '📈 রিপোর্ট', style: 'primary' }, { text: '🆘 সাপোর্ট', style: 'success' }]
    ],
    resize_keyboard: true,
    is_persistent: true,
    input_field_placeholder: 'Button চাপো, অথবা লিখো…'
  };
}
async function tgSend(chatId, text, buttons, bottomKeyboard) {
  if (!TELEGRAM_BOT_TOKEN || !chatId) return false;
  const body = { chat_id: chatId, text: String(text || '').slice(0, 4000) };
  // এক message-এ একটাই reply_markup: confirm/action-এ inline, menu/dashboard-এ নিচের স্থায়ী keyboard
  if (buttons && buttons.length) body.reply_markup = { inline_keyboard: buttons };
  else if (bottomKeyboard) body.reply_markup = mgrBottomKeyboard();
  await mgrFetchJson(TELEGRAM_API_BASE + '/bot' + TELEGRAM_BOT_TOKEN + '/sendMessage', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return true;
}
async function tgAnswerCallback(id, text) {
  if (!TELEGRAM_BOT_TOKEN || !id) return;
  try {
    await mgrFetchJson(TELEGRAM_API_BASE + '/bot' + TELEGRAM_BOT_TOKEN + '/answerCallbackQuery', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id: id, text: String(text || '').slice(0, 180) })
    });
  } catch (e) {}
}
async function waSend(to, text, buttons) {
  if (!WHATSAPP_ACCESS_TOKEN || !WHATSAPP_PHONE_NUMBER_ID || !to) return false;
  let bodyText = String(text || '').slice(0, 3800);
  const flat = [];
  (buttons || []).forEach(function (row) { row.forEach(function (b) { flat.push(b); }); });
  if (flat.length) {
    mgrWaOptions.set(mgrDigits(to), { at: Date.now(), options: flat.map(function (b) { return b.callback_data; }) });
    bodyText += '\n\n' + flat.map(function (b, i) { return (i + 1) + '. ' + b.text; }).join('\n') + '\n\nশুধু নম্বরটা পাঠালেই হবে।';
  }
  await mgrFetchJson(WHATSAPP_API_BASE + '/' + WHATSAPP_PHONE_NUMBER_ID + '/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + WHATSAPP_ACCESS_TOKEN },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: mgrDigits(to), type: 'text', text: { body: bodyText.slice(0, 4096) } })
  });
  return true;
}
async function callMeBotSend(text) {
  if (!CALLMEBOT_PHONE || !CALLMEBOT_APIKEY) return false;
  const u = CALLMEBOT_API_BASE + '/whatsapp.php?phone=' + encodeURIComponent(CALLMEBOT_PHONE) +
    '&text=' + encodeURIComponent(String(text || '').slice(0, 900)) + '&apikey=' + encodeURIComponent(CALLMEBOT_APIKEY);
  const r = await apiRequest(u, { timeoutMs: 20000 });
  if (!r.ok) throw new Error('callmebot ' + r.status);
  return true;
}
function managerAlert(type, text, dedupeKey) {
  try {
    if (!manager) loadManager();
    if (manager.alerts && manager.alerts[type] === false) return;
    if (dedupeKey) {
      const last = Number(manager.alerted[dedupeKey] || 0);
      if (last && Date.now() - last < 6 * 60 * 60 * 1000) return;
      manager.alerted[dedupeKey] = Date.now();
      const keys = Object.keys(manager.alerted);
      if (keys.length > 500) keys.sort(function (a, b) { return manager.alerted[a] - manager.alerted[b]; }).slice(0, keys.length - 500)
        .forEach(function (k) { delete manager.alerted[k]; });
      saveManager();
    }
    const jobs = [];
    if (manager.telegramChatId) jobs.push(tgSend(manager.telegramChatId, text));
    if (manager.whatsappNumber) jobs.push(waSend(manager.whatsappNumber, text));
    jobs.push(callMeBotSend(text));
    Promise.allSettled(jobs).catch(function () {});
  } catch (e) {}
}
async function mgrReply(ctx, reply) {
  if (!reply) return;
  const text = typeof reply === 'string' ? reply : reply.text;
  const buttons = typeof reply === 'string' ? null : reply.buttons;
  const bottomKeyboard = typeof reply === 'string' ? false : !!reply.bottomKeyboard;
  // Telegram-এ bottomKeyboard থাকলে inline menu-র বদলে নিচের স্থায়ী keyboard যায়;
  // WhatsApp-এ আগের মতোই numbered options (buttons) যায়।
  if (ctx.channel === 'telegram') await tgSend(ctx.chatId, text, bottomKeyboard ? null : buttons, bottomKeyboard);
  else if (ctx.channel === 'whatsapp') await waSend(ctx.userId, text, buttons);
}

// ----- হিসাব / dashboard -----
const dhakaFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
function dhakaParts(ts) {
  const parts = dhakaFmt.formatToParts(new Date(ts || Date.now()));
  const o = {};
  parts.forEach(function (p) { o[p.type] = p.value; });
  return o;
}
function dhakaDayStart(ts) {
  const o = dhakaParts(ts);
  return Date.UTC(Number(o.year), Number(o.month) - 1, Number(o.day)) - 6 * 60 * 60 * 1000;
}
function mgrStats(from, to) {
  const list = orders.filter(function (o) { const t = o.paid_at || o.created_at || 0; return t >= from && t < to; });
  const paid = list.filter(function (o) { return o.status === 'PROCESSING' || o.status === 'COMPLETED'; });
  const byProduct = {};
  paid.forEach(function (o) {
    const k = o.product || o.product_key || '?';
    byProduct[k] = byProduct[k] || { count: 0, taka: 0 };
    byProduct[k].count++; byProduct[k].taka += Number(o.price) || 0;
  });
  return {
    total: list.length,
    sales: paid.reduce(function (a, o) { return a + (Number(o.price) || 0); }, 0),
    completed: list.filter(function (o) { return o.status === 'COMPLETED'; }).length,
    processing: list.filter(function (o) { return o.status === 'PROCESSING'; }).length,
    awaiting: list.filter(function (o) { return o.status === 'AWAITING_PAYMENT'; }).length,
    rejected: list.filter(function (o) { return o.status === 'REJECTED'; }).length,
    top: Object.keys(byProduct).map(function (k) { return { name: k, count: byProduct[k].count, taka: byProduct[k].taka }; })
      .sort(function (a, b) { return b.count - a.count || b.taka - a.taka; }).slice(0, 5)
  };
}
function mgrPendingOrders() {
  return orders.filter(function (o) { return o.status === 'PROCESSING' || o.status === 'AWAITING_PAYMENT'; })
    .slice().sort(function (a, b) { return (a.created_at || 0) - (b.created_at || 0); });
}
function mgrStuckOrders() {
  return orders.filter(function (o) {
    return o.status === 'PROCESSING' && Date.now() - (o.paid_at || o.created_at || 0) > 30 * 60 * 1000;
  }).slice().sort(function (a, b) { return (a.created_at || 0) - (b.created_at || 0); });
}
function mgrOrderLine(o) {
  const mins = Math.max(0, Math.floor((Date.now() - (o.created_at || 0)) / 60000));
  return o.id + ' · ' + (o.product || '') + ' — ' + (o.package || '') + ' · ৳' + o.price +
    ' · ' + o.status + ' · ' + (mins < 60 ? mins + ' মিনিট আগে' : Math.floor(mins / 60) + ' ঘণ্টা আগে');
}
function mgrDashboardText() {
  const start = dhakaDayStart();
  const today = mgrStats(start, start + 24 * 60 * 60 * 1000);
  const week = mgrStats(start - 6 * 24 * 60 * 60 * 1000, start + 24 * 60 * 60 * 1000);
  const pending = mgrPendingOrders();
  const stuck = mgrStuckOrders();
  const payPending = payments.filter(function (p) { return p.status === 'PENDING' && (p.source || '') === 'manual'; }).length;
  let t = '📊 Friend Top-Up Dashboard\n\n' +
    'আজ: ' + today.total + ' order · বিক্রি ৳' + today.sales + '\n' +
    '✅ Completed ' + today.completed + ' · ⏳ Processing ' + today.processing + ' · 💳 Payment বাকি ' + today.awaiting + ' · ❌ Rejected ' + today.rejected + '\n\n' +
    'গত ৭ দিন: ' + week.total + ' order · বিক্রি ৳' + week.sales + ' · Completed ' + week.completed + '\n';
  if (today.top.length) t += '\nআজ বেশি চলেছে:\n' + today.top.map(function (x, i) { return (i + 1) + '. ' + x.name + ' — ' + x.count + 'টা · ৳' + x.taka; }).join('\n') + '\n';
  t += '\nPending order: ' + pending.length + 'টা' + (stuck.length ? ' (⚠️ ৩০ মিনিটের বেশি আটকে আছে ' + stuck.length + 'টা)' : '') +
    '\nManual payment pending: ' + payPending + 'টা';
  if (stuck.length) t += '\n\nআটকে থাকা:\n' + stuck.slice(0, 5).map(mgrOrderLine).join('\n');
  return t;
}
function mgrDayText(dayOffset) {
  const start = dhakaDayStart() + dayOffset * 24 * 60 * 60 * 1000;
  const s = mgrStats(start, start + 24 * 60 * 60 * 1000);
  const p = dhakaParts(start + 12 * 60 * 60 * 1000);
  const date = p.day + '-' + p.month + '-' + p.year;
  const label = dayOffset === -1 ? 'গতকালের অর্ডার' : 'আজকের অর্ডার';
  let t = (dayOffset === -1 ? '🕐 ' : '📊 ') + label + ' (' + date + ')\n\n' +
    'মোট: ' + s.total + ' order · বিক্রি ৳' + s.sales + '\n' +
    '✅ Completed ' + s.completed + ' · ⏳ Processing ' + s.processing + ' · 💳 Payment বাকি ' + s.awaiting + ' · ❌ Rejected ' + s.rejected + '\n';
  if (s.top.length) t += '\nবেশি চলেছে:\n' + s.top.map(function (x, i) { return (i + 1) + '. ' + x.name + ' — ' + x.count + 'টা · ৳' + x.taka; }).join('\n');
  else t += '\nওই দিনে কোনো paid order ছিল না।';
  return t;
}
function mgrWeekText() {
  const start = dhakaDayStart();
  const s = mgrStats(start - 6 * 24 * 60 * 60 * 1000, start + 24 * 60 * 60 * 1000);
  let t = '📈 ৭ দিনের হিসাব\n\n' +
    'মোট: ' + s.total + ' order · বিক্রি ৳' + s.sales + '\n' +
    '✅ Completed ' + s.completed + ' · ⏳ Processing ' + s.processing + ' · 💳 Payment বাকি ' + s.awaiting + ' · ❌ Rejected ' + s.rejected + '\n';
  if (s.top.length) t += '\nবেশি চলেছে:\n' + s.top.map(function (x, i) { return (i + 1) + '. ' + x.name + ' — ' + x.count + 'টা · ৳' + x.taka; }).join('\n');
  return t;
}
let mgrMenuCache = null;
function mgrMenu() {
  if (mgrMenuCache) return mgrMenuCache;
  mgrMenuCache = {
    text: '🤖 Friend Top-Up Manager Bot\nআমি site-এর সব order/payment/product দেখি আর তোমার কথায় control করি।\nনিচে chat-এর তলায় বড় button গুলো সবসময় থাকবে — ওখান থেকে চাপো, অথবা লিখো: আজকের অর্ডার / গতকালের অর্ডার / pending order / product list',
    bottomKeyboard: true,
    buttons: [
      [{ text: '📊 আজকের অর্ডার', callback_data: 'cmd:today' }, { text: '🕐 গতকালের অর্ডার', callback_data: 'cmd:yesterday' }],
      [{ text: '🛒 Pending অর্ডার', callback_data: 'cmd:pending' }, { text: '📦 Product List', callback_data: 'cmd:products' }],
      [{ text: '💳 Pending Payment', callback_data: 'cmd:payments' }, { text: '📈 ৭ দিনের হিসাব', callback_data: 'cmd:week' }],
      [{ text: '➕ Product Add', callback_data: 'cmd:addproduct' }, { text: '💡 Suggestions', callback_data: 'cmd:suggest' }],
      [{ text: '⚙️ Settings', callback_data: 'cmd:settings' }, { text: '👥 Users', callback_data: 'cmd:users' }],
      [{ text: '🔌 Supplier Status', callback_data: 'cmd:supplier' }, { text: '❓ Help', callback_data: 'cmd:help' }]
    ]
  };
  return mgrMenuCache;
}
function mgrHelpText() {
  return '❓ যা যা লিখতে পারো:\n' +
    '• আজকের অর্ডার / ajker order / dashboard\n' +
    '• গতকালের অর্ডার / কালকের অর্ডার / kal ker order / yesterday\n' +
    '• ৭ দিনের হিসাব / week\n' +
    '• pending order / recent order / ORD-123456\n' +
    '• pending payment\n' +
    '• product list / product uid / product add\n' +
    '• price uid "115 Diamond" 90 (confirm লাগবে)\n' +
    '• payment methods / number bkash 01XXXXXXXXX\n' +
    '• users / wallet email@example.com +100\n' +
    '• settings / supplier / suggest\n' +
    '• রিপোর্ট (৭ দিনের হিসাব) / সাপোর্ট (এই help)\n' +
    '• logo / banner (তারপর ছবি পাঠাও)\n' +
    'Telegram-এ নিচের বড় button গুলো সবসময় থাকবে: আজকের অর্ডার, গতকালের অর্ডার, Pending অর্ডার, Product List, নতুন Product, Pending Payment, রিপোর্ট, সাপোর্ট।\n' +
    'Risky কাজের আগে আমি preview দেখিয়ে হ্যাঁ/না button দেবো।';
}
let mgrProductsCache = { key: '', list: null };
function mgrAllProducts() {
  const defs = getDefaults();
  const cacheKey = cfgVersion + '|' + ((typeof fftSync !== 'undefined' && fftSync && fftSync.at) || 0) + '|' + ((typeof defCache !== 'undefined' && defCache.mtime) || 0);
  if (mgrProductsCache.list && mgrProductsCache.key === cacheKey) return mgrProductsCache.list;
  const list = PRODUCTS.map(function (p) {
    const c = (config.prod || {})[p.key] || {};
    const d = defs[p.key] || {};
    const eff = effectiveProduct(p.key);
    return { key: p.key, name: c.name || d.name || p.key, title: eff ? eff.title : p.key, packages: eff ? eff.packages : [], enabled: productEnabled(p.key), dynamic: false, hash: p.hash };
  });
  dynamicProducts().forEach(function (d) {
    list.push({ key: d.key, name: d.name, title: d.title, packages: d.packages, enabled: d.enabled !== false, dynamic: true, hash: d.hash, category: d.category, fieldLabel: d.fieldLabel });
  });
  mgrProductsCache = { key: cacheKey, list: list };
  return list;
}
function mgrFindProduct(q) {
  q = String(q || '').trim().toLowerCase();
  if (!q) return null;
  const list = mgrAllProducts();
  return list.filter(function (p) { return p.key === q || p.hash === q; })[0] ||
    list.filter(function (p) { return (p.name || '').toLowerCase() === q || (p.title || '').toLowerCase() === q; })[0] ||
    list.filter(function (p) { return (p.name || '').toLowerCase().indexOf(q) !== -1; })[0] || null;
}
function mgrProductText(p) {
  let t = '📦 ' + p.name + ' (' + p.key + ')' + (p.dynamic ? ' · bot-added' : '') + '\n' +
    'অবস্থা: ' + (p.enabled ? '✅ চালু' : '⛔ বন্ধ') + (p.category ? ' · ' + p.category : '') + '\n';
  if (!p.packages.length) t += 'Package নেই (free/checker হতে পারে)';
  else t += p.packages.slice(0, 25).map(function (x, i) { return (i + 1) + '. ' + (x.label || x.name) + ' — ৳' + x.price; }).join('\n');
  return t;
}
function mgrProductButtons(p) {
  const rows = [
    [{ text: p.enabled ? '⛔ বন্ধ করো' : '✅ চালু করো', callback_data: 'cmd:toggle:' + p.key }],
    [{ text: '💰 Price বদলাও', callback_data: 'cmd:price:' + p.key }]
  ];
  if (p.dynamic) rows.push([{ text: '🗑️ Delete product', callback_data: 'cmd:delproduct:' + p.key }]);
  rows.push([{ text: '⬅️ Products', callback_data: 'cmd:products' }]);
  return rows;
}
function mgrSuggestText() {
  const known = ['Mobile Legends', 'Roblox', 'Blood Strike', 'Honor of Kings', 'Genshin Impact', 'Valorant',
    'TikTok Followers', 'TikTok Likes', 'Facebook Stars', 'Netflix', 'Spotify', 'Discord Nitro', 'Telegram Premium',
    'Google Play', 'Steam Wallet', 'PlayStation', 'Xbox', 'Razer Gold', 'Bigo Live', 'Likee', 'Free Fire Evo Access'];
  const allP = mgrAllProducts();
  const have = allP.map(function (p) { return (p.name + ' ' + p.title).toLowerCase(); }).join(' | ');
  const missing = known.filter(function (n) { return have.indexOf(n.toLowerCase()) === -1; });
  const off = allP.filter(function (p) { return !p.enabled; });
  const lines = ['💡 Product suggestions (শুধু পরামর্শ — নিজে add/price বসাবো না)'];
  if (missing.length) lines.push('\nSite-এ নেই, add করা যেতে পারে:\n' + missing.slice(0, 12).map(function (n) { return '• ' + n; }).join('\n'));
  if (off.length) lines.push('\nবন্ধ আছে:\n' + off.map(function (p) { return '• ' + p.name + ' (' + p.key + ')'; }).join('\n'));
  const uid = effectiveProduct('uid'), wm = effectiveProduct('wm');
  if (uid && wm) {
    ['WEEKLY', 'MONTHLY'].forEach(function (name) {
      const a = uid.packages.filter(function (x) { return x.name === name; })[0];
      const b = wm.packages.filter(function (x) { return x.name === name; })[0];
      if (a && b && Number(a.price) !== Number(b.price)) {
        lines.push('\n⚠️ Price mismatch: ' + name + ' UID page-এ ৳' + a.price + ', Weekly/Monthly page-এ ৳' + b.price);
      }
    });
  }
  const stuck = mgrStuckOrders();
  if (stuck.length) lines.push('\n⚠️ ' + stuck.length + 'টা order ৩০ মিনিটের বেশি PROCESSING — আগে ওগুলো দেখো।');
  if (lines.length === 1) lines.push('\nএখন বড় কোনো gap চোখে পড়ছে না।');
  lines.push('\nAdd করতে: product add লিখো।');
  return lines.join('\n');
}
function mgrSettingsText() {
  const T = config.texts || {};
  const q = config.quick || DEFAULT_QUICK;
  return '⚙️ Site settings\n' +
    'Site name: ' + (T.siteName || 'Nickname (default)') + '\n' +
    'Logo: ' + (config.logo ? 'custom বসানো' : 'default') + ' · Banner: ' + bannerList().length + 'টা\n' +
    'Popup: ' + String(T.pop || '(default)').slice(0, 120) + '\n' +
    'Support hours: ' + (T.hours || 'সকাল ৮টা থেকে রাত ১২টা') + '\n\n' +
    'Quick links:\n' + q.map(function (x, i) { return (i + 1) + '. ' + x.label + ' — ' + (x.url || '(বসানো নেই)'); }).join('\n') + '\n\n' +
    'বদলাতে লিখো:\n• settext siteName নতুন নাম\n• settext pop নতুন popup লেখা\n• setlink telegram https://t.me/...\n• setlink group https://t.me/...\n• setlink youtube https://youtube.com/@...\n• logo / banner লিখে ছবি পাঠাও';
}
function mgrSupplierText() {
  const sy = fftSyncStatusView();
  let t = '🔌 Supplier / Auto-sync\n';
  t += 'FreFireTopup: ' + (!sy.configured ? 'API key বসানো নেই' : sy.ok ? '✅ sync ঠিক আছে' : '❌ sync ব্যর্থ (' + (sy.error || '') + ')') + '\n';
  if (sy.at) t += 'শেষ sync: ' + new Date(sy.at).toLocaleString('bn-BD', { timeZone: 'Asia/Dhaka' }) + '\n';
  if (sy.counts && Object.keys(sy.counts).length) t += 'Sync package: ' + Object.keys(sy.counts).map(function (k) { return k.toUpperCase() + ' ' + sy.counts[k]; }).join(' · ') + '\n';
  if (sy.added && sy.added.length) t += '🆕 নতুন: ' + sy.added.slice(0, 5).map(function (x) { return x.name + ' ৳' + x.price; }).join(', ') + '\n';
  if (sy.updated && sy.updated.length) t += '🔄 দাম বদলেছে: ' + sy.updated.slice(0, 5).map(function (x) { return x.name + ' ৳' + x.from + '→৳' + x.price; }).join(', ') + '\n';
  if (sy.removed && sy.removed.length) t += '🗑️ সরেছে: ' + sy.removed.slice(0, 5).map(function (x) { return x.name; }).join(', ') + '\n';
  if (sy.unavailable && sy.unavailable.length) t += '⛔ Stock নেই: ' + sy.unavailable.slice(0, 5).map(function (x) { return x.name; }).join(', ') + '\n';
  t += 'Vertex Bazaar: ' + (VERTEX_API_KEY ? 'API key বসানো আছে (সস্তা হলে আগে যাবে)' : 'API key বসানো নেই') + '\n';
  t += 'Supplier wallet balance: existing API code-এ balance field পাওয়া যায় না, তাই অনুমান করে বলছি না।\n';
  const failed = orders.filter(function (o) { return o.status === 'PROCESSING' && o.auto_note; }).slice(0, 5);
  if (failed.length) t += '\n⚠️ Manual দেখতে হবে:\n' + failed.map(function (o) { return o.id + ' · ' + o.auto_note; }).join('\n');
  return t;
}

// ----- confirm (risky কাজ) -----
function mgrConfirm(ctx, preview, action, payload) {
  const token = crypto.randomBytes(6).toString('hex');
  mgrConfirms.set(token, { ctxKey: ctx.channel + ':' + ctx.userId, action: action, payload: payload || {}, expires: Date.now() + 10 * 60 * 1000 });
  return {
    text: preview + '\n\nঠিক থাকলে হ্যাঁ চাপো। ১০ মিনিটের মধ্যে confirm না করলে বাতিল হয়ে যাবে।',
    buttons: [[{ text: '✅ হ্যাঁ, করো', callback_data: 'cf:' + token }, { text: '❌ না, বাতিল', callback_data: 'cx:' + token }]]
  };
}
async function mgrExecuteConfirm(ctx, rec) {
  const a = rec.action, pl = rec.payload || {};
  if (a === 'order_status') {
    const o = orders.filter(function (x) { return x.id === pl.id; })[0];
    const r = setOrderStatusCore(o, pl.target);
    mgrAudit(ctx, 'order_' + pl.target.toLowerCase(), pl.id + (r.note ? ' · ' + r.note : ''));
    return (r.already ? 'আগেই করা ছিল: ' : 'হয়ে গেছে: ') + pl.id + ' → ' + pl.target + (r.note ? '\n' + r.note : '');
  }
  if (a === 'payment_approve' || a === 'payment_reject') {
    const p = payments.filter(function (x) { return x.invoice_id === pl.invoice_id; })[0];
    if (a === 'payment_approve') approveManualPaymentCore(p); else rejectManualPaymentCore(p);
    mgrAudit(ctx, a, pl.invoice_id + ' ৳' + (p ? p.amount : ''));
    return a === 'payment_approve' ? '✅ Payment approve হয়েছে, wallet-এ ৳' + p.amount + ' যোগ হয়েছে।' : '❌ Payment reject হয়েছে।';
  }
  if (a === 'product_add') {
    const list = dynamicProducts().slice();
    const dyn = sanitizeDynamicProduct(pl.product);
    if (list.some(function (d) { return d.key === dyn.key; })) throw new Error('এই নামে product আগেই আছে');
    const add = [];
    if (pl.photoBuf) {
      const buf = Buffer.from(pl.photoBuf, 'base64');
      const ext = detectImage(buf);
      if (!ext) throw new Error('ছবিটা ঠিক নেই');
      dyn.image = 'img-' + dyn.key + '-' + Date.now() + '.' + ext;
      add.push({ name: dyn.image, buf: buf });
    }
    list.push(dyn);
    await commit(Object.assign({}, config, { dynamicProducts: list }), 'Manager bot add product ' + dyn.key, add, []);
    mgrAudit(ctx, 'product_add', dyn.key + ' ' + dyn.name);
    return '✅ Product add হয়েছে: ' + dyn.name + '\nSite-এ দেখো: ' + SITE_URL + '/#' + dyn.hash + '\nDelivery manual থাকবে।';
  }
  if (a === 'product_delete') {
    const dyn = findDynamic(pl.key);
    if (!dyn) throw new Error('Product পাওয়া যায়নি');
    const list = dynamicProducts().filter(function (d) { return d.key !== pl.key; });
    await commit(Object.assign({}, config, { dynamicProducts: list.length ? list : null }), 'Manager bot delete product ' + pl.key, [], dyn.image ? [dyn.image] : []);
    mgrAudit(ctx, 'product_delete', pl.key);
    return '🗑️ Product delete হয়েছে: ' + dyn.name;
  }
  if (a === 'product_toggle') {
    const dyn = findDynamic(pl.key);
    if (dyn) {
      const list = dynamicProducts().map(function (d) { return d.key === pl.key ? Object.assign({}, d, { enabled: pl.enabled }) : d; });
      await commit(Object.assign({}, config, { dynamicProducts: list }), 'Manager bot toggle ' + pl.key, [], []);
    } else {
      const prod = Object.assign({}, config.prod);
      const cur = Object.assign({}, prod[pl.key]);
      if (pl.enabled) delete cur.enabled; else cur.enabled = false;
      const clean = sanitizeProd(cur);
      if (Object.keys(clean).length) prod[pl.key] = clean; else delete prod[pl.key];
      await commit(Object.assign({}, config, { prod: Object.keys(prod).length ? prod : null }), 'Manager bot toggle ' + pl.key, [], []);
    }
    mgrAudit(ctx, 'product_toggle', pl.key + ' ' + (pl.enabled ? 'on' : 'off'));
    return pl.enabled ? '✅ Product চালু হয়েছে।' : '⛔ Product বন্ধ হয়েছে — home-এ দেখাবে না, order-ও নেবে না।';
  }
  if (a === 'price_edit') {
    const dyn = findDynamic(pl.key);
    if (dyn) {
      const pkgs = dyn.packages.map(function (x, i) { return i === pl.index ? Object.assign({}, x, { price: pl.price }) : x; });
      const list = dynamicProducts().map(function (d) { return d.key === pl.key ? Object.assign({}, d, { packages: pkgs }) : d; });
      await commit(Object.assign({}, config, { dynamicProducts: list }), 'Manager bot price ' + pl.key, [], []);
    } else {
      const eff = effectiveProduct(pl.key);
      if (!eff || !eff.packages[pl.index]) throw new Error('Package পাওয়া যায়নি');
      const pkgs = eff.packages.map(function (x, i) {
        return { label: x.label || x.name, name: x.name, price: i === pl.index ? pl.price : Number(x.price) || 0 };
      });
      const prod = Object.assign({}, config.prod);
      prod[pl.key] = sanitizeProd(Object.assign({}, prod[pl.key], { packages: pkgs }));
      await commit(Object.assign({}, config, { prod: prod }), 'Manager bot price ' + pl.key, [], []);
    }
    mgrAudit(ctx, 'price_edit', pl.key + ' #' + (pl.index + 1) + ' ৳' + pl.price);
    return '✅ Price বদলে গেছে: ৳' + pl.price;
  }
  if (a === 'paymethod') {
    let list = getPaymentMethods().map(function (m) { return Object.assign({}, m); });
    const cur = list.filter(function (m) { return m.id === pl.id; })[0];
    if (!cur) throw new Error('Payment method পাওয়া যায়নি');
    list[list.indexOf(cur)] = cleanPaymentMethod(Object.assign({}, cur, pl.patch, { id: cur.id }));
    await commit(Object.assign({}, config, { paymentMethods: list }), 'Manager bot payment method ' + pl.id, [], []);
    mgrAudit(ctx, 'paymethod', pl.id + ' ' + JSON.stringify(pl.patch).slice(0, 120));
    return '✅ Payment method update হয়েছে: ' + cur.name;
  }
  if (a === 'wallet_adjust') {
    const u = findUserByEmail(pl.email) || users.filter(function (x) { return (x.username || '').toLowerCase() === String(pl.email).toLowerCase(); })[0];
    if (!u) throw new Error('User পাওয়া যায়নি');
    const next = Math.round((userBalance(u) + Number(pl.amount)) * 100) / 100;
    if (next < 0) throw new Error('Balance ০-এর নিচে যাবে, করা যাবে না');
    u.balance = next;
    saveUsersLocal(); saveUsersRemote();
    mgrAudit(ctx, 'wallet_adjust', pl.email + ' ' + (pl.amount > 0 ? '+' : '') + pl.amount + ' → ৳' + next);
    return '✅ Wallet update: ' + (u.name || u.email) + ' এখন ৳' + next;
  }
  if (a === 'set_text') {
    const T = Object.assign({}, config.texts);
    if (pl.value) T[pl.id] = pl.value; else delete T[pl.id];
    await commit(Object.assign({}, config, { texts: Object.keys(T).length ? T : null }), 'Manager bot text ' + pl.id, [], []);
    mgrAudit(ctx, 'set_text', pl.id);
    return '✅ Site text update হয়েছে।';
  }
  if (a === 'set_link') {
    const q = (config.quick || DEFAULT_QUICK).map(function (x) { return Object.assign({}, x); });
    q[pl.index] = { label: q[pl.index].label, url: cleanUrl(pl.url) };
    await commit(Object.assign({}, config, { quick: sanitizeQuick(q) }), 'Manager bot quick link', [], []);
    mgrAudit(ctx, 'set_link', q[pl.index].label);
    return '✅ Link update হয়েছে: ' + q[pl.index].label;
  }
  if (a === 'set_image') {
    const buf = Buffer.from(pl.photoBuf, 'base64');
    const ext = detectImage(buf);
    if (!ext) throw new Error('ছবিটা ঠিক নেই');
    if (pl.kind === 'banner') {
      const list = bannerList().slice();
      if (list.length >= MAX_BANNERS) throw new Error('সর্বোচ্চ ' + MAX_BANNERS + 'টি banner');
      const fname = 'banner-' + Date.now() + '.' + ext;
      list.push(fname);
      await commit(Object.assign({}, config, { banners: list }), 'Manager bot add banner', [{ name: fname, buf: buf }], []);
      mgrAudit(ctx, 'banner_add', fname);
      return '✅ Banner add হয়েছে।';
    }
    const kind = IMAGES[pl.kind];
    if (!kind) throw new Error('ভুল ধরন');
    const fname = kind.prefix + '-' + Date.now() + '.' + ext;
    const old = imgGet(config, pl.kind);
    const next = Object.assign({}, config);
    imgSet(next, pl.kind, fname);
    await commit(next, 'Manager bot update ' + kind.prefix, [{ name: fname, buf: buf }], old ? [old] : []);
    mgrAudit(ctx, 'image_update', pl.kind);
    return '✅ ছবি update হয়েছে।';
  }
  throw new Error('অজানা কাজ');
}

// ----- guided flow (product add / price / ছবি) -----
function mgrSessionKey(ctx) { return ctx.channel + ':' + ctx.userId; }
function mgrSetSession(ctx, sess) {
  sess.expires = Date.now() + 30 * 60 * 1000;
  mgrSessions.set(mgrSessionKey(ctx), sess);
}
function mgrGetSession(ctx) {
  const s = mgrSessions.get(mgrSessionKey(ctx));
  if (!s || s.expires < Date.now()) { mgrSessions.delete(mgrSessionKey(ctx)); return null; }
  return s;
}
function mgrParsePackages(text) {
  const lines = String(text || '').split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean);
  if (!lines.length) throw new Error('Package লিখো, যেমন:\n100 Diamond=85\n200 Diamond=165');
  return sanitizePackages(lines.map(function (line) {
    const m = line.match(/^(.+?)\s*[=:]\s*([0-9]+(?:\.[0-9]+)?)$/);
    if (!m) throw new Error('এই লাইনটা বুঝিনি: ' + line + '\nFormat: নাম=টাকা');
    return { label: m[1].trim(), name: m[1].trim(), price: Number(m[2]) };
  }));
}
async function mgrDownloadPhoto(ctx, photo) {
  // photo: {fileId} Telegram, {mediaId} WhatsApp
  if (ctx.channel === 'telegram' && photo.fileId) {
    const info = await mgrFetchJson(TELEGRAM_API_BASE + '/bot' + TELEGRAM_BOT_TOKEN + '/getFile?file_id=' + encodeURIComponent(photo.fileId));
    const filePath = info && info.result && info.result.file_path;
    if (!filePath) throw new Error('ছবি পাওয়া যায়নি');
    const r = await fetch(TELEGRAM_API_BASE + '/file/bot' + TELEGRAM_BOT_TOKEN + '/' + filePath, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error('ছবি download হয়নি');
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX_UPLOAD_BYTES) throw new Error('ছবি ৩MB-এর বেশি বড়');
    if (!detectImage(buf)) throw new Error('শুধু PNG/JPG/WEBP ছবি দাও');
    return buf;
  }
  if (ctx.channel === 'whatsapp' && photo.mediaId) {
    const info = await mgrFetchJson(WHATSAPP_API_BASE + '/' + encodeURIComponent(photo.mediaId), {
      headers: { Authorization: 'Bearer ' + WHATSAPP_ACCESS_TOKEN }
    });
    if (!info || !info.url) throw new Error('ছবি পাওয়া যায়নি');
    const r = await fetch(info.url, { headers: { Authorization: 'Bearer ' + WHATSAPP_ACCESS_TOKEN }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error('ছবি download হয়নি');
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX_UPLOAD_BYTES) throw new Error('ছবি ৩MB-এর বেশি বড়');
    if (!detectImage(buf)) throw new Error('শুধু PNG/JPG/WEBP ছবি দাও');
    return buf;
  }
  throw new Error('ছবি পাওয়া যায়নি');
}
async function mgrSessionStep(ctx, sess, text, photo) {
  const d = sess.data || (sess.data = {});
  const low = String(text || '').trim().toLowerCase();
  if (low === 'cancel' || low === 'বাতিল') { mgrSessions.delete(mgrSessionKey(ctx)); return { text: 'বাতিল হয়েছে।', bottomKeyboard: true }; }
  if (sess.flow === 'add_product') {
    if (sess.step === 'name') {
      if (!text || text.trim().length < 2) return 'Product-এর নাম লিখো (যেমন: Mobile Legends)। বাতিল করতে cancel লিখো।';
      d.name = text.trim().slice(0, 80);
      sess.step = 'category'; mgrSetSession(ctx, sess);
      return { text: 'Category কোনটা?', buttons: [
        [{ text: 'GAMES', callback_data: 'cat:GAMES' }, { text: 'DIGITAL COINS', callback_data: 'cat:DIGITAL COINS' }],
        [{ text: 'SUBSCRIPTION', callback_data: 'cat:SUBSCRIPTION' }, { text: 'MORE PRODUCTS', callback_data: 'cat:MORE PRODUCTS' }]
      ] };
    }
    if (sess.step === 'category') {
      d.category = (text || 'MORE PRODUCTS').trim().slice(0, 60) || 'MORE PRODUCTS';
      sess.step = 'packages'; mgrSetSession(ctx, sess);
      return 'Package গুলো এক লাইনে একটা করে লিখো:\n100 Diamond=85\n200 Diamond=165';
    }
    if (sess.step === 'packages') {
      d.packages = mgrParsePackages(text);
      sess.step = 'field'; mgrSetSession(ctx, sess);
      return { text: 'Customer-এর কাছ থেকে কি নেবে?', buttons: [
        [{ text: 'Player ID', callback_data: 'field:Player ID' }, { text: 'UID', callback_data: 'field:UID' }],
        [{ text: 'WhatsApp Number', callback_data: 'field:WhatsApp Number' }, { text: 'Email', callback_data: 'field:Email' }]
      ] };
    }
    if (sess.step === 'field') {
      d.fieldLabel = (text || 'Player ID').trim().slice(0, 80);
      sess.step = 'rules'; mgrSetSession(ctx, sess);
      return 'Rules লিখো (এক লাইনে একটা), না থাকলে skip লিখো।';
    }
    if (sess.step === 'rules') {
      d.rules = low === 'skip' ? [] : String(text || '').split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean).slice(0, 20);
      sess.step = 'photo'; mgrSetSession(ctx, sess);
      return 'এখন product-এর ছবি পাঠাও, না থাকলে skip লিখো।';
    }
    if (sess.step === 'photo') {
      if (photo) {
        const buf = await mgrDownloadPhoto(ctx, photo);
        d.photoBuf = buf.toString('base64');
      } else if (low !== 'skip') {
        return 'ছবি পাঠাও, অথবা skip লিখো।';
      }
      mgrSessions.delete(mgrSessionKey(ctx));
      const slug = d.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || ('product-' + Date.now().toString(36));
      let key = 'dyn-' + slug, n = 2;
      while (findDynamic(key) || PRODUCTS.some(function (p) { return p.hash === key; })) key = 'dyn-' + slug + '-' + (n++);
      const product = { key: key, name: d.name, title: d.name.toUpperCase(), category: d.category, fieldLabel: d.fieldLabel, packages: d.packages, rules: d.rules, image: '', enabled: true, created_at: Date.now() };
      const preview = '➕ নতুন product preview\nনাম: ' + product.name + '\nCategory: ' + product.category + '\nField: ' + product.fieldLabel +
        '\nPackage:\n' + product.packages.map(function (x) { return '• ' + x.label + ' — ৳' + x.price; }).join('\n') +
        '\nছবি: ' + (d.photoBuf ? 'দেওয়া হয়েছে' : 'নেই (default icon)') + '\nDelivery: manual';
      return mgrConfirm(ctx, preview, 'product_add', { product: product, photoBuf: d.photoBuf || '' });
    }
  }
  if (sess.flow === 'price_edit') {
    if (sess.step === 'index') {
      const idx = Number(text) - 1;
      const p = mgrFindProduct(d.key);
      if (!p || !p.packages[idx]) return 'ঠিক নম্বর দাও (1-' + (p ? p.packages.length : 0) + ')।';
      d.index = idx;
      sess.step = 'price'; mgrSetSession(ctx, sess);
      return p.packages[idx].label + ' — এখন ৳' + p.packages[idx].price + '\nনতুন price কত? শুধু টাকার অঙ্ক লিখো।';
    }
    if (sess.step === 'price') {
      const price = Number(text);
      if (!Number.isFinite(price) || price < 0) return 'ঠিক price লিখো, যেমন 90';
      mgrSessions.delete(mgrSessionKey(ctx));
      const p = mgrFindProduct(d.key);
      return mgrConfirm(ctx, '💰 Price বদল\n' + p.name + ' — ' + p.packages[d.index].label + '\n৳' + p.packages[d.index].price + ' → ৳' + price,
        'price_edit', { key: d.key, index: d.index, price: price });
    }
  }
  if (sess.flow === 'set_image') {
    if (!photo) return 'ছবি পাঠাও, বাতিল করতে cancel লিখো।';
    const buf = await mgrDownloadPhoto(ctx, photo);
    mgrSessions.delete(mgrSessionKey(ctx));
    return mgrConfirm(ctx, '🖼️ ' + (d.kind === 'banner' ? 'নতুন banner add' : d.kind + ' ছবি বদল') + ' করবে?', 'set_image', { kind: d.kind, photoBuf: buf.toString('base64') });
  }
  mgrSessions.delete(mgrSessionKey(ctx));
  return mgrMenu();
}

// ----- মূল command engine (Telegram + WhatsApp একই) -----
async function mgrCommand(ctx, rawText, photo, callbackData) {
  if (!manager) loadManager();
  let text = String(rawText || '').trim();
  // WhatsApp-এ button-এর বদলে নম্বর পাঠালে আগের options থেকে নেওয়া হয়
  if (!callbackData && ctx.channel === 'whatsapp' && /^[0-9]{1,2}$/.test(text)) {
    const saved = mgrWaOptions.get(mgrDigits(ctx.userId));
    if (saved && Date.now() - saved.at < 30 * 60 * 1000 && saved.options[Number(text) - 1]) {
      callbackData = saved.options[Number(text) - 1];
      text = '';
    }
  }
  // Pairing
  const pairMatch = text.match(/^\/?pair\s+([A-Za-z0-9-]{4,20})$/i);
  if (pairMatch) {
    const hash = crypto.createHash('sha256').update(pairMatch[1].toUpperCase()).digest('hex');
    if (!manager.pairHash || manager.pairExpires < Date.now() || (manager.pairAttempts || 0) >= 5 || !safeEq(hash, manager.pairHash)) {
      manager.pairAttempts = (manager.pairAttempts || 0) + 1;
      if (manager.pairAttempts >= 5) { manager.pairHash = ''; manager.pairExpires = 0; }
      saveManager();
      return 'Pairing code ঠিক নেই বা মেয়াদ শেষ। Admin panel → Manager Bot থেকে নতুন code নাও।';
    }
    if (ctx.channel === 'telegram') { manager.telegramUserId = String(ctx.userId); manager.telegramChatId = String(ctx.chatId || ctx.userId); }
    else manager.whatsappNumber = mgrDigits(ctx.userId);
    manager.pairHash = ''; manager.pairExpires = 0; manager.pairAttempts = 0;
    saveManager();
    mgrAudit(ctx, 'pair', ctx.channel);
    return { text: '✅ Pair হয়ে গেছে! এখন থেকে শুধু তুমিই আমাকে command দিতে পারবে।\n\n' + mgrDashboardText(), buttons: mgrMenu().buttons, bottomKeyboard: true };
  }
  if (!mgrAuthorized(ctx)) {
    return 'এই bot শুধু site admin-এর জন্য। Admin panel → Manager Bot থেকে pairing code নিয়ে লিখো: /pair CODE';
  }
  // Confirm / cancel button
  if (callbackData && (callbackData.indexOf('cf:') === 0 || callbackData.indexOf('cx:') === 0)) {
    const token = callbackData.slice(3);
    const rec = mgrConfirms.get(token);
    if (!rec || rec.expires < Date.now() || rec.ctxKey !== mgrSessionKey(ctx)) {
      return { text: 'এই confirm-এর মেয়াদ শেষ, আবার command দাও।', bottomKeyboard: true };
    }
    mgrConfirms.delete(token);
    if (callbackData.indexOf('cx:') === 0) {
      mgrAudit(ctx, 'confirm_cancel', rec.action);
      return { text: 'বাতিল হয়েছে, কিছু বদলাইনি।', bottomKeyboard: true };
    }
    // Confirm message-এ inline button ছিল; কাজ শেষের message-এ নিচের স্থায়ী keyboard আবার পাঠাও।
    // Speed: GitHub commit ধীর হলে ১.৫ সেকেন্ড পর একটা wait message যায়, তারপর final result।
    let execDone = false;
    const execP = mgrExecuteConfirm(ctx, rec).then(function (r) { execDone = true; return r; },
      function (e) { execDone = true; throw e; });
    const slowTimer = setTimeout(function () {
      if (execDone) return;
      const p = ctx.channel === 'telegram'
        ? tgSend(ctx.chatId, '⏳ একটু wait করো, কাজটা করতেছি…', null, true)
        : waSend(ctx.userId, '⏳ একটু wait করো, কাজটা করতেছি…');
      Promise.resolve(p).catch(function () {});
    }, 1500);
    if (slowTimer.unref) slowTimer.unref();
    let done;
    try { done = await execP; } finally { clearTimeout(slowTimer); }
    return typeof done === 'string' ? { text: done, bottomKeyboard: true } : done;
  }
  // নিচের স্থায়ী button চাপলে button-এর লেখাটাই message হয়ে আসে — হুবহু মিলিয়ে route করো।
  // Guided flow চললেও এই button গুলো আগে কাজ করবে (আগের flow বাতিল হবে)।
  const bottomCmd = {
    '📊 আজকের অর্ডার': 'today',
    '🕐 গতকালের অর্ডার': 'yesterday',
    '🛒 pending অর্ডার': 'pending',
    '📦 product list': 'products',
    '➕ নতুন product': 'addproduct',
    '💳 pending payment': 'payments',
    '📈 রিপোর্ট': 'week',
    'রিপোর্ট': 'week',
    'report': 'week',
    '🆘 সাপোর্ট': 'help',
    'সাপোর্ট': 'help',
    'support': 'help'
  }[text.trim().toLowerCase()];
  if (bottomCmd && !callbackData) {
    mgrSessions.delete(mgrSessionKey(ctx));
    callbackData = 'cmd:' + bottomCmd;
    text = '';
  }
  // Guided flow চললে সেটাই আগে
  const sess = mgrGetSession(ctx);
  if (callbackData && sess && sess.flow === 'add_product' && sess.step === 'category' && callbackData.indexOf('cat:') === 0) {
    return await mgrSessionStep(ctx, sess, callbackData.slice(4), null);
  }
  if (callbackData && sess && sess.flow === 'add_product' && sess.step === 'field' && callbackData.indexOf('field:') === 0) {
    return await mgrSessionStep(ctx, sess, callbackData.slice(6), null);
  }
  if (sess && (text || photo)) return await mgrSessionStep(ctx, sess, text, photo);
  if (photo && !text) return 'ছবি পেয়েছি। Logo বদলাতে logo, banner add করতে banner, product add করতে product add লিখো।';

  let cmd = '';
  if (callbackData && callbackData.indexOf('cmd:') === 0) cmd = callbackData.slice(4);
  const low = text.toLowerCase();
  const ordMatch = text.toUpperCase().match(/ORD-\d{4,}/);

  // গতকাল/৭ দিন আগে check করতে হবে, নাহলে "গতকালের হিসাব"/"৭ দিনের হিসাব" আজকের হিসাব regex-এ ধরা পড়বে
  if (cmd === 'yesterday' || /গতকাল|কালকের|kal\s*ker|kalker|yesterday/.test(low)) {
    return { text: mgrDayText(-1), buttons: mgrMenu().buttons, bottomKeyboard: true };
  }
  if (cmd === 'week' || /৭ দিন|7\s*din|week|সপ্তাহ/.test(low)) {
    return { text: mgrWeekText(), buttons: mgrMenu().buttons, bottomKeyboard: true };
  }
  if (cmd === 'today' || cmd === 'dashboard' || /dashboard|আজকের অর্ডার|ajker order|today|সারাদিন|হিসাব/.test(low)) {
    return { text: mgrDashboardText(), buttons: mgrMenu().buttons, bottomKeyboard: true };
  }
  if (cmd === 'help' || /^\/?help$/.test(low) || low === 'সাপোর্ট' || low === 'support') {
    return { text: mgrHelpText(), buttons: mgrMenu().buttons, bottomKeyboard: true };
  }
  if (/^\/?(menu|start)$/.test(low) || low === 'মেনু') return mgrMenu();
  if (cmd === 'pending' || /pending order|আটকে|stuck/.test(low)) {
    const list = mgrPendingOrders();
    if (!list.length) return '✅ Pending order নেই, সব শেষ!';
    return {
      text: '⏳ Pending order ' + list.length + 'টা (পুরানো আগে):\n' + list.slice(0, 15).map(mgrOrderLine).join('\n') + '\n\nDetail দেখতে order নম্বর লিখো, যেমন ' + list[0].id,
      buttons: list.slice(0, 5).map(function (o) { return [{ text: o.id + ' · ৳' + o.price, callback_data: 'cmd:order:' + o.id }]; })
    };
  }
  if (cmd === 'recent' || /recent order|শেষ অর্ডার|সব অর্ডার/.test(low)) {
    const list = orders.slice().sort(function (a, b) { return (b.created_at || 0) - (a.created_at || 0); }).slice(0, 15);
    if (!list.length) return 'এখনো কোনো order আসেনি।';
    return { text: '🛒 শেষ order গুলো:\n' + list.map(mgrOrderLine).join('\n'), buttons: list.slice(0, 5).map(function (o) { return [{ text: o.id, callback_data: 'cmd:order:' + o.id }]; }) };
  }
  if ((cmd && cmd.indexOf('order:') === 0) || ordMatch) {
    const id = cmd && cmd.indexOf('order:') === 0 ? cmd.slice(6) : ordMatch[0];
    const o = orders.filter(function (x) { return x.id === id; })[0];
    if (!o) return 'Order পাওয়া যায়নি: ' + id;
    const pub = publicOrder(o, true);
    let t = '🛒 ' + o.id + '\n' + (o.product || '') + ' — ' + (o.package || '') + ' · ৳' + o.price + '\n' +
      'Status: ' + o.status + ' · ' + (o.pay_method || '') + '\nCustomer: ' + (o.name || o.username || '') + (o.email ? ' · ' + o.email : '') + '\n' +
      pub.fields.map(function (f) { return f.label + ': ' + f.value; }).join('\n');
    if (o.auto_note) t += '\n⚠️ ' + o.auto_note;
    if (o.auto_supplier) t += '\nSupplier: ' + o.auto_supplier;
    const buttons = [];
    if (o.status === 'PROCESSING') buttons.push([
      { text: '✅ Complete করো', callback_data: 'cmd:ordstatus:' + o.id + ':COMPLETED' },
      { text: '❌ Reject করো', callback_data: 'cmd:ordstatus:' + o.id + ':REJECTED' }
    ]);
    return { text: t, buttons: buttons };
  }
  if (cmd && cmd.indexOf('ordstatus:') === 0) {
    const parts = cmd.split(':');
    const o = orders.filter(function (x) { return x.id === parts[1]; })[0];
    if (!o) return 'Order পাওয়া যায়নি।';
    return mgrConfirm(ctx, (parts[2] === 'COMPLETED' ? '✅ Order complete' : '❌ Order reject') + '\n' + mgrOrderLine(o) +
      (parts[2] === 'REJECTED' && o.pay_method === 'Wallet Pay' ? '\nWallet-এ ৳' + o.price + ' ফেরত যাবে।' : ''),
      'order_status', { id: o.id, target: parts[2] });
  }
  if (cmd === 'payments' || /pending payment|payment pending|পেমেন্ট/.test(low)) {
    const list = payments.filter(function (p) { return p.status === 'PENDING' && (p.source || '') === 'manual'; })
      .slice().sort(function (a, b) { return (a.date || 0) - (b.date || 0); });
    if (!list.length) return '✅ Pending manual payment নেই।';
    return {
      text: '💳 Pending manual payment ' + list.length + 'টা:\n' + list.slice(0, 10).map(function (p, i) {
        return (i + 1) + '. ৳' + p.amount + ' · ' + (p.method || '') + ' · TrxID ' + (p.transaction_id || '') + ' · ' + (p.name || p.email || '');
      }).join('\n') + '\n\nApprove করার আগে নিজের app-এ টাকা এসেছে কিনা দেখে নাও।',
      buttons: list.slice(0, 4).map(function (p) {
        return [
          { text: '✅ Approve ৳' + p.amount, callback_data: 'cmd:payapprove:' + p.invoice_id },
          { text: '❌ Reject', callback_data: 'cmd:payreject:' + p.invoice_id }
        ];
      })
    };
  }
  if (cmd && (cmd.indexOf('payapprove:') === 0 || cmd.indexOf('payreject:') === 0)) {
    const approve = cmd.indexOf('payapprove:') === 0;
    const inv = cmd.slice(approve ? 11 : 10);
    const p = payments.filter(function (x) { return x.invoice_id === inv; })[0];
    if (!p) return 'Payment পাওয়া যায়নি।';
    return mgrConfirm(ctx, (approve ? '✅ Payment approve' : '❌ Payment reject') + '\n৳' + p.amount + ' · ' + (p.method || '') +
      ' · TrxID ' + (p.transaction_id || '') + '\nCustomer: ' + (p.name || p.email || '') +
      (approve ? '\nWallet-এ টাকা যোগ হবে। নিজের app-এ টাকা দেখেছো তো?' : ''),
      approve ? 'payment_approve' : 'payment_reject', { invoice_id: inv });
  }
  if (cmd === 'addproduct' || /product add|add product|নতুন প্রোডাক্ট|প্রোডাক্ট যোগ/.test(low)) {
    mgrSetSession(ctx, { flow: 'add_product', step: 'name', data: {} });
    return '➕ নতুন product add করি।\nProduct-এর নাম লিখো (যেমন: Mobile Legends)। বাতিল করতে cancel লিখো।';
  }
  if (cmd === 'products' || /product list|সব প্রোডাক্ট|প্রোডাক্ট লিস্ট/.test(low)) {
    const list = mgrAllProducts();
    return {
      text: '📦 Product ' + list.length + 'টা:\n' + list.map(function (p) {
        return (p.enabled ? '✅' : '⛔') + ' ' + p.name + ' (' + p.key + ')' +
          (p.packages.length ? ' · ৳' + Math.min.apply(null, p.packages.map(function (x) { return Number(x.price) || 0; })) + ' থেকে' : '');
      }).join('\n') + '\n\nDetail: product uid — এভাবে লিখো।',
      buttons: [[{ text: '➕ Product Add', callback_data: 'cmd:addproduct' }]]
    };
  }
  if (cmd && cmd.indexOf('toggle:') === 0) {
    const p = mgrFindProduct(cmd.slice(7));
    if (!p) return 'Product পাওয়া যায়নি।';
    return mgrConfirm(ctx, (p.enabled ? '⛔ Product বন্ধ' : '✅ Product চালু') + '\n' + p.name + ' (' + p.key + ')',
      'product_toggle', { key: p.key, enabled: !p.enabled });
  }
  if (cmd && cmd.indexOf('delproduct:') === 0) {
    const p = mgrFindProduct(cmd.slice(11));
    if (!p || !p.dynamic) return 'শুধু bot দিয়ে add করা product delete করা যায়।';
    return mgrConfirm(ctx, '🗑️ Product delete\n' + p.name + ' (' + p.key + ')\nSite থেকে পুরো মুছে যাবে।',
      'product_delete', { key: p.key });
  }
  if (cmd && cmd.indexOf('price:') === 0) {
    const p = mgrFindProduct(cmd.slice(6));
    if (!p || !p.packages.length) return 'এই product-এর package নেই।';
    mgrSetSession(ctx, { flow: 'price_edit', step: 'index', data: { key: p.key } });
    return mgrProductText(p) + '\n\nকোন package-এর price বদলাবে? নম্বর লিখো।';
  }
  const priceCmd = text.match(/^price\s+(\S+)\s+"([^"]+)"\s+([0-9]+(?:\.[0-9]+)?)$/i) ||
    text.match(/^price\s+(\S+)\s+(.+?)\s+([0-9]+(?:\.[0-9]+)?)$/i);
  if (priceCmd) {
    const p = mgrFindProduct(priceCmd[1]);
    if (!p) return 'Product পাওয়া যায়নি: ' + priceCmd[1];
    const idx = p.packages.findIndex(function (x) {
      return x.name.toLowerCase() === priceCmd[2].trim().toLowerCase() || (x.label || '').toLowerCase() === priceCmd[2].trim().toLowerCase();
    });
    if (idx === -1) return 'Package পাওয়া যায়নি।\n' + mgrProductText(p);
    return mgrConfirm(ctx, '💰 Price বদল\n' + p.name + ' — ' + p.packages[idx].label + '\n৳' + p.packages[idx].price + ' → ৳' + priceCmd[3],
      'price_edit', { key: p.key, index: idx, price: Number(priceCmd[3]) });
  }
  const prodCmd = text.match(/^product\s+(.+)$/i);
  if (prodCmd) {
    const p = mgrFindProduct(prodCmd[1]);
    if (!p) return 'Product পাওয়া যায়নি: ' + prodCmd[1] + '\nproduct list লিখে সব দেখো।';
    return { text: mgrProductText(p), buttons: mgrProductButtons(p) };
  }
  if (/payment method|পেমেন্ট মাধ্যম/.test(low)) {
    const list = getPaymentMethods();
    return {
      text: '💳 Payment methods:\n' + list.map(function (m) {
        return (m.enabled ? '✅' : '⛔') + ' ' + m.name + ' (' + m.id + ') · ' + m.type + (m.details ? ' · ' + m.details : '');
      }).join('\n') + '\n\nNumber বদলাতে: number bkash 01XXXXXXXXX\nOn/off: method bkash off',
      buttons: list.slice(0, 5).map(function (m) {
        return [{ text: (m.enabled ? '⛔ ' : '✅ ') + m.name, callback_data: 'cmd:methodtoggle:' + m.id }];
      })
    };
  }
  if (cmd && cmd.indexOf('methodtoggle:') === 0) {
    const m = getPaymentMethods().filter(function (x) { return x.id === cmd.slice(13); })[0];
    if (!m) return 'Method পাওয়া যায়নি।';
    return mgrConfirm(ctx, (m.enabled ? '⛔ Payment method বন্ধ' : '✅ Payment method চালু') + '\n' + m.name,
      'paymethod', { id: m.id, patch: { enabled: !m.enabled } });
  }
  const numCmd = text.match(/^number\s+(\S+)\s+(.+)$/i);
  if (numCmd) {
    const m = getPaymentMethods().filter(function (x) { return x.id === numCmd[1].toLowerCase(); })[0];
    if (!m) return 'Method পাওয়া যায়নি। payment methods লিখে list দেখো।';
    return mgrConfirm(ctx, '💳 Payment number/details বদল\n' + m.name + '\nআগে: ' + (m.details || '(খালি)') + '\nএখন: ' + numCmd[2].trim(),
      'paymethod', { id: m.id, patch: { details: numCmd[2].trim().slice(0, 500) } });
  }
  const methodCmd = text.match(/^method\s+(\S+)\s+(on|off)$/i);
  if (methodCmd) {
    const m = getPaymentMethods().filter(function (x) { return x.id === methodCmd[1].toLowerCase(); })[0];
    if (!m) return 'Method পাওয়া যায়নি।';
    return mgrConfirm(ctx, (methodCmd[2] === 'on' ? '✅ চালু' : '⛔ বন্ধ') + ': ' + m.name,
      'paymethod', { id: m.id, patch: { enabled: methodCmd[2] === 'on' } });
  }
  if (cmd === 'users' || /^users$|ইউজার/.test(low)) {
    const list = users.slice(0, 15);
    return '👥 মোট user: ' + users.length + 'জন\n' + list.map(function (u, i) {
      return (i + 1) + '. ' + (u.name || u.username || '—') + (u.email ? ' · ' + u.email : '') + ' · wallet ৳' + userBalance(u);
    }).join('\n') + '\n\nWallet বদলাতে: wallet email@example.com +100';
  }
  const walletCmd = text.match(/^wallet\s+(\S+)\s+([+-][0-9]+(?:\.[0-9]+)?)$/i);
  if (walletCmd) {
    const u = findUserByEmail(walletCmd[1]) || users.filter(function (x) { return (x.username || '').toLowerCase() === walletCmd[1].toLowerCase(); })[0];
    if (!u) return 'User পাওয়া যায়নি: ' + walletCmd[1];
    return mgrConfirm(ctx, '👛 Wallet বদল\n' + (u.name || u.email) + '\nএখন ৳' + userBalance(u) + ' → ৳' + (userBalance(u) + Number(walletCmd[2])),
      'wallet_adjust', { email: walletCmd[1], amount: Number(walletCmd[2]) });
  }
  if (cmd === 'settings' || /settings|সেটিং/.test(low)) return mgrSettingsText();
  const textCmd = text.match(/^settext\s+(\S+)\s+([\s\S]+)$/i);
  if (textCmd) {
    const t = TEXTS.filter(function (x) { return x.id === textCmd[1]; })[0];
    if (!t) return 'Field পাওয়া যায়নি। যেগুলো আছে: ' + TEXTS.map(function (x) { return x.id; }).join(', ');
    let v = textCmd[2].trim().slice(0, t.max);
    if (t.url) v = cleanUrl(v);
    return mgrConfirm(ctx, '⚙️ ' + t.label + ' বদল\nএখন: ' + v, 'set_text', { id: t.id, value: v });
  }
  const linkCmd = text.match(/^setlink\s+(telegram|group|youtube)\s+(\S+)$/i);
  if (linkCmd) {
    const idx = { telegram: 0, group: 1, youtube: 2 }[linkCmd[1].toLowerCase()];
    return mgrConfirm(ctx, '🔗 Link বদল\n' + linkCmd[1] + ' → ' + linkCmd[2], 'set_link', { index: idx, url: linkCmd[2] });
  }
  if (/^logo$/i.test(low) || /^banner$/i.test(low)) {
    mgrSetSession(ctx, { flow: 'set_image', step: 'photo', data: { kind: low } });
    return low === 'logo' ? 'নতুন logo-র ছবি পাঠাও।' : 'নতুন banner-এর ছবি পাঠাও।';
  }
  if (cmd === 'supplier' || /supplier|sync|সাপ্লায়ার/.test(low)) return mgrSupplierText();
  if (cmd === 'suggest' || /suggest|পরামর্শ|কি add|কী add/.test(low)) return mgrSuggestText();
  if (/^alerts?\s+(on|off)$/i.test(low)) {
    const on = /on$/i.test(low);
    MANAGER_ALERT_TYPES.forEach(function (t) { manager.alerts[t] = on; });
    saveManager();
    mgrAudit(ctx, 'alerts_' + (on ? 'on' : 'off'), '');
    return on ? '🔔 সব alert চালু।' : '🔕 সব alert বন্ধ।';
  }
  return { text: 'এটা বুঝিনি।\n\n' + mgrHelpText(), buttons: mgrMenu().buttons, bottomKeyboard: true };
}

// ----- webhook handler -----
async function handleManagerTelegram(req, res) {
  // Secret ছাড়া webhook নেওয়া হয় না — নইলে কেউ fake paired ID পাঠিয়ে command দিতে পারতো
  if (!TELEGRAM_WEBHOOK_SECRET) return sendJson(res, 503, { error: 'TELEGRAM_WEBHOOK_SECRET not set' });
  const got = String(req.headers['x-telegram-bot-api-secret-token'] || '');
  if (!safeEq(got, TELEGRAM_WEBHOOK_SECRET)) return sendJson(res, 401, { error: 'unauthorized' });
  let body;
  try { body = await readJson(req, 256 * 1024); } catch (e) { return sendJson(res, 200, { ok: true }); }
  sendJson(res, 200, { ok: true });
  try {
    if (body.callback_query) {
      const cq = body.callback_query;
      const ctx = { channel: 'telegram', userId: String(cq.from && cq.from.id || ''), chatId: String(cq.message && cq.message.chat && cq.message.chat.id || cq.from.id) };
      tgAnswerCallback(cq.id, '').catch(function () {}); // Speed: ack-এর জন্য reply আটকে থাকে না
      let reply;
      try { reply = await mgrCommand(ctx, '', null, String(cq.data || '')); }
      catch (e) { reply = '⚠️ ' + ((e && e.message) || 'কিছু একটা সমস্যা হয়েছে'); }
      await mgrReply(ctx, reply);
      return;
    }
    const msg = body.message || body.edited_message;
    if (!msg || !msg.from) return;
    const ctx = { channel: 'telegram', userId: String(msg.from.id), chatId: String(msg.chat && msg.chat.id || msg.from.id) };
    let photo = null;
    if (Array.isArray(msg.photo) && msg.photo.length) photo = { fileId: msg.photo[msg.photo.length - 1].file_id };
    let reply;
    try { reply = await mgrCommand(ctx, msg.text || msg.caption || '', photo, null); }
    catch (e) { reply = '⚠️ ' + ((e && e.message) || 'কিছু একটা সমস্যা হয়েছে'); }
    await mgrReply(ctx, reply);
  } catch (e) {
    console.log('[Manager telegram] ' + ((e && e.message) || e));
  }
}
async function handleManagerWhatsApp(req, res, query) {
  if (req.method === 'GET') {
    const mode = query.get('hub.mode'), token = query.get('hub.verify_token'), challenge = query.get('hub.challenge');
    if (mode === 'subscribe' && WHATSAPP_VERIFY_TOKEN && token && safeEq(token, WHATSAPP_VERIFY_TOKEN)) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end(challenge || '');
    }
    return sendJson(res, 403, { error: 'verify failed' });
  }
  const raw = await readBody(req, 512 * 1024);
  if (!WHATSAPP_APP_SECRET) return sendJson(res, 503, { error: 'WHATSAPP_APP_SECRET not set' });
  const sig = String(req.headers['x-hub-signature-256'] || '');
  const expect = 'sha256=' + crypto.createHmac('sha256', WHATSAPP_APP_SECRET).update(raw).digest('hex');
  if (!safeEq(sig, expect)) return sendJson(res, 401, { error: 'bad signature' });
  let body = {};
  try { body = JSON.parse(raw || '{}'); } catch (e) {}
  sendJson(res, 200, { ok: true });
  try {
    const entries = Array.isArray(body.entry) ? body.entry : [];
    for (const entry of entries) {
      for (const change of (entry.changes || [])) {
        const msgs = (change.value && change.value.messages) || [];
        for (const msg of msgs) {
          const ctx = { channel: 'whatsapp', userId: String(msg.from || ''), chatId: String(msg.from || '') };
          let text = '';
          let photo = null;
          if (msg.type === 'text') text = (msg.text && msg.text.body) || '';
          else if (msg.type === 'image') { photo = { mediaId: msg.image && msg.image.id }; text = (msg.image && msg.image.caption) || ''; }
          else if (msg.type === 'interactive') {
            const inter = msg.interactive || {};
            text = (inter.button_reply && (inter.button_reply.id || inter.button_reply.title)) ||
              (inter.list_reply && (inter.list_reply.id || inter.list_reply.title)) || '';
          }
          let reply;
          try { reply = await mgrCommand(ctx, text, photo, null); }
          catch (e) { reply = '⚠️ ' + ((e && e.message) || 'কিছু একটা সমস্যা হয়েছে'); }
          await mgrReply(ctx, reply);
        }
      }
    }
  } catch (e) {
    console.log('[Manager whatsapp] ' + ((e && e.message) || e));
  }
}

// ----- monitoring: health check + daily summary -----
function managerHealthCheck() {
  try {
    if (!manager) loadManager();
    manager.lastHealthAt = Date.now();
    const stuck = mgrStuckOrders();
    if (stuck.length) {
      managerAlert('stuck', '⚠️ ' + stuck.length + 'টা order ৩০ মিনিটের বেশি PROCESSING:\n' + stuck.slice(0, 5).map(mgrOrderLine).join('\n'),
        'stuck:' + stuck.map(function (o) { return o.id; }).join(','));
    }
    const payOld = payments.filter(function (p) {
      return p.status === 'PENDING' && (p.source || '') === 'manual' && Date.now() - (p.date || 0) > 30 * 60 * 1000;
    });
    if (payOld.length) {
      managerAlert('payment_pending', '💳 ' + payOld.length + 'টা manual payment ৩০ মিনিটের বেশি pending আছে।',
        'payold:' + payOld.map(function (p) { return p.invoice_id; }).join(','));
    }
    loadFftSync();
    if (FREFIRETOPUP_API_KEY && fftSync && !fftSync.ok) {
      managerAlert('health', '⚠️ FreFireTopup auto-sync ব্যর্থ (' + (fftSync.error || '') + ') — আগের price-ই site-এ আছে।',
        'fftsync:' + (fftSync.at || 0));
    }
    if (USE_GH && !storage.ok) {
      managerAlert('health', '⚠️ GitHub storage সংযোগ নেই: ' + (storage.error || '') + '\nAdmin save আটকে যেতে পারে।', 'ghstorage');
    }
    // Daily summary (Asia/Dhaka)
    const o = dhakaParts();
    const todayKey = o.year + '-' + o.month + '-' + o.day;
    const nowHm = o.hour + ':' + o.minute;
    const want = manager.dailyTime || '21:00';
    if (manager.lastDaily !== todayKey && nowHm >= want) {
      manager.lastDaily = todayKey;
      saveManager();
      managerAlert('daily', '🌙 আজকের হিসাব\n\n' + mgrDashboardText() + '\n\n' + mgrSuggestText(), 'daily:' + todayKey);
    }
  } catch (e) {}
}
setInterval(managerHealthCheck, 5 * 60 * 1000).unref();
setTimeout(managerHealthCheck, 60 * 1000).unref();


// ===== Order/Payment status core (admin panel + Manager Bot একই logic) =====
function setOrderStatusCore(o, target) {
  if (!o) throw new Error('অর্ডার পাওয়া যায়নি');
  if (o.status === target) return { already: true, note: '' };
  if (o.status === 'COMPLETED') throw new Error('এই অর্ডারটি আগেই সম্পন্ন হয়েছে');
  if (o.status === 'REJECTED') throw new Error('এই অর্ডারটি আগেই বাতিল হয়েছে');
  if (target === 'COMPLETED' && o.status === 'AWAITING_PAYMENT') throw new Error('এই অর্ডারের পেমেন্ট এখনো হয়নি');
  let note = '';
  if (target === 'REJECTED' && o.pay_method === 'Wallet Pay' && o.status === 'PROCESSING' && !o.refunded) {
    const u = findUserBySub(o.sub) || findUserByEmail(o.email);
    if (u) {
      u.balance = Math.round((userBalance(u) + (Number(o.price) || 0)) * 100) / 100;
      saveUsersLocal(); saveUsersRemote();
      o.refunded = true;
      note = 'ওয়ালেটে ৳' + o.price + ' ফেরত দেওয়া হয়েছে';
    }
  } else if (target === 'REJECTED' && o.pay_method === 'Instant Pay' && o.status === 'PROCESSING') {
    note = 'Instant Pay-এর টাকা অটো ফেরত যায় না — কাস্টমারকে ম্যানুয়ালি ফেরত দিতে হবে';
  }
  o.status = target;
  o.history = (Array.isArray(o.history) ? o.history : []).concat([{ status: target.toLowerCase(), at: Date.now() }]);
  o.updated_at = Date.now();
  if (target === 'COMPLETED') o.completed_at = Date.now();
  saveOrders();
  if (typeof managerAlert === 'function') {
    if (target === 'COMPLETED') managerAlert('order_completed', '✅ Order completed\n' + o.id + ' · ' + (o.product || '') + ' — ' + (o.package || '') + ' · ৳' + o.price, 'completed:' + o.id);
    if (target === 'REJECTED') managerAlert('order_completed', '❌ Order rejected\n' + o.id + ' · ' + (o.product || '') + ' — ' + (o.package || '') + ' · ৳' + o.price + (note ? '\n' + note : ''), 'rejected:' + o.id);
  }
  return { already: false, note: note };
}
function approveManualPaymentCore(p) {
  if (!p) throw new Error('পেমেন্ট পাওয়া যায়নি');
  if ((p.source || 'uddoktapay') !== 'manual') throw new Error('শুধু ম্যানুয়াল পেমেন্ট approve করা যায়');
  if (p.status === 'COMPLETED') return { already: true };
  if (p.status !== 'PENDING') throw new Error('এই পেমেন্টটি আগেই বাতিল হয়েছে');
  if (p.transaction_id && payments.some(function (x) { return x !== p && x.status === 'COMPLETED' && String(x.transaction_id || '') === p.transaction_id; })) throw new Error('এই Transaction ID দিয়ে আগেই টাকা যোগ হয়েছে');
  const u = findUserBySub(p.sub) || findUserByEmail(p.email);
  if (!u) throw new Error('ইউজার পাওয়া যায়নি');
  u.balance = Math.round((userBalance(u) + (Number(p.amount) || 0)) * 100) / 100;
  saveUsersLocal(); saveUsersRemote();
  p.status = 'COMPLETED';
  savePayments();
  return { already: false };
}
function rejectManualPaymentCore(p) {
  if (!p) throw new Error('পেমেন্ট পাওয়া যায়নি');
  if ((p.source || 'uddoktapay') !== 'manual') throw new Error('শুধু ম্যানুয়াল পেমেন্ট reject করা যায়');
  if (p.status === 'REJECTED') return { already: true };
  if (p.status !== 'PENDING') throw new Error('এই পেমেন্টটি আগেই সম্পন্ন হয়েছে');
  p.status = 'REJECTED';
  savePayments();
  return { already: false };
}

async function handleApi(req, res, pathname) {
  try {
    if (req.method === 'POST' && pathname === '/api/admin/login') {
      if (!ADMIN_PASSWORD) return sendJson(res, 503, { error: 'Render এ FFX-PASS সেট করা নেই। Environment এ FFX-PASS যোগ করে আবার Deploy করুন।' });
      const ip = clientIp(req);
      const wait = lockedFor(ip);
      if (wait > 0) return sendJson(res, 429, { error: 'অনেকবার ভুল হয়েছে। ' + Math.ceil(wait / 60000) + ' মিনিট পরে আবার চেষ্টা করুন।' });
      const body = await readJson(req, 4096);
      if (typeof body.password === 'string' && safeEq(body.password, ADMIN_PASSWORD)) {
        fails.delete(ip);
        const t = makeToken();
        return sendJson(res, 200, { token: t.token, expires: t.expires });
      }
      recordFail(ip);
      await new Promise(function (r) { setTimeout(r, 500); });
      return sendJson(res, 401, { error: 'পাসওয়ার্ড ঠিক নেই' });
    }

    if (req.method === 'GET' && pathname === '/api/me') {
      const sess = readUserSession(req);
      if (!sess) return sendJson(res, 200, { user: null });
      const u = findUserBySub(sess.sub);
      const headers = {};
      if (!String(sess.sub).startsWith('pw:')) {
        const refreshed = makeUserSession(sess, GOOGLE_SESSION_MS);
        headers['Set-Cookie'] = userCookie(req, refreshed.sess, refreshed.maxAge);
      }
      return sendJson(res, 200, { user: Object.assign({}, sess, { balance: userBalance(u) }) }, headers);
    }

    if (req.method === 'GET' && pathname === '/api/fft-packages') {
      await fftEnsureSync();
      const products = {};
      ['uid', 'wm', 'wl', 'lu'].forEach(function (key) {
        const eff = effectiveProduct(key);
        products[key] = (eff ? eff.packages : []).map(function (x) {
          return { name: x.name, label: x.label || x.name, price: Number(x.price) || 0 };
        });
      });
      return sendJson(res, 200, { ok: true, synced: !!(fftSync && fftSync.ok), at: (fftSync && fftSync.at) || 0, products: products });
    }

    if (req.method === 'GET' && pathname === '/api/payment-methods') {
      const list = getPaymentMethods().filter(function (m) { return m.enabled; }).map(function (m) {
        const d = withMethodDisplay(m);
        return { id: d.id, name: d.name, label: d.label, logo: d.logo, type: d.type, details: d.details || '', instructions: d.instructions || '' };
      });
      return sendJson(res, 200, { methods: list });
    }

    if (req.method === 'POST' && pathname === '/api/addmoney/create') {
      const sess = readUserSession(req);
      if (!sess) return sendJson(res, 401, { error: 'লগইন করুন' });
      if (!UDDOKTAPAY_API_KEY) return sendJson(res, 503, { error: 'পেমেন্ট সিস্টেম এখনও যুক্ত করা হয়নি' });
      const body = await readJson(req, 4096);
      const amount = Number(body.amount);
      if (!Number.isFinite(amount) || amount < AM_MIN || amount > AM_MAX) return sendJson(res, 400, { error: 'অ্যামাউন্ট ' + AM_MIN + ' থেকে ' + AM_MAX + ' ৳-এর মধ্যে হতে হবে' });
      const methodId = String(body.method_id || '').trim();
      if (methodId) {
        const mm = getPaymentMethods().filter(function (x) { return x.id === methodId && x.enabled; })[0];
        if (!mm) return sendJson(res, 400, { error: 'পেমেন্ট মাধ্যম পাওয়া যায়নি বা বন্ধ আছে' });
        if (mm.type === 'manual') return sendJson(res, 400, { error: 'এই মাধ্যম দিয়ে সরাসরি পেমেন্ট হয় না' });
      }
      const amt = Math.round(amount);
      let ch;
      try {
        ch = await uddoktaCheckout({
          full_name: sess.name || 'User',
          email: sess.email || '',
          amount: String(amt),
          metadata: { email: sess.email || '', username: sess.name || '', purpose: 'add_money', preferred_method: methodId, sub: sess.sub },
          redirect_url: SITE_URL + '/addmoney/success',
          cancel_url: SITE_URL + '/addmoney/cancel',
          webhook_url: SITE_URL + '/api/webhook/uddoktapay',
          return_type: 'GET'
        });
      } catch (e) {
        return sendJson(res, 502, { error: 'পেমেন্ট শুরু করা যায়নি, একটু পরে আবার চেষ্টা করুন' });
      }
      // ডকস অনুযায়ী checkout-v2 শুধু {status:true, message, payment_url} দেয় — invoice_id দেয় না।
      // invoice_id পেমেন্টের পর success redirect / webhook-এ আসে; তাই এখানে invoice_id চাওয়া যাবে না,
      // আর খালি invoice_id দিয়ে PENDING রেকর্ডও রাখা যাবে না (verify/webhook সেটা মেলাতে পারবে না)।
      // রেকর্ড তৈরি হয় verify-র উত্তরে (creditPayment), metadata-র email/sub দিয়ে ব্যবহারকারী মেলে।
      if (!ch || ch.status !== true || typeof ch.payment_url !== 'string' || !ch.payment_url) {
        logUddoktaError('checkout', 'bad-shape', (ch && (ch.message || ch.status)) || 'no payment_url');
        return sendJson(res, 502, { error: 'পেমেন্ট শুরু করা যায়নি, একটু পরে আবার চেষ্টা করুন' });
      }
      return sendJson(res, 200, { payment_url: ch.payment_url });
    }

    if (req.method === 'POST' && pathname === '/api/addmoney/manual') {
      const sess = readUserSession(req);
      if (!sess) return sendJson(res, 401, { error: 'লগইন করুন' });
      const body = await readJson(req, 4096);
      const methodId = String(body.method_id || '').trim();
      const amount = Number(body.amount);
      const txid = String(body.transaction_id || '').trim();
      if (!Number.isFinite(amount) || amount < AM_MIN || amount > AM_MAX) return sendJson(res, 400, { error: 'অ্যামাউন্ট ' + AM_MIN + ' থেকে ' + AM_MAX + ' ৳-এর মধ্যে হতে হবে' });
      if (!/^[A-Za-z0-9._-]{4,100}$/.test(txid)) return sendJson(res, 400, { error: 'সঠিক Transaction ID / Hash দিন' });
      const mm = getPaymentMethods().filter(function (x) { return x.id === methodId; })[0];
      if (!mm) return sendJson(res, 400, { error: 'পেমেন্ট মাধ্যম পাওয়া যায়নি' });
      if (!mm.enabled) return sendJson(res, 400, { error: 'এই মাধ্যমটি এখন বন্ধ আছে' });
      if (mm.type !== 'manual') return sendJson(res, 400, { error: 'এই মাধ্যম দিয়ে ম্যানুয়াল পেমেন্ট হয় না' });
      if (payments.some(function (x) { return (x.source || 'uddoktapay') === 'manual' && x.transaction_id === txid && x.status !== 'REJECTED'; })) return sendJson(res, 400, { error: 'এই Transaction ID দিয়ে আগেই অনুরোধ করা হয়েছে' });
      const inv = 'MAN-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
      payments.unshift({ invoice_id: inv, transaction_id: txid, amount: Math.round(amount), method: mm.name, method_id: mm.id, source: 'manual', sender_number: '', status: 'PENDING', date: Date.now(), sub: sess.sub, email: sess.email || '', name: sess.name || '' });
      if (payments.length > 1000) payments.length = 1000;
      savePayments();
      if (typeof managerAlert === 'function') managerAlert('payment_pending', '💳 Manual payment pending\n৳' + Math.round(amount) + ' · ' + mm.name + ' · TrxID: ' + txid + '\nCustomer: ' + (sess.name || sess.email || ''), 'paypend:' + inv);
      return sendJson(res, 200, { ok: true, invoice_id: inv });
    }

    if (req.method === 'GET' && pathname === '/api/payments/mine') {
      const sess = readUserSession(req);
      if (!sess) return sendJson(res, 401, { error: 'লগইন করুন' });
      const mine = payments.filter(function (p) { return p.sub === sess.sub; }).slice().sort(function (a, b) { return b.date - a.date; }).map(publicPayment);
      return sendJson(res, 200, { payments: mine });
    }

    if (req.method === 'POST' && pathname === '/api/order') {
      const sess = readUserSession(req);
      if (!sess) return sendJson(res, 401, { error: 'অর্ডার করতে আগে লগইন করুন' });
      const body = await readJson(req, 32 * 1024);
      if (FFT_PRODUCTS[String(body.product_key || '')]) await fftEnsureSync();
      const eff = effectiveProduct(String(body.product_key || ''));
      if (!eff) return sendJson(res, 400, { error: 'প্রোডাক্ট পাওয়া যায়নি' });
      if (eff.enabled === false) return sendJson(res, 400, { error: 'এই প্রোডাক্টটি এখন বন্ধ আছে' });
      const pkgName = String(body.package || '').trim();
      const pkg = eff.packages.filter(function (x) { return x.name === pkgName; })[0];
      if (!pkg) return sendJson(res, 400, { error: 'প্যাকেজ পাওয়া যায়নি, পেজ রিফ্রেশ করে আবার চেষ্টা করুন' });
      const price = Math.round((Number(pkg.price) || 0) * 100) / 100;
      if (body.price != null && Math.abs(Number(body.price) - price) > 0.01) {
        return sendJson(res, 400, { error: 'দাম মিলছে না, পেজ রিফ্রেশ করে আবার চেষ্টা করুন' });
      }
      const payMethod = body.pay_method === 'Instant Pay' ? 'Instant Pay' : body.pay_method === 'Wallet Pay' ? 'Wallet Pay' : null;
      if (!payMethod) return sendJson(res, 400, { error: 'পেমেন্টের মাধ্যম সিলেক্ট করুন' });
      const fields = sanitizeOrderFields(body.fields);
      const u = findUserBySub(sess.sub) || findUserByEmail(sess.email);
      if (!u) return sendJson(res, 400, { error: 'ইউজার পাওয়া যায়নি, আবার লগইন করুন' });
      const now = Date.now();
      const order = {
        id: newOrderId(),
        sub: sess.sub, name: sess.name || u.name || '', email: sess.email || u.email || '',
        username: u.username || '',
        product_key: eff.key, product: eff.title, package: pkg.name, price: price,
        pay_method: payMethod, fields: fields,
        status: 'PROCESSING', invoice_id: '', transaction_id: '', refunded: false,
        history: [{ status: 'placed', at: now }],
        created_at: now, updated_at: now, paid_at: 0, completed_at: 0
      };
      if (payMethod === 'Wallet Pay') {
        const bal = userBalance(u);
        if (bal < price) return sendJson(res, 400, { error: 'ওয়ালেটে যথেষ্ট টাকা নেই। আপনার ব্যালেন্স ৳' + bal + ', দরকার ৳' + price + '। আগে Add Money করুন।' });
        u.balance = Math.round((bal - price) * 100) / 100;
        saveUsersLocal();
        saveUsersRemote();
        order.paid_at = now;
        orders.unshift(order);
        if (orders.length > 1000) orders.length = 1000;
        saveOrders();
        if (typeof managerAlert === 'function') managerAlert('new_order', '🛒 নতুন paid order (Wallet Pay)\n' + order.id + ' · ' + order.product + ' — ' + order.package + ' · ৳' + order.price + '\nCustomer: ' + (order.name || order.username || ''), 'paid:' + order.id);
        autoDeliver(order);
        return sendJson(res, 200, { ok: true, order: publicOrder(order, false), balance: u.balance });
      }
      // Instant Pay: আগে checkout তৈরি, সফল হলেই অর্ডার সেভ (ব্যর্থ হলে অর্ডার থাকবে না)
      if (!UDDOKTAPAY_API_KEY) return sendJson(res, 503, { error: 'পেমেন্ট সিস্টেম এখনও যুক্ত করা হয়নি' });
      let ch;
      try {
        ch = await uddoktaCheckout({
          full_name: sess.name || 'User',
          email: sess.email || '',
          amount: String(Math.round(price)),
          metadata: { email: sess.email || '', username: sess.name || '', purpose: 'order', order_id: order.id, sub: sess.sub },
          redirect_url: SITE_URL + '/order/success',
          cancel_url: SITE_URL + '/order/cancel',
          webhook_url: SITE_URL + '/api/webhook/uddoktapay',
          return_type: 'GET'
        });
      } catch (e) {
        return sendJson(res, 502, { error: 'পেমেন্ট শুরু করা যায়নি, একটু পরে আবার চেষ্টা করুন' });
      }
      if (!ch || ch.status !== true || typeof ch.payment_url !== 'string' || !ch.payment_url) {
        logUddoktaError('order-checkout', 'bad-shape', (ch && (ch.message || ch.status)) || 'no payment_url');
        return sendJson(res, 502, { error: 'পেমেন্ট শুরু করা যায়নি, একটু পরে আবার চেষ্টা করুন' });
      }
      order.status = 'AWAITING_PAYMENT';
      orders.unshift(order);
      if (orders.length > 1000) orders.length = 1000;
      saveOrders();
      return sendJson(res, 200, { ok: true, order: publicOrder(order, false), payment_url: ch.payment_url });
    }

    if (req.method === 'GET' && pathname === '/api/my-orders') {
      const sess = readUserSession(req);
      if (!sess) return sendJson(res, 401, { error: 'লগইন করুন' });
      const mine = orders.filter(function (o) { return o.sub === sess.sub; })
        .slice().sort(function (a, b) { return b.created_at - a.created_at; })
        .map(function (o) { return publicOrder(o, false); });
      return sendJson(res, 200, { orders: mine });
    }

    if (req.method === 'GET' && pathname === '/api/latest-orders') {
      const done = orders.filter(function (o) { return o.status === 'COMPLETED'; })
        .slice().sort(function (a, b) { return (b.completed_at || b.updated_at || 0) - (a.completed_at || a.updated_at || 0); })
        .slice(0, 10)
        .map(function (o) {
          return { name: maskName(o.name || o.username), product: o.product || '', package: o.package || '', price: o.price || 0, thumb: orderThumb(o), date: o.completed_at || o.updated_at || o.created_at || 0 };
        });
      return sendJson(res, 200, { orders: done });
    }

    if (req.method === 'POST' && pathname === '/api/webhook/uddoktapay') {
      const key = String(req.headers['rt-uddoktapay-api-key'] || '');
      if (!UDDOKTAPAY_API_KEY || !safeEq(key, UDDOKTAPAY_API_KEY)) return sendJson(res, 401, { error: 'unauthorized' });
      let body;
      try { body = await readJson(req, 64 * 1024); } catch (e) { return sendJson(res, 200, { ok: true }); }
      const inv = String((body && body.invoice_id) || '');
      if (!inv) return sendJson(res, 200, { ok: true });
      const p = payments.filter(function (x) { return x.invoice_id === inv; })[0];
      const ordPaid = orders.filter(function (x) { return x.invoice_id === inv && (x.status === 'PROCESSING' || x.status === 'COMPLETED'); })[0];
      if (ordPaid) return sendJson(res, 200, { ok: true });
      // invoice_id শুধু পেমেন্টের পর জানা যায়, তাই create-র সময় কোনো PENDING রেকর্ড থাকে না।
      // মিলে যাওয়া রেকর্ড না থাকলেও verify করে ক্রেডিট করতে হবে (creditPayment রেকর্ড বানিয়ে নেয়);
      // শুধু আগেই COMPLETED হয়ে থাকলে আর কিছু করার নেই।
      if (p && p.status === 'COMPLETED') return sendJson(res, 200, { ok: true });
      try {
        const v = await uddoktaVerify(inv);
        if (v && v.status === 'COMPLETED') creditPayment(v, null);
      } catch (e) {
        logUddoktaError('webhook-verify', 'error', (e && e.message) || e);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/auth/signup') {
      const body = await readJson(req, 4096);
      const username = String(body.username || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!/^[a-zA-Z0-9_.\-]{3,20}$/.test(username)) return sendJson(res, 400, { error: 'ইউজারনেম ৩-২০ অক্ষরের হতে হবে (অক্ষর, সংখ্যা, _ . -)' });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(res, 400, { error: 'সঠিক ইমেইল দিন' });
      if (password.length < 6) return sendJson(res, 400, { error: 'পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের হতে হবে' });
      if (users.some(function (x) { return (x.email || '').toLowerCase() === email; })) return sendJson(res, 400, { error: 'এই ইমেইল দিয়ে অ্যাকাউন্ট already আছে। লগইন করুন।' });
      if (users.some(function (x) { return (x.username || '').toLowerCase() === username.toLowerCase(); })) return sendJson(res, 400, { error: 'এই ইউজারনেমটি নেওয়া হয়ে গেছে। অন্য একটা দিন।' });
      const salt = newSalt();
      const u = { sub: 'pw:' + username.toLowerCase(), username: username, email: email, name: username, picture: '', passHash: hashPassword(password, salt), salt: salt, method: 'password', firstSeen: Date.now(), lastSeen: Date.now(), logins: 1, balance: 0 };
      users.unshift(u);
      if (users.length > 500) users.length = 500;
      saveUsersLocal();
      saveUsersRemote();
      const s = makeUserSession({ sub: u.sub, name: u.name, email: u.email, picture: '' }, body.remember ? 7 * 24 * 60 * 60 * 1000 : SESSION_MS);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': userCookie(req, s.sess, s.maxAge) });
      return res.end(JSON.stringify({ ok: true, user: { name: u.name, email: u.email, picture: '' } }));
    }

    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJson(req, 4096);
      const login = String(body.login || '').trim().toLowerCase();
      const password = String(body.password || '');
      const u = users.filter(function (x) { return (x.email || '').toLowerCase() === login || (x.username || '').toLowerCase() === login; })[0];
      let ok = false;
      if (u && u.passHash && u.salt) {
        try { ok = safeEq(hashPassword(password, u.salt), u.passHash); } catch (e) { ok = false; }
      }
      if (!u || !ok) return sendJson(res, 401, { error: 'ইউজারনেম/ইমেইল বা পাসওয়ার্ড ঠিক নেই' });
      u.lastSeen = Date.now();
      u.logins = (u.logins || 0) + 1;
      saveUsersLocal();
      saveUsersRemote();
      const s = makeUserSession({ sub: u.sub, name: u.name, email: u.email, picture: u.picture || '' }, body.remember ? 7 * 24 * 60 * 60 * 1000 : SESSION_MS);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': userCookie(req, s.sess, s.maxAge) });
      return res.end(JSON.stringify({ ok: true, user: { name: u.name, email: u.email, picture: u.picture || '' } }));
    }

    if (pathname === '/api/manager/telegram' && req.method === 'POST') {
      return await handleManagerTelegram(req, res);
    }
    if (pathname === '/api/manager/whatsapp' && (req.method === 'GET' || req.method === 'POST')) {
      const q = new URL(req.url, 'http://x').searchParams;
      return await handleManagerWhatsApp(req, res, q);
    }

    if (!pathname.startsWith('/api/admin/')) return sendJson(res, 404, { error: 'Not found' });
    if (!isAuthed(req)) return sendJson(res, 401, { error: 'লগইন করুন' });

    if (req.method === 'GET' && pathname === '/api/admin/config') {
      return sendJson(res, 200, currentView());
    }

    if (req.method === 'GET' && pathname === '/api/admin/manager') {
      return sendJson(res, 200, { manager: mgrStatus() });
    }

    if (req.method === 'POST' && pathname === '/api/admin/manager') {
      const body = await readJson(req, 16 * 1024);
      if (!manager) loadManager();
      if (body.action === 'pair_code') {
        const code = crypto.randomBytes(4).toString('hex').toUpperCase();
        manager.pairHash = crypto.createHash('sha256').update(code).digest('hex');
        manager.pairAttempts = 0;
        manager.pairExpires = Date.now() + 15 * 60 * 1000;
        saveManager();
        return sendJson(res, 200, { ok: true, code: code, expires: manager.pairExpires, manager: mgrStatus() });
      }
      if (body.action === 'unpair') {
        if (body.channel === 'telegram') { manager.telegramUserId = ''; manager.telegramChatId = ''; }
        else if (body.channel === 'whatsapp') manager.whatsappNumber = '';
        saveManager();
        return sendJson(res, 200, { ok: true, manager: mgrStatus() });
      }
      if (body.action === 'set_alerts') {
        MANAGER_ALERT_TYPES.forEach(function (t) {
          if (body.alerts && typeof body.alerts[t] === 'boolean') manager.alerts[t] = body.alerts[t];
        });
        saveManager();
        return sendJson(res, 200, { ok: true, manager: mgrStatus() });
      }
      if (body.action === 'set_daily') {
        const hm = String(body.dailyTime || '');
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(hm)) return sendJson(res, 400, { error: 'সময় HH:MM format-এ দিন, যেমন 21:00' });
        manager.dailyTime = hm;
        saveManager();
        return sendJson(res, 200, { ok: true, manager: mgrStatus() });
      }
      if (body.action === 'test_alert') {
        const text = '🔔 Manager Bot test alert\nFriend Top-Up site থেকে test পাঠানো হলো।';
        const results = {};
        const jobs = [
          ['telegram', manager.telegramChatId ? tgSend(manager.telegramChatId, text) : Promise.resolve(false)],
          ['whatsappCloud', manager.whatsappNumber ? waSend(manager.whatsappNumber, text) : Promise.resolve(false)],
          ['callMeBot', callMeBotSend(text)]
        ];
        for (const [name, job] of jobs) {
          try { results[name] = !!(await job); } catch (e) { results[name] = false; }
        }
        mgrAudit({ channel: 'admin', userId: 'admin' }, 'test_alert', JSON.stringify(results));
        return sendJson(res, 200, { ok: true, results: results, manager: mgrStatus() });
      }
      if (body.action === 'set_webhook') {
        if (!TELEGRAM_BOT_TOKEN) return sendJson(res, 400, { error: 'Render Environment-এ TELEGRAM_BOT_TOKEN বসানো নেই' });
        const payload = { url: SITE_URL + '/api/manager/telegram', allowed_updates: ['message', 'callback_query'] };
        if (TELEGRAM_WEBHOOK_SECRET) payload.secret_token = TELEGRAM_WEBHOOK_SECRET;
        try {
          const r = await mgrFetchJson(TELEGRAM_API_BASE + '/bot' + TELEGRAM_BOT_TOKEN + '/setWebhook', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
          });
          mgrAudit({ channel: 'admin', userId: 'admin' }, 'set_webhook', 'telegram');
          return sendJson(res, 200, { ok: true, telegram: r, manager: mgrStatus() });
        } catch (e) {
          return sendJson(res, 502, { error: 'Telegram webhook সেট হয়নি — token ঠিক আছে কিনা দেখুন' });
        }
      }
      return sendJson(res, 400, { error: 'ভুল কাজ' });
    }

    if (req.method === 'GET' && pathname === '/api/admin/users') {
      return sendJson(res, 200, { users: users.map(function (u) { return { name: u.name, email: u.email, picture: u.picture, firstSeen: u.firstSeen, lastSeen: u.lastSeen, logins: u.logins }; }) });
    }

    if (req.method === 'GET' && pathname === '/api/admin/payments') {
      const all = payments.slice().sort(function (a, b) { return b.date - a.date; }).map(publicPayment);
      return sendJson(res, 200, { payments: all });
    }

    if (req.method === 'GET' && pathname === '/api/admin/fft-sync-status') {
      await fftEnsureSync();
      return sendJson(res, 200, { sync: fftSyncStatusView() });
    }

    if (req.method === 'GET' && pathname === '/api/admin/orders') {
      const all = orders.slice().sort(function (a, b) { return b.created_at - a.created_at; })
        .map(function (o) { return publicOrder(o, true); });
      return sendJson(res, 200, { orders: all });
    }

    if (req.method === 'POST' && pathname === '/api/admin/orders/status') {
      const body = await readJson(req, 4096);
      const o = orders.filter(function (x) { return x.id === String(body.id || ''); })[0];
      if (!o) return sendJson(res, 404, { error: 'অর্ডার পাওয়া যায়নি' });
      const want = String(body.status || '').toUpperCase();
      const target = want === 'COMPLETED' || want === 'COMPLETE' ? 'COMPLETED'
        : want === 'REJECTED' || want === 'REJECT' || want === 'CANCELLED' ? 'REJECTED' : null;
      if (!target) return sendJson(res, 400, { error: 'স্ট্যাটাস ঠিক নেই' });
      const r = setOrderStatusCore(o, target);
      return sendJson(res, 200, { ok: true, already: !!r.already, order: publicOrder(o, true), note: r.note || '' });
    }

    if (req.method === 'GET' && pathname === '/api/admin/payment-methods') {
      return sendJson(res, 200, { methods: getPaymentMethods().map(withMethodDisplay) });
    }

    if (req.method === 'POST' && pathname === '/api/admin/payment-methods') {
      const body = await readJson(req, 64 * 1024);
      const action = body.action;
      let list = getPaymentMethods().map(function (m) { return Object.assign({}, m); });
      if (action === 'add') {
        if (list.length >= MAX_PAYMENT_METHODS) return sendJson(res, 400, { error: 'সর্বোচ্চ ' + MAX_PAYMENT_METHODS + 'টি মাধ্যম রাখা যাবে' });
        const c = cleanPaymentMethod(body.method || {});
        c.id = slugMethodId(c.name, list.map(function (x) { return x.id; }));
        list.push(c);
      } else if (action === 'update') {
        const id = String(body.id || '');
        const cur = list.filter(function (x) { return x.id === id; })[0];
        if (!cur) return sendJson(res, 400, { error: 'মাধ্যম পাওয়া যায়নি' });
        const patch = (body.patch && typeof body.patch === 'object') ? body.patch : {};
        list[list.indexOf(cur)] = cleanPaymentMethod(Object.assign({}, cur, patch, { id: cur.id }));
      } else if (action === 'delete') {
        const id = String(body.id || '');
        if (!list.some(function (x) { return x.id === id; })) return sendJson(res, 400, { error: 'মাধ্যম পাওয়া যায়নি' });
        list = list.filter(function (x) { return x.id !== id; });
      } else {
        return sendJson(res, 400, { error: 'ভুল কাজ' });
      }
      await commit(Object.assign({}, config, { paymentMethods: list }), 'Update payment methods', [], []);
      return sendJson(res, 200, { methods: list.map(withMethodDisplay) });
    }

    if (req.method === 'POST' && pathname === '/api/admin/payments/approve') {
      const body = await readJson(req, 4096);
      const p = payments.filter(function (x) { return x.invoice_id === String(body.invoice_id || ''); })[0];
      if (!p) return sendJson(res, 404, { error: 'পেমেন্ট পাওয়া যায়নি' });
      approveManualPaymentCore(p);
      return sendJson(res, 200, { ok: true, payment: publicPayment(p) });
    }

    if (req.method === 'POST' && pathname === '/api/admin/payments/reject') {
      const body = await readJson(req, 4096);
      const p = payments.filter(function (x) { return x.invoice_id === String(body.invoice_id || ''); })[0];
      if (!p) return sendJson(res, 404, { error: 'পেমেন্ট পাওয়া যায়নি' });
      rejectManualPaymentCore(p);
      return sendJson(res, 200, { ok: true, payment: publicPayment(p) });
    }

    if (req.method === 'POST' && pathname === '/api/admin/packages') {
      const body = await readJson(req, 128 * 1024);
      const cur = Object.assign({}, (config.prod || {}).ff, { packages: body.packages });
      const prod = Object.assign({}, config.prod, { ff: sanitizeProd(cur) });
      await commit(Object.assign({}, config, { prod: prod }), 'Update FF Like packages', [], []);
      return sendJson(res, 200, currentView());
    }

    if (req.method === 'POST' && pathname === '/api/admin/product') {
      const body = await readJson(req, 128 * 1024);
      const patch = (body.patch && typeof body.patch === 'object') ? body.patch : {};
      const dyn = findDynamic(String(body.key || ''));
      if (dyn) {
        let list = dynamicProducts().map(function (d) { return Object.assign({}, d); });
        const del = [];
        if (patch.delete === true) {
          if (dyn.image) del.push(dyn.image);
          list = list.filter(function (d) { return d.key !== dyn.key; });
        } else {
          const cur = Object.assign({}, dyn);
          ['name', 'title', 'category', 'fieldLabel', 'packages', 'rules', 'enabled'].forEach(function (f) {
            if (f in patch && patch[f] !== null && patch[f] !== '') cur[f] = patch[f];
          });
          list[list.findIndex(function (d) { return d.key === dyn.key; })] = sanitizeDynamicProduct(cur);
        }
        await commit(Object.assign({}, config, { dynamicProducts: list.length ? list : null }), 'Update dynamic product ' + dyn.key, [], del);
        return sendJson(res, 200, currentView());
      }
      const p = PRODUCTS.filter(function (x) { return x.key === body.key; })[0];
      if (!p) return sendJson(res, 400, { error: 'প্রোডাক্ট পাওয়া যায়নি' });
      const cur = Object.assign({}, (config.prod || {})[p.key]);
      ['name', 'title', 'pill', 'packages', 'rules', 'enabled'].forEach(function (f) {
        if (!(f in patch)) return;
        if (patch[f] === null || patch[f] === '') delete cur[f]; else cur[f] = patch[f];
      });
      const clean = sanitizeProd(cur);
      const prod = Object.assign({}, config.prod);
      if (Object.keys(clean).length) prod[p.key] = clean; else delete prod[p.key];
      await commit(Object.assign({}, config, { prod: Object.keys(prod).length ? prod : null }), 'Update product ' + p.key, [], []);
      return sendJson(res, 200, currentView());
    }

    if (req.method === 'POST' && pathname === '/api/admin/texts') {
      const body = await readJson(req, 32 * 1024);
      const T = Object.assign({}, config.texts);
      Object.keys(body.texts || {}).forEach(function (id) {
        const t = TEXTS.filter(function (x) { return x.id === id; })[0];
        if (!t) throw new Error('ভুল ফিল্ড');
        let v = String(body.texts[id] == null ? '' : body.texts[id]).trim().slice(0, t.max);
        if (t.url) v = cleanUrl(v);
        if (v) T[id] = v; else delete T[id];
      });
      await commit(Object.assign({}, config, { texts: Object.keys(T).length ? T : null }), 'Update texts', [], []);
      return sendJson(res, 200, currentView());
    }

    if (req.method === 'POST' && pathname === '/api/admin/upload') {
      const body = await readJson(req, Math.ceil(MAX_UPLOAD_BYTES * 1.4) + 1024);
      const dynKind = typeof body.kind === 'string' && body.kind.indexOf('dyn:') === 0 ? findDynamic(body.kind.slice(4)) : null;
      if (!dynKind && IMG_KEYS.indexOf(body.kind) === -1) return sendJson(res, 400, { error: 'ভুল ধরন' });
      const kind = dynKind ? { prefix: 'img-' + dynKind.key } : IMAGES[body.kind];
      const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(body.dataUrl || ''));
      if (!m) return sendJson(res, 400, { error: 'শুধু PNG, JPG বা WEBP ছবি দিন' });
      const buf = Buffer.from(m[2], 'base64');
      if (buf.length > MAX_UPLOAD_BYTES) return sendJson(res, 413, { error: 'ছবি ৩MB এর বেশি বড়' });
      const ext = detectImage(buf);
      if (!ext) return sendJson(res, 400, { error: 'ছবিটা ঠিক নেই' });
      const fname = kind.prefix + '-' + Date.now() + '.' + ext;
      if (dynKind) {
        const list = dynamicProducts().map(function (d) { return d.key === dynKind.key ? Object.assign({}, d, { image: fname }) : d; });
        await commit(Object.assign({}, config, { dynamicProducts: list }), 'Update ' + kind.prefix, [{ name: fname, buf: buf }], dynKind.image ? [dynKind.image] : []);
        return sendJson(res, 200, currentView());
      }
      const old = imgGet(config, body.kind);
      const next = Object.assign({}, config);
      imgSet(next, body.kind, fname);
      await commit(next, 'Update ' + kind.prefix, [{ name: fname, buf: buf }], old ? [old] : []);
      return sendJson(res, 200, currentView());
    }

    if (req.method === 'POST' && pathname === '/api/admin/quick') {
      const body = await readJson(req, 8 * 1024);
      const next = Object.assign({}, config, { quick: sanitizeQuick(body.items) });
      await commit(next, 'Update quick buttons', [], []);
      return sendJson(res, 200, currentView());
    }

    if (req.method === 'POST' && pathname === '/api/admin/banner') {
      const body = await readJson(req, Math.ceil(MAX_UPLOAD_BYTES * 1.4) + 1024);
      const act = body.action;
      const list = bannerList().slice();
      const add = [], del = [];
      const idx = Number(body.index);
      const readImg = function () {
        const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(body.dataUrl || ''));
        if (!m) throw new Error('শুধু PNG, JPG বা WEBP ছবি দিন');
        const buf = Buffer.from(m[2], 'base64');
        if (buf.length > MAX_UPLOAD_BYTES) throw new Error('ছবি ৩MB এর বেশি বড়');
        const ext = detectImage(buf);
        if (!ext) throw new Error('ছবিটা ঠিক নেই');
        return { name: 'banner-' + Date.now() + '-' + Math.floor(Math.random() * 10000) + '.' + ext, buf: buf };
      };
      const okIdx = function (i) { return Number.isInteger(i) && i >= 0 && i < list.length; };
      if (act === 'add') {
        if (list.length >= MAX_BANNERS) throw new Error('সর্বোচ্চ ' + MAX_BANNERS + 'টি ব্যানার রাখা যাবে');
        const f = readImg(); add.push(f); list.push(f.name);
      } else if (act === 'replace') {
        if (!okIdx(idx)) throw new Error('ব্যানার পাওয়া যায়নি');
        const f = readImg(); add.push(f);
        const old = list[idx]; list[idx] = f.name;
        if (isUploaded(old)) del.push(old);
      } else if (act === 'delete') {
        if (list.length <= 1) throw new Error('কমপক্ষে ১টি ব্যানার রাখতে হবে');
        if (!okIdx(idx)) throw new Error('ব্যানার পাওয়া যায়নি');
        const old = list.splice(idx, 1)[0];
        if (isUploaded(old)) del.push(old);
      } else if (act === 'move') {
        const to = idx + (body.dir === 'up' ? -1 : 1);
        if (!okIdx(idx) || to < 0 || to >= list.length) throw new Error('সরানো যাচ্ছে না');
        const t = list[idx]; list[idx] = list[to]; list[to] = t;
      } else {
        throw new Error('ভুল কাজ');
      }
      const next = Object.assign({}, config, { banners: list });
      await commit(next, 'Update banners', add, del);
      return sendJson(res, 200, currentView());
    }

    if (req.method === 'POST' && pathname === '/api/admin/reset') {
      const body = await readJson(req, 4096);
      const next = Object.assign({}, config);
      let del = [];
      if (body.kind === 'packages' || body.kind === 'product') {
        const key = body.kind === 'packages' ? 'ff' : body.key;
        const prod = Object.assign({}, config.prod);
        if (body.kind === 'packages') { const c = Object.assign({}, prod.ff); delete c.packages; if (Object.keys(c).length) prod.ff = c; else delete prod.ff; }
        else delete prod[key];
        next.prod = Object.keys(prod).length ? prod : null;
      } else if (body.kind === 'text') {
        const T = Object.assign({}, config.texts); delete T[body.id];
        next.texts = Object.keys(T).length ? T : null;
      } else if (body.kind === 'quick') {
        next.quick = null;
      } else if (body.kind === 'banners') {
        del = (config.banners || []).filter(isUploaded);
        next.banners = null;
      } else if (typeof body.kind === 'string' && body.kind.indexOf('dyn:') === 0) {
        const dyn = findDynamic(body.kind.slice(4));
        if (!dyn) return sendJson(res, 400, { error: 'প্রোডাক্ট পাওয়া যায়নি' });
        if (dyn.image) del = [dyn.image];
        next.dynamicProducts = dynamicProducts().map(function (d) { return d.key === dyn.key ? Object.assign({}, d, { image: '' }) : d; });
      } else {
        if (IMG_KEYS.indexOf(body.kind) === -1) return sendJson(res, 400, { error: 'ভুল ধরন' });
        const old = imgGet(config, body.kind);
        if (old) del = [old];
        imgSet(next, body.kind, null);
      }
      await commit(next, 'Reset ' + String(body.kind), [], del);
      return sendJson(res, 200, currentView());
    }

    if (req.method === 'POST' && pathname === '/api/admin/resync') {
      ready = initStorage();
      await ready;
      return sendJson(res, 200, currentView());
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    if (e && e.message === 'too_large') return sendJson(res, 413, { error: 'ডাটা অনেক বড়' });
    if (e && e.message === 'bad_json') return sendJson(res, 400, { error: 'ভুল ডাটা' });
    return sendJson(res, 400, { error: (e && e.message) || 'কিছু একটা সমস্যা হয়েছে' });
  }
}

const server = http.createServer((req, res) => {
  ready.then(function () { handle(req, res); }).catch(function () {
    try { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('500 Internal Server Error'); } catch (e) {}
  });
});

async function handleGoogleCallback(req, res) {
  try {
    const u = new URL(req.url, 'http://x');
    const code = u.searchParams.get('code');
    if (u.searchParams.get('error') || !code) { res.writeHead(302, { Location: '/#login' }); return res.end(); }
    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) { res.writeHead(302, { Location: '/#login' }); return res.end(); }
    const tok = await httpsPostForm('https://oauth2.googleapis.com/token', { code: code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, redirect_uri: googleRedirectUri(req), grant_type: 'authorization_code' });
    if (!tok || !tok.id_token) { res.writeHead(302, { Location: '/#login' }); return res.end(); }
    const info = await httpsGetJson('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(tok.id_token));
    if (!info || info.aud !== GOOGLE_CLIENT_ID || !info.sub || (info.exp && Number(info.exp) * 1000 < Date.now())) { res.writeHead(302, { Location: '/#login' }); return res.end(); }
    recordUser(info);
    const s = makeUserSession({ sub: info.sub, name: info.name, email: info.email, picture: info.picture }, GOOGLE_SESSION_MS);
    res.writeHead(302, { Location: '/#account', 'Set-Cookie': userCookie(req, s.sess, s.maxAge) });
    return res.end();
  } catch (e) {
    res.writeHead(302, { Location: '/#login' });
    return res.end();
  }
}

async function handleAddMoneyReturn(req, res, isSuccess) {
  function go(q) {
    res.writeHead(302, { Location: '/?' + q + '#add-money' });
    res.end();
  }
  if (!isSuccess) return go('cancelled=1');
  let inv = '';
  try { inv = new URL(req.url, 'http://x').searchParams.get('invoice_id') || ''; } catch (e) {}
  if (!inv || !UDDOKTAPAY_API_KEY) return go('error=1');
  try {
    const v = await uddoktaVerify(inv);
    if (v && v.status === 'COMPLETED') { creditPayment(v, readUserSession(req)); return go('paid=1'); }
    if (v && v.status === 'PENDING') return go('pending=1');
    return go('error=1');
  } catch (e) {
    return go('error=1');
  }
}

async function handleOrderReturn(req, res, isSuccess) {
  function go(q) {
    res.writeHead(302, { Location: '/?' + q + '#my-orders' });
    res.end();
  }
  if (!isSuccess) return go('order_cancelled=1');
  let inv = '';
  try { inv = new URL(req.url, 'http://x').searchParams.get('invoice_id') || ''; } catch (e) {}
  if (!inv || !UDDOKTAPAY_API_KEY) return go('order_error=1');
  try {
    const v = await uddoktaVerify(inv);
    if (v && v.status === 'COMPLETED') {
      const o = markOrderPaid(v, readUserSession(req), true);
      return go(o ? 'order_paid=1' : 'order_error=1');
    }
    if (v && v.status === 'PENDING') return go('order_pending=1');
    return go('order_error=1');
  } catch (e) {
    return go('order_error=1');
  }
}

function handle(req, res) {
  let pathname;
  try {
    pathname = decodeURI(req.url.split('?')[0]);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('400 Bad Request');
  }

  if (pathname.startsWith('/api/')) {
    return handleApi(req, res, pathname);
  }


  if (pathname === '/manifest.webmanifest') {
    res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
    return res.end(JSON.stringify({
      name: 'Friend Top-Up',
      short_name: 'Friend Top-Up',
      description: 'Free Fire diamond top up Bangladesh - friendtopup.cv',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      orientation: 'portrait',
      background_color: '#f5f8ff',
      theme_color: '#1d4ed8',
      icons: [
        { src: '/icon-512.jpg', sizes: '512x512', type: 'image/jpeg', purpose: 'any' },
        { src: '/icon-512.jpg', sizes: '512x512', type: 'image/jpeg', purpose: 'maskable' }
      ]
    }));
  }

  if (pathname === '/sw.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end([
      "const C='ftu-v1';",
      "self.addEventListener('install',e=>{self.skipWaiting()});",
      "self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});",
      "self.addEventListener('fetch',e=>{",
      "  const u=new URL(e.request.url);",
      "  if(e.request.method!=='GET'||u.origin!==location.origin||u.pathname.startsWith('/api/')||u.pathname.startsWith('/auth/')||u.pathname.startsWith('/admin'))return;",
      "  if(/\\.(jpg|jpeg|png|webp|svg)$/i.test(u.pathname)){e.respondWith(caches.open(C).then(c=>c.match(e.request).then(hit=>hit||fetch(e.request).then(r=>{if(r.ok)c.put(e.request,r.clone());return r})))));return;}",
      "  e.respondWith(fetch(e.request).catch(()=>caches.match(e.request)));",
      "});"
    ].join('\n'));
  }

  if (pathname === '/robots.txt') {
    return sendRobots(req, res);
  }

  if (pathname === '/sitemap.xml') {
    return sendSitemap(req, res);
  }

  if (pathname === '/auth/google') {
    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!DOCTYPE html><html><head><meta charset="utf-8"><title>Google লগইন</title></head><body style="font-family:sans-serif;text-align:center;padding:40px"><h2>Google লগইন এখনও সেট করা হয়নি</h2><p>Render Environment এ GOOGLE_CLIENT_ID ও GOOGLE_CLIENT_SECRET যোগ করে আবার Deploy করুন।</p><p><a href="/#login">← ফিরে যান</a></p></body></html>');
    }
    const q = new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, redirect_uri: googleRedirectUri(req), response_type: 'code', scope: 'openid email profile', access_type: 'online', prompt: 'select_account' });
    res.writeHead(302, { Location: 'https://accounts.google.com/o/oauth2/v2/auth?' + q.toString() });
    return res.end();
  }

  if (pathname === '/auth/google/callback') {
    return handleGoogleCallback(req, res);
  }

  if (pathname === '/auth/logout') {
    const secure = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? '; Secure' : '';
    res.writeHead(302, { Location: '/#login', 'Set-Cookie': 'ffx_user=; HttpOnly; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax' + secure });
    return res.end();
  }

  // UddoktaPay থেকে ফেরার রাস্তা (Add Money)
  if (pathname === '/addmoney/success' || pathname === '/addmoney/cancel') {
    handleAddMoneyReturn(req, res, pathname === '/addmoney/success');
    return;
  }

  // UddoktaPay থেকে ফেরার রাস্তা (Instant Pay অর্ডার)
  if (pathname === '/order/success' || pathname === '/order/cancel') {
    handleOrderReturn(req, res, pathname === '/order/success');
    return;
  }

  if (pathname === '/admin' || pathname === '/admin/') {
    const f = path.join(ROOT_DIR, 'admin.html');
    return fs.readFile(f, function (err, data) {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('admin.html পাওয়া যায়নি');
      }
      const aHeaders = {
        'Content-Type': MIME_TYPES['.html'],
        'Cache-Control': 'no-store',
        'Vary': 'Accept-Encoding',
        'X-Robots-Tag': 'noindex, nofollow',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer'
      };
      let aBody = data;
      const aEnc = pickEncoding(req);
      const aComp = aEnc && compressBuf(data, aEnc, 5);
      if (aComp && aComp.length < data.length) { aHeaders['Content-Encoding'] = aEnc; aBody = aComp; }
      aHeaders['Content-Length'] = aBody.length;
      res.writeHead(200, aHeaders);
      res.end(aBody);
    });
  }

  if (pathname.startsWith('/uploads/')) {
    const name = pathname.slice('/uploads/'.length);
    if (!SAFE_FILE.test(name)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    return serveFile(req, path.join(UPLOAD_DIR, name), res, 'public, max-age=31536000, immutable');
  }

  if (pathname === '/' || pathname === '' || pathname === '/index.html' || pathname === '/FFX.html') {
    return sendHome(req, res);
  }

  const filePath = path.normalize(path.join(ROOT_DIR, pathname));
  const rel = path.relative(ROOT_DIR, filePath);
  const base = path.basename(filePath).toLowerCase();
  const insideData = filePath === DATA_DIR || filePath.startsWith(DATA_DIR + path.sep);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('403 Forbidden');
  }
  if (insideData || BLOCKED_NAMES.has(base) || base.startsWith('.') || rel.split(path.sep).some(function (p) { return p === 'node_modules' || p.startsWith('.'); })) {
    return sendHome(req, res);
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {

      return sendHome(req, res);
    }
    serveFile(req, filePath, res, null);
  });
}

const staticCompCache = new Map();
function serveFile(req, filePath, res, cache) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  fs.stat(filePath, function (err, st) {
    if (err || !st.isFile()) {
      if (!res.headersSent) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404 Not Found'); }
      return;
    }
    const etag = 'W/"' + st.size + '-' + Math.floor(st.mtimeMs) + '"';
    const cacheControl = cache || (TEXT_EXTS.has(ext) ? 'public, max-age=3600' : 'public, max-age=604800');
    const headers = {
      'Content-Type': contentType,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': cacheControl,
      'ETag': etag,
      'Last-Modified': st.mtime.toUTCString(),
      'Vary': 'Accept-Encoding'
    };
    const inm = req && req.headers && req.headers['if-none-match'];
    const ims = req && req.headers && req.headers['if-modified-since'];
    if ((inm && inm.split(',').map(function (x) { return x.trim(); }).indexOf(etag) !== -1) ||
        (!inm && ims && Date.parse(ims) >= Math.floor(st.mtimeMs / 1000) * 1000)) {
      res.writeHead(304, headers);
      return res.end();
    }
    // Text files: compress (cached in memory per file version)
    if (TEXT_EXTS.has(ext) && st.size > 1024) {
      const enc = pickEncoding(req);
      if (enc) {
        const key = filePath + '|' + st.mtimeMs + '|' + enc;
        const hit = staticCompCache.get(key);
        if (hit) {
          headers['Content-Encoding'] = enc;
          headers['Content-Length'] = hit.length;
          res.writeHead(200, headers);
          return res.end(hit);
        }
        return fs.readFile(filePath, function (e2, data) {
          if (e2) { if (!res.headersSent) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404 Not Found'); } return; }
          const comp = compressBuf(data, enc, 6);
          if (comp && comp.length < data.length) {
            if (staticCompCache.size > 50) staticCompCache.clear();
            staticCompCache.set(key, comp);
            headers['Content-Encoding'] = enc;
            headers['Content-Length'] = comp.length;
            res.writeHead(200, headers);
            return res.end(comp);
          }
          headers['Content-Length'] = data.length;
          res.writeHead(200, headers);
          res.end(data);
        });
      }
    }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (req && req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(filePath);
    stream.on('error', function () { try { res.end(); } catch (e) {} });
    stream.pipe(res);
  });
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
  if (!ADMIN_PASSWORD) console.log('⚠️  FFX-PASS সেট করা নেই — /admin লগইন বন্ধ থাকবে');
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) console.log('⚠️  Google লগইন সেট করা নেই — GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET যোগ করুন');
  if (!UDDOKTAPAY_API_KEY) console.log('⚠️  UddoktaPay পেমেন্ট সেট করা নেই — UDDOKTAPAY_API_KEY যোগ করুন');
  console.log(USE_GH ? 'Storage: GitHub (' + (GH_REPO || '?') + ' @ ' + GH_BRANCH + ')' : 'Storage: লোকাল (FFX-G সেট করা নেই)');
});
