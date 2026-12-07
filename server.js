/**
 * Pharma Catalog API — خادم وسيط (middleware)
 * يجلب كتالوج الأدوية من المصدر، يفكّ ضغط gzip، يخزّنه مؤقتًا،
 * ويقدّمه كـ JSON نظيف عبر نقاط نهاية REST لأي مشروع ثالث.
 *
 * بوحدات Node المدمجة فقط — بدون أي اعتماديات.
 */

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;
const UPSTREAM = process.env.UPSTREAM_URL
  || 'https://arabmix.herokuapp.com/pharma/v2/products/sync';
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 30 * 60 * 1000); // 30 دقيقة

// ---- أسعار النت (سعر الشراء) — مصدر محمي يحتاج توكن تسجيل دخول صيدلية ----
// التطبيق يجلبها من /pharma/v2/pharmacy/net-prices/sync مع ترويسة Authorization: Bearer <token>.
// التوكن يصدر فقط من تسجيل الدخول (username/password). التفعيل (install_id) لا يُصدر توكناً.
const NET_PRICES_URL = process.env.NET_PRICES_URL
  || 'https://arabmix.herokuapp.com/pharma/v2/pharmacy/net-prices/sync';
const PHARMA_LOGIN_URL = process.env.PHARMA_LOGIN_URL
  || 'https://arabmix.herokuapp.com/pharma/v2/pharmacy/auth/login';
// زوّد إمّا باسم المستخدم + كلمة المرور (مفضّل: يُجدَّد التوكن تلقائياً)،
// أو بتوكن جاهز عبر PHARMA_ACCESS_TOKEN (أبسط لكنه ينتهي ويحتاج تحديثاً يدوياً).
const PHARMA_USERNAME = process.env.PHARMA_USERNAME || '';
const PHARMA_PASSWORD = process.env.PHARMA_PASSWORD || '';
const STATIC_TOKEN = process.env.PHARMA_ACCESS_TOKEN || '';

// ---------------------------------------------------------------- أدوات
// تنظيف النصوص من الحروف التالفة ورموز التحكم
function clean(v) {
  if (typeof v !== 'string') return v;
  let out = '';
  for (const ch of v) {
    const c = ch.codePointAt(0);
    if (c === 0xFFFD) continue;
    if (c < 0x20 && c !== 0x09) { out += ' '; continue; }
    out += ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

const normForm = (f) => String(f ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

// تطبيع اسم عربي للمطابقة: حذف التشكيل والتطويل، وتوحيد الهمزات والتاء المربوطة والألف المقصورة
const normName = (s) => String(s ?? '')
  .replace(/[ً-ْـ]/g, '')
  .replace(/[أإآ]/g, 'ا')
  .replace(/ة/g, 'ه')
  .replace(/ى/g, 'ي')
  .toLowerCase().replace(/\s+/g, ' ').trim();

// ------------------------------------------------------------ جلب المصدر
// POST JSON عام: يفكّ gzip، يحاول تحليل JSON، ويعيد {status, json, text}
function httpPostJson(urlStr, bodyObj, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(bodyObj || {});
    const u = new URL(urlStr);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...extraHeaders,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const buf = Buffer.concat(chunks);
          const enc = (res.headers['content-type'] || '') + (res.headers['content-encoding'] || '');
          const raw = /gzip/i.test(enc) ? zlib.gunzipSync(buf) : buf;
          const text = raw.toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* استجابة غير JSON */ }
          resolve({ status: res.statusCode, json, text });
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// كتالوج المنتجات العام (بلا مصادقة)
// stateBody: {state:'empty'} لمزامنة كاملة، أو {state:'has_data', last_sync_utc} لتزايدية
async function fetchUpstream(stateBody) {
  const { json } = await httpPostJson(UPSTREAM, stateBody || { state: 'empty' });
  if (!json) throw new Error('bad_upstream_json');
  return json;
}

// -------------------------------------------------- مصادقة الصيدلية (للأسعار)
const auth = { token: STATIC_TOKEN || null, expiresAt: 0, subscriptionType: null, entitlements: null, loading: null };

const netCredentialsAvailable = () =>
  !!(STATIC_TOKEN || (PHARMA_USERNAME && PHARMA_PASSWORD));

async function login() {
  const { status, json } = await httpPostJson(PHARMA_LOGIN_URL, {
    username: PHARMA_USERNAME, password: PHARMA_PASSWORD,
  });
  const token = json && (json.access_token || json.accessToken);
  if (!token) {
    const err = new Error('login_failed');
    err.code = (json && (json.error || json.message)) || `http_${status}`;
    throw err;
  }
  const ttl = Number(json.expires_in_sec || json.expiresInSec || 3600);
  auth.token = token;
  auth.expiresAt = Date.now() + Math.max(60, ttl - 60) * 1000; // جدِّد قبل دقيقة من الانتهاء
  auth.subscriptionType = json.subscription_type || json.subscriptionType || null;
  auth.entitlements = json.entitlements || null;
  return token;
}

// يعيد توكن صالح: الثابت كما هو، وإلا يسجّل الدخول ويخزّن التوكن ويجدّده عند الحاجة
async function getAccessToken(force = false) {
  if (STATIC_TOKEN) return STATIC_TOKEN;
  if (!PHARMA_USERNAME || !PHARMA_PASSWORD) return null;
  if (!force && auth.token && Date.now() < auth.expiresAt) return auth.token;
  if (auth.loading) return auth.loading;
  auth.loading = (async () => { try { return await login(); } finally { auth.loading = null; } })();
  return auth.loading;
}

// -------------------------------------------------- جلب أسعار النت
function mapNetItem(x) {
  const sako = clean(String(x.sako ?? ''));
  const rawNet = x.net_price ?? x.net ?? x.netPrice;
  const net = rawNet === '' || rawNet == null ? null : Number(rawNet);
  const upd = x.updated_at_utc || x.updatedAtUtc || null;
  return { sako, net, upd };
}

async function fetchNetPrices(stateBody) {
  const token = await getAccessToken();
  if (!token) { const e = new Error('no_net_credentials'); e.code = 'no_credentials'; throw e; }
  let { status, json } = await httpPostJson(NET_PRICES_URL, stateBody, { Authorization: `Bearer ${token}` });
  // توكن منتهٍ (عند استخدام username/password): سجّل دخولاً جديداً وأعد المحاولة مرة واحدة
  if ((status === 401 || (json && json.error === 'not_logged_in')) && !STATIC_TOKEN && PHARMA_USERNAME) {
    const t2 = await getAccessToken(true);
    ({ status, json } = await httpPostJson(NET_PRICES_URL, stateBody, { Authorization: `Bearer ${t2}` }));
  }
  if (!json || json.ok === false) {
    const e = new Error('net_upstream_error');
    e.code = (json && json.error) || `http_${status}`;
    throw e;
  }
  return json;
}

// ------------------------------------------------------------ التخزين المؤقت
const cache = {
  items: null,          // المنتجات المعالَجة
  byBarcode: new Map(), // باركود -> منتج
  altIndex: new Map(),  // تركيب مطبّع -> منتجات
  meta: null,           // {total, generated_at_utc, next_sync_utc}
  fetchedAt: 0,
  loading: null,
};

// أسعار النت (سعر الشراء) — خريطة sako -> {net_price, net_updated_at}
const netCache = {
  bySako: new Map(),
  cursor: null,     // مؤشّر آخر مزامنة (next_sync_utc) للمزامنة التزايدية
  fetchedAt: 0,
  lastError: null,  // آخر سبب فشل (أو null) — يظهر في /health
  loading: null,
};

// تحويل عنصر خام من المصدر إلى الشكل النظيف الموحّد
function mapItem(x) {
  return {
    sako: clean(x.sako),
    barcode: clean(String(x.barcode ?? '').replace(/,+$/, '')),
    name: clean(x.name),
    nameEn: clean(x.nameEn),
    form: clean(x.form),
    package: clean(x.package),
    uses: clean(x.uses),
    dosage: clean(x.dosage),
    price: x.price === '' || x.price == null ? null : Number(x.price),
    // عملة السعر: المصدر يرسل currency=2 للمسعّر بالدولار، ويحذف الحقل للمسعّر بالليرة.
    // إسقاط هذا الحقل يفسد أي مزامنة: 0.75$ تُقرأ 0.75 ل.س.
    currency: Number(x.currency) === 2 ? 'USD' : 'SYP',
    company: clean(x.company_name),
    fact: x.fact ?? null,
    updated_at: x.updated_at_utc || null,
  };
}

function processSnapshot(snap) {
  const items = (snap.items || []).map(mapItem);

  const byBarcode = new Map();
  const altIndex = new Map();
  for (const it of items) {
    if (it.barcode) byBarcode.set(it.barcode, it);
    const k = normForm(it.form);
    if (!k) continue;
    if (!altIndex.has(k)) altIndex.set(k, []);
    altIndex.get(k).push(it);
  }

  cache.items = items;
  cache.byBarcode = byBarcode;
  cache.altIndex = altIndex;
  cache.meta = {
    total: items.length,
    generated_at_utc: snap.generated_at_utc || null,
    next_sync_utc: snap.next_sync_utc || null,
  };
  cache.fetchedAt = Date.now();
}

// يضمن وجود بيانات حديثة (يعيد الجلب عند انتهاء المدة)
async function ensureData(force = false) {
  const stale = !cache.items || (Date.now() - cache.fetchedAt > CACHE_TTL_MS);
  if (!force && !stale) return;
  if (cache.loading) return cache.loading; // منع الجلب المتزامن المتكرر
  cache.loading = (async () => {
    const snap = await fetchUpstream();
    processSnapshot(snap);
  })();
  try { await cache.loading; } finally { cache.loading = null; }
}

// يضمن وجود أسعار نت حديثة. يفشل بهدوء (يسجّل السبب فقط) كي لا يعطّل تقديم المنتجات.
// أول مرة أو force => مزامنة كاملة (state:empty) وإعادة بناء الخريطة؛ غير ذلك => تزايدية بالمؤشّر.
async function ensureNetPrices(force = false) {
  if (!netCredentialsAvailable()) { netCache.lastError = 'no_credentials'; return; }
  const stale = !netCache.fetchedAt || (Date.now() - netCache.fetchedAt > CACHE_TTL_MS);
  if (!force && !stale && netCache.bySako.size) return;
  if (netCache.loading) return netCache.loading;
  netCache.loading = (async () => {
    try {
      const full = force || !netCache.cursor;
      const stateBody = full ? { state: 'empty' } : { state: 'has_data', last_sync_utc: netCache.cursor };
      const snap = await fetchNetPrices(stateBody);
      const target = full ? new Map() : netCache.bySako; // كامل => أعِد البناء، تزايدي => ادمج
      for (const it of (snap.items || [])) {
        const m = mapNetItem(it);
        if (m.sako) target.set(m.sako, { net_price: m.net, net_updated_at: m.upd });
      }
      netCache.bySako = target;
      netCache.cursor = snap.next_sync_utc || snap.generated_at_utc || netCache.cursor;
      netCache.fetchedAt = Date.now();
      netCache.lastError = null;
    } catch (e) {
      netCache.lastError = e.code || e.message; // المنتجات تُقدَّم بـ net_price=null
    } finally { netCache.loading = null; }
  })();
  return netCache.loading;
}

// يدمج سعر النت داخل كائن المنتج (المطابقة بالـ sako)
function withNet(item) {
  if (!item) return item;
  const n = netCache.bySako.get(item.sako);
  return { ...item, net_price: n ? n.net_price : null, net_updated_at: n ? n.net_updated_at : null };
}

// --------------------------------------------------------------- الاستجابات
function sendJSON(res, status, obj) {
  const payload = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'public, max-age=60',
  });
  res.end(payload);
}

function matchAlternatives(barcode) {
  const prod = cache.byBarcode.get(barcode);
  if (!prod) return null;
  const k = normForm(prod.form);
  const group = (k && cache.altIndex.get(k)) || [prod];
  // الترتيب من الأرخص داخل كل عملة: مقارنة 0.75$ بـ 75 ل.س بلا تحويل تضلّل.
  // أصناف العملة الأساسية (SYP) أولاً، ثم غيرها، وكل مجموعة مرتّبة تصاعدياً بسعرها.
  const alternatives = group
    .filter((p) => p.barcode !== barcode)
    .sort((a, b) =>
      (a.currency === 'SYP' ? 0 : 1) - (b.currency === 'SYP' ? 0 : 1)
      || (a.price ?? Infinity) - (b.price ?? Infinity));
  return { product: prod, composition: prod.form, count: alternatives.length, alternatives };
}

// أسماء الشركات الفريدة
function companyNames() {
  return [...new Set(cache.items.map((x) => x.company).filter(Boolean))];
}

// طول البادئة المشتركة بين كلمتين
function prefixLen(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

// اقتراح أقرب الأسماء عند تعذّر المطابقة، مرتّبة بقوة التشابه لا بترتيب ورودها.
// النتيجة = مجموع أطول بادئة مشتركة (3 أحرف فأكثر) لكل كلمة في الاستعلام.
function suggestCompanies(query) {
  const qt = normName(query).split(' ').filter(Boolean);
  return companyNames()
    .map((n) => {
      const nt = normName(n).split(' ');
      const score = qt.reduce((sum, a) =>
        sum + Math.max(0, ...nt.map((b) => (prefixLen(a, b) >= 3 ? prefixLen(a, b) : 0))), 0);
      return { name: n, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.name.length - b.name.length)
    .slice(0, 10)
    .map((x) => x.name);
}

// ---------------------------------------------------------------- التوجيه
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host}`);
  const p = u.pathname.replace(/\/+$/, '') || '/';
  const qp = u.searchParams;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }
  if (req.method !== 'GET') return sendJSON(res, 405, { ok: false, error: 'method_not_allowed' });

  try {
    // الصفحة التجريبية
    if (p === '/') {
      const f = path.join(__dirname, 'index.html');
      if (fs.existsSync(f)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(f));
      }
      return sendJSON(res, 200, { ok: true, service: 'pharma-catalog-api', docs: '/api' });
    }

    // فهرس الـ API
    if (p === '/api') {
      return sendJSON(res, 200, {
        ok: true,
        service: 'pharma-catalog-api',
        endpoints: {
          'GET /health': 'فحص الحالة',
          'GET /api/stats': 'إحصائيات عامة',
          'GET /api/companies': 'قائمة الشركات مع العدد',
        'GET /api/companies/:name': 'أدوية شركة واحدة (مطابقة مرنة + اقتراحات)',
          'GET /api/products': 'المنتجات (q, company, barcode, limit, offset, all)',
          'GET /api/products/:barcode': 'منتج واحد بالباركود',
          'GET /api/alternatives/:barcode': 'بدائل الدواء (نفس التركيب) مرتّبة من الأرخص',
          'GET /api/sync': 'مزامنة للطرف الثالث: كاملة (بلا since) أو تزايدية (?since=<cursor>)',
          'GET /api/refresh': 'إعادة جلب المنتجات وأسعار النت من المصدر فورًا',
        },
        net_prices: {
          enabled: netCredentialsAvailable(),
          field: 'net_price (+ net_updated_at) مدموج في كل كائن منتج',
          note: netCredentialsAvailable()
            ? 'مفعّل — يحتاج توكن صالح (username/password أو PHARMA_ACCESS_TOKEN)'
            : 'معطّل — زوّد PHARMA_USERNAME/PHARMA_PASSWORD أو PHARMA_ACCESS_TOKEN',
        },
      });
    }

    if (p === '/health') {
      return sendJSON(res, 200, {
        ok: true,
        cached: !!cache.items,
        cached_items: cache.items ? cache.items.length : 0,
        cache_age_sec: cache.fetchedAt ? Math.round((Date.now() - cache.fetchedAt) / 1000) : null,
        net_prices: {
          enabled: netCredentialsAvailable(),
          count: netCache.bySako.size,
          age_sec: netCache.fetchedAt ? Math.round((Date.now() - netCache.fetchedAt) / 1000) : null,
          last_error: netCache.lastError,
          auth_mode: STATIC_TOKEN ? 'static_token' : (PHARMA_USERNAME ? 'login' : 'none'),
          subscription_type: auth.subscriptionType,
        },
      });
    }

    if (p === '/api/refresh') {
      await ensureData(true);
      await ensureNetPrices(true);
      return sendJSON(res, 200, {
        ok: true, refreshed: true, ...cache.meta,
        net_prices_count: netCache.bySako.size, net_prices_error: netCache.lastError,
      });
    }

    // مزامنة للطرف الثالث: كاملة (بلا since) أو تزايدية (مع since/cursor)
    // العميل يخزّن قيمة `cursor` ويمرّرها في الطلب التالي عبر ?since=<cursor>
    if (p === '/api/sync') {
      await ensureNetPrices(); // يضمن أحدث أسعار نت قبل الدمج (يفشل بهدوء)
      const since = qp.get('since') || qp.get('last_sync_utc');
      if (since) {
        // تزايدية: نمرّر بروتوكول المصدر الرسمي (state=has_data)
        const snap = await fetchUpstream({ state: 'has_data', last_sync_utc: since });
        const items = (snap.items || []).map(mapItem).map(withNet);
        return sendJSON(res, 200, {
          ok: true,
          mode: 'delta',
          since,
          cursor: snap.next_sync_utc || since, // المؤشّر للمزامنة التالية
          server_time: new Date().toISOString(),
          count: items.length,
          items,
          note: 'المصدر لا يبلّغ عن المحذوفات؛ أعد مزامنة كاملة دوريًا للتنظيف.',
        });
      }
      // كاملة: من الكاش
      await ensureData();
      return sendJSON(res, 200, {
        ok: true,
        mode: 'full',
        cursor: cache.meta.next_sync_utc || cache.meta.generated_at_utc,
        server_time: new Date().toISOString(),
        count: cache.items.length,
        items: cache.items.map(withNet),
      });
    }

    // كل ما يلي يحتاج بيانات
    await ensureData();
    await ensureNetPrices(); // أسعار النت للدمج (يفشل بهدوء عند غياب الاعتمادات)

    if (p === '/api/stats') {
      return sendJSON(res, 200, {
        ok: true,
        total: cache.meta.total,
        companies: new Set(cache.items.map((x) => x.company || '—')).size,
        compositions: cache.altIndex.size,
        compositions_with_alternatives: [...cache.altIndex.values()].filter((v) => v.length > 1).length,
        net_prices_enabled: netCredentialsAvailable(),
        net_prices_count: netCache.bySako.size,
        net_prices_error: netCache.lastError,
        source_generated_at_utc: cache.meta.generated_at_utc,
        cached_at: new Date(cache.fetchedAt).toISOString(),
      });
    }

    if (p === '/api/companies') {
      const counts = {};
      for (const x of cache.items) { const c = x.company || '—'; counts[c] = (counts[c] || 0) + 1; }
      const companies = Object.entries(counts)
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count);
      return sendJSON(res, 200, { ok: true, total: companies.length, companies });
    }

    // أدوية شركة واحدة: /api/companies/:name
    // المطابقة مرنة: تطابق تام بعد التطبيع، ثم احتواء جزئي، ثم اقتراحات عند الفشل
    const coMatch = p.match(/^\/api\/companies\/(.+)$/);
    if (coMatch) {
      const raw = decodeURIComponent(coMatch[1]).trim();
      const key = normName(raw);
      let matched = companyNames().filter((n) => normName(n) === key);
      if (!matched.length) matched = companyNames().filter((n) => normName(n).includes(key));
      if (!matched.length) {
        return sendJSON(res, 404, {
          ok: false, error: 'company_not_found', query: raw, suggestions: suggestCompanies(raw),
        });
      }

      const set = new Set(matched);
      let list = cache.items.filter((x) => set.has(x.company));
      const q = (qp.get('q') || '').trim().toLowerCase();
      if (q) list = list.filter((x) =>
        String(x.name || '').toLowerCase().includes(q) ||
        String(x.nameEn || '').toLowerCase().includes(q) ||
        String(x.barcode || '').toLowerCase().includes(q));

      const all = qp.get('all') === 'true' || qp.get('all') === '1';
      const limit = Math.min(Number(qp.get('limit')) || 100, 1000);
      const offset = Number(qp.get('offset')) || 0;
      const total = list.length;
      const items = (all ? list : list.slice(offset, offset + limit)).map(withNet);
      return sendJSON(res, 200, {
        ok: true, query: raw, matched, total, count: items.length,
        offset: all ? 0 : offset, limit: all ? total : limit, items,
      });
    }

    // منتج واحد بالباركود: /api/products/:barcode  أو  /api/alternatives/:barcode
    const prodMatch = p.match(/^\/api\/products\/(.+)$/);
    if (prodMatch) {
      const bc = decodeURIComponent(prodMatch[1]).replace(/,+$/, '');
      const prod = cache.byBarcode.get(bc);
      if (!prod) return sendJSON(res, 404, { ok: false, error: 'not_found', barcode: bc });
      return sendJSON(res, 200, { ok: true, product: withNet(prod) });
    }

    const altMatch = p.match(/^\/api\/alternatives\/(.+)$/);
    if (altMatch) {
      const bc = decodeURIComponent(altMatch[1]).replace(/,+$/, '');
      const r = matchAlternatives(bc);
      if (!r) return sendJSON(res, 404, { ok: false, error: 'not_found', barcode: bc });
      return sendJSON(res, 200, {
        ok: true, ...r,
        product: withNet(r.product),
        alternatives: r.alternatives.map(withNet),
      });
    }

    // قائمة المنتجات مع الفلترة والتصفّح
    if (p === '/api/products') {
      const q = (qp.get('q') || '').trim().toLowerCase();
      const company = qp.get('company');
      const barcode = qp.get('barcode');
      const all = qp.get('all') === 'true' || qp.get('all') === '1';
      let limit = Math.min(Number(qp.get('limit')) || 100, 1000);
      const offset = Number(qp.get('offset')) || 0;

      let list = cache.items;
      if (barcode) list = list.filter((x) => x.barcode === barcode.replace(/,+$/, ''));
      if (company) list = list.filter((x) => x.company === company);
      if (q) list = list.filter((x) =>
        String(x.name || '').toLowerCase().includes(q) ||
        String(x.nameEn || '').toLowerCase().includes(q) ||
        String(x.barcode || '').toLowerCase().includes(q));

      const total = list.length;
      const items = (all ? list : list.slice(offset, offset + limit)).map(withNet);
      return sendJSON(res, 200, {
        ok: true, total, count: items.length,
        offset: all ? 0 : offset, limit: all ? total : limit, items,
      });
    }

    return sendJSON(res, 404, { ok: false, error: 'route_not_found', path: p });
  } catch (e) {
    return sendJSON(res, 502, { ok: false, error: 'upstream_error', message: e.message });
  }
});

server.listen(PORT, () => {
  console.log(`Pharma Catalog API يعمل على: http://localhost:${PORT}`);
  console.log(`فهرس الـ API: http://localhost:${PORT}/api`);
  // تحميل مسبق للبيانات
  ensureData().then(
    () => console.log(`تم تحميل ${cache.meta.total} دواء في الذاكرة.`),
    (e) => console.error('فشل التحميل المسبق:', e.message)
  );
  // تحميل مسبق لأسعار النت (إن توفّرت الاعتمادات) — يفشل بهدوء
  if (netCredentialsAvailable()) {
    ensureNetPrices().then(
      () => console.log(netCache.lastError
        ? `تعذّر تحميل أسعار النت: ${netCache.lastError}`
        : `تم تحميل ${netCache.bySako.size} سعر نت في الذاكرة.`),
      (e) => console.error('فشل تحميل أسعار النت:', e.message)
    );
  } else {
    console.log('أسعار النت: معطّلة (لا توجد اعتمادات). زوّد PHARMA_USERNAME/PHARMA_PASSWORD أو PHARMA_ACCESS_TOKEN.');
  }
});
