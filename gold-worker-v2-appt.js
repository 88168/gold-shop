/**
 * 金价代理 Worker v2（2026-12-08，在 v1 基础上加预约单通知中转）
 * 独立 Worker，绑定自定义域名 gold.750319.xyz。
 *
 * v1 金价部分（原样保留，一个字没改）：
 * GET / 或 /gold → 返回四种贵金属美元价 + 美元兑离岸人民币汇率（JSON）。
 * 上游：gold-api.com（免 key，XAU/XAG/XPT/XPD，美元/盎司，约 30 秒更新一次）
 *      + open.er-api.com（免 key，USD → CNH 汇率）。
 * Worker 侧缓存 10 秒防刷（caches.default），页面 5 秒轮询一次也不会打爆上游。
 * 失败返回 502 + {error}，页面沿用 finance_ticker 备用。
 * 返回字段（美元价是每盎司，汇率是 USDCNH；元/克换算仍由页面按 CHEN168 V1
 * 公式做：美元价 × (汇率 ÷ 31.1034768) × (1+溢价%) + 固定加价）。
 * 注意：gold-api 不给当日最高/最低，high/low 为空，页面仍用 finance_ticker 的。
 *
 * v2 新增预约单中转（网页版 shop.750319.xyz 是纯静态站、没有后台，
 * 预约以前只存在顾客手机浏览器 localStorage 里，店里收不到；现在走这个
 * Worker 中转，和网页预览 artifact 一样的效果）：
 * POST /appt → 接顾客提交的预约，生成订单编号、存 KV、发微信推送、发邮件（免鉴权）。
 * GET  /appt-auth → 校验管理员口令，供网页登录时验证（须带 Authorization: Bearer 口令）。
 * GET  /appt-list → 返回 KV 里全部预约单（管理员接口，须带 Authorization: Bearer 口令）。
 * POST /appt-settings → 接管理员在设置里填的通知地址（SendKey、收件邮箱），存 KV
 *                      （管理员接口，须带 Authorization: Bearer 口令）。
 * （2026-12-08 多人接收：通知地址改成数组，SendKey 和收件邮箱都可以加多个；
 *  /appt-settings 同时兼容老格式的单个字符串，不报错、不丢。）
 *
 * v2 需要的绑定和 secret（部署前配好，见同目录 DEPLOY-APPT.md）：
 * - KV 命名空间绑定，变量名 APPT_KV（Worker → Settings → Variables →
 *   KV Namespace Bindings；没有这个绑定，/appt 会返回 500，页面退回本地保存）。
 *   KV 里存三样东西：预约单（appt:order:<单号>）、每天的序号
 *   （appt:seq:<日期>）、管理员填的通知地址（appt:settings）。
 * - 两个 secret：RESEND_API_KEY（Resend 的 API Key，发邮件用）和
 *   ADMIN_TOKEN（管理员口令，部署时由店主在 Cloudflare 里设置；网页登录、
 *   保存通知地址、查看云端预约汇总时都用它校验。未设置 ADMIN_TOKEN 时，
 *   管理员接口一律拒绝，不会放行）。SendKey 和收件邮箱不用配 secret：
 *   管理员在网页版“管理员设置”里填，保存时页面调 POST /appt-settings
 *   同步到 KV，顾客下单时 Worker 再从 KV 里读出来用。管理员没填就
 *   不推、不发，只存预约单、照常返回订单编号，不报错、不拦着顾客。
 *
 * 部署（覆盖已有的 gold Worker，不用新建）：
 * 1. 打开 https://dash.cloudflare.com → Workers & Pages → 点进 gold Worker
 *    → 右上角 Edit code，把这段代码全文粘贴进去，点 Deploy。
 * 2. 同一 Worker → Settings → Variables：先绑 KV（KV Namespace Bindings，
 *    变量名 APPT_KV），再加 secret RESEND_API_KEY 和 ADMIN_TOKEN（Add variable
 *    → 勾 Encrypt）。ADMIN_TOKEN 就是店主以后在网页登录管理员设置时输入的口令，
 *    务必在部署本版 Worker 前先设好；SendKey 和收件邮箱不用在这里配，
 *    管理员登录后在网页设置里填。
 * 3. 验证：打开 https://gold.750319.xyz/ 仍出 JSON（金价没坏）；再按
 *    DEPLOY-APPT.md 里的方法测一单 /appt。
 */

const GOLD_CACHE_KEY = 'https://gold.750319.xyz/__cache/gold-v1';
const GOLD_CACHE_TTL_MS = 10_000;
const GOLD_TIMEOUT_MS = 8000;

function cachesAvailable() {
  return typeof caches !== 'undefined' && caches.default &&
    typeof caches.default.match === 'function' &&
    typeof caches.default.put === 'function';
}

async function cacheTextGet(key) {
  if (!cachesAvailable()) return null;
  try {
    const r = await caches.default.match(key);
    if (!r) return null;
    return await r.text();
  } catch { return null; }
}

async function cacheTextPut(key, text) {
  if (!cachesAvailable()) return;
  try {
    await caches.default.put(key,
      new Response(text, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=86400' } }));
  } catch (e) {
    console.log('gold cache put failed: ' + (e && e.message ? e.message : e));
  }
}

async function fetchGoldJson(url) {
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'gold-proxy/1.0' },
      signal: AbortSignal.timeout(GOLD_TIMEOUT_MS),
    });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

async function handleGold() {
  // 10 秒内直接给缓存，不打上游
  try {
    const cachedText = await cacheTextGet(GOLD_CACHE_KEY);
    if (cachedText) {
      const cached = JSON.parse(cachedText);
      if (cached && cached.fetched_at && (Date.now() - Date.parse(cached.fetched_at) < GOLD_CACHE_TTL_MS)) {
        return new Response(cachedText, {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*' },
        });
      }
    }
  } catch {}
  const [xau, xag, xpt, xpd, fx] = await Promise.all([
    fetchGoldJson('https://api.gold-api.com/price/XAU'),
    fetchGoldJson('https://api.gold-api.com/price/XAG'),
    fetchGoldJson('https://api.gold-api.com/price/XPT'),
    fetchGoldJson('https://api.gold-api.com/price/XPD'),
    fetchGoldJson('https://open.er-api.com/v6/latest/USD'),
  ]);
  if (!xau || typeof xau.price !== 'number') {
    return new Response(JSON.stringify({ error: 'gold upstream error' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
    });
  }
  const rate = fx && fx.rates && typeof fx.rates.CNH === 'number' ? fx.rates.CNH : null;
  const body = JSON.stringify({
    gold_usd: xau.price,
    silver_usd: xag && typeof xag.price === 'number' ? xag.price : null,
    platinum_usd: xpt && typeof xpt.price === 'number' ? xpt.price : null,
    palladium_usd: xpd && typeof xpd.price === 'number' ? xpd.price : null,
    gold_high: null,   // gold-api 不给当日最高/最低，页面用 finance_ticker 的
    gold_low: null,
    rate: rate,   // USDCNH
    rate_source: rate ? 'ExchangeRate-API' : null,
    source: 'gold-api.com',
    as_of: xau.updatedAt || null,   // 上游报价时间
    fetched_at: new Date().toISOString(),
  });
  try { await cacheTextPut(GOLD_CACHE_KEY, body); } catch {}
  return new Response(body, {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*' },
  });
}

// ================= v2 新增：预约单中转 =================

const APPT_ALLOWED_ORIGIN = 'https://shop.750319.xyz';
const APPT_TIMEOUT_MS = 8000;

// 顾客站跨域调预约接口用的 CORS 头。只放 shop.750319.xyz，不要改成 *。
// 管理员接口另有 Bearer 口令校验；CORS 只是浏览器跨域限制，不能代替鉴权。
function apptCorsHeaders() {
  return {
    'Access-Control-Allow-Origin': APPT_ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  };
}

function apptJson(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign(
      { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' },
      apptCorsHeaders(),
    ),
  });
}

// 管理员口令校验：口令只放在 Cloudflare secret ADMIN_TOKEN 里，代码和 KV 都不存。
// 未设置 ADMIN_TOKEN 时 fail closed，管理员接口一律拒绝。
function timingSafeEqualText(a, b) {
  var aBytes = new TextEncoder().encode(String(a));
  var bBytes = new TextEncoder().encode(String(b));
  if (aBytes.length === 0 || bBytes.length === 0) return false;
  var diff = aBytes.length ^ bBytes.length;
  var len = Math.max(aBytes.length, bBytes.length);
  for (var i = 0; i < len; i++) {
    diff |= aBytes[i % aBytes.length] ^ bBytes[i % bBytes.length];
  }
  return diff === 0;
}

function isAdminAuthorized(request, env) {
  var expected = env && typeof env.ADMIN_TOKEN === 'string' ? env.ADMIN_TOKEN : '';
  if (!expected) return false;
  var header = request.headers.get('Authorization') || '';
  var match = /^Bearer[ \t]+(.+)$/i.exec(header.trim());
  if (!match) return false;
  return timingSafeEqualText(match[1], expected);
}

function requireAdmin(request, env) {
  if (isAdminAuthorized(request, env)) return null;
  return apptJson({ ok: false, error: 'unauthorized' }, 401);
}

function handleApptAuth(request, env) {
  var denied = requireAdmin(request, env);
  if (denied) return denied;
  return apptJson({ ok: true });
}

function pad3(n) {
  var s = String(n);
  while (s.length < 3) s = '0' + s;
  return s;
}

// 当天（北京时间）的 YYYYMMDD，供订单编号用。Worker 的 Date 是 UTC，+8 小时才是北京时间。
function shanghaiDateKey(d) {
  var t = new Date(d.getTime() + 8 * 60 * 60 * 1000);
  var y = t.getUTCFullYear();
  var m = String(t.getUTCMonth() + 1).padStart(2, '0');
  var day = String(t.getUTCDate()).padStart(2, '0');
  return '' + y + m + day;
}

function cleanStr(v) {
  return (v === undefined || v === null) ? '' : String(v).trim();
}

// 通知地址归一化成数组：新格式就是数组；老格式是单个字符串，当成一个元素的数组。
// 去空、去重。兼容老页面只发单个 sendKey/notifyEmail 的情况，不报错、不丢。
function toStrArray(v) {
  var out = [];
  if (Array.isArray(v)) {
    v.forEach(function (x) {
      var t = cleanStr(x);
      if (t && out.indexOf(t) < 0) out.push(t);
    });
  } else {
    var s = cleanStr(v);
    if (s) out.push(s);
  }
  return out;
}

// 订单编号：预约日期 YYYYMMDD + 当天序号（每天从 001 起）。
// 序号存在 KV 里：appt:seq:20261208 → 最后一个已用序号。
// 注意 KV 的读-改-写不是原子的：同一秒两单同时进来可能算出同一个序号，
// 下面用“单号已存在就重试”挡了一下，仍有极小概率撞号（小店一天几单，
// 实际撞不上的概率很高）。真要严格不重号得用 Durable Object，见 DEPLOY-APPT.md 待确认。
async function nextOrderNo(kv, dateKey) {
  var seqKey = 'appt:seq:' + dateKey;
  for (var attempt = 0; attempt < 5; attempt++) {
    var cur = await kv.get(seqKey);
    var next = (parseInt(cur || '0', 10) || 0) + 1;
    var orderNo = dateKey + '-' + pad3(next);
    var exists = await kv.get('appt:order:' + orderNo);
    if (exists) {
      // 序号已被占用（并发），把计数器推到这个序号再重试
      await kv.put(seqKey, String(next));
      continue;
    }
    return { orderNo: orderNo, seq: next, seqKey: seqKey };
  }
  // 5 次都撞号（几乎不可能）：用时间戳后 6 位兜底，保证不丢单
  return { orderNo: dateKey + '-' + String(Date.now()).slice(-6), seq: null, seqKey: seqKey };
}

// Server酱 Turbo 推送：POST https://sctapi.ftqq.com/<SendKey>.send，
// 表单体 title + desp。SendKey 原样放 URL 路径里，绝不能 URL 编码
// （编了码 Server酱就报 400 错误的 Key）。8 秒超时，失败只记日志、不抛错。
async function sendServerChanPush(sendKey, orderNo, rec) {
  try {
    var title = '新预约单 ' + orderNo;
    var desp = '订单编号：' + orderNo +
      '\n\n事项：' + (rec.service || '未填') +
      '\n预约时间：' + (rec.date || '未填') + ' ' + (rec.time || '') +
      '\n姓名：' + (rec.name || '未填') +
      '\n电话：' + (rec.phone || '未填') +
      (rec.note ? '\n备注：' + rec.note : '');
    var url = 'https://sctapi.ftqq.com/' + sendKey + '.send';
    var r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ title: title, desp: desp }).toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(APPT_TIMEOUT_MS),
    });
    var j = null;
    try { j = await r.json(); } catch (e) { /* Server酱偶尔回非 JSON，只记状态码 */ }
    if (!r.ok || !j || j.code !== 0) {
      console.log('appt push failed: http ' + r.status + ' ' + JSON.stringify(j));
    }
  } catch (e) {
    console.log('appt push error: ' + (e && e.message ? e.message : e));
  }
}

// Resend 发邮件：POST https://api.resend.com/emails。
// 发件人先用 Resend 默认 onboarding@resend.dev；正式用要去 Resend 验证
// 750319.xyz 发件域名，再把 from 改成自己的域名邮箱（见 DEPLOY-APPT.md）。
// 注意：据 Resend 规则，onboarding 发件人只能发给注册用的那个邮箱，
// 收件邮箱如果不是注册邮箱可能 403，届时必须先验证域名再发。
// toEmails 是收件邮箱数组，一次发给多人；8 秒超时，失败只记日志、不抛错。
async function sendApptEmail(apiKey, toEmails, orderNo, rec) {
  try {
    var text = '订单编号：' + orderNo +
      '\n事项：' + (rec.service || '未填') +
      '\n预约时间：' + (rec.date || '未填') + ' ' + (rec.time || '') +
      '\n姓名：' + (rec.name || '未填') +
      '\n电话：' + (rec.phone || '未填') +
      (rec.note ? '\n备注：' + rec.note : '') +
      '\n提交时间：' + (rec.createdAt || '');
    var r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: '金店预约单 <onboarding@resend.dev>',
        to: toEmails,
        subject: '新预约单 ' + orderNo,
        text: text,
      }),
      signal: AbortSignal.timeout(APPT_TIMEOUT_MS),
    });
    if (!r.ok) {
      var t = '';
      try { t = await r.text(); } catch (e) {}
      console.log('appt email failed: http ' + r.status + ' ' + t.slice(0, 300));
    }
  } catch (e) {
    console.log('appt email error: ' + (e && e.message ? e.message : e));
  }
}

async function handleAppt(request, env, ctx) {
  // KV 是硬需求：没绑 APPT_KV 就存不了单、编不了号，直接 500，
  // 页面收到非 200 会退回本地保存、单号显示“待同步”，不拦顾客下单。
  if (!env || !env.APPT_KV) {
    return apptJson({ ok: false, error: 'APPT_KV not bound' }, 500);
  }
  var body = null;
  try { body = await request.json(); } catch (e) { body = null; }
  if (!body || typeof body !== 'object') {
    return apptJson({ ok: false, error: 'bad json' }, 400);
  }
  var name = cleanStr(body.name);
  var phone = cleanStr(body.phone);
  if (!name || !phone) {
    return apptJson({ ok: false, error: 'missing name/phone' }, 400);
  }
  // 编号按预约日期分组；顾客没填日期（页面默认填今天，极少为空）就按今天编。
  var dateKey = /^\d{4}-\d{2}-\d{2}$/.test(cleanStr(body.date))
    ? cleanStr(body.date).replace(/-/g, '')
    : shanghaiDateKey(new Date());
  var rec = {
    service: cleanStr(body.service),
    date: cleanStr(body.date) || shanghaiDateKey(new Date()).replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3'),
    time: cleanStr(body.time),
    name: name,
    phone: phone,
    note: cleanStr(body.note),
    createdAt: new Date().toISOString(),
  };
  var numbered = await nextOrderNo(env.APPT_KV, dateKey);
  rec.orderNo = numbered.orderNo;
  // 先存 KV、再返回编号；推送和邮件走 waitUntil 在后台发，不拖顾客的响应，
  // 失败也不影响这次返回（页面已经拿到编号、本地也保存了）。
  try {
    await env.APPT_KV.put('appt:order:' + rec.orderNo, JSON.stringify(rec));
    if (numbered.seq !== null) {
      await env.APPT_KV.put(numbered.seqKey, String(numbered.seq));
    }
  } catch (e) {
    console.log('appt kv put failed: ' + (e && e.message ? e.message : e));
    return apptJson({ ok: false, error: 'kv write failed' }, 500);
  }
  // 通知地址从 KV 里读（管理员在网页设置里填、保存时同步进来，key 是 appt:settings）。
  // 新格式是数组（sendKeys、notifyEmails，可加多人）；老格式是单个字符串
  // （sendKey、notifyEmail），读的时候兼容：单个字符串当成一个元素的数组。
  // 没填就不推、不发；读 KV 失败也当没填处理，绝不影响这次返回。
  var notify = (async function () {
    var settings = null;
    try { settings = await env.APPT_KV.get('appt:settings', 'json'); } catch (e) {}
    var sendKeys = toStrArray(settings ? (settings.sendKeys !== undefined ? settings.sendKeys : settings.sendKey) : null);
    var notifyEmails = toStrArray(settings ? (settings.notifyEmails !== undefined ? settings.notifyEmails : settings.notifyEmail) : null);
    var jobs = [];
    // 每个 SendKey 单独发一条推送；某一个发失败只记日志（sendServerChanPush
    // 内部已吞掉异常），继续发其他的，不影响预约单保存和返回编号。
    sendKeys.forEach(function (k) { jobs.push(sendServerChanPush(k, rec.orderNo, rec)); });
    if (env.RESEND_API_KEY && notifyEmails.length) {
      jobs.push(sendApptEmail(env.RESEND_API_KEY, notifyEmails, rec.orderNo, rec));
    }
    if (jobs.length) await Promise.allSettled(jobs);
  })();
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(notify);
  } else {
    await notify;
  }
  return apptJson({ ok: true, orderNo: rec.orderNo });
}

// 管理员在网页设置里填好 SendKey 和收件邮箱、点保存后，页面调这个接口把
// 通知地址同步到 KV（key 是 appt:settings），顾客下单时 Worker 再从这读。
// 新格式是数组（sendKeys、notifyEmails，都可以加多人）；老格式是单个字符串
// （sendKey、notifyEmail），也兼容：单个字符串当成一个元素的数组，不报错、不丢。
// 存的时候同时写一份单数字段（sendKey、notifyEmail，取数组第一个），方便回滚到老版本。
// 这是管理员接口：必须带 Authorization: Bearer <ADMIN_TOKEN>，口令不对或
// Cloudflare 未设置 ADMIN_TOKEN 时直接 401，防止陌生人覆盖通知接收人。
// SendKey 以明文存 KV 是设计使然：Worker 调 Server酱必须用原始 Key。
async function handleApptSettings(request, env) {
  var denied = requireAdmin(request, env);
  if (denied) return denied;
  if (!env || !env.APPT_KV) {
    return apptJson({ ok: false, error: 'APPT_KV not bound' }, 500);
  }
  var body = null;
  try { body = await request.json(); } catch (e) { body = null; }
  if (!body || typeof body !== 'object') {
    return apptJson({ ok: false, error: 'bad json' }, 400);
  }
  var sendKeys = toStrArray(body.sendKeys !== undefined ? body.sendKeys : body.sendKey);
  var notifyEmails = toStrArray(body.notifyEmails !== undefined ? body.notifyEmails : body.notifyEmail);
  var settings = {
    sendKeys: sendKeys,
    notifyEmails: notifyEmails,
    sendKey: sendKeys[0] || '',
    notifyEmail: notifyEmails[0] || '',
    updatedAt: new Date().toISOString(),
  };
  try {
    await env.APPT_KV.put('appt:settings', JSON.stringify(settings));
  } catch (e) {
    console.log('appt settings put failed: ' + (e && e.message ? e.message : e));
    return apptJson({ ok: false, error: 'kv write failed' }, 500);
  }
  return apptJson({ ok: true, sendKeyCount: sendKeys.length, notifyEmailCount: notifyEmails.length, hasSendKey: sendKeys.length > 0, hasNotifyEmail: notifyEmails.length > 0 });
}

async function handleApptList(request, env) {
  // 这是管理员接口：预约含顾客姓名电话，必须带 Authorization: Bearer
  // <ADMIN_TOKEN>；口令不对或未设置 ADMIN_TOKEN 时直接 401。
  var denied = requireAdmin(request, env);
  if (denied) return denied;
  if (!env || !env.APPT_KV) {
    return apptJson({ ok: false, error: 'APPT_KV not bound' }, 500);
  }
  try {
    var listed = await env.APPT_KV.list({ prefix: 'appt:order:' });
    var keys = (listed && listed.keys) || [];
    var values = await Promise.all(keys.map(function (k) { return env.APPT_KV.get(k.name, 'json'); }));
    var orders = values.filter(function (v) { return v && v.orderNo; });
    orders.sort(function (a, b) { return String(b.orderNo).localeCompare(String(a.orderNo)); });
    return apptJson({ ok: true, count: orders.length, orders: orders });
  } catch (e) {
    console.log('appt list failed: ' + (e && e.message ? e.message : e));
    return apptJson({ ok: false, error: 'kv list failed' }, 500);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // 浏览器跨域 POST 前会先发 OPTIONS 预检，先回正确的 Allow 头
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: apptCorsHeaders() });
    }
    if (url.pathname === '/' || url.pathname === '/gold') return handleGold();
    if (url.pathname === '/appt' && request.method === 'POST') return handleAppt(request, env, ctx);
    if (url.pathname === '/appt-auth' && request.method === 'GET') return handleApptAuth(request, env);
    if (url.pathname === '/appt-settings' && request.method === 'POST') return handleApptSettings(request, env);
    if (url.pathname === '/appt-list' && request.method === 'GET') return handleApptList(request, env);
    return new Response('Not Found\n', { status: 404 });
  },
};
