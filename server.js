'use strict';

/**
 * 欧盟电池数字产品护照 (Battery DPP) 系统 —— 单文件后端
 * 零框架依赖（Node 内置 http），仅依赖 qrcode 生成二维码。
 * 运行：npm install && npm start   （或：npm install && node server.js）
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { LANGUAGES, detectLang, t } = require('./i18n');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

/* ============================ 数据存储 ============================ */
let db = { batteries: [] };

// PostgreSQL（可选）：设置 DATABASE_URL 后启用持久化，否则回退本地 db.json
let pgPool = null;
if (process.env.DATABASE_URL) {
  try {
    const { Pool } = require('pg');
    pgPool = new Pool({ connectionString: process.env.DATABASE_URL });
  } catch (e) {
    console.error('[db] pg 未安装，回退到本地文件存储：', e.message);
    pgPool = null;
  }
}

async function loadDb() {
  if (pgPool) {
    try {
      await pgPool.query(`CREATE TABLE IF NOT EXISTS batteries (
        id TEXT PRIMARY KEY,
        data JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      const { rows } = await pgPool.query('SELECT data FROM batteries ORDER BY updated_at');
      if (rows.length > 0) {
        db.batteries = rows.map((r) => r.data);
      } else if (fs.existsSync(DB_FILE)) {
        // 首次连接：用本地 db.json 播种到数据库
        const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
        db.batteries = Array.isArray(parsed.batteries) ? parsed.batteries : [];
        for (const b of db.batteries) {
          await pgPool.query(
            'INSERT INTO batteries (id, data, updated_at) VALUES ($1, $2::jsonb, $3) ON CONFLICT (id) DO NOTHING',
            [b.id, JSON.stringify(b), b.updatedAt || b.createdAt || new Date().toISOString()]
          );
        }
      } else {
        db.batteries = [];
      }
      console.log('[db] 已从 PostgreSQL 加载 ' + db.batteries.length + ' 条电池档案');
      return;
    } catch (e) {
      console.error('[db] PostgreSQL 加载失败，回退到本地文件：', e.message);
      pgPool = null;
    }
  }
  try {
    if (fs.existsSync(DB_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      db.batteries = Array.isArray(parsed.batteries) ? parsed.batteries : [];
    }
  } catch (e) {
    console.error('[db] 加载失败，使用空库：', e.message);
    db.batteries = [];
  }
}

async function saveDb() {
  if (pgPool) {
    try {
      const client = await pgPool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM batteries');
        for (const b of db.batteries) {
          await client.query(
            'INSERT INTO batteries (id, data, updated_at) VALUES ($1, $2::jsonb, $3)',
            [b.id, JSON.stringify(b), b.updatedAt || b.createdAt || new Date().toISOString()]
          );
        }
        await client.query('COMMIT');
        return;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    } catch (e) {
      console.error('[db] PostgreSQL 保存失败：', e.message);
    }
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify({ batteries: db.batteries }, null, 2), 'utf8');
}

function findBattery(id) {
  return db.batteries.find((b) => b.id === id);
}

/* ============================ 通用工具 ============================ */
function send(res, code, body, headers) {
  const extra = headers || {};
  if (typeof body === 'string') {
    res.writeHead(code, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(body) }, extra));
    res.end(body);
  } else {
    const text = JSON.stringify(body, null, 2);
    res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) }, extra));
    res.end(text);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 5 * 1024 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJson(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c');
}

function newId() {
  return 'b' + crypto.randomBytes(5).toString('hex');
}

function baseUrl(req) {
  const host = req.headers.host || ('localhost:' + PORT);
  const proto = req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http');
  return proto + '://' + host;
}

function publicUrl(req, id) {
  return baseUrl(req) + '/p/' + id;
}

/** 生成 GS1 Digital Link（AI 01=GTIN / 10=批次 / 21=序列号） */
function gs1DigitalLink(req, b) {
  const gtin = String(b.gtin || '').trim();
  if (!gtin) return null;
  let u = baseUrl(req) + '/01/' + encodeURIComponent(gtin);
  const batch = String((b.identification && b.identification.batchNumber) || '').trim();
  if (batch) u += '/10/' + encodeURIComponent(batch);
  const serial = String((b.identification && b.identification.serialNumber) || '').trim();
  if (serial) u += '/21/' + encodeURIComponent(serial);
  return u;
}

function withMeta(req, b) {
  return Object.assign({}, b, {
    publicUrl: publicUrl(req, b.id),
    gs1DigitalLink: gs1DigitalLink(req, b),
    qrPng: '/api/batteries/' + b.id + '/qr.png',
    qrSvg: '/api/batteries/' + b.id + '/qr.svg'
  });
}

/** 版本留痕：每次写入追加一条审计记录 */
function audit(b, source, changed) {
  if (!Array.isArray(b.auditLog)) b.auditLog = [];
  b.auditLog.unshift({ ts: new Date().toISOString(), source: source, changed: changed.slice(0, 30) });
  if (b.auditLog.length > 500) b.auditLog.length = 500;
}

/** 顶层字段差异（用于记录哪些字段被修改） */
function diffKeys(oldObj, newObj) {
  const keys = new Set(Object.keys(oldObj || {}).concat(Object.keys(newObj || {})));
  const out = [];
  keys.forEach(function (k) {
    if (JSON.stringify(oldObj[k]) !== JSON.stringify(newObj[k])) out.push(k);
  });
  return out;
}

/* ============================ 后台认证（EN 18222 访问权限） ============================ */
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const ADMIN_SALT = crypto.randomBytes(16);
const ADMIN_HASH = crypto.scryptSync(ADMIN_PASSWORD, ADMIN_SALT, 64);
const sessions = new Map();

function verifyPassword(pw) {
  const a = crypto.scryptSync(String(pw || ''), ADMIN_SALT, 64);
  return a.length === ADMIN_HASH.length && crypto.timingSafeEqual(a, ADMIN_HASH);
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  raw.split(';').forEach(function (part) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function isAdminAuthed(req) {
  const token = parseCookies(req).dpp_session;
  if (!token) return false;
  const rec = sessions.get(token);
  if (!rec) return false;
  if (Date.now() > rec.expires) { sessions.delete(token); return false; }
  return true;
}

function setSession(res, req) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { expires: Date.now() + 24 * 3600 * 1000 });
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', 'dpp_session=' + token + '; HttpOnly; Path=/; SameSite=Lax; Max-Age=86400' + secure);
}

function clearSession(res) {
  res.setHeader('Set-Cookie', 'dpp_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
}

function parseFormUrlencoded(str) {
  const out = {};
  (str || '').split('&').forEach(function (pair) {
    if (!pair) return;
    const i = pair.indexOf('=');
    const k = decodeURIComponent(i < 0 ? pair : pair.slice(0, i).replace(/\+/g, ' '));
    const v = decodeURIComponent(i < 0 ? '' : pair.slice(i + 1).replace(/\+/g, ' '));
    if (k) out[k] = v;
  });
  return out;
}

function renderLogin(errorMsg) {
  const err = errorMsg ? '<p style="color:#d92d20;font-size:13px;margin:0 0 10px">' + esc(errorMsg) + '</p>' : '';
  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>登录 · 电池 DPP 后台</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,&quot;Segoe UI&quot;,&quot;PingFang SC&quot;,&quot;Microsoft YaHei&quot;,sans-serif;background:#f3f4f6;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0"><form class="box" method="post" action="/login" style="background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:28px;width:320px"><h1 style="font-size:18px;margin:0 0 16px">电池 DPP 管理后台</h1>' + err + '<input name="username" placeholder="用户名" autocomplete="username" style="width:100%;padding:9px 10px;border:1px solid #e5e7eb;border-radius:8px;font-size:14px;margin-bottom:12px;box-sizing:border-box"><input name="password" type="password" placeholder="密码" autocomplete="current-password" style="width:100%;padding:9px 10px;border:1px solid #e5e7eb;border-radius:8px;font-size:14px;margin-bottom:12px;box-sizing:border-box"><button type="submit" style="width:100%;background:#0b5cff;color:#fff;border:none;border-radius:8px;padding:10px;font-size:14px;font-weight:600;cursor:pointer">登录</button><div style="color:#6b7280;font-size:12px;text-align:center;margin-top:12px">默认 admin / admin123（请在环境变量 ADMIN_USER / ADMIN_PASSWORD 中修改）</div></form></body></html>';
}

/* ============================ DPP 档案页（服务端渲染） ============================ */
function kv(label, value) {
  if (value == null || value === '') return '';
  return '<div class="row"><span class="k">' + esc(label) + '</span><span class="v">' + esc(value) + '</span></div>';
}

function kvLink(label, url) {
  if (!url) return '';
  return '<div class="row"><span class="k">' + esc(label) + '</span><span class="v"><a href="' + esc(url) + '" target="_blank" rel="noopener">' + esc(url) + '</a></span></div>';
}

function section(title, inner) {
  if (!inner) return '';
  return '<section><h2>' + esc(title) + '</h2>' + inner + '</section>';
}

function renderDpp(b, req, lang) {
  const T = (k) => t(lang, k);

  const id = b.identification || {};
  const mfr = b.manufacturer || {};
  const imp = b.importer || {};
  const spec = b.specifications || {};
  const cf = b.carbonFootprint || {};
  const rc = b.recycledContent || {};
  const eol = b.endOfLife || {};
  const decl = b.declarations || {};
  const batt = b.batteryData || {};
  const pkg = b.packaging || {};
  const rep = b.repairability || {};
  const dyn = b.dynamic || {};

  const recharge = id.rechargeable === true || id.rechargeable === 'true'
    ? T('yes') : (id.rechargeable === false || id.rechargeable === 'false' ? T('no') : '');

  let body = '';
  body += section(T('identification'),
    kv(T('productName'), id.productName) +
    kv(T('industry'), id.industry) +
    kv(T('batteryCategory'), id.batteryCategory) +
    kv(T('rechargeable'), recharge) +
    kv(T('capacityKWh'), id.capacityKWh) +
    kv(T('model'), id.model) +
    kv(T('serialNumber'), id.serialNumber) +
    kv(T('batchNumber'), id.batchNumber) +
    kv(T('manufactureDate'), id.manufactureDate) +
    kv(T('factoryLocation'), id.factoryLocation) +
    kv(T('gln'), id.gln) +
    kvLink(T('uniqueIdentifier'), gs1DigitalLink(req, b)));

  body += section(T('manufacturerImporter'),
    kv(T('manufacturer'), mfr.name) +
    kv(T('registrationNo'), mfr.registrationNo) +
    kv(T('manufacturerAddress'), mfr.address) +
    kv(T('manufacturerCountry'), mfr.country) +
    kv(T('importer'), imp.name) +
    kv(T('importerAddress'), imp.address) +
    kv(T('importerCountry'), imp.country));

  const eo = b.economicOperators || {};
  const ar = b.authorizedRepresentative || {};
  const arFull = ar.name ? [ar.name, ar.address, ar.country].filter(Boolean).join(' · ') : '';
  body += section(T('economicOperators'),
    kv(T('producerRegistration'), eo.producerRegistrationNo) +
    kv(T('authorizedRepresentative'), arFull));

  body += section(T('specifications'),
    kv(T('chemistry'), spec.chemistry) +
    kv(T('nominalVoltageV'), spec.nominalVoltageV) +
    kv(T('nominalCapacityAh'), spec.nominalCapacityAh) +
    kv(T('energyWh'), spec.energyWh) +
    kv(T('weightG'), spec.weightG) +
    kv(T('cycleLife'), spec.cycleLife) +
    kv(T('dimensions'), spec.dimensions));

  body += section(T('carbonFootprint'),
    kv(T('declaredValue'), cf.declarationValue) +
    kv(T('unit'), cf.unit) +
    kv(T('lifecycleStages'), cf.lifecycleStages));

  body += section(T('recycledContent'),
    kv(T('cobalt'), rc.cobaltPct) +
    kv(T('lithium'), rc.lithiumPct) +
    kv(T('nickel'), rc.nickelPct) +
    kv(T('lead'), rc.leadPct));

  let mat = '';
  (b.materialComposition || []).forEach((m) => {
    mat += kv(m.material, (m.weightG != null ? m.weightG + ' g · ' : '') + (m.pct != null ? m.pct + '%' : ''));
  });
  body += section(T('materialComposition'), mat);

  body += section(T('batteryData'),
    kv(T('performance'), batt.performance) +
    kv(T('durability'), batt.durability) +
    kv(T('expectedLifetime'), batt.expectedLifetime));

  body += section(T('dynamicData'),
    kv(T('stateOfHealth'), dyn.stateOfHealthPct != null ? dyn.stateOfHealthPct + ' %' : '') +
    kv(T('stateOfCharge'), dyn.stateOfChargePct != null ? dyn.stateOfChargePct + ' %' : '') +
    kv(T('cycleCount'), dyn.cycleCount) +
    kv(T('status'), dyn.status) +
    kv(T('lastStatusUpdate'), dyn.lastStatusUpdate));

  let evts = '';
  (dyn.events || []).forEach((ev) => {
    evts += kv((ev.type || '') + (ev.date ? ' · ' + ev.date : ''), ev.description || '');
  });
  body += section(T('events'), evts);

  let svhc = '';
  (b.svhc || []).forEach((s) => {
    svhc += kv(s.substance, 'CAS ' + s.casNo + (s.concentration ? ' · ' + s.concentration : '') + (s.location ? ' · ' + s.location : ''));
  });
  body += section(T('svhc'), svhc);

  body += section(T('packaging'),
    kv(T('packagingType'), pkg.type) +
    kv(T('recyclable'), pkg.recyclable === true ? T('yes') : (pkg.recyclable === false ? T('no') : '')) +
    kv(T('note'), pkg.note));

  body += section(T('repairability'),
    kv(T('level'), rep.level) +
    kv(T('note'), rep.note));

  body += section(T('endOfLife'),
    kv(T('collection'), eol.collection) +
    kv(T('recyclingRate'), eol.recyclingRate) +
    kv(T('instructions'), eol.instructions));

  let files = '';
  (b.files || []).forEach((f) => {
    files += '<div class="row"><span class="k">' + esc(f.name || f.url) + '</span><span class="v"><a href="' + esc(f.url) + '" target="_blank" rel="noopener">' + esc(f.url) + '</a></span></div>';
  });
  body += section(T('filesLinks'), files);

  body += section(T('declarations'),
    kv(T('conformity'), decl.conformity) +
    kv(T('dpp'), decl.dpp) +
    kvLink(T('euDoc'), decl.euDoc));

  let auditHtml = '';
  (b.auditLog || []).slice(0, 20).forEach(function (a) {
    auditHtml += kv((a.ts || '') + ' · ' + (a.source || ''), (a.changed || []).join(', '));
  });
  body += section(T('auditLog'), auditHtml);

  const langOptions = LANGUAGES.map((l) =>
    '<option value="' + l.code + '"' + (l.code === lang ? ' selected' : '') + '>' + esc(l.name) + '</option>'
  ).join('');

  const jsonld = {
    '@context': 'https://schema.org/',
    '@type': 'Product',
    '@id': gs1DigitalLink(req, b) || publicUrl(req, b.id),
    name: id.productName,
    gtin14: b.gtin,
    category: id.batteryCategory,
    manufacturer: { '@type': 'Organization', name: mfr.name, address: mfr.address, identifier: mfr.registrationNo },
    importer: { '@type': 'Organization', name: imp.name, address: imp.address },
    additionalProperty: [
      { '@type': 'PropertyValue', name: 'capacityKWh', value: id.capacityKWh },
      { '@type': 'PropertyValue', name: 'rechargeable', value: id.rechargeable },
      { '@type': 'PropertyValue', name: 'batchNumber', value: id.batchNumber },
      { '@type': 'PropertyValue', name: 'gln', value: id.gln },
      { '@type': 'PropertyValue', name: 'factoryLocation', value: id.factoryLocation },
      { '@type': 'PropertyValue', name: 'chemistry', value: spec.chemistry },
      { '@type': 'PropertyValue', name: 'carbonFootprintKgCO2eqPerKWh', value: cf.declarationValue },
      { '@type': 'PropertyValue', name: 'producerRegistrationNo', value: eo.producerRegistrationNo },
      { '@type': 'PropertyValue', name: 'stateOfHealthPct', value: dyn.stateOfHealthPct },
      { '@type': 'PropertyValue', name: 'cycleCount', value: dyn.cycleCount },
      { '@type': 'PropertyValue', name: 'status', value: dyn.status }
    ]
  };

  const gtin = b.gtin || '—';
  const title = esc((id.productName || 'Battery') + ' · DPP');

  return `<!DOCTYPE html>
<html lang="${esc(lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root { --ink:#111827; --muted:#6b7280; --line:#e5e7eb; --brand:#0b5cff; --bg:#f3f4f6; --card:#ffffff; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",Arial,sans-serif; line-height:1.55; }
  .doc { max-width:860px; margin:0 auto; padding:24px 16px 64px; }
  header { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:22px 22px; margin-bottom:16px; }
  .hdr-row { display:flex; gap:16px; align-items:flex-start; justify-content:space-between; flex-wrap:wrap; }
  .badge { display:inline-block; background:var(--brand); color:#fff; font-size:12px; font-weight:700; letter-spacing:.5px; padding:4px 10px; border-radius:999px; margin-bottom:12px; }
  h1 { margin:0 0 6px; font-size:24px; }
  .gtin { font-family:"SFMono-Regular",Consolas,monospace; font-size:16px; color:var(--muted); letter-spacing:1px; }
  .lang-switch { text-align:right; }
  .lang-switch label { display:block; font-size:12px; color:var(--muted); margin-bottom:4px; }
  .lang-switch select { font-size:14px; padding:6px 8px; border:1px solid var(--line); border-radius:8px; background:#fff; color:var(--ink); }
  section { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:18px 22px; margin-bottom:16px; }
  section h2 { margin:0 0 12px; font-size:15px; color:var(--brand); }
  .row { display:flex; gap:12px; padding:7px 0; border-bottom:1px dashed var(--line); }
  .row:last-child { border-bottom:none; }
  .k { flex:0 0 240px; color:var(--muted); font-size:13px; }
  .v { flex:1; font-size:14px; word-break:break-word; }
  .v a { color:var(--brand); word-break:break-all; }
  footer { color:var(--muted); font-size:12px; text-align:center; margin-top:8px; }
  @media (max-width:520px) { .row { flex-direction:column; gap:2px; } .k { flex:none; } .hdr-row { flex-direction:column; } .lang-switch { text-align:left; } }
  @media print { body { background:#fff; } .doc { max-width:none; padding:0; } section, header { break-inside:avoid; border:1px solid #999; } }
</style>
</head>
<body>
<div class="doc">
  <header>
    <div class="hdr-row">
      <div>
        <div class="badge">${esc(T('badge'))}</div>
        <h1>${esc(id.productName || 'Battery')}</h1>
        <div class="gtin">GTIN-14：${esc(gtin)}</div>
      </div>
      <div class="lang-switch">
        <label for="lang">${esc(T('language'))}</label>
        <select id="lang" onchange="location.href='?lang='+this.value">${langOptions}</select>
      </div>
    </div>
  </header>
  ${body}
  <footer>${esc(T('generatedAt'))} ${esc(b.updatedAt || b.createdAt)} · ${esc(T('accessNote'))}</footer>
</div>
<script type="application/ld+json">${safeJson(jsonld)}</script>
</body>
</html>`;
}

/* ============================ 路由 ============================ */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  try {
    if (req.method === 'GET' && p === '/healthz') {
      return send(res, 200, 'ok', { 'Content-Type': 'text/plain; charset=utf-8' });
    }

    if (req.method === 'GET' && (p === '/' )) {
      res.writeHead(302, { Location: '/admin' });
      return res.end();
    }

    // 后台登录 / 退出
    if (req.method === 'GET' && p === '/login') {
      if (isAdminAuthed(req)) { res.writeHead(302, { Location: '/admin' }); return res.end(); }
      return send(res, 200, renderLogin(''));
    }
    if (req.method === 'POST' && p === '/login') {
      const body = await readBody(req);
      const fields = parseFormUrlencoded(body);
      if (fields.username === ADMIN_USER && verifyPassword(fields.password)) {
        setSession(res, req);
        res.writeHead(302, { Location: '/admin' });
        return res.end();
      }
      return send(res, 401, renderLogin('用户名或密码错误'));
    }
    if (p === '/logout' && (req.method === 'GET' || req.method === 'POST')) {
      clearSession(res);
      res.writeHead(302, { Location: '/login' });
      return res.end();
    }

    if (req.method === 'GET' && p === '/admin') {
      if (!isAdminAuthed(req)) { res.writeHead(302, { Location: '/login' }); return res.end(); }
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8'));
    }

    // 公开档案页（多语言）
    let m = p.match(/^\/p\/([^/]+)$/);
    if (m && req.method === 'GET') {
      const lang = detectLang(req.headers['accept-language'], url.searchParams.get('lang'));
      const b = findBattery(decodeURIComponent(m[1]));
      if (!b) {
        return send(res, 404, '<!DOCTYPE html><html lang="' + lang + '"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:sans-serif;padding:40px;text-align:center"><h1>' + esc(t(lang, 'notFound')) + '</h1></body></html>');
      }
      return send(res, 200, renderDpp(b, req, lang));
    }

    // GS1 数字链接解析（AI 01=GTIN / 10=批次 / 21=序列号）
    m = p.match(/^\/01\/([^/]+)(?:\/10\/([^/]+))?(?:\/21\/([^/]+))?$/);
    if (m && req.method === 'GET') {
      const lang = detectLang(req.headers['accept-language'], url.searchParams.get('lang'));
      const gtin = decodeURIComponent(m[1]);
      const batch = m[2] ? decodeURIComponent(m[2]) : null;
      const serial = m[3] ? decodeURIComponent(m[3]) : null;
      let b = db.batteries.find((x) => String(x.gtin || '').trim() === gtin);
      if (b && batch) {
        const bb = String((b.identification && b.identification.batchNumber) || '').trim();
        if (bb !== batch) b = null;
      }
      if (b && serial) {
        const ss = String((b.identification && b.identification.serialNumber) || '').trim();
        if (ss !== serial) b = null;
      }
      if (!b) return send(res, 404, '<!DOCTYPE html><html lang="' + lang + '"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:sans-serif;padding:40px;text-align:center"><h1>' + esc(t(lang, 'notFound')) + '</h1></body></html>');
      return send(res, 200, renderDpp(b, req, lang));
    }

    // 二维码
    m = p.match(/^\/api\/batteries\/([^/]+)\/(qr\.(?:png|svg))$/);
    if (m && req.method === 'GET') {
      const b = findBattery(decodeURIComponent(m[1]));
      if (!b) return send(res, 404, { error: 'not found' });
      const text = gs1DigitalLink(req, b) || publicUrl(req, b.id);
      if (m[2] === 'qr.png') {
        const buf = await QRCode.toBuffer(text, { width: 512, margin: 2, errorCorrectionLevel: 'M' });
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': buf.length, 'Content-Disposition': 'inline; filename="' + b.gtin + '.png"' });
        return res.end(buf);
      }
      const svg = await QRCode.toString(text, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' });
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Content-Length': Buffer.byteLength(svg) });
      return res.end(svg);
    }

    // API：动态数据更新（供 BMS / 检测系统实时推送，含版本留痕）
    m = p.match(/^\/api\/batteries\/([^/]+)\/dynamic$/);
    if (m && req.method === 'POST') {
      const id = decodeURIComponent(m[1]);
      const b = findBattery(id);
      if (!b) return send(res, 404, { error: 'not found' });
      const token = process.env.UPDATE_TOKEN;
      if (token) {
        const auth = req.headers['authorization'] || '';
        const provided = auth.indexOf('Bearer ') === 0 ? auth.slice(7) : (req.headers['x-update-token'] || '');
        if (provided !== token) return send(res, 401, { error: 'unauthorized' });
      }
      let payload;
      try { payload = JSON.parse(await readBody(req)); }
      catch (e) { return send(res, 400, { error: 'invalid JSON' }); }
      if (!payload || typeof payload !== 'object') return send(res, 400, { error: 'body must be an object' });
      if (!b.dynamic || typeof b.dynamic !== 'object') b.dynamic = { events: [] };
      const dyn = b.dynamic;
      const changed = [];
      ['stateOfHealthPct', 'stateOfChargePct', 'cycleCount', 'status'].forEach(function (k) {
        if (payload[k] !== undefined) { dyn[k] = payload[k]; changed.push(k + '=' + payload[k]); }
      });
      if (payload.event && (payload.event.type || payload.event.description)) {
        dyn.events = Array.isArray(dyn.events) ? dyn.events : [];
        dyn.events.unshift(Object.assign({ date: new Date().toISOString().slice(0, 10) }, payload.event));
        changed.push('event:' + (payload.event.type || 'custom'));
      }
      dyn.lastStatusUpdate = new Date().toISOString();
      audit(b, payload.source || 'api', changed);
      b.updatedAt = new Date().toISOString();
      await saveDb();
      return send(res, 200, withMeta(req, b));
    }

    // API：列表
    if (req.method === 'GET' && p === '/api/batteries') {
      if (!isAdminAuthed(req)) return send(res, 401, { error: 'unauthorized' });
      const list = db.batteries.map((b) => withMeta(req, b));
      return send(res, 200, { count: list.length, batteries: list });
    }

    // API：单条
    m = p.match(/^\/api\/batteries\/([^/]+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const b = findBattery(id);
      if (!isAdminAuthed(req)) return send(res, 401, { error: 'unauthorized' });

      if (req.method === 'GET') {
        if (!b) return send(res, 404, { error: 'not found' });
        return send(res, 200, withMeta(req, b));
      }

      if (req.method === 'PUT') {
        if (!b) return send(res, 404, { error: 'not found' });
        let payload;
        try { payload = JSON.parse(await readBody(req)); }
        catch (e) { return send(res, 400, { error: 'invalid JSON' }); }
        delete payload.id; // 不允许改 id
        const before = JSON.parse(JSON.stringify(b));
        Object.assign(b, payload, { updatedAt: new Date().toISOString() });
        audit(b, 'admin', diffKeys(before, b));
        await saveDb();
        return send(res, 200, withMeta(req, b));
      }

      if (req.method === 'DELETE') {
        if (!b) return send(res, 404, { error: 'not found' });
        db.batteries = db.batteries.filter((x) => x.id !== id);
        await saveDb();
        return send(res, 200, { ok: true });
      }
    }

    // API：新建
    if (req.method === 'POST' && p === '/api/batteries') {
      if (!isAdminAuthed(req)) return send(res, 401, { error: 'unauthorized' });
      let payload;
      try { payload = JSON.parse(await readBody(req)); }
      catch (e) { return send(res, 400, { error: 'invalid JSON' }); }
      if (!payload || typeof payload !== 'object') return send(res, 400, { error: 'body must be an object' });
      const now = new Date().toISOString();
      const b = Object.assign({
        id: newId(),
        gtin: '',
        createdAt: now,
        updatedAt: now,
        identification: {}, manufacturer: {}, importer: {}, specifications: {},
        carbonFootprint: {}, recycledContent: {}, materialComposition: [], batteryData: {},
        economicOperators: {}, authorizedRepresentative: {}, auditLog: [],
        dynamic: { stateOfHealthPct: null, stateOfChargePct: null, cycleCount: null, status: '', lastStatusUpdate: '', events: [] },
        svhc: [], packaging: {}, repairability: {}, endOfLife: {}, gallery: [], files: [], declarations: {}
      }, payload, { id: newId() });
      db.batteries.push(b);
      await saveDb();
      return send(res, 201, withMeta(req, b));
    }

    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('[server]', e);
    send(res, 500, { error: 'server error' });
  }
});

(async function main() {
  await loadDb();
  server.listen(PORT, HOST, () => {
    console.log('Battery DPP passport running at http://' + HOST + ':' + PORT);
    console.log('  管理后台 /admin   ·   公开档案 /p/:id   ·   存储：' + (pgPool ? 'PostgreSQL' : 'data/db.json'));
  });
})();
