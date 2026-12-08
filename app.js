'use strict';
/* 金店实物行情 · 独立静态网页版（不依赖任何服务端，三个文件即用）
 * 逻辑复用小程序 v2（~/workspace/gold-shop-miniprogram/config.js）：
 *   定价公式、价格源（主源自有代理 gold.750319.xyz，拉不到回退 gold-api + er-api）、
 *   默认配置、管理员密码 SHA-256 实现。
 * 定价模式：店价 = 实时基础价 + 加减数
 *   实时基础价（人民币/克）= 国际金价 × (汇率 / 31.1034768) × (1 + 溢价%/100) + 固定加价
 *   （Chen168 V1 指标 RMB() 函数）
 * 不走微信支付：下单、预约在本页完成，到店付款或银行转账。
 */

// ---------- 默认配置（与网页版 / 小程序 v2 一致） ----------
var GOLD_OUNCE = 31.1034768; // 每盎司克数，V1 #define GOLD_OUNCE 31.1034768（原值，勿改）
var DEFAULT_RATE = 6.67;     // 汇率取不到时用的默认值（V1 里 汇率值 的默认值）
var DEFAULT_REFRESH_SECONDS = 5;
var PROXY_URL = 'https://gold.750319.xyz/';        // 主源：自有金价代理，一次拿到金价 + 汇率
var APPT_API_URL = 'https://gold.750319.xyz/appt';      // 预约中转：提交预约、拿订单编号、发推送和邮件
var APPT_SETTINGS_URL = 'https://gold.750319.xyz/appt-settings'; // 通知地址同步：管理员保存设置时把 SendKey 和邮箱发给 Worker 存 KV
var APPT_LIST_URL = 'https://gold.750319.xyz/appt-list'; // 云端预约汇总：拉全部预约单
var XAU_URL = 'https://api.gold-api.com/price/XAU'; // 备用：国际金价
var FX_URL = 'https://open.er-api.com/v6/latest/USD'; // 备用：美元汇率

// 融通金参考价（2026-12-07 06:12 截图快照）：只作实时行情拉取失败时的兜底
var REF_PRICES = [{ name: '黄金', buyback: '810.11', sell: '813.11', high: '813.11', low: '812.96' }];
// 本店加减数（人民币/克）：销售 +30、回购 -10（网页版现状）
var ADJUST = [{ name: '黄金', sellAdj: 30, buyAdj: -10 }];
// 换算参数：溢价 0%；固定加价 -3 是网页版当前值，需店主确认是有意定价还是误填，切勿擅自改回
var PREMIUM_PCT = 0;
var FIXED_MARKUP = -3;

var DEFAULT_PRODUCTS = [
  { label: '千足金', ratio: 0.999 },
  { label: '足金', ratio: 0.99 },
  { label: '22K', ratio: 0.916 },
  { label: '18K', ratio: 0.75 },
  { label: '14K', ratio: 0.585 },
  { label: '黄金金条', ratio: 0.999 }
];
var DEFAULT_SERVICES = ['预约定制加工', '个性定制', '加工 / 改款 / 维修', '贵金属回收', '购买金银', '行情咨询'];
var DEFAULT_TEXTS = {
  mainTitle: '实物行情',
  calcTitle: '价格预算',
  apptTitle: '业务预约',
  addressTitle: '店铺地址',
  pricingNote: '销售想比基础价高就填正数（例如 +5），回购想比基础价低就填负数（例如 -3），同价填 0。基础价 = 国际金价 ÷ 31.1035 × 汇率，按设置的刷新间隔自动刷新。',
  boardNote: '单位：人民币/克 · 店价 = 实时金价换算 + 加减数',
  calcNote: '买入按销售价、回收按回购价算，金额 = 克重 × 单价 × 含量，不含工费，以到店实际成交价为准',
  apptNote: '预约成功后请到店确认，或致电门店。',
  addressNote: ''
};
var DEFAULT_DISPLAY = {
  showHighLow: true,      // 金价最高/最低
  showPriceHighLow: true, // 牌价高/低列
  showCalc: true,         // 价格预算
  showAppt: true,         // 业务预约
  showAddress: true       // 店铺地址
};
var SHOP_CONFIG = {
  shopName: '金禧金饰珠宝',
  address: '桓仁金禧金饰珠宝（原88裤行）',
  phone: '',   // 店主还没给，留空
  wechat: ''   // 店主还没给，留空
};
var APPT_TIMES = ['上午 9:00–12:00', '下午 13:00–17:00', '晚上 18:00–20:00'];
// 当日最高/最低兜底值（代理和 gold-api 都不给当日高/低，先用这组起步，突破自动扩展，不编造）
var FALLBACK_INTL = { price: '3795.53', high: '3797.20', low: '3630.00' };

var STORAGE_KEY = 'goldShopConfig';       // 店铺设置（浏览器 localStorage）
var ADMIN_KEY = 'goldShopAdminPwd';       // 管理员密码（只存盐 + 哈希）
var APPTS_KEY = 'goldShopAppointments';   // 本机预约记录

// ---------- SHA-256（纯 JS 实现，与小程序 v2 同款，已用 Node crypto 对照验证） ----------
function sha256Hex(input) {
  var bytes = [];
  for (var i = 0; i < input.length; i++) {
    var code = input.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff) {
      var hi = code;
      var lo = input.charCodeAt(++i);
      var cp = 0x10000 + ((hi - 0xd800) << 10) + (lo - 0xdc00);
      bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  var K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  var rotr = function (x, n) { return (x >>> n) | (x << (32 - n)); };
  var bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  var hiLen = Math.floor(bitLen / 0x100000000);
  var loLen = bitLen >>> 0;
  bytes.push((hiLen >>> 24) & 0xff, (hiLen >>> 16) & 0xff, (hiLen >>> 8) & 0xff, hiLen & 0xff,
    (loLen >>> 24) & 0xff, (loLen >>> 16) & 0xff, (loLen >>> 8) & 0xff, loLen & 0xff);
  var w = new Array(64);
  for (var b = 0; b < bytes.length; b += 64) {
    for (var t = 0; t < 16; t++) {
      w[t] = (bytes[b + t * 4] << 24) | (bytes[b + t * 4 + 1] << 16) | (bytes[b + t * 4 + 2] << 8) | bytes[b + t * 4 + 3];
    }
    for (var t2 = 16; t2 < 64; t2++) {
      var s0 = rotr(w[t2 - 15], 7) ^ rotr(w[t2 - 15], 18) ^ (w[t2 - 15] >>> 3);
      var s1 = rotr(w[t2 - 2], 17) ^ rotr(w[t2 - 2], 19) ^ (w[t2 - 2] >>> 10);
      w[t2] = (w[t2 - 16] + s0 + w[t2 - 7] + s1) | 0;
    }
    var a = H[0], bb = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (var t3 = 0; t3 < 64; t3++) {
      var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      var ch = (e & f) ^ (~e & g);
      var temp1 = (h + S1 + ch + K[t3] + w[t3]) | 0;
      var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      var maj = (a & bb) ^ (a & c) ^ (bb & c);
      var temp2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + temp1) | 0; d = c; c = bb; bb = a; a = (temp1 + temp2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + bb) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }
  var out = '';
  for (var i2 = 0; i2 < 8; i2++) out += ('00000000' + (H[i2] >>> 0).toString(16)).slice(-8);
  return out;
}

function makeSalt() {
  var s = Date.now().toString(16);
  var chars = '0123456789abcdef';
  if (window.crypto && window.crypto.getRandomValues) {
    var arr = new Uint8Array(8);
    window.crypto.getRandomValues(arr);
    for (var i = 0; i < arr.length; i++) s += chars[arr[i] % 16];
  } else {
    for (var j = 0; j < 16; j++) s += chars[Math.floor(Math.random() * 16)];
  }
  return s;
}
function hashAdminPassword(pwd, salt) { return sha256Hex(String(salt) + ':' + String(pwd)); }
function readAdminRecord() {
  try { var rec = JSON.parse(localStorage.getItem(ADMIN_KEY) || 'null'); return (rec && rec.salt && rec.hash) ? rec : null; }
  catch (e) { return null; }
}
function hasAdminPassword() { return !!readAdminRecord(); }
function setAdminPassword(pwd) {
  try {
    var salt = makeSalt();
    localStorage.setItem(ADMIN_KEY, JSON.stringify({ salt: salt, hash: hashAdminPassword(pwd, salt) }));
    return true;
  } catch (e) { return false; }
}
function verifyAdminPassword(pwd) {
  var rec = readAdminRecord();
  if (!rec) return false;
  return hashAdminPassword(pwd, rec.salt) === rec.hash;
}
function changeAdminPassword(oldPwd, newPwd) {
  if (!verifyAdminPassword(oldPwd)) return false;
  return setAdminPassword(newPwd);
}

// ---------- 配置读写（localStorage） ----------
function parsePurityRatio(v) {
  var n = parseFloat(v);
  if (isNaN(n) || n <= 0) return null;
  var f = n > 1 ? n / 1000 : n;
  if (f <= 0 || f > 1) return null;
  return Math.round(f * 1000) / 1000;
}
function resolveProducts(savedProducts) {
  var list = [];
  if (Array.isArray(savedProducts)) {
    savedProducts.forEach(function (p) {
      if (!p || typeof p.label !== 'string') return;
      var label = p.label.trim();
      if (!label || label.length > 30) return;
      var ratio = parsePurityRatio(p.ratio);
      if (ratio === null) return;
      if (list.some(function (x) { return x.label === label; })) return;
      list.push({ label: label, ratio: ratio });
    });
  }
  if (list.length === 0) list = DEFAULT_PRODUCTS.map(function (p) { return { label: p.label, ratio: p.ratio }; });
  return list;
}
function resolveServices(saved) {
  if (!Array.isArray(saved)) return DEFAULT_SERVICES.slice();
  var out = [];
  saved.forEach(function (s) {
    if (typeof s !== 'string') return;
    var t = s.trim();
    if (!t || t.length > 30 || out.indexOf(t) >= 0) return;
    out.push(t);
  });
  if (out.length === 0 || out.length > 20) return DEFAULT_SERVICES.slice();
  return out;
}
function resolveTexts(saved) {
  var out = {};
  var titleKeys = ['mainTitle', 'calcTitle', 'apptTitle', 'addressTitle'];
  Object.keys(DEFAULT_TEXTS).forEach(function (k) {
    var v = (saved && typeof saved[k] === 'string') ? saved[k] : null;
    if (v === null) { out[k] = DEFAULT_TEXTS[k]; return; }
    out[k] = (titleKeys.indexOf(k) >= 0) ? (v.trim() || DEFAULT_TEXTS[k]) : v.trim();
  });
  return out;
}
function resolveDisplay(saved) {
  var out = {};
  Object.keys(DEFAULT_DISPLAY).forEach(function (k) {
    out[k] = (saved && typeof saved[k] === 'boolean') ? saved[k] : DEFAULT_DISPLAY[k];
  });
  return out;
}
function resolveRefreshSeconds(saved) {
  var n = parseInt(saved, 10);
  if (isNaN(n)) return DEFAULT_REFRESH_SECONDS;
  if (n < 5) return 5;
  if (n > 3600) return 3600;
  return n;
}
function defaultConfig() {
  return {
    shopName: SHOP_CONFIG.shopName,
    address: SHOP_CONFIG.address,
    phone: SHOP_CONFIG.phone,
    wechat: SHOP_CONFIG.wechat,
    premiumPct: PREMIUM_PCT,
    fixedMarkup: FIXED_MARKUP,
    adjust: ADJUST.map(function (a) { return { name: a.name, sellAdj: a.sellAdj, buyAdj: a.buyAdj }; }),
    products: DEFAULT_PRODUCTS.map(function (p) { return { label: p.label, ratio: p.ratio }; }),
    services: DEFAULT_SERVICES.slice(),
    texts: Object.assign({}, DEFAULT_TEXTS),
    display: Object.assign({}, DEFAULT_DISPLAY),
    refreshSeconds: DEFAULT_REFRESH_SECONDS,
    // 预约通知地址：管理员在设置里填（默认留空，和网页预览一样），
    // 保存时同步到 Worker 的 KV 里，顾客下单时 Worker 用它发推送和邮件。
    // 恢复默认时保留这两项（和网页预览一致）。
    apptPushSendKey: '',
    apptNotifyEmail: ''
  };
}
function loadEffectiveConfig() {
  var cfg = defaultConfig();
  try {
    var saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (saved && typeof saved === 'object') {
      cfg.shopName = (saved.shopName || '').trim() || SHOP_CONFIG.shopName;
      cfg.address = (saved.address || '').trim();
      cfg.phone = (saved.phone || '').trim();
      cfg.wechat = (saved.wechat || '').trim();
      if (typeof saved.premiumPct === 'number' && !isNaN(saved.premiumPct)) cfg.premiumPct = saved.premiumPct;
      if (typeof saved.fixedMarkup === 'number' && !isNaN(saved.fixedMarkup)) cfg.fixedMarkup = saved.fixedMarkup;
      if (Array.isArray(saved.adjust)) {
        var g = saved.adjust.find(function (a) { return a && a.name === '黄金'; });
        if (g) cfg.adjust = [{ name: '黄金', sellAdj: Number(g.sellAdj) || 0, buyAdj: Number(g.buyAdj) || 0 }];
      }
      cfg.products = resolveProducts(saved.products);
      cfg.services = resolveServices(saved.services);
      cfg.texts = resolveTexts(saved.texts);
      cfg.display = resolveDisplay(saved.display);
      cfg.refreshSeconds = resolveRefreshSeconds(saved.refreshSeconds);
      cfg.apptPushSendKey = (saved.apptPushSendKey || '').trim();
      cfg.apptNotifyEmail = (saved.apptNotifyEmail || '').trim();
    }
  } catch (e) { /* 读缓存失败用默认配置 */ }
  return cfg;
}
function saveConfig(cfg) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg)); return true; }
  catch (e) { return false; }
}

// ---------- 定价公式（Chen168 V1 RMB()） ----------
function xauUsdToRmbPerGram(xauUsd, usdCny, premiumPct, fixedMarkup) {
  var x = Number(xauUsd);
  var r = Number(usdCny);
  if (!x || x <= 0 || !r || r <= 0) return null;
  var p = (premiumPct === undefined || premiumPct === null) ? PREMIUM_PCT : Number(premiumPct);
  var f = (fixedMarkup === undefined || fixedMarkup === null) ? FIXED_MARKUP : Number(fixedMarkup);
  var pp = isNaN(p) ? 0 : p;
  var ff = isNaN(f) ? 0 : f;
  return Math.round((x * (r / GOLD_OUNCE) * (1 + pp / 100) + ff) * 100) / 100;
}
function decimalsOf(str) {
  var i = String(str).indexOf('.');
  return i < 0 ? 0 : String(str).length - i - 1;
}
// 店价 = 基础价 + 加减数；baseEntry 是一行基础价（buyback/sell 都是基础价）
function computePrices(baseEntry, adjust) {
  var a = (adjust && adjust[0]) || { sellAdj: 0, buyAdj: 0 };
  var sellAdj = Number(a.sellAdj) || 0;
  var buyAdj = Number(a.buyAdj) || 0;
  return {
    name: '黄金',
    buyback: (parseFloat(baseEntry.buyback) + buyAdj).toFixed(decimalsOf(baseEntry.buyback)),
    sell: (parseFloat(baseEntry.sell) + sellAdj).toFixed(decimalsOf(baseEntry.sell)),
    high: baseEntry.high,
    low: baseEntry.low,
    refBuyback: baseEntry.buyback,
    refSell: baseEntry.sell
  };
}

// ---------- 价格源：主源自有代理，拉不到回退 gold-api + er-api ----------
function fetchWithTimeout(url, ms, options) {
  var ctrl = new AbortController();
  var timer = setTimeout(function () { ctrl.abort(); }, ms);
  var opts = Object.assign({}, options || {}, { signal: ctrl.signal });
  return fetch(url, opts).finally(function () { clearTimeout(timer); });
}
async function fetchLiveBaseData() {
  var premiumPct = cfg.premiumPct;
  var fixedMarkup = cfg.fixedMarkup;
  // 主源：https://gold.750319.xyz/（一次拿到金价 + 汇率）
  try {
    var r = await fetchWithTimeout(PROXY_URL, 8000);
    if (r.ok) {
      var d = await r.json();
      var xau = Number(d && d.gold_usd);
      if (xau > 0) {
        var rate = Number(d && d.rate);
        var okRate = rate > 1 && rate < 15;
        var finalRate = okRate ? rate : DEFAULT_RATE;
        var finalSource = okRate ? 'USDCNH' : '默认(' + DEFAULT_RATE.toFixed(2) + ')';
        var base = xauUsdToRmbPerGram(xau, finalRate, premiumPct, fixedMarkup);
        return { ok: base !== null, xau: xau, cny: finalRate, base: base, rateSource: finalSource, priceSource: 'gold.750319.xyz' };
      }
    }
    console.log('[gold-shop] 自有金价代理返回无效，回退备用源');
  } catch (e) {
    console.log('[gold-shop] 自有金价代理拉取失败，回退备用源', e);
  }
  // 备用源：gold-api 国际金价 + er-api 美元汇率（并行）
  var xau2 = null, rate2 = null, rateSource2 = '';
  var jobs = [
    fetchWithTimeout(XAU_URL, 8000).then(function (res) { return res.json(); }).then(function (j) {
      var v = Number(j && j.price);
      if (v > 0) xau2 = v;
    }).catch(function (e) { console.log('[gold-shop] 备用国际金价拉取失败', e); }),
    fetchWithTimeout(FX_URL, 8000).then(function (res) { return res.json(); }).then(function (j) {
      var rates = j && j.rates;
      var cnh = Number(rates && rates.CNH);
      var cny = Number(rates && rates.CNY);
      if (cnh > 1 && cnh < 15) { rate2 = cnh; rateSource2 = 'USDCNH'; }
      else if (cny > 1 && cny < 15) { rate2 = cny; rateSource2 = 'USDCNY'; }
    }).catch(function (e) { console.log('[gold-shop] 备用汇率拉取失败', e); })
  ];
  await Promise.all(jobs);
  var finalRate2 = (rate2 !== null && rate2 > 0) ? rate2 : DEFAULT_RATE;
  var finalSource2 = (rate2 !== null && rate2 > 0) ? rateSource2 : '默认(' + DEFAULT_RATE.toFixed(2) + ')';
  var base2 = xauUsdToRmbPerGram(xau2, finalRate2, premiumPct, fixedMarkup);
  return { ok: base2 !== null, xau: xau2, cny: finalRate2, base: base2, rateSource: finalSource2, priceSource: 'gold-api.com' };
}

// ---------- 状态 ----------
var cfg = loadEffectiveConfig();
var baseEntry = REF_PRICES[0]; // 当前基础价（实时换算或融通金快照）
var baseSource = 'fallback';   // 'live' = 实时换算，'fallback' = 融通金快照
var lastLive = null;           // 上次拉到的实时行情 { xau, cny }
var intlGold = { price: FALLBACK_INTL.price, high: FALLBACK_INTL.high, low: FALLBACK_INTL.low };
var priceSource = '';          // 金价来源：'gold.750319.xyz' / 'gold-api.com' / ''
var fxRate = '', fxSource = '';
var timer = null, timerMs = 0;
var authed = false;            // 本次是否已登录（只在当前页面会话内有效）
var calc = { dir: 'buy', grams: '10', purity: '千足金', customPurity: '', factor: 0.999, tradeTime: '' };

function $(id) { return document.getElementById(id); }
function toast(msg) {
  var t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(t._h);
  t._h = setTimeout(function () { t.hidden = true; }, 2200);
}
function pad2(n) { return n < 10 ? '0' + n : '' + n; }
// 本地时间格式化成 datetime-local 的值 "YYYY-MM-DDTHH:mm"
function formatLocalDateTime(d) {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
    'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}
function tradeTimeNow() { return formatLocalDateTime(new Date()); }
function todayStr() {
  var d = new Date();
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

// ---------- 渲染：顾客界面 ----------
function renderStatic() {
  document.title = cfg.shopName + ' · ' + cfg.texts.mainTitle;
  $('shopName').textContent = cfg.shopName;
  $('calcTitle').textContent = cfg.texts.calcTitle;
  $('apptTitle').textContent = cfg.texts.apptTitle;
  $('addressTitle').textContent = cfg.texts.addressTitle;
  $('boardNote').textContent = cfg.texts.boardNote;
  $('boardNote').style.display = cfg.texts.boardNote ? '' : 'none';
  $('calcNote').textContent = cfg.texts.calcNote;
  $('calcNote').style.display = cfg.texts.calcNote ? '' : 'none';
  $('apptNote').textContent = cfg.texts.apptNote;
  $('apptNote').style.display = cfg.texts.apptNote ? '' : 'none';
  $('addressNote').textContent = cfg.texts.addressNote;
  $('addressNote').hidden = !cfg.texts.addressNote;
  $('refreshNote').textContent = '每 ' + cfg.refreshSeconds + ' 秒自动更新';
  // 显示开关
  $('intlHighLow').style.display = cfg.display.showHighLow ? '' : 'none';
  $('thHighLow').style.display = cfg.display.showPriceHighLow ? '' : 'none';
  $('tdHighLow').style.display = cfg.display.showPriceHighLow ? '' : 'none';
  $('calcBox').hidden = !cfg.display.showCalc;
  $('apptBox').hidden = !cfg.display.showAppt;
  $('addressBox').hidden = !cfg.display.showAddress;
  // 地址 / 电话 / 微信（没填显示“待填写”）
  setAddrValue($('addrAddress'), cfg.address);
  setAddrValue($('addrPhone'), cfg.phone);
  $('addrWechatRow').hidden = !cfg.wechat;
  $('addrWechat').textContent = cfg.wechat || '';
  // 预约事项下拉
  renderApptServices();
  // 含量按钮
  renderPurityButtons();
  // 商品下拉（与含量按钮同源，都是后台配好的 products 列表）
  renderCalcProduct();
}
function setAddrValue(el, v) {
  if (v) { el.textContent = v; el.classList.remove('addr-empty'); }
  else { el.textContent = '待填写'; el.classList.add('addr-empty'); }
}
function renderApptServices() {
  var sel = $('apptService');
  var cur = sel.value;
  sel.innerHTML = '';
  cfg.services.forEach(function (s) {
    var opt = document.createElement('option');
    opt.value = s; opt.textContent = s;
    sel.appendChild(opt);
  });
  if (cfg.services.indexOf(cur) >= 0) sel.value = cur;
}
function renderPurityButtons() {
  var group = $('purityGroup');
  group.innerHTML = '';
  cfg.products.forEach(function (p) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'purity-btn' + (calc.purity === p.label ? ' purity-active' : '');
    btn.textContent = p.label;
    btn.dataset.purity = p.label;
    btn.addEventListener('click', onCalcPurityTap);
    group.appendChild(btn);
  });
  var customBtn = document.createElement('button');
  customBtn.type = 'button';
  customBtn.className = 'purity-btn' + (calc.purity === 'custom' ? ' purity-active' : '');
  customBtn.textContent = '自定义';
  customBtn.dataset.purity = 'custom';
  customBtn.addEventListener('click', onCalcPurityTap);
  group.appendChild(customBtn);
  $('customPurityRow').hidden = calc.purity !== 'custom';
}
// 商品下拉：选项就是后台配好的 products 列表（加“自定义”，与含量按钮同一套，
// 后台新增商品后自动出现在这里）
function renderCalcProduct() {
  var sel = $('calcProduct');
  sel.innerHTML = '';
  cfg.products.forEach(function (p) {
    var opt = document.createElement('option');
    opt.value = p.label; opt.textContent = p.label;
    sel.appendChild(opt);
  });
  var customOpt = document.createElement('option');
  customOpt.value = 'custom'; customOpt.textContent = '自定义';
  sel.appendChild(customOpt);
  syncCalcProduct();
}
// 让商品下拉的值跟当前选中的含量保持一致
function syncCalcProduct() {
  var sel = $('calcProduct');
  var labels = cfg.products.map(function (p) { return p.label; });
  if (labels.indexOf(calc.purity) >= 0 || calc.purity === 'custom') {
    sel.value = calc.purity;
  } else if (cfg.products.length > 0) {
    sel.value = cfg.products[0].label;
  }
}
// 选商品（下拉和含量按钮共用）：含量选中态、单价、估算金额都跟着变
function setCalcPurity(key) {
  calc.purity = key;
  calc.factor = resolvePurityFactor();
  renderPurityButtons();
  syncCalcProduct();
  resetTradeTime();
  updateCalcAmount();
}
function onCalcProductChange() {
  var v = $('calcProduct').value;
  if (!v) return;
  setCalcPurity(v);
}
function renderPrices() {
  var p = computePrices(baseEntry, cfg.adjust);
  $('goldBuyback').textContent = p.buyback;
  $('goldBuybackRef').textContent = p.refBuyback;
  $('goldSell').textContent = p.sell;
  $('goldSellRef').textContent = p.refSell;
  $('goldHigh').textContent = p.high;
  $('goldLow').textContent = p.low;
}
function renderIntl() {
  $('intlPrice').textContent = '$' + intlGold.price;
  $('intlHigh').textContent = '$' + intlGold.high;
  $('intlLow').textContent = '$' + intlGold.low;
  $('fallbackNote').hidden = baseSource !== 'fallback';
}

// ---------- 实时行情 ----------
function restartLiveTimer(ms) {
  var interval = (ms && ms > 0) ? ms : DEFAULT_REFRESH_SECONDS * 1000;
  if (timer && timerMs === interval) return;
  if (timer) clearInterval(timer);
  timerMs = interval;
  timer = setInterval(fetchLiveBase, interval);
}
async function fetchLiveBase() {
  var res = await fetchLiveBaseData();
  // 先更新国际参考价卡片（只要 XAU 拉到了就更新，不管汇率成败）
  var high = null, low = null;
  if (res.xau && res.xau > 0) {
    high = Math.max(parseFloat(intlGold.high) || res.xau, res.xau);
    low = Math.min(parseFloat(intlGold.low) || res.xau, res.xau);
    intlGold = { price: res.xau.toFixed(2), high: high.toFixed(2), low: low.toFixed(2) };
  }
  if (res.ok && res.base !== null) {
    var highRmb = (high !== null && res.cny) ? xauUsdToRmbPerGram(high, res.cny, cfg.premiumPct, cfg.fixedMarkup) : null;
    var lowRmb = (low !== null && res.cny) ? xauUsdToRmbPerGram(low, res.cny, cfg.premiumPct, cfg.fixedMarkup) : null;
    baseEntry = {
      name: '黄金',
      buyback: res.base.toFixed(2),
      sell: res.base.toFixed(2),
      high: highRmb !== null ? highRmb.toFixed(2) : REF_PRICES[0].high,
      low: lowRmb !== null ? lowRmb.toFixed(2) : REF_PRICES[0].low
    };
    baseSource = 'live';
    lastLive = { xau: res.xau, cny: res.cny };
    priceSource = res.priceSource || '';
    fxRate = Number(res.cny).toFixed(4);
    fxSource = res.rateSource || '';
  } else {
    baseEntry = REF_PRICES[0];
    baseSource = 'fallback';
    priceSource = '';
    fxRate = ''; fxSource = '';
    console.log('[gold-shop] 实时基础价拉取失败，用融通金快照兜底');
  }
  renderIntl();
  renderPrices();
  updateCalcAmount();
  refreshSettingsPriceLine();
}

// ---------- 价格预算 ----------
function parsePurityInput(v) {
  var n = parseFloat(v);
  if (isNaN(n) || n <= 0) return 0.999;
  var f = n > 1 ? n / 1000 : n;
  if (f <= 0 || f > 1) return 0.999;
  return f;
}
function resolvePurityFactor() {
  if (calc.purity === 'custom') return parsePurityInput(calc.customPurity);
  var found = cfg.products.find(function (p) { return p.label === calc.purity; });
  var f = found ? Number(found.ratio) : NaN;
  return (f > 0 && f <= 1) ? f : 0.999;
}
function updateCalcAmount() {
  var p = computePrices(baseEntry, cfg.adjust);
  var unitStr = calc.dir === 'buy' ? p.sell : p.buyback;
  var unit = parseFloat(unitStr);
  var grams = parseFloat(calc.grams);
  var factor = Number(calc.factor) || 0.999;
  var ok = !isNaN(unit) && !isNaN(grams) && grams > 0;
  var amount = ok ? (unit * grams * factor).toFixed(2) : '0.00';
  var purityLabel = calc.purity === 'custom' ? '自定义' : calc.purity;
  $('calcUnitPrice').textContent = isNaN(unit) ? '¥--/克' : '¥' + unitStr + '/克';
  $('calcAmount').textContent = '¥' + amount;
  $('calcFormula').textContent = ok
    ? calc.grams + '克 × ' + unitStr + ' × ' + factor.toFixed(3) + ' (' + purityLabel + ') = ¥' + amount
    : '';
}
function resetTradeTime() {
  calc.tradeTime = tradeTimeNow();
  $('tradeTime').value = calc.tradeTime;
}
function onCalcPurityTap(e) {
  var key = e.currentTarget.dataset.purity || '千足金';
  setCalcPurity(key);
}

// ---------- 业务预约（无后端，只存本机浏览器 localStorage） ----------
function readAppointments() {
  try {
    var arr = JSON.parse(localStorage.getItem(APPTS_KEY) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}
function saveAppointments(arr) {
  try { localStorage.setItem(APPTS_KEY, JSON.stringify(arr)); return true; }
  catch (e) { return false; }
}
// 提交预约：先 POST 到 Worker 云端中转拿订单编号（Worker 存 KV、发微信推送、
// 发邮件），再按老流程本地保存、弹确认框。云端不通或返回非 200 也不拦顾客：
// 仍本地保存、弹确认框，单号那一行显示“待同步”，不要报错。
async function submitAppt() {
  var name = $('apptName').value.trim();
  var phone = $('apptPhone').value.trim();
  if (!name || !phone) { toast('请填写姓名和电话'); return; }
  var service = $('apptService').value || '';
  var date = $('apptDate').value || '';
  var time = $('apptTime').value || '';
  var note = $('apptNoteInput').value.trim();
  var btn = $('apptSubmit');
  btn.disabled = true;
  var orderNo = null;
  try {
    var res = await fetchWithTimeout(APPT_API_URL, 8000, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ service: service, date: date, time: time, name: name, phone: phone, note: note })
    });
    if (res && res.ok) {
      var d = await res.json();
      if (d && d.ok && d.orderNo) orderNo = String(d.orderNo);
    } else {
      console.log('[gold-shop] 云端预约同步返回 ' + (res && res.status) + '，本地保存');
    }
  } catch (e) {
    console.log('[gold-shop] 云端预约同步失败，本地保存', e);
  }
  btn.disabled = false;
  var rec = {
    id: Date.now(),
    orderNo: orderNo,
    service: service, date: date, time: time,
    name: name, phone: phone, note: note,
    createdAt: formatLocalDateTime(new Date()).replace('T', ' ')
  };
  var arr = readAppointments();
  arr.unshift(rec);
  saveAppointments(arr);
  var orderLine = '订单编号：' + (orderNo || '待同步');
  var content = orderLine +
    '\n事项：' + service +
    '\n日期：' + date + ' ' + time +
    '\n姓名：' + name +
    '\n电话：' + phone +
    (note ? '\n备注：' + note : '') +
    '\n\n请到店确认，或致电门店。';
  var orderEl = $('apptModalOrderNo');
  orderEl.textContent = orderLine + (orderNo ? '（到店请报单号）' : '（已本地保存，到店报姓名电话即可）');
  orderEl.hidden = false;
  $('apptModalContent').textContent = content;
  $('apptModal').hidden = false;
}

// ---------- 管理员设置 ----------
function showPane(which) {
  $('authSetup').hidden = which !== 'setup';
  $('authLogin').hidden = which !== 'login';
  $('authForm').hidden = which !== 'form';
}
function openSettings() {
  $('settingsOverlay').hidden = false;
  if (!hasAdminPassword()) {
    showPane('setup');
    $('setupPwd').value = ''; $('setupPwd2').value = '';
    $('setupPwd').focus();
  } else if (!authed) {
    showPane('login');
    $('loginPwd').value = '';
    $('loginPwd').focus();
  } else {
    showPane('form');
    loadSettingsForm();
  }
}
function closeSettings() { $('settingsOverlay').hidden = true; }
function onSetupSubmit() {
  var p1 = $('setupPwd').value || '';
  var p2 = $('setupPwd2').value || '';
  if (p1.length < 4) { toast('密码至少 4 位'); return; }
  if (p1 !== p2) { toast('两次密码不一致'); return; }
  if (!setAdminPassword(p1)) { toast('保存密码失败，请重试'); return; }
  authed = true;
  toast('密码已设置，请牢记');
  showPane('form');
  loadSettingsForm();
}
function onLoginSubmit() {
  var pwd = $('loginPwd').value || '';
  if (!pwd) { toast('请输入管理员密码'); return; }
  if (!verifyAdminPassword(pwd)) { toast('密码错误'); return; }
  authed = true;
  $('loginPwd').value = '';
  showPane('form');
  loadSettingsForm();
}
function onLogout() {
  authed = false;
  $('curPwd').value = ''; $('newPwd').value = ''; $('newPwd2').value = '';
  openSettings();
}
function onChangePwdSubmit() {
  var cur = $('curPwd').value || '';
  var p1 = $('newPwd').value || '';
  var p2 = $('newPwd2').value || '';
  if (!cur || !p1) { toast('请填写当前密码和新密码'); return; }
  if (p1.length < 4) { toast('新密码至少 4 位'); return; }
  if (p1 !== p2) { toast('两次新密码不一致'); return; }
  if (!changeAdminPassword(cur, p1)) { toast('当前密码错误'); return; }
  $('curPwd').value = ''; $('newPwd').value = ''; $('newPwd2').value = '';
  toast('密码已修改');
}
function refreshSettingsPriceLine() {
  var src = priceSource ? priceSource : '参考价快照（实时行情拉取失败）';
  $('priceSourceLine').textContent = src;
  $('fxLine').textContent = (baseSource === 'live' && fxRate) ? ('汇率 ' + fxRate + ' [' + fxSource + ']') : '';
}
// 设置页店价预览：用上次拉到的实时行情 + 表单里当前的换算参数重算；没拉到过用快照
function refreshSettingsPreview() {
  var premium = parseFloat($('fPremiumPct').value);
  var fixed = parseFloat($('fFixedMarkup').value);
  premium = isNaN(premium) ? 0 : premium;
  fixed = isNaN(fixed) ? 0 : fixed;
  var base = null;
  if (lastLive && lastLive.xau && lastLive.cny) {
    base = xauUsdToRmbPerGram(lastLive.xau, lastLive.cny, premium, fixed);
  }
  if (base === null) base = parseFloat(REF_PRICES[0].sell);
  var buyAdj = parseFloat($('fBuyAdj').value);
  var sellAdj = parseFloat($('fSellAdj').value);
  buyAdj = isNaN(buyAdj) ? 0 : buyAdj;
  sellAdj = isNaN(sellAdj) ? 0 : sellAdj;
  $('previewBase').textContent = base.toFixed(2);
  $('previewBuy').textContent = (base + buyAdj).toFixed(2);
  $('previewSell').textContent = (base + sellAdj).toFixed(2);
}
function productRow(label, ratio) {
  var row = document.createElement('div');
  row.className = 'list-row prod-row';
  // 拖动手柄：整行高、44px 宽的金色块，带图标和“拖动”二字，按住可上下拖动排序
  var handle = document.createElement('span');
  handle.className = 'drag-handle';
  handle.title = '按住上下拖动排序';
  var grip = document.createElement('span');
  grip.className = 'drag-grip';
  grip.textContent = '☰';
  var cap = document.createElement('span');
  cap.className = 'drag-cap';
  cap.textContent = '拖动';
  handle.appendChild(grip);
  handle.appendChild(cap);
  var lab = document.createElement('input');
  lab.type = 'text'; lab.className = 'input prod-label'; lab.value = label; lab.placeholder = '商品名';
  var rat = document.createElement('input');
  rat.type = 'text'; rat.className = 'input ratio-input prod-ratio'; rat.value = String(ratio); rat.placeholder = '含量比';
  rat.inputMode = 'decimal';
  // 上移 / 下移：点一下挪一位，拖不动时也能排
  var up = document.createElement('button');
  up.type = 'button'; up.className = 'btn-move'; up.textContent = '↑'; up.title = '上移';
  up.addEventListener('click', function () {
    var prev = row.previousElementSibling;
    if (prev) row.parentNode.insertBefore(row, prev);
  });
  var down = document.createElement('button');
  down.type = 'button'; down.className = 'btn-move'; down.textContent = '↓'; down.title = '下移';
  down.addEventListener('click', function () {
    var next = row.nextElementSibling;
    if (next) row.parentNode.insertBefore(next, row);
  });
  var del = document.createElement('button');
  del.type = 'button'; del.className = 'btn-del'; del.textContent = '删';
  del.addEventListener('click', function () { row.remove(); });
  row.appendChild(handle); row.appendChild(lab); row.appendChild(rat);
  row.appendChild(up); row.appendChild(down); row.appendChild(del);
  attachProductDrag(row, handle);
  return row;
}
// 商品行拖动排序：按住手柄上下拖，拖过另一行中点就实时换位；
// 手柄 touch-action: none，手机触屏拖动不会误滑页面。
function attachProductDrag(row, handle) {
  handle.addEventListener('pointerdown', function (e) {
    e.preventDefault();
    var list = $('productsList');
    if (!list || !list.contains(row)) return;
    row.classList.add('dragging');
    try { handle.setPointerCapture(e.pointerId); } catch (err) { /* 旧浏览器没有 setPointerCapture 也不影响拖动 */ }
    var clearTarget = function () {
      var t = list.querySelector('.drop-target');
      if (t) t.classList.remove('drop-target');
    };
    var onMove = function (ev) {
      var el = document.elementFromPoint(ev.clientX, ev.clientY);
      var target = el ? el.closest('.list-row') : null;
      if (!target || target === row || !list.contains(target)) return;
      var rect = target.getBoundingClientRect();
      var before = (ev.clientY - rect.top) < rect.height / 2;
      if (before) list.insertBefore(row, target);
      else list.insertBefore(row, target.nextElementSibling);
      clearTarget();
      target.classList.add('drop-target');
    };
    var onEnd = function () {
      row.classList.remove('dragging');
      clearTarget();
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onEnd);
      handle.removeEventListener('pointercancel', onEnd);
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onEnd);
    handle.addEventListener('pointercancel', onEnd);
  });
}
function serviceRow(name) {
  var row = document.createElement('div');
  row.className = 'list-row';
  var inp = document.createElement('input');
  inp.type = 'text'; inp.className = 'input svc-input'; inp.value = name;
  var del = document.createElement('button');
  del.type = 'button'; del.className = 'btn-del'; del.textContent = '删除';
  del.addEventListener('click', function () { row.remove(); });
  row.appendChild(inp); row.appendChild(del);
  return row;
}
function renderApptsList() {
  var box = $('apptsList');
  box.innerHTML = '';
  var arr = readAppointments();
  if (arr.length === 0) {
    var p = document.createElement('p');
    p.className = 'hint'; p.textContent = '暂无预约记录';
    box.appendChild(p);
    return;
  }
  arr.forEach(function (rec) {
    var div = document.createElement('div');
    div.className = 'appt-record';
    var txt = document.createElement('span');
    txt.className = 'rec-text';
    txt.textContent = (rec.orderNo ? '订单编号：' + rec.orderNo + '\n' : '') +
      '事项：' + rec.service + '\n日期：' + rec.date + ' ' + rec.time +
      '\n姓名：' + rec.name + '　电话：' + rec.phone +
      (rec.note ? '\n备注：' + rec.note : '') + '\n提交：' + (rec.createdAt || '');
    var del = document.createElement('button');
    del.type = 'button'; del.className = 'btn-del'; del.textContent = '删除';
    del.addEventListener('click', function () {
      var rest = readAppointments().filter(function (r) { return r.id !== rec.id; });
      saveAppointments(rest);
      renderApptsList();
    });
    div.appendChild(txt); div.appendChild(del);
    box.appendChild(div);
  });
}
// 云端预约汇总：从 Worker 拉 KV 里的全部预约单（按订单编号倒序），
// 只在管理员设置里看，顾客端不拉。拉不到就提示失败，不影响本机记录。
async function loadCloudAppts() {
  var box = $('cloudApptsList');
  if (!box) return;
  box.innerHTML = '<p class="hint">拉取中…</p>';
  try {
    var res = await fetchWithTimeout(APPT_LIST_URL, 8000);
    if (!res || !res.ok) throw new Error('http ' + (res && res.status));
    var d = await res.json();
    var orders = (d && Array.isArray(d.orders)) ? d.orders : [];
    box.innerHTML = '';
    if (orders.length === 0) {
      box.innerHTML = '<p class="hint">云端暂无预约记录</p>';
      return;
    }
    orders.forEach(function (rec) {
      var div = document.createElement('div');
      div.className = 'appt-record';
      var txt = document.createElement('span');
      txt.className = 'rec-text';
      txt.textContent = '订单编号：' + (rec.orderNo || '—') +
        '\n事项：' + (rec.service || '') +
        '\n日期：' + (rec.date || '') + ' ' + (rec.time || '') +
        '\n姓名：' + (rec.name || '') + '　电话：' + (rec.phone || '') +
        (rec.note ? '\n备注：' + rec.note : '') +
        '\n提交：' + (rec.createdAt || '');
      div.appendChild(txt);
      box.appendChild(div);
    });
  } catch (e) {
    box.innerHTML = '<p class="hint">云端汇总拉取失败，请检查网络或稍后再试（不影响本机记录）。</p>';
    console.log('[gold-shop] 云端汇总拉取失败', e);
  }
}
function loadSettingsForm() {
  $('fShopName').value = cfg.shopName;
  $('fAddress').value = cfg.address;
  $('fPhone').value = cfg.phone;
  $('fWechat').value = cfg.wechat;
  $('fPremiumPct').value = String(cfg.premiumPct);
  $('fFixedMarkup').value = String(cfg.fixedMarkup);
  $('fBuyAdj').value = String((cfg.adjust[0] || {}).buyAdj || 0);
  $('fSellAdj').value = String((cfg.adjust[0] || {}).sellAdj || 0);
  $('pricingNoteHint').textContent = cfg.texts.pricingNote || '';
  var pl = $('productsList');
  pl.innerHTML = '';
  cfg.products.forEach(function (p) { pl.appendChild(productRow(p.label, p.ratio)); });
  $('newProductLabel').value = ''; $('newProductRatio').value = '';
  var sl = $('servicesList');
  sl.innerHTML = '';
  cfg.services.forEach(function (s) { sl.appendChild(serviceRow(s)); });
  $('newService').value = '';
  $('fMainTitle').value = cfg.texts.mainTitle;
  $('fCalcTitle').value = cfg.texts.calcTitle;
  $('fApptTitle').value = cfg.texts.apptTitle;
  $('fAddressTitle').value = cfg.texts.addressTitle;
  $('fPricingNote').value = cfg.texts.pricingNote;
  $('fBoardNote').value = cfg.texts.boardNote;
  $('fCalcNote').value = cfg.texts.calcNote;
  $('fApptNote').value = cfg.texts.apptNote;
  $('fAddressNote').value = cfg.texts.addressNote;
  $('dShowHighLow').checked = !!cfg.display.showHighLow;
  $('dShowPriceHighLow').checked = !!cfg.display.showPriceHighLow;
  $('dShowCalc').checked = !!cfg.display.showCalc;
  $('dShowAppt').checked = !!cfg.display.showAppt;
  $('dShowAddress').checked = !!cfg.display.showAddress;
  $('fRefreshSeconds').value = String(cfg.refreshSeconds);
  $('fApptPushSendKey').value = cfg.apptPushSendKey || '';
  $('fApptNotifyEmail').value = cfg.apptNotifyEmail || '';
  renderApptsList();
  loadCloudAppts();
  refreshSettingsPriceLine();
  refreshSettingsPreview();
}
// 把管理员填的通知地址（SendKey、收件邮箱）同步到 Worker 的 KV 里，
// 顾客下单时 Worker 从 KV 读出来发推送和邮件。同步失败不拦本地保存，
// 只返回 false，让保存流程弹提示、请管理员重新保存一次。
async function syncApptSettingsToCloud(sendKey, notifyEmail) {
  try {
    var res = await fetchWithTimeout(APPT_SETTINGS_URL, 8000, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sendKey: sendKey || '', notifyEmail: notifyEmail || '' })
    });
    if (!res || !res.ok) return false;
    var d = await res.json();
    return !!(d && d.ok);
  } catch (e) {
    console.log('[gold-shop] 通知地址云端同步失败', e);
    return false;
  }
}
function parseParam(v) {
  var n = parseFloat(v);
  return isNaN(n) ? 0 : Math.round(n * 1000) / 1000;
}
async function onSaveSettings() {
  if (!authed) { toast('请先登录'); return; }
  var premiumPct = parseParam($('fPremiumPct').value);
  var fixedMarkup = parseParam($('fFixedMarkup').value);
  var adjust = [{
    name: '黄金',
    sellAdj: parseParam($('fSellAdj').value),
    buyAdj: parseParam($('fBuyAdj').value)
  }];
  // 预计算商品：名字不能为空、不能重名，系数要合法
  var products = [];
  var seen = {};
  var rows = $('productsList').querySelectorAll('.list-row');
  for (var i = 0; i < rows.length; i++) {
    var label = (rows[i].querySelector('.prod-label').value || '').trim();
    var ratio = parsePurityRatio(rows[i].querySelector('.prod-ratio').value);
    if (!label) { toast('商品名不能为空'); return; }
    if (seen[label]) { toast('商品名不能重复：' + label); return; }
    if (ratio === null) { toast('含量比不对：' + label); return; }
    seen[label] = true;
    products.push({ label: label, ratio: ratio });
  }
  if (products.length === 0) { toast('至少保留一个商品'); return; }
  // 预约服务项目：去空、去重，至少 1 个、最多 20 个
  var services = [];
  var srows = $('servicesList').querySelectorAll('.list-row');
  for (var j = 0; j < srows.length; j++) {
    var t = (srows[j].querySelector('.svc-input').value || '').trim();
    if (t && services.indexOf(t) < 0) services.push(t);
  }
  if (services.length === 0) { toast('至少保留一个服务项目'); return; }
  if (services.length > 20) { toast('服务项目最多 20 个'); return; }
  // 页面文字：标题空了回默认，说明允许空（空 = 不显示那行）
  var texts = {};
  var textFields = { mainTitle: 'fMainTitle', calcTitle: 'fCalcTitle', apptTitle: 'fApptTitle', addressTitle: 'fAddressTitle', pricingNote: 'fPricingNote', boardNote: 'fBoardNote', calcNote: 'fCalcNote', apptNote: 'fApptNote', addressNote: 'fAddressNote' };
  Object.keys(textFields).forEach(function (k) {
    var v = ($(textFields[k]).value || '').trim();
    var isTitle = (k === 'mainTitle' || k === 'calcTitle' || k === 'apptTitle' || k === 'addressTitle');
    texts[k] = (isTitle && !v) ? DEFAULT_TEXTS[k] : v;
  });
  var display = {
    showHighLow: $('dShowHighLow').checked,
    showPriceHighLow: $('dShowPriceHighLow').checked,
    showCalc: $('dShowCalc').checked,
    showAppt: $('dShowAppt').checked,
    showAddress: $('dShowAddress').checked
  };
  var refreshSeconds = parseInt($('fRefreshSeconds').value, 10);
  if (isNaN(refreshSeconds) || refreshSeconds < 5 || refreshSeconds > 3600) {
    toast('刷新间隔填 5–3600 的整数'); return;
  }
  var newCfg = {
    shopName: ($('fShopName').value || '').trim() || SHOP_CONFIG.shopName,
    address: ($('fAddress').value || '').trim(),
    phone: ($('fPhone').value || '').trim(),
    wechat: ($('fWechat').value || '').trim(),
    premiumPct: premiumPct,
    fixedMarkup: fixedMarkup,
    adjust: adjust,
    products: products,
    services: services,
    texts: texts,
    display: display,
    refreshSeconds: refreshSeconds,
    apptPushSendKey: ($('fApptPushSendKey').value || '').trim(),
    apptNotifyEmail: ($('fApptNotifyEmail').value || '').trim()
  };
  if (!saveConfig(newCfg)) { toast('保存失败，请重试'); return; }
  cfg = newCfg;
  // 通知地址同步到云端（Worker KV），顾客下单时 Worker 用它发推送和邮件；
  // 同步失败只提示、不拦保存，推送和邮件仍用云端旧地址，重新保存一次即可。
  var cloudOk = await syncApptSettingsToCloud(newCfg.apptPushSendKey, newCfg.apptNotifyEmail);
  // 选中的含量商品被删了，回到第一个商品
  if (calc.purity !== 'custom' && !cfg.products.some(function (p) { return p.label === calc.purity; })) {
    calc.purity = cfg.products[0].label;
  }
  calc.factor = resolvePurityFactor();
  renderStatic();
  renderPrices();
  renderIntl();
  renderPurityButtons();
  updateCalcAmount();
  restartLiveTimer(cfg.refreshSeconds * 1000);
  toast(cloudOk ? '已保存，即时生效' : '已保存到本机，但通知地址同步到云端失败，推送和邮件仍用旧地址，请重新保存一次');
  closeSettings();
}
function onResetSettings() {
  if (!authed) { toast('请先登录'); return; }
  var d = defaultConfig();
  // 恢复默认：回到默认配置，但店名、地址、电话、微信号保留；
  // 预约通知的两项也保留（和网页预览一致：恢复默认不清掉它们）。
  d.shopName = cfg.shopName;
  d.address = cfg.address;
  d.phone = cfg.phone;
  d.wechat = cfg.wechat;
  d.apptPushSendKey = cfg.apptPushSendKey;
  d.apptNotifyEmail = cfg.apptNotifyEmail;
  if (!saveConfig(d)) { toast('恢复失败，请重试'); return; }
  cfg = d;
  calc.purity = cfg.products[0].label;
  calc.factor = resolvePurityFactor();
  renderStatic();
  renderPrices();
  renderIntl();
  renderPurityButtons();
  updateCalcAmount();
  restartLiveTimer(cfg.refreshSeconds * 1000);
  loadSettingsForm();
  toast('已恢复默认（店名/地址/电话/密码保留）');
}

// ---------- 事件绑定与初始化 ----------
function bindEvents() {
  $('btnSettings').addEventListener('click', openSettings);
  $('btnSetup').addEventListener('click', onSetupSubmit);
  $('btnLogin').addEventListener('click', onLoginSubmit);
  $('btnSetupClose').addEventListener('click', closeSettings);
  $('btnLoginClose').addEventListener('click', closeSettings);
  $('btnCloseSettings').addEventListener('click', closeSettings);
  $('btnLogout').addEventListener('click', onLogout);
  $('btnChangePwd').addEventListener('click', onChangePwdSubmit);
  $('btnSave').addEventListener('click', onSaveSettings);
  $('btnReset').addEventListener('click', onResetSettings);
  $('loginPwd').addEventListener('keydown', function (e) { if (e.key === 'Enter') onLoginSubmit(); });
  $('setupPwd2').addEventListener('keydown', function (e) { if (e.key === 'Enter') onSetupSubmit(); });
  // 点遮罩空白处关闭
  [$('settingsOverlay'), $('apptModal')].forEach(function (ov) {
    ov.addEventListener('click', function (e) { if (e.target === ov) ov.hidden = true; });
  });
  $('btnApptModalOk').addEventListener('click', function () { $('apptModal').hidden = true; });
  // 换算参数 / 加减数改了，实时重算设置页预览
  ['fPremiumPct', 'fFixedMarkup', 'fBuyAdj', 'fSellAdj'].forEach(function (id) {
    $(id).addEventListener('input', refreshSettingsPreview);
  });
  // 新增商品
  $('btnProductAdd').addEventListener('click', function () {
    var label = ($('newProductLabel').value || '').trim();
    var ratio = parsePurityRatio($('newProductRatio').value);
    if (!label) { toast('请填写商品名'); return; }
    var exists = false;
    $('productsList').querySelectorAll('.prod-label').forEach(function (inp) {
      if (inp.value.trim() === label) exists = true;
    });
    if (exists) { toast('已有同名商品'); return; }
    if (ratio === null) { toast('含量比填 0.999 或 999'); return; }
    $('productsList').appendChild(productRow(label, ratio));
    $('newProductLabel').value = ''; $('newProductRatio').value = '';
  });
  // 新增服务项目
  $('btnServiceAdd').addEventListener('click', function () {
    var name = ($('newService').value || '').trim();
    if (!name) { toast('请填写服务项目'); return; }
    var rows = $('servicesList').querySelectorAll('.list-row');
    if (rows.length >= 20) { toast('服务项目最多 20 个'); return; }
    var exists = false;
    rows.forEach(function (r) {
      if ((r.querySelector('.svc-input').value || '').trim() === name) exists = true;
    });
    if (exists) { toast('已有同名项目'); return; }
    $('servicesList').appendChild(serviceRow(name));
    $('newService').value = '';
  });
  // 价格预算
  $('calcProduct').addEventListener('change', onCalcProductChange);
  // 商品后面的 ▼ 箭头点一下也要能拉开下拉框（showPicker 优先，不支持时退回 focus）
  $('calcProductArrow').addEventListener('click', function () {
    var sel = $('calcProduct');
    if (sel.showPicker) { sel.showPicker(); }
    else { sel.focus(); sel.click(); }
  });
  $('calcDirBuy').addEventListener('click', function () { setCalcDir('buy'); });
  $('calcDirRecycle').addEventListener('click', function () { setCalcDir('recycle'); });
  $('calcGrams').addEventListener('input', function () {
    calc.grams = $('calcGrams').value;
    resetTradeTime();
    updateCalcAmount();
  });
  $('customPurityInput').addEventListener('input', function () {
    calc.customPurity = $('customPurityInput').value;
    calc.factor = resolvePurityFactor();
    resetTradeTime();
    updateCalcAmount();
  });
  $('tradeTime').addEventListener('change', function () {
    calc.tradeTime = $('tradeTime').value; // 只记时间，不重算金额
  });
  // 云端汇总刷新
  $('btnCloudAppts').addEventListener('click', loadCloudAppts);
  // 业务预约
  $('apptSubmit').addEventListener('click', submitAppt);
}
function setCalcDir(dir) {
  if (dir === calc.dir) return;
  calc.dir = dir;
  $('calcDirBuy').classList.toggle('dir-active', dir === 'buy');
  $('calcDirRecycle').classList.toggle('dir-active', dir === 'recycle');
  resetTradeTime();
  updateCalcAmount();
}

function init() {
  renderStatic();
  renderPrices();
  renderIntl();
  calc.factor = resolvePurityFactor();
  calc.tradeTime = tradeTimeNow();
  $('tradeTime').value = calc.tradeTime;
  $('apptDate').value = todayStr();
  updateCalcAmount();
  bindEvents();
  fetchLiveBase();
  restartLiveTimer(cfg.refreshSeconds * 1000);
}

document.addEventListener('DOMContentLoaded', init);
