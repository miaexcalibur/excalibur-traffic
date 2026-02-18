const express = require("express");
const basicAuth = require("express-basic-auth");
const path = require("path");
require("dotenv").config();

// ✅ fetch polyfill (Node < 18)
const fetchFn =
  global.fetch ||
  ((...args) =>
    import("node-fetch").then(({ default: fetch }) => fetch(...args)));

const app = express();
const SITE_USER = process.env.SITE_USER;
const SITE_PASS = process.env.SITE_PASS;

if (!SITE_USER || !SITE_PASS) {
  console.error("❌ Нема SITE_USER або SITE_PASS у .env");
  process.exit(1);
}

// ✅ захист ВСЬОГО сайту + API
app.use(
  basicAuth({
    users: { [SITE_USER]: SITE_PASS },
    challenge: true,
  })
);

const PORT = process.env.PORT || 3000;

const BASE = process.env.BASE_URL || "https://openapi.keycrm.app/v1";

// ====== 2 TOKENS ======
const TOKENS = {
  ES: process.env.KEYCRM_TOKEN_ES,
  IT: process.env.KEYCRM_TOKEN_IT,
};

if (!TOKENS.ES && !TOKENS.IT) {
  console.error("❌ Нема KEYCRM_TOKEN_ES / KEYCRM_TOKEN_IT у .env");
  process.exit(1);
}

function authHeaders(token) {
  return { Accept: "application/json", Authorization: `Bearer ${token}` };
}

async function getJson(url, token) {
  const r = await fetchFn(url, { headers: authHeaders(token) });
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {}
  return { ok: r.ok, status: r.status, text, json };
}

function clamp(n, min, max) {
  const x = Number(n);
  if (Number.isNaN(x)) return min;
  return Math.max(min, Math.min(max, x));
}

// ====== NORMALIZE KeyCRM LIST RESPONSE (підтримка 2 форматів) ======
function pickListAndMeta(payload) {
  const p = payload || {};

  // Формат А: {"data":{"data":[...] , "last_page":.., "total":..}}
  if (p?.data && Array.isArray(p.data?.data)) {
    return {
      items: p.data.data,
      meta: {
        current_page: Number(p.data.current_page || p.current_page || 1),
        last_page: Number(p.data.last_page || p.last_page || 1),
        total: Number(p.data.total || p.total || 0),
      },
      format: "A:data.data",
    };
  }

  // Формат B: {"data":[...], "current_page":.., "last_page":.., "total":..}
  if (Array.isArray(p?.data)) {
    return {
      items: p.data,
      meta: {
        current_page: Number(p.current_page || 1),
        last_page: Number(p.last_page || 1),
        total: Number(p.total || 0),
      },
      format: "B:data[]",
    };
  }

  return { items: [], meta: { current_page: 1, last_page: 1, total: 0 }, format: "unknown" };
}

// ===== ТЕГИ (як у тебе) =====
const TAG_DEP = "Деп";
const TAG_REDEP = ["Редеп 1", "Редеп 2", "Редеп 3", "Редеп 4", "Редеп 5"];
const STATUS_TRANSLATE = {
  "new": "Новий",
  "completed": "Виконано",
  "complete": "Виконано",
  "done": "Виконано",
  "won payout": "Виплата виграшу",
  "payout": "Виплата виграшу",
  "money on hold": "Гроші в холді",
  "hold": "Гроші в холді",
  "dropped": "Кинули",
  "canceled": "Скасовано",
};
// ===== СТАТУСИ (як у тебе було) =====
const STATUS_DONE = 12;

// Назва статусу “За власні кошти” — рахуємо по назві, щоб не треба було знати id
const OWN_FUNDS_STATUS_NAME = "за власні кошти";

// ===== include для KeyCRM =====
// ДОДАВ status, бо він потрібен для перевірки “За власні кошти”
const INCLUDE =
  "tags,status,buyer,products,products.offer,manager,shipping,shipping.deliveryService";

// ===== ДАТИ / ФІЛЬТР =====
function startOfMonthUTC(d) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0));
}
function startOfNextMonthUTC(d) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0));
}

function getPresetRange(rangeKey) {
  const now = new Date();
  if (rangeKey === "this_month") {
    const from = startOfMonthUTC(now);
    const to = startOfNextMonthUTC(now); // exclusive
    return { from, to, label: "Поточний місяць" };
  }
  if (rangeKey === "last_month") {
    const startThis = startOfMonthUTC(now);
    const from = new Date(Date.UTC(startThis.getUTCFullYear(), startThis.getUTCMonth() - 1, 1, 0, 0, 0));
    const to = startThis; // exclusive
    return { from, to, label: "Минулий місяць" };
  }
  return { from: null, to: null, label: "Всі" };
}

function parseYmd(ymd) {
  // "2026-02-01" -> Date UTC 00:00
  const s = String(ymd || "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo, d, 0, 0, 0));
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function addDaysUTC(date, days) {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

function getRangeFromQuery(req) {
  // from/to мають пріоритет
  const fromQ = (req.query.from || "").toString().trim();
  const toQ = (req.query.to || "").toString().trim();

  const from = fromQ ? parseYmd(fromQ) : null;
  const toRaw = toQ ? parseYmd(toQ) : null;

  if (from || toRaw) {
    // to робимо inclusive по даті: [from, to+1day)
    const to = toRaw ? addDaysUTC(toRaw, 1) : null;
    return {
      from,
      to,
      label: `Період ${fromQ || "…"} → ${toQ || "…"}`,
      mode: "custom",
    };
  }

  const rangeKey = (req.query.range || "all").toString().trim();
  const preset = getPresetRange(rangeKey);
  return { ...preset, mode: rangeKey };
}

function inRange(isoStr, from, to) {
  if (!from && !to) return true;
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return false;
  if (from && d < from) return false;
  if (to && d >= to) return false;
  return true;
}

// ===== Extract helpers =====
function extractTags(order) {
  const arr = Array.isArray(order?.tags) ? order.tags : [];
  return arr.map((t) => t?.name).filter(Boolean);
}

function extractProducts(order) {
  const arr = Array.isArray(order?.products) ? order.products : [];
  const products = arr
    .map((p) => ({
      name: p?.name || "",
      qty: Number(p?.quantity || 1),
      purchased_price: Number(p?.purchased_price || 0),
    }))
    .filter((x) => x.name);

  const productNames = [...new Set(products.map((x) => x.name))].join(", ");
  const purchaseSum = products.reduce((s, p) => s + p.purchased_price * p.qty, 0);

  return { products, productNames, purchaseSum };
}

function normalizeOrderForUI(order, crm) {
  const tags = extractTags(order);
  const { productNames, purchaseSum } = extractProducts(order);

  return {
    crm,
    id: order?.id,
    createdAt: order?.created_at || "",
    statusId: order?.status_id,
    statusName: order?.status?.name || "",
    manager: order?.manager?.full_name || "",
    buyer: order?.buyer?.full_name || "",
    deliveryService: order?.shipping?.delivery_service?.name || "",
    tags,
    productNames,
    purchaseSum,
  };
}

function isOwnFundsStatus(order) {
  const name = (order?.status?.name || "").toString().toLowerCase();
  return name.includes(OWN_FUNDS_STATUS_NAME);
}

// ====== CACHE (OKРЕМО ES/IT) ======
let cacheAllOrders = {
  ES: { at: 0, data: null },
  IT: { at: 0, data: null },
};
const CACHE_TTL_MS = 2 * 60 * 1000;

let cacheManagers = {
  ES: { at: 0, managers: null },
  IT: { at: 0, managers: null },
};
const MANAGERS_TTL_MS = 10 * 60 * 1000;

function clearAllCache() {
  cacheAllOrders = { ES: { at: 0, data: null }, IT: { at: 0, data: null } };
  cacheManagers = { ES: { at: 0, managers: null }, IT: { at: 0, managers: null } };
}

// ====== FETCH ALL ORDERS ======
async function fetchAllOrdersSingle(crm) {
  const token = TOKENS[crm];
  if (!token) throw { message: `No token for CRM ${crm}` };

  const now = Date.now();
  if (cacheAllOrders[crm]?.data && now - cacheAllOrders[crm].at < CACHE_TTL_MS) {
    return cacheAllOrders[crm].data;
  }

  const perPage = 50;

  const firstUrl = `${BASE}/order?page=1&limit=${perPage}&include=${encodeURIComponent(INCLUDE)}`;
  const first = await getJson(firstUrl, token);
  if (!first.ok) {
    throw { message: "KeyCRM error (first)", status: first.status, body: first.json || first.text, crm };
  }

  const { items: firstItems, meta: firstMeta, format } = pickListAndMeta(first.json);
  const last_page = Number(firstMeta.last_page || 1);
  const total = Number(firstMeta.total || 0);

  const orders = [];
  orders.push(...firstItems);

  for (let page = 2; page <= last_page; page++) {
    const url = `${BASE}/order?page=${page}&limit=${perPage}&include=${encodeURIComponent(INCLUDE)}`;
    const r = await getJson(url, token);
    if (!r.ok) {
      throw { message: "KeyCRM error (scan)", status: r.status, body: r.json || r.text, page, url, crm };
    }
    const { items } = pickListAndMeta(r.json);
    orders.push(...items);
  }

  cacheAllOrders[crm] = {
    at: now,
    data: { orders, meta: { last_page, total, perPage, format, crm } },
  };

  return cacheAllOrders[crm].data;
}

async function fetchAllOrders(crm) {
  if (crm === "ALL") {
    const [es, it] = await Promise.all([
      TOKENS.ES ? fetchAllOrdersSingle("ES") : Promise.resolve({ orders: [], meta: { crm: "ES" } }),
      TOKENS.IT ? fetchAllOrdersSingle("IT") : Promise.resolve({ orders: [], meta: { crm: "IT" } }),
    ]);

    return {
      orders: [...(es.orders || []), ...(it.orders || [])].map((o) => o), // raw orders
      meta: {
        crm: "ALL",
        sources: {
          ES: es.meta || null,
          IT: it.meta || null,
        },
        total_orders: (es.orders?.length || 0) + (it.orders?.length || 0),
      },
    };
  }

  return fetchAllOrdersSingle(crm);
}

// ====== MANAGERS ======
async function fetchManagersFastSingle(crm, pages = 25, limit = 50) {
  const token = TOKENS[crm];
  if (!token) throw { message: `No token for CRM ${crm}` };

  const now = Date.now();
  if (cacheManagers[crm]?.managers && now - cacheManagers[crm].at < MANAGERS_TTL_MS) {
    return cacheManagers[crm].managers;
  }

  const set = new Set();
  const safePages = clamp(pages, 1, 200);
  const safeLimit = clamp(limit, 1, 50);

  const firstUrl = `${BASE}/order?page=1&limit=${safeLimit}&include=${encodeURIComponent("manager")}`;
  const first = await getJson(firstUrl, token);
  if (!first.ok) {
    throw { message: "KeyCRM error (managers first)", status: first.status, body: first.json || first.text, crm };
  }

  const { items: firstItems, meta: firstMeta } = pickListAndMeta(first.json);
  const last_page = Number(firstMeta.last_page || 1);
  const toScan = Math.min(last_page, safePages);

  for (const o of firstItems) {
    const name = o?.manager?.full_name;
    if (name) set.add(name);
  }

  for (let page = 2; page <= toScan; page++) {
    const url = `${BASE}/order?page=${page}&limit=${safeLimit}&include=${encodeURIComponent("manager")}`;
    const r = await getJson(url, token);
    if (!r.ok) throw { message: "KeyCRM error (managers scan)", status: r.status, body: r.json || r.text, page, url, crm };
    const { items } = pickListAndMeta(r.json);
    for (const o of items) {
      const name = o?.manager?.full_name;
      if (name) set.add(name);
    }
  }

  const managers = [...set].sort((a, b) => a.localeCompare(b));
  cacheManagers[crm] = { at: now, managers };
  return managers;
}

async function fetchManagersFast(crm, pages = 25, limit = 50) {
  if (crm === "ALL") {
    const [es, it] = await Promise.all([
      TOKENS.ES ? fetchManagersFastSingle("ES", pages, limit) : Promise.resolve([]),
      TOKENS.IT ? fetchManagersFastSingle("IT", pages, limit) : Promise.resolve([]),
    ]);
    return [...new Set([...es, ...it])].sort((a, b) => a.localeCompare(b));
  }
  return fetchManagersFastSingle(crm, pages, limit);
}

// ====== STATS BY PRODUCT (твоя логіка + фікс “За власні кошти” + Деп) ======
function calcStatsByProduct(orders, opts = {}, rangeFromQuery) {
  const managerName = opts.managerName || null;
  const productFilter = (opts.productFilter || "").toString().trim();

  const { from, to, label } = rangeFromQuery;

  const map = new Map();

  for (const o of orders) {
    const createdAt = o?.created_at || "";
    if (!inRange(createdAt, from, to)) continue;

    const statusId = Number(o?.status_id || 0);
    const tags = extractTags(o);

    const hasDep = tags.includes(TAG_DEP);
    const redepCountHere = TAG_REDEP.reduce((acc, t) => acc + (tags.includes(t) ? 1 : 0), 0);
    const hasAnyRedep = redepCountHere > 0;

    if (!hasDep && !hasAnyRedep) continue;

    // ✅ Тут головна правка:
    // - ДЕП рахуємо якщо DONE або статус має назву “За власні кошти”
    // - РЕДЕП (як у тебе було) рахуємо тільки DONE
    const depAllowed = hasDep && (statusId === STATUS_DONE || isOwnFundsStatus(o));
    const redepAllowed = hasAnyRedep && statusId === STATUS_DONE;

    if (!depAllowed && !redepAllowed) continue;

    const mgr = o?.manager?.full_name || "";
    if (managerName && mgr !== managerName) continue;

    const { products } = extractProducts(o);
    if (!products.length) continue;

    for (const p of products) {
      const prodName = p.name || "(без назви)";
      if (productFilter && prodName !== productFilter) continue;

      const amount = Number(p.purchased_price || 0) * Number(p.qty || 1);

      if (!map.has(prodName)) {
        map.set(prodName, { product: prodName, depCount: 0, redepCount: 0, depSum: 0, redepSum: 0 });
      }
      const s = map.get(prodName);

      if (depAllowed) {
        s.depCount += 1;
        s.depSum += amount;
      }

      if (redepAllowed) {
        s.redepCount += redepCountHere; // як у тебе було
        s.redepSum += amount;
      }
    }
  }

  const rows = [...map.values()]
    .map((x) => {
      const totalSum = x.depSum + x.redepSum;
      const avgCheck = x.depCount ? totalSum / x.depCount : 0; // твоя формула
      return { ...x, totalSum, avgCheck };
    })
    .sort((a, b) => b.totalSum - a.totalSum);

  const totals = rows.reduce(
    (acc, x) => {
      acc.depCount += x.depCount;
      acc.redepCount += x.redepCount;
      acc.depSum += x.depSum;
      acc.redepSum += x.redepSum;
      return acc;
    },
    { depCount: 0, redepCount: 0, depSum: 0, redepSum: 0 }
  );

  totals.totalSum = totals.depSum + totals.redepSum;
  totals.avgCheck = totals.depCount ? totals.totalSum / totals.depCount : 0;

  return { rows, totals, rangeLabel: label };
}

// ====== CRM picker ======
function pickCrmParam(req) {
  const q = (req.query.crm || "ES").toString().trim().toUpperCase();
  if (q === "ALL") return "ALL";
  if (q === "IT") return "IT";
  return "ES";
}

// ===== Routes =====
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/api/health", (req, res) => res.json({ ok: true }));

// ✅ очистка кешу
app.get("/api/cache/clear", (req, res) => {
  clearAllCache();
  res.json({ ok: true, cleared: ["allOrders(ES/IT)", "managers(ES/IT)"] });
});

// ===== orders-view =====
// crm=ES|IT|ALL
// page/limit працює, але для ALL ми беремо всі і робимо slice (для дебагу нормально)
app.get("/api/orders-view", async (req, res) => {
  try {
    const crm = pickCrmParam(req);

    const page = clamp(req.query.page || 1, 1, 5000);
    const limit = clamp(req.query.limit || 25, 1, 200);

    if (crm === "ALL") {
      const all = await fetchAllOrders("ALL");
      const start = (page - 1) * limit;
      const part = all.orders.slice(start, start + limit);

      const rows = part.map((o) => {
        // не знаємо crm у raw order, тому просто не ставимо або ставимо "ALL"
        // якщо хочеш — можемо додати мітку, але KeyCRM order не містить цього поля
        return normalizeOrderForUI(o, "ALL");
      });

      return res.json({
        ok: true,
        crm: "ALL",
        page,
        limit,
        total: all.orders.length,
        rows,
        meta: all.meta,
      });
    }

    const token = TOKENS[crm];
    if (!token) return res.status(400).json({ error: "token_missing_for_crm", crm });

    const url = `${BASE}/order?page=${page}&limit=${limit}&include=${encodeURIComponent(INCLUDE)}`;
    const r = await getJson(url, token);
    if (!r.ok) {
      return res.status(r.status).json({ error: "KeyCRM error", crm, url, status: r.status, body: r.json || r.text });
    }

    const { items, meta, format } = pickListAndMeta(r.json);
    const rows = items.map((o) => normalizeOrderForUI(o, crm));

    res.json({
      ok: true,
      crm,
      format,
      page: meta.current_page,
      last_page: meta.last_page,
      total: meta.total,
      rows,
    });
  } catch (e) {
    res.status(500).json({ error: "orders_view_failed", details: e });
  }
});

// ===== managers =====
// crm=ES|IT|ALL
app.get("/api/managers", async (req, res) => {
  try {
    const crm = pickCrmParam(req);
    const pages = clamp(req.query.pages || 25, 1, 200);
    const managers = await fetchManagersFast(crm, pages, 50);
    res.json({ ok: true, crm, pages_scanned: pages, managers });
  } catch (e) {
    res.status(500).json({ error: "managers_failed", details: e });
  }
});

// ===== product-list =====
// crm=ES|IT|ALL
app.get("/api/product-list", async (req, res) => {
  try {
    const crm = pickCrmParam(req);
    const all = await fetchAllOrders(crm);

    const set = new Set();
    for (const o of all.orders) {
      const { products } = extractProducts(o);
      for (const p of products) if (p?.name) set.add(p.name);
    }

    res.json({
      ok: true,
      crm,
      meta: all.meta,
      orders_len: all.orders.length,
      products: [...set].sort((a, b) => a.localeCompare(b)),
    });
  } catch (e) {
    res.status(500).json({ error: "product_list_failed", details: e });
  }
});

// ===== product-stats =====
// crm=ES|IT|ALL
// range=this_month|last_month|all
// або from=YYYY-MM-DD&to=YYYY-MM-DD
app.get("/api/product-stats", async (req, res) => {
  try {
    const crm = pickCrmParam(req);
    const product = (req.query.product || "").toString().trim();
    const rangeInfo = getRangeFromQuery(req);

    const all = await fetchAllOrders(crm);
    const result = calcStatsByProduct(all.orders, { productFilter: product }, rangeInfo);

    res.json({
      ok: true,
      crm,
      range: rangeInfo.mode,
      rangeLabel: result.rangeLabel,
      meta: all.meta,
      orders_len: all.orders.length,
      only_status_id_done: STATUS_DONE,
      own_funds_status_match: OWN_FUNDS_STATUS_NAME,
      totals: result.totals,
      rows: result.rows,
    });
  } catch (e) {
    res.status(500).json({ error: "product_stats_failed", details: e });
  }
});

// ===== manager-product-stats =====
// crm=ES|IT|ALL
// manager=...
// range/from/to як вище
app.get("/api/manager-product-stats", async (req, res) => {
  try {
    const crm = pickCrmParam(req);
    const manager = (req.query.manager || "").toString().trim();
    if (!manager) return res.status(400).json({ error: "manager_required" });

    const product = (req.query.product || "").toString().trim();
    const rangeInfo = getRangeFromQuery(req);

    const all = await fetchAllOrders(crm);
    const result = calcStatsByProduct(all.orders, { managerName: manager, productFilter: product }, rangeInfo);

    const productsList = [...new Set(result.rows.map((x) => x.product))].sort((a, b) => a.localeCompare(b));

    res.json({
      ok: true,
      crm,
      manager,
      range: rangeInfo.mode,
      rangeLabel: result.rangeLabel,
      only_status_id_done: STATUS_DONE,
      own_funds_status_match: OWN_FUNDS_STATUS_NAME,
      totals: result.totals,
      rows: result.rows,
      productsList,
    });
  } catch (e) {
    res.status(500).json({ error: "manager_product_stats_failed", details: e });
  }
});

// ===== debug =====
// crm=ES|IT
app.get("/api/debug/one", async (req, res) => {
  try {
    const crm = (req.query.crm || "ES").toString().trim().toUpperCase();
    if (!TOKENS[crm]) return res.status(400).json({ error: "crm_token_missing", crm });

    const url = `${BASE}/order?page=1&limit=1&include=${encodeURIComponent(INCLUDE)}`;
    const r = await getJson(url, TOKENS[crm]);
    const { items, meta, format } = pickListAndMeta(r.json);

    res.json({
      crm,
      ok_fetch: r.ok,
      http_status: r.status,
      format,
      meta,
      first_item_keys: items[0] ? Object.keys(items[0]) : [],
      has_products: Array.isArray(items[0]?.products),
      first_product: items[0]?.products?.[0] || null,
      first_tags: items[0]?.tags?.[0] || null,
      first_status: items[0]?.status || null,
      first_status_id: items[0]?.status_id || null,
      is_own_funds_match: items[0] ? isOwnFundsStatus(items[0]) : false,
    });
  } catch (e) {
    res.status(500).json({ error: "debug_failed", details: e });
  }
});
// ===== ORDER STATUSES CACHE =====
let cacheOrderStatuses = {
  ES: { at: 0, data: null },
  IT: { at: 0, data: null },
};
const STATUS_TTL_MS = 10 * 60 * 1000;

async function fetchOrderStatusesSingle(crm) {
  const token = TOKENS[crm];
  if (!token) throw { message: `No token for CRM ${crm}` };

  const now = Date.now();
  if (cacheOrderStatuses[crm]?.data && (now - cacheOrderStatuses[crm].at) < STATUS_TTL_MS) {
    return cacheOrderStatuses[crm].data;
  }

  // KeyCRM: GET /order/status (пагінація як у інших списків)
  const limit = 50;
  const firstUrl = `${BASE}/order/status?page=1&limit=${limit}`;
  const first = await getJson(firstUrl, token);
  if (!first.ok) {
    throw { message: "KeyCRM error (statuses first)", status: first.status, body: first.json || first.text, crm };
  }

  const { items: firstItems, meta: firstMeta } = pickListAndMeta(first.json);
  const last_page = Number(firstMeta.last_page || 1);

  const items = [...firstItems];

  for (let page = 2; page <= last_page; page++) {
    const url = `${BASE}/order/status?page=${page}&limit=${limit}`;
    const r = await getJson(url, token);
    if (!r.ok) {
      throw { message: "KeyCRM error (statuses scan)", status: r.status, body: r.json || r.text, crm, page, url };
    }
    const { items: more } = pickListAndMeta(r.json);
    items.push(...more);
  }

  // нормалізуємо
  const statuses = items
    .map(s => ({
      id: Number(s?.id),
      name: (s?.name || "").toString(),
      group_id: s?.group_id ?? null,
      group_name: s?.group?.name || null,
      color: s?.color || null,
      sort: s?.sort ?? null,
    }))
    .filter(x => x.id && x.name)
    .sort((a, b) => (a.sort ?? 9999) - (b.sort ?? 9999) || a.id - b.id);

  cacheOrderStatuses[crm] = { at: now, data: statuses };
  return statuses;
}

async function fetchOrderStatuses(crm) {
  if (crm === "ALL") {
    const [es, it] = await Promise.all([
      TOKENS.ES ? fetchOrderStatusesSingle("ES") : Promise.resolve([]),
      TOKENS.IT ? fetchOrderStatusesSingle("IT") : Promise.resolve([]),
    ]);
    return { ES: es, IT: it };
  }
  return fetchOrderStatusesSingle(crm);
}

// ✅ ROUTE: /api/order-statuses?crm=ES|IT|ALL
app.get("/api/order-statuses", async (req, res) => {
  try {
    const crm = pickCrmParam(req); // ES|IT|ALL
    const data = await fetchOrderStatuses(crm);
    res.json({ ok: true, crm, statuses: data });
  } catch (e) {
    res.status(500).json({ error: "order_statuses_failed", details: e });
  }
});

app.listen(PORT, () => {
  console.log(`✅ Сервер: http://localhost:${PORT}`);
  console.log(`Health:   http://localhost:${PORT}/api/health`);
  console.log("Cache cleared: order statuses (ES, IT)");
  console.log(`Debug ES:  http://localhost:${PORT}/api/debug/one?crm=ES`);
  console.log(`Debug IT:  http://localhost:${PORT}/api/debug/one?crm=IT`);
});
