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

// ---------- 多金属：价格表一行一个金属，预算按商品所属金属算 ----------
// priceKey 是金价代理返回的字段名（gold.750319.xyz 一次返回四种金属美元价）。
// 管理员在“金属管理”里新增金属时选它跟哪个市场价（黄金/白银/铂金/钯金），
// 以后加钯金、铂金或别的金属都不用改代码。
var PRICE_SOURCES = [
  { key: 'gold_usd', label: '黄金价' },
  { key: 'silver_usd', label: '白银价' },
  { key: 'platinum_usd', label: '铂金价' },
  { key: 'palladium_usd', label: '钯金价' }
];
// 金属默认列表：黄金 + 白银。黄金回购 -10、销售 +30、固定加价 -3（网页版现状，
// 从原来全局的固定加价迁过来）；白银回购/销售/固定加价先给 0，由管理员自己改。
// 固定加价是每个金属自己的：白银现价只有约 9.83 元/克，不能再扣黄金的 -3.00
// （会少 30%）；黄金 811 元/克扣 3.00 才 0.4%，看着没事，但套到白银上就错了。
var DEFAULT_METALS = [
  { key: 'gold', name: '黄金', priceKey: 'gold_usd', buyAdj: -10, sellAdj: 30, fixedMarkup: FIXED_MARKUP },
  { key: 'silver', name: '白银', priceKey: 'silver_usd', buyAdj: 0, sellAdj: 0, fixedMarkup: 0 },
  { key: 'platinum', name: '铂金', priceKey: 'platinum_usd', buyAdj: 0, sellAdj: 0, fixedMarkup: 0 },
  { key: 'palladium', name: '钯金', priceKey: 'palladium_usd', buyAdj: 0, sellAdj: 0, fixedMarkup: 0 }
];
// 每种市场价的兜底快照（实时行情拉取失败时用，突破后自动扩展，不编造）。
// 黄金是融通金 2026-12-07 截图；白银按当时银价约 9.8 元/克给的起步值。
// 铂金/钯金没有快照，拉不到实时价时显示 --。
var FALLBACK_METAL_BASE = {
  gold_usd: { buyback: '810.11', sell: '813.11', high: '813.11', low: '812.96' },
  silver_usd: { buyback: '9.30', sell: '9.85', high: '9.90', low: '9.75' },
  platinum_usd: null,
  palladium_usd: null
};

var DEFAULT_PRODUCTS = [
  { label: '千足金', ratio: 0.999, metal: 'gold' },
  { label: '足金', ratio: 0.99, metal: 'gold' },
  { label: '22K', ratio: 0.916, metal: 'gold' },
  { label: '18K', ratio: 0.75, metal: 'gold' },
  { label: '14K', ratio: 0.585, metal: 'gold' },
  { label: '黄金金条', ratio: 0.999, metal: 'gold' }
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
      // 已有商品没有金属字段的默认归黄金，不要丢数据；
      // 用户已加的“成品银条”归白银。
      var metal = (typeof p.metal === 'string' && p.metal.trim()) ? p.metal.trim() : null;
      if (!metal) metal = (label === '成品银条') ? 'silver' : 'gold';
      list.push({ label: label, ratio: ratio, metal: metal });
    });
  }
  if (list.length === 0) list = DEFAULT_PRODUCTS.map(function (p) { return { label: p.label, ratio: p.ratio, metal: p.metal }; });
  return list;
}
// 金属列表解析：key 唯一、名字非空、跟的市场价必须是四个之一；
// 至少保留一个金属，否则回默认列表（黄金 + 白银）。
function priceKeyLabel(key) {
  var found = PRICE_SOURCES.find(function (s) { return s.key === key; });
  return found ? found.label : '黄金价';
}
function guessPriceKeyByName(name) {
  if (/银/.test(name)) return 'silver_usd';
  if (/铂/.test(name)) return 'platinum_usd';
  if (/钯/.test(name)) return 'palladium_usd';
  return 'gold_usd';
}
// 解析金属列表：给缺失/非法的字段补默认。已有金属没有 fixedMarkup 字段的，
// 黄金从原来全局的固定加价（savedFixedMarkup，localStorage 里还存着的旧值）迁移，
// 否则黄金用 FIXED_MARKUP（-3），其它金属用 0；不要丢数据。
function resolveMetals(savedMetals, savedAdjust, savedFixedMarkup) {
  var globalFixed = (typeof savedFixedMarkup === 'number' && !isNaN(savedFixedMarkup)) ? savedFixedMarkup : null;
  var list = [];
  if (Array.isArray(savedMetals)) {
    savedMetals.forEach(function (m) {
      if (!m || typeof m.name !== 'string') return;
      var name = m.name.trim();
      if (!name || name.length > 30) return;
      var key = (typeof m.key === 'string' && m.key.trim()) ? m.key.trim() : null;
      if (!key) return;
      if (list.some(function (x) { return x.key === key; })) return;
      if (list.some(function (x) { return x.name === name; })) return;
      var priceKey = (typeof m.priceKey === 'string' && PRICE_SOURCES.some(function (s) { return s.key === m.priceKey; }))
        ? m.priceKey : guessPriceKeyByName(name);
      var fm;
      if (typeof m.fixedMarkup === 'number' && !isNaN(m.fixedMarkup)) fm = m.fixedMarkup;
      else if (key === 'gold' && globalFixed !== null) fm = globalFixed; // 老全局值迁到黄金
      else if (key === 'gold') fm = FIXED_MARKUP;
      else fm = 0;
      list.push({
        key: key,
        name: name,
        priceKey: priceKey,
        buyAdj: Number(m.buyAdj) || 0,
        sellAdj: Number(m.sellAdj) || 0,
        fixedMarkup: fm
      });
    });
  }
  if (list.length === 0) {
    // 没有存过金属列表：用默认列表；老配置里的黄金加减数（adjust）如果有，沿用它；
    // 老全局固定加价如果还在，迁到黄金的固定加价上
    list = DEFAULT_METALS.map(function (m) {
      return { key: m.key, name: m.name, priceKey: m.priceKey, buyAdj: m.buyAdj, sellAdj: m.sellAdj, fixedMarkup: m.fixedMarkup };
    });
    if (globalFixed !== null) {
      var goldRow = list.find(function (x) { return x.key === 'gold'; });
      if (goldRow) goldRow.fixedMarkup = globalFixed;
    }
    if (Array.isArray(savedAdjust)) {
      var g = savedAdjust.find(function (a) { return a && a.name === '黄金'; });
      if (g) {
        var gold = list.find(function (x) { return x.key === 'gold'; });
        if (gold) { gold.buyAdj = Number(g.buyAdj) || 0; gold.sellAdj = Number(g.sellAdj) || 0; }
      }
    }
  }
  // 默认金属里缺的（如老用户存的列表只有黄金/白银）自动补上铂金/钯金，
  // 已有的行不动、数值不丢；以后默认里再加新金属，老用户也会自动多出来。
  DEFAULT_METALS.forEach(function (dm) {
    if (!list.some(function (x) { return x.key === dm.key; })) {
      list.push({ key: dm.key, name: dm.name, priceKey: dm.priceKey, buyAdj: dm.buyAdj, sellAdj: dm.sellAdj, fixedMarkup: dm.fixedMarkup });
    }
  });
  return list;
}
// 通知地址数组解析：新格式是数组；老格式是单个字符串，自动变成一个元素的数组，不要丢。
function resolveNotificationList(savedArr, savedSingle) {
  var out = [];
  if (Array.isArray(savedArr)) {
    savedArr.forEach(function (v) {
      if (typeof v !== 'string') return;
      var t = v.trim();
      if (t && out.indexOf(t) < 0) out.push(t);
    });
  } else if (typeof savedSingle === 'string' && savedSingle.trim()) {
    out.push(savedSingle.trim());
  }
  return out;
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
    qrCode: '', // 店铺二维码 1（data URL，管理员在设置里上传；没上传就不显示）
    qrCode2: '', // 店铺二维码 2（右侧位；没上传就空着）
    premiumPct: PREMIUM_PCT,
    // 固定加价不再是全局的：每个金属有自己的 fixedMarkup（见 metals），
    // 黄金是 -3（FIXED_MARKUP），白银/铂金/钯金默认 0。
    metals: DEFAULT_METALS.map(function (m) {
      return { key: m.key, name: m.name, priceKey: m.priceKey, buyAdj: m.buyAdj, sellAdj: m.sellAdj, fixedMarkup: m.fixedMarkup };
    }),
    products: DEFAULT_PRODUCTS.map(function (p) { return { label: p.label, ratio: p.ratio, metal: p.metal }; }),
    services: DEFAULT_SERVICES.slice(),
    texts: Object.assign({}, DEFAULT_TEXTS),
    display: Object.assign({}, DEFAULT_DISPLAY),
    refreshSeconds: DEFAULT_REFRESH_SECONDS,
    // 预约通知地址：管理员在设置里填（默认留空，和网页预览一样），
    // 保存时同步到 Worker 的 KV 里，顾客下单时 Worker 用它发推送和邮件。
    // 恢复默认时保留这两项（和网页预览一致）。
    apptPushSendKeys: [],
    apptNotifyEmails: []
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
      cfg.qrCode = (typeof saved.qrCode === 'string') ? saved.qrCode : '';
      cfg.qrCode2 = (typeof saved.qrCode2 === 'string') ? saved.qrCode2 : '';
      if (typeof saved.premiumPct === 'number' && !isNaN(saved.premiumPct)) cfg.premiumPct = saved.premiumPct;
      // 老全局固定加价如果还在：不再作为全局生效，只迁到黄金的 fixedMarkup 上
      // （resolveMetals 里处理），这里不设 cfg.fixedMarkup。
      cfg.metals = resolveMetals(saved.metals, saved.adjust, saved.fixedMarkup);
      cfg.products = resolveProducts(saved.products);
      cfg.services = resolveServices(saved.services);
      cfg.texts = resolveTexts(saved.texts);
      cfg.display = resolveDisplay(saved.display);
      cfg.refreshSeconds = resolveRefreshSeconds(saved.refreshSeconds);
      cfg.apptPushSendKeys = resolveNotificationList(saved.apptPushSendKeys, saved.apptPushSendKey);
      cfg.apptNotifyEmails = resolveNotificationList(saved.apptNotifyEmails, saved.apptNotifyEmail);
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
// 每种金属的实时状态（人民币/克）：usd 是美元/盎司，buyback/sell 是换算后的基础价
// （实时没拉到时用兜底快照），high/low 各金属自己维护、突破后延伸、不共用。
var metalLive = {}; // key -> { usd, buyback, sell, high, low }
function initMetalState() {
  var prev = metalLive || {};
  metalLive = {};
  cfg.metals.forEach(function (m) {
    var old = prev[m.key];
    var fb = FALLBACK_METAL_BASE[m.priceKey];
    if (old && old.sell !== null && !isNaN(old.sell)) {
      // 已有实时价就保留，别因为保存设置就闪回兜底价
      metalLive[m.key] = old;
    } else if (fb && fb.sell) {
      metalLive[m.key] = {
        usd: null,
        buyback: parseFloat(fb.buyback),
        sell: parseFloat(fb.sell),
        high: parseFloat(fb.high),
        low: parseFloat(fb.low)
      };
    } else {
      metalLive[m.key] = { usd: null, buyback: null, sell: null, high: null, low: null };
    }
  });
}
// 按金属算店价：基础价 + 该金属的回购/销售加减数。没价时返回 --，不编造。
function computeMetalPrices(metal) {
  var st = metalLive[metal.key];
  if (!st || st.sell === null || st.sell === undefined || isNaN(st.sell)) {
    return { name: metal.name, buyback: '--', sell: '--', high: '--', low: '--', refBuyback: '--', refSell: '--' };
  }
  var buyAdj = Number(metal.buyAdj) || 0;
  var sellAdj = Number(metal.sellAdj) || 0;
  return {
    name: metal.name,
    buyback: (st.buyback + buyAdj).toFixed(decimalsOf(String(st.buyback))),
    sell: (st.sell + sellAdj).toFixed(decimalsOf(String(st.sell))),
    high: (st.high !== null && !isNaN(st.high)) ? st.high.toFixed(2) : '--',
    low: (st.low !== null && !isNaN(st.low)) ? st.low.toFixed(2) : '--',
    refBuyback: st.buyback.toFixed(2),
    refSell: st.sell.toFixed(2)
  };
}
// 取商品所属金属（找不到就回第一个金属，不丢数据）
function metalOfProduct(p) {
  if (!p) return cfg.metals[0];
  var found = cfg.metals.find(function (m) { return m.key === p.metal; });
  return found || cfg.metals[0];
}
function metalNameClass(metal) {
  if (!metal) return '';
  if (metal.priceKey === 'gold_usd') return 'mn-gold';
  if (metal.priceKey === 'silver_usd') return 'mn-silver';
  if (metal.priceKey === 'platinum_usd') return 'mn-platinum';
  if (metal.priceKey === 'palladium_usd') return 'mn-palladium';
  return '';
}
// 取某个金属的固定加价（每个金属自己的；黄金默认 FIXED_MARKUP 即 -3，其它默认 0）
function metalFixedMarkup(metalKey) {
  var m = cfg.metals.find(function (x) { return x.key === metalKey; });
  if (m && typeof m.fixedMarkup === 'number' && !isNaN(m.fixedMarkup)) return m.fixedMarkup;
  return (metalKey === 'gold') ? FIXED_MARKUP : 0;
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
  var fixedMarkup = metalFixedMarkup('gold'); // 这里算的是黄金的基础价，用黄金自己的固定加价
  // 主源：https://gold.750319.xyz/（一次拿到四种金属美元价 + 汇率）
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
        var metalUsd = {};
        ['gold_usd', 'silver_usd', 'platinum_usd', 'palladium_usd'].forEach(function (k) {
          var v = Number(d && d[k]);
          metalUsd[k] = (v > 0) ? v : null;
        });
        return { ok: base !== null, xau: xau, cny: finalRate, base: base, rateSource: finalSource, priceSource: 'gold.750319.xyz', metalUsd: metalUsd };
      }
    }
    console.log('[gold-shop] 自有金价代理返回无效，回退备用源');
  } catch (e) {
    console.log('[gold-shop] 自有金价代理拉取失败，回退备用源', e);
  }
  // 备用源：gold-api 国际金价 + er-api 美元汇率（并行）；备用源只有黄金价，
  // 白银/铂金/钯金本轮不更新，沿用上次的价或兜底快照。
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
  return {
    ok: base2 !== null, xau: xau2, cny: finalRate2, base: base2, rateSource: finalSource2, priceSource: 'gold-api.com',
    metalUsd: { gold_usd: xau2, silver_usd: null, platinum_usd: null, palladium_usd: null }
  };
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
var calc = { dir: 'buy', grams: '10', purity: '千足金', customPurity: '', factor: 0.999, tradeTime: '', metal: 'gold' };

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
  $('priceTable').classList.toggle('hide-hl', !cfg.display.showPriceHighLow);
  $('calcBox').hidden = !cfg.display.showCalc;
  $('apptBox').hidden = !cfg.display.showAppt;
  $('addressBox').hidden = !cfg.display.showAddress;
  // 地址 / 电话（没填显示“待填写”）；微信行已从顾客地址区删掉，改扫右侧二维码
  setAddrValue($('addrAddress'), cfg.address);
  setAddrValue($('addrPhone'), cfg.phone);
  // 店铺二维码：两个位置。只用一个时放左侧，右侧空着占位（不那么靠右）；
  // 两个都传就并排显示；都没传整个二维码区不显示、不占位。
  var hasQr1 = !!cfg.qrCode, hasQr2 = !!cfg.qrCode2;
  var qrBox1 = $('addrQrBox1'), qrBox2 = $('addrQrBox2');
  if (hasQr1) { $('addrQrImg1').src = cfg.qrCode; $('addrQrImg1').hidden = false; qrBox1.hidden = false; }
  else { $('addrQrImg1').removeAttribute('src'); $('addrQrImg1').hidden = true; qrBox1.hidden = true; }
  if (hasQr2) { $('addrQrImg2').src = cfg.qrCode2; $('addrQrImg2').hidden = false; qrBox2.hidden = false; }
  else { $('addrQrImg2').removeAttribute('src'); $('addrQrImg2').hidden = true; qrBox2.hidden = !hasQr1; }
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
    // 非黄金商品在名字后标金属（如“成品银条·白银”），别让用户把金银搞混；
    // 黄金商品不加后缀，保持原来样子。
    var m = metalOfProduct(p);
    btn.textContent = p.label + ((m && m.key !== 'gold') ? '·' + m.name : '');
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
// 后台新增商品后自动出现在这里），按所属金属分组，标清楚是金还是银。
function renderCalcProduct() {
  var sel = $('calcProduct');
  sel.innerHTML = '';
  cfg.metals.forEach(function (m) {
    var ps = cfg.products.filter(function (p) { return metalOfProduct(p).key === m.key; });
    if (ps.length === 0) return;
    var grp = document.createElement('optgroup');
    grp.label = m.name;
    ps.forEach(function (p) {
      var opt = document.createElement('option');
      opt.value = p.label; opt.textContent = p.label;
      grp.appendChild(opt);
    });
    sel.appendChild(grp);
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
// 选商品（下拉和含量按钮共用）：含量选中态、单价、估算金额都跟着变；
// 同时记下该商品所属金属（自定义含量时沿用上一个商品的金属，不乱跳）。
function setCalcPurity(key) {
  calc.purity = key;
  if (key !== 'custom') {
    var prod = cfg.products.find(function (p) { return p.label === key; });
    if (prod) calc.metal = metalOfProduct(prod).key;
  }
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
// 价格表：按金属列表渲染，一行一个金属（黄金、白银、铂金、钯金等）。
// 行的 id 按金属 key 生成，updateMetalPrices 只更新数值、不重建行。
function renderPriceTable() {
  var box = $('priceTableRows');
  box.innerHTML = '';
  cfg.metals.forEach(function (m, idx) {
    var row = document.createElement('div');
    row.className = 'tr' + (idx % 2 === 0 ? ' row-a' : '');
    row.dataset.metalKey = m.key;
    var nameCell = document.createElement('div');
    nameCell.className = 'td col-name ' + metalNameClass(m);
    nameCell.textContent = m.name;
    var buyCell = document.createElement('div');
    buyCell.className = 'td price-cell';
    buyCell.innerHTML = '<span class="red" id="mb-' + m.key + '">--</span>' +
      '<span class="ref-line">参考 <span id="mbr-' + m.key + '">--</span></span>';
    var sellCell = document.createElement('div');
    sellCell.className = 'td price-cell';
    sellCell.innerHTML = '<span class="red" id="ms-' + m.key + '">--</span>' +
      '<span class="ref-line">参考 <span id="msr-' + m.key + '">--</span></span>';
    var hlCell = document.createElement('div');
    hlCell.className = 'td hl-cell';
    hlCell.innerHTML = '<span class="red" id="mh-' + m.key + '">--</span>' +
      '<span class="green" id="ml-' + m.key + '">--</span>';
    row.appendChild(nameCell);
    row.appendChild(buyCell);
    row.appendChild(sellCell);
    row.appendChild(hlCell);
    box.appendChild(row);
  });
}
function updateMetalPrices() {
  cfg.metals.forEach(function (m) {
    var p = computeMetalPrices(m);
    var setText = function (id, v) { var el = $(id); if (el) el.textContent = v; };
    setText('mb-' + m.key, p.buyback);
    setText('mbr-' + m.key, p.refBuyback);
    setText('ms-' + m.key, p.sell);
    setText('msr-' + m.key, p.refSell);
    setText('mh-' + m.key, p.high);
    setText('ml-' + m.key, p.low);
  });
}
function renderPrices() {
  updateMetalPrices();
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
    var highRmb = (high !== null && res.cny) ? xauUsdToRmbPerGram(high, res.cny, cfg.premiumPct, metalFixedMarkup('gold')) : null;
    var lowRmb = (low !== null && res.cny) ? xauUsdToRmbPerGram(low, res.cny, cfg.premiumPct, metalFixedMarkup('gold')) : null;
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
  // 按金属各自更新基础价和高/低：有该金属的实时美元价才更新，
  // 没有（备用源只有黄金、或上游缺字段）就沿用上次的价或兜底快照，不共用。
  if (res.metalUsd && res.cny) {
    cfg.metals.forEach(function (m) {
      var usd = Number(res.metalUsd[m.priceKey]);
      if (!usd || usd <= 0) return;
      var base = xauUsdToRmbPerGram(usd, res.cny, cfg.premiumPct, m.fixedMarkup); // 各金属用自己的固定加价
      if (base === null) return;
      var st = metalLive[m.key];
      if (!st) {
        st = { usd: usd, buyback: base, sell: base, high: base, low: base };
        metalLive[m.key] = st;
        return;
      }
      st.usd = usd;
      st.buyback = base;
      st.sell = base;
      st.high = (st.high === null || isNaN(st.high)) ? base : Math.max(st.high, base);
      st.low = (st.low === null || isNaN(st.low)) ? base : Math.min(st.low, base);
    });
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
  // 用当前商品所属金属的价算（成品银条用白银价，不是黄金价），
  // 再加该金属的回购/销售加减数。
  var metal = cfg.metals.find(function (m) { return m.key === calc.metal; }) || cfg.metals[0];
  var p = computeMetalPrices(metal);
  var unitStr = calc.dir === 'buy' ? p.sell : p.buyback;
  var unit = parseFloat(unitStr);
  var grams = parseFloat(calc.grams);
  var factor = Number(calc.factor) || 0.999;
  var ok = !isNaN(unit) && !isNaN(grams) && grams > 0;
  var amount = ok ? (unit * grams * factor).toFixed(2) : '0.00';
  var purityLabel = calc.purity === 'custom' ? '自定义' : calc.purity;
  if (metal && metal.key !== 'gold') purityLabel += '·' + metal.name;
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
// 设置页店价预览：用上次拉到的实时行情 + 表单里当前的换算参数重算黄金基础价；
// 没拉到过用快照。回购/销售价在价格表上按各金属的加减数算，这里只预览基础价。
function refreshSettingsPreview() {
  var premium = parseFloat($('fPremiumPct').value);
  premium = isNaN(premium) ? 0 : premium;
  // 固定加价用表单里黄金那行的值（每个金属自己的固定加价）；
  // 表单没打开时用配置里黄金的固定加价。
  var fixed = metalFixedMarkup('gold');
  var list = $('metalsList');
  if (list) {
    var goldRow = list.querySelector('[data-metal-key="gold"]');
    if (goldRow) {
      var fi = goldRow.querySelector('.metal-fixedmarkup');
      if (fi) { var fv = parseFloat(fi.value); if (!isNaN(fv)) fixed = fv; }
    }
  }
  var base = null;
  if (lastLive && lastLive.xau && lastLive.cny) {
    base = xauUsdToRmbPerGram(lastLive.xau, lastLive.cny, premium, fixed);
  }
  if (base === null) base = parseFloat(REF_PRICES[0].sell);
  $('previewBase').textContent = base.toFixed(2);
}
// 商品行金属下拉：选项就是当前金属列表（管理员新增金属后自动出现，
// 下面 syncProductMetalOptions 会在金属增删时刷新所有商品行的下拉）。
function fillMetalSelect(sel, currentKey) {
  sel.innerHTML = '';
  cfg.metals.forEach(function (m) {
    var opt = document.createElement('option');
    opt.value = m.key; opt.textContent = m.name;
    sel.appendChild(opt);
  });
  if (cfg.metals.some(function (m) { return m.key === currentKey; })) sel.value = currentKey;
  else if (cfg.metals.length > 0) sel.value = cfg.metals[0].key;
}
function syncProductMetalOptions() {
  // 金属增删后，刷新所有商品行的金属下拉（保留已选值，选的金属被删了就回第一个）
  $('productsList').querySelectorAll('.prod-metal').forEach(function (sel) {
    fillMetalSelect(sel, sel.value);
  });
  var newSel = $('newProductMetal');
  if (newSel) fillMetalSelect(newSel, newSel.value || 'gold');
}
function productRow(label, ratio, metal) {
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
  // 所属金属：算价用哪个金属的市场价（成品银条选白银，就按白银价算）
  var metalSel = document.createElement('select');
  metalSel.className = 'input prod-metal';
  metalSel.setAttribute('aria-label', '所属金属');
  fillMetalSelect(metalSel, metal || 'gold');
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
  row.appendChild(handle); row.appendChild(lab); row.appendChild(rat); row.appendChild(metalSel);
  row.appendChild(up); row.appendChild(down); row.appendChild(del);
  attachProductDrag(row, handle);
  return row;
}
// 金属管理行：名字 + 跟哪个市场价 + 回购/销售加减 + 删。
// key 存在 dataset 里，保存时带回；黄金（key=gold）不能删，没有删除按钮。
function metalRow(metal) {
  var row = document.createElement('div');
  row.className = 'metal-row';
  row.dataset.metalKey = metal.key;
  var nameInp = document.createElement('input');
  nameInp.type = 'text'; nameInp.className = 'input metal-name-input'; nameInp.value = metal.name; nameInp.placeholder = '金属名';
  var priceSel = document.createElement('select');
  priceSel.className = 'metal-pricekey';
  priceSel.setAttribute('aria-label', '跟哪个市场价');
  PRICE_SOURCES.forEach(function (s) {
    var opt = document.createElement('option');
    opt.value = s.key; opt.textContent = '跟' + s.label;
    priceSel.appendChild(opt);
  });
  priceSel.value = metal.priceKey;
  var buyTag = document.createElement('span');
  buyTag.className = 'metal-adj-tag'; buyTag.textContent = '回购';
  var buyInp = document.createElement('input');
  buyInp.type = 'text'; buyInp.className = 'input metal-adj metal-buyadj'; buyInp.value = String(metal.buyAdj); buyInp.inputMode = 'text';
  buyInp.placeholder = '如 -10';
  var sellTag = document.createElement('span');
  sellTag.className = 'metal-adj-tag'; sellTag.textContent = '销售';
  var sellInp = document.createElement('input');
  sellInp.type = 'text'; sellInp.className = 'input metal-adj metal-selladj'; sellInp.value = String(metal.sellAdj); sellInp.inputMode = 'text';
  sellInp.placeholder = '如 30';
  var fixedTag = document.createElement('span');
  fixedTag.className = 'metal-adj-tag'; fixedTag.textContent = '固定加价';
  var fixedInp = document.createElement('input');
  fixedInp.type = 'text'; fixedInp.className = 'input metal-adj metal-fixedmarkup'; fixedInp.value = String(metal.fixedMarkup); fixedInp.inputMode = 'text';
  fixedInp.placeholder = '如 -3';
  if (metal.key === 'gold') fixedInp.addEventListener('input', refreshSettingsPreview);
  row.appendChild(nameInp); row.appendChild(priceSel);
  row.appendChild(buyTag); row.appendChild(buyInp);
  row.appendChild(sellTag); row.appendChild(sellInp);
  row.appendChild(fixedTag); row.appendChild(fixedInp);
  if (metal.key === 'gold') {
    var fixed = document.createElement('span');
    fixed.className = 'metal-fixed'; fixed.textContent = '黄金不能删';
    row.appendChild(fixed);
  } else {
    var del = document.createElement('button');
    del.type = 'button'; del.className = 'btn-del'; del.textContent = '删';
    del.addEventListener('click', function () {
      row.remove();
      syncProductMetalOptions();
    });
    row.appendChild(del);
  }
  return row;
}
// 通知地址行：一个输入框 + 删除按钮（SendKey 和邮箱共用）
function notifyRow(value, inputType) {
  var row = document.createElement('div');
  row.className = 'notify-row';
  var inp = document.createElement('input');
  inp.type = inputType || 'text'; inp.className = 'input notify-input'; inp.value = value || '';
  inp.autocomplete = 'off';
  var del = document.createElement('button');
  del.type = 'button'; del.className = 'btn-del'; del.textContent = '删除';
  del.addEventListener('click', function () { row.remove(); });
  row.appendChild(inp); row.appendChild(del);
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
  // 店铺二维码预览：有就显示，没上传就隐藏
  var hasQr = !!cfg.qrCode;
  $('qrPreviewBox').hidden = !hasQr;
  if (hasQr) $('qrPreviewImg').src = cfg.qrCode;
  else $('qrPreviewImg').removeAttribute('src');
  $('qrFileInput').value = '';
  var hasQr2 = !!cfg.qrCode2;
  $('qrPreviewBox2').hidden = !hasQr2;
  if (hasQr2) $('qrPreviewImg2').src = cfg.qrCode2;
  else $('qrPreviewImg2').removeAttribute('src');
  $('qrFileInput2').value = '';
  $('fPremiumPct').value = String(cfg.premiumPct);
  $('pricingNoteHint').textContent = cfg.texts.pricingNote || '';
  // 金属管理：一行一个金属
  var ml = $('metalsList');
  ml.innerHTML = '';
  cfg.metals.forEach(function (m) { ml.appendChild(metalRow(m)); });
  $('newMetalName').value = ''; $('newMetalBuyAdj').value = ''; $('newMetalSellAdj').value = ''; $('newMetalFixedMarkup').value = '';
  $('newMetalPriceKey').value = 'gold_usd';
  var pl = $('productsList');
  pl.innerHTML = '';
  cfg.products.forEach(function (p) { pl.appendChild(productRow(p.label, p.ratio, p.metal)); });
  $('newProductLabel').value = ''; $('newProductRatio').value = '';
  fillMetalSelect($('newProductMetal'), 'gold');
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
  // 通知地址：各一个列表；空着就留一行空行，方便直接填
  var pk = $('pushKeysList');
  pk.innerHTML = '';
  (cfg.apptPushSendKeys.length ? cfg.apptPushSendKeys : ['']).forEach(function (v) {
    pk.appendChild(notifyRow(v, 'text'));
  });
  $('newPushKey').value = '';
  var ne = $('notifyEmailsList');
  ne.innerHTML = '';
  (cfg.apptNotifyEmails.length ? cfg.apptNotifyEmails : ['']).forEach(function (v) {
    ne.appendChild(notifyRow(v, 'email'));
  });
  $('newNotifyEmail').value = '';
  renderApptsList();
  loadCloudAppts();
  refreshSettingsPriceLine();
  refreshSettingsPreview();
}
// 把管理员填的通知地址（SendKey 列表、收件邮箱列表）同步到 Worker 的 KV 里，
// 顾客下单时 Worker 从 KV 读出来发推送和邮件。同步失败不拦本地保存，
// 只返回 false，让保存流程弹提示、请管理员重新保存一次。
async function syncApptSettingsToCloud(sendKeys, notifyEmails) {
  try {
    var res = await fetchWithTimeout(APPT_SETTINGS_URL, 8000, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sendKeys: sendKeys || [], notifyEmails: notifyEmails || [] })
    });
    if (!res || !res.ok) return false;
    var d = await res.json();
    return !!(d && d.ok);
  } catch (e) {
    console.log('[gold-shop] 通知地址云端同步失败', e);
    return false;
  }
}
// 读一个通知地址列表里的值：去空、去重
function readNotifyList(listId) {
  var out = [];
  $(listId).querySelectorAll('.notify-input').forEach(function (inp) {
    var t = (inp.value || '').trim();
    if (t && out.indexOf(t) < 0) out.push(t);
  });
  return out;
}
// 店铺二维码：上传后存成 data URL 放进设置（localStorage），刷新后还在；
// 立即生效，不用再点“保存设置”。清除同理。slot 1 用左侧位，slot 2 用右侧位。
function onQrFileChange(e, slot) {
  var key = slot === 2 ? 'qrCode2' : 'qrCode';
  var previewBox = slot === 2 ? 'qrPreviewBox2' : 'qrPreviewBox';
  var previewImg = slot === 2 ? 'qrPreviewImg2' : 'qrPreviewImg';
  var file = e.target.files && e.target.files[0];
  if (!file) return;
  if (file.type && file.type.indexOf('image/') !== 0) { toast('请选择图片文件'); e.target.value = ''; return; }
  var reader = new FileReader();
  reader.onload = function () {
    cfg[key] = String(reader.result || '');
    if (!saveConfig(cfg)) { toast('保存失败，请重试'); return; }
    $(previewBox).hidden = false;
    $(previewImg).src = cfg[key];
    renderStatic();
    toast('二维码已保存');
  };
  reader.onerror = function () { toast('读取图片失败，请重试'); };
  reader.readAsDataURL(file);
  e.target.value = '';
}
function onQrClear(slot) {
  var key = slot === 2 ? 'qrCode2' : 'qrCode';
  var previewBox = slot === 2 ? 'qrPreviewBox2' : 'qrPreviewBox';
  var previewImg = slot === 2 ? 'qrPreviewImg2' : 'qrPreviewImg';
  if (!cfg[key]) { toast('当前没有二维码'); return; }
  cfg[key] = '';
  if (!saveConfig(cfg)) { toast('保存失败，请重试'); return; }
  $(previewBox).hidden = true;
  $(previewImg).removeAttribute('src');
  renderStatic();
  toast('二维码已清除');
}
function parseParam(v) {
  var n = parseFloat(v);
  return isNaN(n) ? 0 : Math.round(n * 1000) / 1000;
}
async function onSaveSettings() {
  if (!authed) { toast('请先登录'); return; }
  var premiumPct = parseParam($('fPremiumPct').value);
  // 金属管理：名字不能为空、不能重名，跟的市场价必须是四个之一；
  // 至少保留一个金属，黄金（key=gold）删不掉、一定在。
  var metals = [];
  var seenMetalKey = {}, seenMetalName = {};
  var mrows = $('metalsList').querySelectorAll('.metal-row');
  for (var mi = 0; mi < mrows.length; mi++) {
    var mkey = mrows[mi].dataset.metalKey || '';
    var mname = (mrows[mi].querySelector('.metal-name-input').value || '').trim();
    var mpriceKey = mrows[mi].querySelector('.metal-pricekey').value || 'gold_usd';
    if (!mname) { toast('金属名不能为空'); return; }
    if (seenMetalName[mname]) { toast('金属名不能重复：' + mname); return; }
    if (!PRICE_SOURCES.some(function (s) { return s.key === mpriceKey; })) { toast('金属跟价不对：' + mname); return; }
    seenMetalKey[mkey] = true;
    seenMetalName[mname] = true;
    metals.push({
      key: mkey,
      name: mname,
      priceKey: mpriceKey,
      buyAdj: parseParam(mrows[mi].querySelector('.metal-buyadj').value),
      sellAdj: parseParam(mrows[mi].querySelector('.metal-selladj').value),
      fixedMarkup: parseParam(mrows[mi].querySelector('.metal-fixedmarkup').value)
    });
  }
  if (metals.length === 0) { toast('至少保留一个金属'); return; }
  if (!metals.some(function (m) { return m.key === 'gold'; })) { toast('黄金不能删'); return; }
  // 预计算商品：名字不能为空、不能重名，系数要合法，所属金属取下拉框的值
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
    var pmetal = rows[i].querySelector('.prod-metal').value || 'gold';
    if (!metals.some(function (m) { return m.key === pmetal; })) pmetal = 'gold';
    products.push({ label: label, ratio: ratio, metal: pmetal });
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
    qrCode: cfg.qrCode, // 二维码由上传/清除时单独存，这里只带上、不覆盖
    qrCode2: cfg.qrCode2,
    premiumPct: premiumPct,
    metals: metals,
    products: products,
    services: services,
    texts: texts,
    display: display,
    refreshSeconds: refreshSeconds,
    apptPushSendKeys: readNotifyList('pushKeysList'),
    apptNotifyEmails: readNotifyList('notifyEmailsList')
  };
  if (!saveConfig(newCfg)) { toast('保存失败，请重试'); return; }
  cfg = newCfg;
  // 通知地址同步到云端（Worker KV），顾客下单时 Worker 用它发推送和邮件；
  // 同步失败只提示、不拦保存，推送和邮件仍用云端旧地址，重新保存一次即可。
  var cloudOk = await syncApptSettingsToCloud(newCfg.apptPushSendKeys, newCfg.apptNotifyEmails);
  // 选中的含量商品被删了，回到第一个商品；金属变了，跟着换
  if (calc.purity !== 'custom' && !cfg.products.some(function (p) { return p.label === calc.purity; })) {
    calc.purity = cfg.products[0].label;
  }
  if (calc.purity !== 'custom') {
    var curProd = cfg.products.find(function (p) { return p.label === calc.purity; });
    if (curProd) calc.metal = metalOfProduct(curProd).key;
  }
  if (!cfg.metals.some(function (m) { return m.key === calc.metal; })) calc.metal = cfg.metals[0].key;
  calc.factor = resolvePurityFactor();
  // 金属可能增删改名：重建价格表行、重置每金属的实时状态（兜底价），再拉一次实时价
  initMetalState();
  renderPriceTable();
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
  d.qrCode = cfg.qrCode; // 二维码也保留，和店名/地址/电话/微信号一样
  d.qrCode2 = cfg.qrCode2;
  d.apptPushSendKeys = cfg.apptPushSendKeys;
  d.apptNotifyEmails = cfg.apptNotifyEmails;
  if (!saveConfig(d)) { toast('恢复失败，请重试'); return; }
  cfg = d;
  calc.purity = cfg.products[0].label;
  calc.metal = metalOfProduct(cfg.products[0]).key;
  calc.factor = resolvePurityFactor();
  initMetalState();
  renderPriceTable();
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
  // 店铺二维码：点“上传二维码”调出相册/文件选择，点“清除”删掉（1 左侧位，2 右侧位）
  $('qrFileInput').addEventListener('change', function (e) { onQrFileChange(e, 1); });
  $('qrFileInput2').addEventListener('change', function (e) { onQrFileChange(e, 2); });
  $('qrClearBtn').addEventListener('click', function () { onQrClear(1); });
  $('qrClearBtn2').addEventListener('click', function () { onQrClear(2); });
  $('loginPwd').addEventListener('keydown', function (e) { if (e.key === 'Enter') onLoginSubmit(); });
  $('setupPwd2').addEventListener('keydown', function (e) { if (e.key === 'Enter') onSetupSubmit(); });
  // 点遮罩空白处关闭
  [$('settingsOverlay'), $('apptModal')].forEach(function (ov) {
    ov.addEventListener('click', function (e) { if (e.target === ov) ov.hidden = true; });
  });
  $('btnApptModalOk').addEventListener('click', function () { $('apptModal').hidden = true; });
  // 换算参数（溢价%）改了，实时重算设置页预览（固定加价是黄金行自己的，改黄金行时也触发）
  $('fPremiumPct').addEventListener('input', refreshSettingsPreview);
  // 新增金属：名字 + 跟哪个市场价 + 回购/销售加减 + 固定加价（默认 0）；加完刷新所有商品行的金属下拉
  $('btnMetalAdd').addEventListener('click', function () {
    var name = ($('newMetalName').value || '').trim();
    var priceKey = $('newMetalPriceKey').value || 'gold_usd';
    if (!name) { toast('请填写金属名'); return; }
    var exists = false;
    $('metalsList').querySelectorAll('.metal-name-input').forEach(function (inp) {
      if (inp.value.trim() === name) exists = true;
    });
    if (exists) { toast('已有同名金属'); return; }
    if (!PRICE_SOURCES.some(function (s) { return s.key === priceKey; })) { toast('跟价不对'); return; }
    var key = 'm' + Date.now().toString(36);
    var buyAdj = parseParam($('newMetalBuyAdj').value);
    var sellAdj = parseParam($('newMetalSellAdj').value);
    var fixedMarkup = parseParam($('newMetalFixedMarkup').value);
    $('metalsList').appendChild(metalRow({ key: key, name: name, priceKey: priceKey, buyAdj: buyAdj, sellAdj: sellAdj, fixedMarkup: fixedMarkup }));
    syncProductMetalOptions();
    $('newMetalName').value = ''; $('newMetalBuyAdj').value = ''; $('newMetalSellAdj').value = ''; $('newMetalFixedMarkup').value = '';
    $('newMetalPriceKey').value = 'gold_usd';
  });
  // 新增商品：带所属金属（默认黄金；成品银条这类归白银的在这里选白银）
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
    var metal = $('newProductMetal').value || 'gold';
    $('productsList').appendChild(productRow(label, ratio, metal));
    $('newProductLabel').value = ''; $('newProductRatio').value = '';
  });
  // 通知地址：各加一行
  $('btnPushKeyAdd').addEventListener('click', function () {
    var v = ($('newPushKey').value || '').trim();
    if (!v) { toast('请填写 SendKey'); return; }
    var exists = false;
    $('pushKeysList').querySelectorAll('.notify-input').forEach(function (inp) {
      if (inp.value.trim() === v) exists = true;
    });
    if (exists) { toast('已加过这个 SendKey'); return; }
    $('pushKeysList').appendChild(notifyRow(v, 'text'));
    $('newPushKey').value = '';
  });
  $('btnNotifyEmailAdd').addEventListener('click', function () {
    var v = ($('newNotifyEmail').value || '').trim();
    if (!v) { toast('请填写收件邮箱'); return; }
    var exists = false;
    $('notifyEmailsList').querySelectorAll('.notify-input').forEach(function (inp) {
      if (inp.value.trim() === v) exists = true;
    });
    if (exists) { toast('已加过这个邮箱'); return; }
    $('notifyEmailsList').appendChild(notifyRow(v, 'email'));
    $('newNotifyEmail').value = '';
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
  // 商品后面的 ▼ 箭头点一下也要能拉开下拉框。
  // showPicker 有的浏览器会抛错（比如还没获得焦点时），没兜底就直接冒泡、
  // 下拉框打不开；这里 try/catch，抛错或不支持时退回 focus + click，
  // 保证不管哪种浏览器点箭头都能拉开。箭头 span 很小，只盖住 select
  // 右侧的 padding 区，点 select 本身也能直接拉开，两个都能点。
  $('calcProductArrow').addEventListener('click', function () {
    var sel = $('calcProduct');
    try {
      if (sel.showPicker) { sel.showPicker(); return; }
    } catch (e) { /* 掉到下面兜底 */ }
    try { sel.focus(); } catch (e2) { /* 忽略 */ }
    try { sel.click(); } catch (e3) { /* 忽略 */ }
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
  initMetalState();
  renderPriceTable();
  renderStatic();
  renderPrices();
  renderIntl();
  calc.factor = resolvePurityFactor();
  var firstProd = cfg.products.find(function (p) { return p.label === calc.purity; });
  if (firstProd) calc.metal = metalOfProduct(firstProd).key;
  calc.tradeTime = tradeTimeNow();
  $('tradeTime').value = calc.tradeTime;
  $('apptDate').value = todayStr();
  updateCalcAmount();
  bindEvents();
  fetchLiveBase();
  restartLiveTimer(cfg.refreshSeconds * 1000);
}

document.addEventListener('DOMContentLoaded', init);
