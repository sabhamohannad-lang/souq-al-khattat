// سوق الخطّاط — سيرفر البث المباشر
// بيشتغل على الكمبيوتر أو على الإنترنت (مثلاً Render) لحتى تتحكم بكل شي من الموبايل
//   node server.mjs @username
// متغيرات البيئة (للسيرفر على الإنترنت): TIKTOK_USERNAME, CONTROL_PIN, EULER_API_KEY, PORT

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------- الإعدادات ----------
let cfg = { tiktokUsername: '', port: 8080, eulerApiKey: '', controlPin: '', minCoins: 1, retrySeconds: 20 };
try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')) }; } catch { }
const env = process.env;
if (env.TIKTOK_USERNAME) cfg.tiktokUsername = env.TIKTOK_USERNAME;
if (env.EULER_API_KEY) cfg.eulerApiKey = env.EULER_API_KEY;
if (env.CONTROL_PIN) cfg.controlPin = env.CONTROL_PIN;
const argUser = process.argv.slice(2).find(a => !a.startsWith('--'));
if (argUser) cfg.tiktokUsername = argUser;
const cleanUser = u => String(u || '').trim().replace(/^@/, '').replace(/[^\w.]/g, '');
cfg.tiktokUsername = cleanUser(cfg.tiktokUsername);
const PORT = Number(env.PORT || cfg.port || 8080);
const ON_CLOUD = !!(env.RENDER || env.RAILWAY_ENVIRONMENT || env.KOYEB_APP_NAME || env.PORT);

// ---------- الحالة ----------
const settings = { music: .6, sfx: .8, speed: 1 };
const stats = { gifts: 0, viewers: 0, startedAt: Date.now() };
const recent = [];
function remember(line) { recent.unshift({ t: Date.now(), line }); if (recent.length > 25) recent.pop(); }

// ---------- SSE ----------
const clients = new Set();
function send(res, evt) { res.write(`data: ${JSON.stringify(evt)}\n\n`); }
function broadcast(evt) { for (const res of clients) send(res, evt); }
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 20000);

// ---------- بروكسي صور البروفايل ----------
const AVATAR_HOSTS = /(^|\.)(tiktokcdn(-us|-eu)?\.com|ibyteimg\.com|byteimg\.com|tiktokv\.com|muscdn\.com)$/i;
const avatarCache = new Map();
async function serveAvatar(u, res) {
  let url; try { url = new URL(u); } catch { res.writeHead(400); return res.end(); }
  if (url.protocol !== 'https:' || !AVATAR_HOSTS.test(url.hostname)) { res.writeHead(403); return res.end(); }
  const hit = avatarCache.get(u);
  if (hit) { res.writeHead(200, { 'Content-Type': hit.type, 'Cache-Control': 'max-age=3600' }); return res.end(hit.buf); }
  try {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 8000);
    const r = await fetch(url, { signal: ctl.signal }); clearTimeout(t);
    const type = r.headers.get('content-type') || 'image/jpeg';
    if (!r.ok || !type.startsWith('image/')) throw new Error('bad image');
    const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > 3_000_000) throw new Error('too big');
    avatarCache.set(u, { type, buf }); if (avatarCache.size > 300) avatarCache.delete(avatarCache.keys().next().value);
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'max-age=3600' }); res.end(buf);
  } catch { res.writeHead(502); res.end(); }
}

// ---------- توحيد البيانات (نسخة 1 و 2 من المكتبة) ----------
function pickAvatar(d) {
  const u = d.user || {};
  return d.profilePictureUrl || u.profilePictureUrl || u.profilePicture?.url?.[0] || u.profilePicture?.urls?.[0] ||
    u.profilePicture?.urlList?.[0] || u.avatarThumb?.urlList?.[0] || u.avatarThumb?.url?.[0] || '';
}
function userOf(d) {
  const u = d.user || d, avatar = pickAvatar(d);
  return {
    uid: String(u.userId || d.userId || u.uniqueId || d.uniqueId || Math.random()),
    uniqueId: u.uniqueId || d.uniqueId || '',
    name: u.nickname || d.nickname || u.uniqueId || d.uniqueId || 'ضيف',
    avatar: avatar ? `/avatar?u=${encodeURIComponent(avatar)}` : '',
  };
}

// ---------- الاتصال بتيك توك ----------
const live = { state: 'idle', username: '', roomId: '', error: '' };
let conn = null, session = 0, retryTimer = null, lib = null;
let giftSeq = 0;

async function loadLib() {
  if (lib) return lib;
  try { lib = await import('tiktok-live-connector'); } catch { return null; }
  return lib;
}
function disconnectLive(reason = 'idle') {
  session++; clearTimeout(retryTimer);
  try { conn?.removeAllListeners?.(); conn?.disconnect?.(); } catch { }
  conn = null; live.state = reason; live.roomId = '';
}
async function connectLive(username) {
  username = cleanUser(username);
  disconnectLive('idle');
  live.username = username; live.error = '';
  if (!username) { live.state = 'idle'; return; }
  const my = ++session;
  const L = await loadLib();
  if (!L) { live.state = 'error'; live.error = 'المكتبة مو منزّلة — شغّل npm install'; return; }
  const mod = (L.TikTokLiveConnection || L.WebcastPushConnection) ? L : (L.default || L);
  const Conn = mod.TikTokLiveConnection || mod.WebcastPushConnection;
  if (cfg.eulerApiKey && mod.SignConfig) mod.SignConfig.apiKey = cfg.eulerApiKey;
  const opts = { enableExtendedGiftInfo: true, processInitialData: false };
  if (cfg.eulerApiKey) opts.signApiKey = cfg.eulerApiKey;
  const c = new Conn(username, opts); conn = c;

  c.on('gift', d => {
    if (my !== session) return;
    const giftType = d.giftType ?? d.giftDetails?.giftType ?? d.gift?.gift_type;
    if (giftType === 1 && !d.repeatEnd) return;
    const count = Number(d.repeatCount || 1);
    const coins = Number(d.diamondCount ?? d.giftDetails?.diamondCount ?? d.extendedGiftInfo?.diamond_count ?? 1);
    if (coins * count < cfg.minCoins) return;
    const giftName = d.giftName || d.giftDetails?.giftName || d.extendedGiftInfo?.name || 'gift';
    const evt = { type: 'gift', id: ++giftSeq, ...userOf(d), count, coins, total: coins * count, giftName };
    stats.gifts++; remember(`🌹 ${evt.name} — ${giftName} ×${count}`); console.log(`🌹 ${evt.name} ${giftName} ×${count}`);
    broadcast(evt);
  });
  c.on('member', d => { if (my === session) broadcast({ type: 'member', ...userOf(d) }); });
  c.on('follow', d => { if (my !== session) return; const u = userOf(d); remember(`❤ ${u.name} عمل فولو`); broadcast({ type: 'follow', ...u }); });
  c.on('roomUser', d => { if (my === session) stats.viewers = Number(d.viewerCount ?? d.totalUser ?? stats.viewers) || stats.viewers; });
  c.on('streamEnd', () => { if (my !== session) return; live.state = 'offline'; remember('📴 البث خلص'); retry(); });
  c.on('disconnected', () => { if (my !== session || live.state !== 'connected') return; live.state = 'offline'; remember('🔌 انقطع الاتصال'); retry(); });
  c.on('error', e => { if (my === session) live.error = String(e?.message || e).slice(0, 200); });

  function retry() { clearTimeout(retryTimer); retryTimer = setTimeout(() => { if (my === session) attempt(); }, cfg.retrySeconds * 1000); }
  async function attempt() {
    if (my !== session) return;
    live.state = 'connecting';
    try {
      const st = await c.connect();
      if (my !== session) return;
      live.state = 'connected'; live.error = ''; live.roomId = String(st?.roomId ?? '');
      remember(`✅ متصل ببث @${username}`); console.log(`✅ متصل ببث @${username}`);
    } catch (e) {
      if (my !== session) return;
      live.state = 'offline'; live.error = String(e?.message || e).slice(0, 200);
      console.log(`⏳ @${username}: ${live.error} — بعيد بعد ${cfg.retrySeconds} ثانية`);
      retry();
    }
  }
  attempt();
}

// ---------- حماية لوحة التحكم ----------
function authed(req, url) {
  const pin = req.headers['x-pin'] || url.searchParams.get('pin') || '';
  if (cfg.controlPin) return String(pin) === String(cfg.controlPin);
  const ip = req.socket.remoteAddress || '';
  return !ON_CLOUD || /^(::1|127\.|::ffff:127\.)/.test(ip); // بدون رمز: بس من نفس الكمبيوتر
}
function readJson(req) {
  return new Promise(resolve => {
    let b = ''; req.on('data', c => { b += c; if (b.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
  });
}
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }
const clamp = (v, a, b, d) => { v = Number(v); return Number.isFinite(v) ? Math.max(a, Math.min(b, v)) : d; };
const cleanText = (s, n) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);

function fakeGift(name, coins = 1, count = 1) {
  const evt = { type: 'gift', id: ++giftSeq, uid: 't' + Date.now() + Math.random(), uniqueId: name, name, avatar: '', count, coins, total: count * coins, giftName: coins >= 100 ? 'Gold' : 'Rose' };
  remember(`🧪 تجربة: ${name} ×${count} (${coins})`); broadcast(evt);
}

// ---------- الملفات ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg' };
const PUBLIC_FILES = new Set(['index.html', 'control.html', 'manifest.webmanifest', 'control.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png', 'music.mp3']);
function serveFile(name, res) {
  const candidates = [path.join(__dirname, name), path.join(__dirname, 'public', name)];
  const tryNext = i => {
    if (i >= candidates.length) { res.writeHead(404); return res.end('not found'); }
    fs.readFile(candidates[i], (err, buf) => {
      if (err) return tryNext(i + 1);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(name)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
  };
  tryNext(0);
}

// ---------- السيرفر ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  if (p === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n'); send(res, { type: 'settings', ...settings });
    clients.add(res); req.on('close', () => clients.delete(res));
    return;
  }
  if (p === '/health') return json(res, 200, { souq: true, connected: live.state === 'connected', username: live.username });
  if (p === '/avatar') return serveAvatar(url.searchParams.get('u') || '', res);

  // ----- لوحة التحكم -----
  if (p.startsWith('/api/')) {
    if (!authed(req, url)) return json(res, 401, { error: 'الرمز غلط' });
    if (p === '/api/status') return json(res, 200, { live, settings, stats: { ...stats, screens: clients.size }, recent, needsPin: !!cfg.controlPin });
    if (req.method !== 'POST') return json(res, 405, { error: 'POST' });
    const body = await readJson(req);
    if (p === '/api/connect') { connectLive(body.username || live.username || cfg.tiktokUsername); return json(res, 200, { ok: true }); }
    if (p === '/api/disconnect') { disconnectLive('idle'); remember('⏹️ فصلت الاتصال'); return json(res, 200, { ok: true }); }
    if (p === '/api/settings') {
      settings.music = clamp(body.music, 0, 1, settings.music); settings.sfx = clamp(body.sfx, 0, 1, settings.sfx); settings.speed = clamp(body.speed, .5, 3, settings.speed);
      broadcast({ type: 'settings', ...settings }); return json(res, 200, { ok: true, settings });
    }
    if (p === '/api/test') {
      const name = cleanText(body.name, 24) || ['أبو شادي', 'Rama', 'Sami', 'نور', 'Hamoudi'][Math.floor(Math.random() * 5)];
      if (body.kind === 'gold') fakeGift(name, 100, 1);
      else if (body.kind === 'brass') fakeGift(name, 1, 10);
      else if (body.kind === 'member' || body.kind === 'follow') broadcast({ type: body.kind, uid: 'm' + Date.now(), uniqueId: name, name, avatar: '' });
      else fakeGift(name, 1, 1);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/say') { const text = cleanText(body.text, 60); if (text) { broadcast({ type: 'say', text }); remember(`💬 الخطّاط: ${text}`); } return json(res, 200, { ok: true }); }
    if (p === '/api/reset') { broadcast({ type: 'reset' }); remember('🧹 فضّيت المعرض'); return json(res, 200, { ok: true }); }
    return json(res, 404, { error: 'not found' });
  }

  // تجربة سريعة من المتصفح (بدها الرمز إذا في رمز): /test/gift?name=Sami&pin=1234
  if (p === '/test/gift' || p === '/test/member') {
    if (!authed(req, url)) { res.writeHead(401); return res.end('PIN'); }
    const name = cleanText(url.searchParams.get('name'), 24) || 'تجربة';
    if (p === '/test/gift') fakeGift(name, Number(url.searchParams.get('coins') || 1), Number(url.searchParams.get('count') || 1));
    else broadcast({ type: 'member', uid: 'm' + Date.now(), uniqueId: name, name, avatar: '' });
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('تمام ✔');
  }

  if (p === '/' || p === '/index.html') return serveFile('index.html', res);
  if (p === '/control' || p === '/control/') return serveFile('control.html', res);
  const name = p.slice(1);
  if (PUBLIC_FILES.has(name)) return serveFile(name, res);
  res.writeHead(404); res.end('not found');
});

server.listen(PORT, () => {
  console.log(`\n🕌 سوق الخطّاط شغّال على البورت ${PORT}`);
  console.log(`   شاشة البث:     http://localhost:${PORT}`);
  console.log(`   لوحة التحكم:   http://localhost:${PORT}/control`);
  console.log(`   وضع التجربة:   http://localhost:${PORT}/?demo=1\n`);
  if (ON_CLOUD && !cfg.controlPin) console.log('⚠️  ما في CONTROL_PIN — لوحة التحكم مقفولة. ضيف CONTROL_PIN بإعدادات السيرفر.');
  if (cfg.tiktokUsername) connectLive(cfg.tiktokUsername);
  else console.log('ℹ️  ما في اسم حساب — حطّه من لوحة التحكم أو: node server.mjs @اسمك');
});
