/* ============================================================
   crm-public — публічний API замовлень для CRM
   Пише в ту саму D1 (crm-db) через binding DB.
   Відкрито лише два POST-ендпоінти для сайту: замовлення і зворотний зв'язок.
   Склад для адмінки — у самій CRM (/api/catalog, за Cloudflare Access).
   ============================================================ */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_ITEMS = 50;

/* "https://be4huu.workers.dev/Назватовару" → "Назватовару" */
function slugTitle(fullSlug) {
  if (!fullSlug) return null;
  let path = fullSlug;
  try { path = new URL(fullSlug).pathname; } catch (e) { /* не URL — беремо як є */ }
  const last = path.split("/").filter(Boolean).pop();
  if (!last) return null;
  try { return decodeURIComponent(last).slice(0, 300); } catch (e) { return last.slice(0, 300); }
}

function cors(request) {
  const origin = request.headers.get("Origin") || "*";
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function json(data, status, request) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...cors(request),
    },
  });
}

function str(v, max = 500) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (!s) return null;
  return s.slice(0, max);
}

function splitName(full) {
  const parts = String(full || "").trim().split(/\s+/);
  const first_name = parts.shift() || "";
  const last_name = parts.join(" ");
  return { first_name, last_name: last_name || null };
}

/* Останні 9 цифр телефону — так само, як contacts.phone_key у CRM (тригер у schema.sql) */
function phoneKey(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.length >= 9 ? digits.slice(-9) : "";
}

/* Той самий клієнт (телефон у будь-якому форматі) — той самий контакт, як у CRM */
async function findOrCreateContact(env, { name, email, phone, notes, delivery }) {
  const key = phoneKey(phone);
  const found = key
    ? await env.DB.prepare("SELECT * FROM contacts WHERE phone_key = ? ORDER BY id ASC LIMIT 1").bind(key).first()
    : null;
  const dv = delivery || {};
  if (found) {
    // Публічна форма анонімна: чужий номер телефону не дає права міняти збережені дані клієнта.
    // Заповнюємо лише порожні поля; адреса цього замовлення все одно лежить у нотатках угоди.
    return env.DB.prepare(
      "UPDATE contacts SET email = COALESCE(NULLIF(email,''), ?), " +
      "delivery_city = COALESCE(NULLIF(delivery_city,''), ?), delivery_warehouse = COALESCE(NULLIF(delivery_warehouse,''), ?), " +
      "delivery_recipient = COALESCE(NULLIF(delivery_recipient,''), ?), delivery_phone = COALESCE(NULLIF(delivery_phone,''), ?) " +
      "WHERE id = ? RETURNING *"
    ).bind(email, dv.city || null, dv.branch || null, name, phone, found.id).first();
  }
  const { first_name, last_name } = splitName(name);
  return env.DB.prepare(
    "INSERT INTO contacts (first_name, last_name, email, phone, status, notes, " +
    "delivery_city, delivery_warehouse, delivery_recipient, delivery_phone) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *"
  ).bind(first_name || "Customer", last_name, email, phone, "lead", notes,
    dv.city || null, dv.branch || null, name, phone).first();
}

async function createContact(env, { name, email, phone, notes }) {
  const { first_name, last_name } = splitName(name);
  return env.DB
    .prepare(
      "INSERT INTO contacts (first_name, last_name, email, phone, status, notes) " +
      "VALUES (?, ?, ?, ?, ?, ?) RETURNING *"
    )
    .bind(first_name, last_name, email, phone, "lead", notes)
    .first();
}

async function logActivity(env, { type, subject, notes, contact_id, deal_id }) {
  return env.DB
    .prepare(
      "INSERT INTO activities (type, subject, notes, contact_id, deal_id, done) " +
      "VALUES (?, ?, ?, ?, ?, 0)"
    )
    .bind(type, subject, notes, contact_id, deal_id ?? null)
    .run();
}

async function getSettings(env, keys) {
  const { results } = await env.DB.prepare(
    "SELECT key, value FROM settings WHERE key IN (" + keys.map(() => "?").join(",") + ")"
  ).bind(...keys).all();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}

/* ---------- Telegram (ті самі налаштування, що в CRM: tg_token, tg_chat_id) ---------- */
const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const money = (minor) => String(Math.round(minor) / 100).replace(/\B(?=(\d{3})+(?!\d))/g, " ");

function orderMessage({ deal, contact, items, notes }) {
  return [
    "🛒 <b>Нове замовлення #" + deal.id + "</b> (сайт)",
    "👤 " + esc([contact.first_name, contact.last_name].filter(Boolean).join(" ")) + " · " + esc(contact.phone),
    ...items.map((i) => "• " + esc(i.name || i.slug) + " × " + i.quantity +
      (i.unitPriceMinor ? " — " + money(i.unitPriceMinor * i.quantity) + " грн" : "")),
    "💰 <b>" + money(Math.round(deal.amount * 100)) + " " + esc(deal.currency) + "</b>",
    notes ? esc(notes) : null,
  ].filter(Boolean).join("\n");
}

/* Товари із залишком нижче мінімуму після списання — те саме сповіщення, що й у CRM (stock.js → notifyLowStock) */
async function notifyLowStock(env, s, slugs) {
  const list = [...new Set(slugs.filter(Boolean))];
  if (!list.length) return;
  const { results } = await env.DB.prepare(
    "SELECT slug, name, stock, min_stock FROM products WHERE track = 1 AND stock <= min_stock AND slug IN (" +
    list.map(() => "?").join(",") + ")"
  ).bind(...list).all();
  if (!results.length) return;
  await notifyTelegram(env, s, "⚠️ <b>Закінчується товар</b>\n" +
    results.map((p) => "• " + esc(p.name || p.slug) + " — залишок <b>" + p.stock + "</b> (мін. " + p.min_stock + ")").join("\n"), "stock");
}

async function notifyTelegram(env, s, text, kind = "order") {
  const token = String(s.tg_token || "").trim();
  const chats = String(s.tg_chat_id || "").split(/[\s,;]+/).filter(Boolean);
  let result = { ok: false, error: !token ? "Не задано токен бота" : "Не задано chat_id" };
  if (token && chats.length) {
    const errors = [];
    for (const chat_id of chats) {
      try {
        const res = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id, text, parse_mode: "HTML", disable_web_page_preview: true }),
        });
        const data = await res.json().catch(() => null);
        if (!data || !data.ok) errors.push((data && data.description) || "HTTP " + res.status);
      } catch (e) {
        errors.push(String(e.message || e).split(token).join("***"));
      }
    }
    result = { ok: errors.length < chats.length, error: errors.join("; ") };
  }
  // Той самий журнал, що показує CRM у Налаштуваннях («Остання спроба»)
  await env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES ('tg_last', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).bind(JSON.stringify({ at: new Date().toISOString(), kind, ok: result.ok, error: result.ok ? "" : result.error })).run().catch(() => {});
}

const STOCK_ERROR = "Недостатньо товару на складі";

/* Cloudflare Turnstile: без секрету TURNSTILE_SECRET перевірка вимкнена */
async function turnstileOk(token, request, env) {
  if (!env.TURNSTILE_SECRET) return true;
  if (typeof token !== "string" || !token || token.length > 2048) return false;
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET);
  form.append("response", token);
  const ip = request.headers.get("cf-connecting-ip");
  if (ip) form.append("remoteip", ip);
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const j = await r.json();
    return j.success === true;
  } catch (err) {
    console.error("turnstile:", err && err.message);
    return false;
  }
}

/* ---------- POST /api/public/order ---------- */
async function handleOrder(request, env, ctx) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: "Invalid JSON" }, 400, request);
  if (body.website) return json({ error: "Invalid request" }, 400, request);
  if (!(await turnstileOk(body.turnstileToken, request, env))) {
    return json({ error: "Перевірка «я не робот» не пройдена, спробуйте ще раз" }, 403, request);
  }

  const name = str(body.name, 120);
  const email = str(body.email, 200);
  if (!name) return json({ error: "Вкажіть ім'я" }, 400, request);
  const phone = str(body.phone, 40);
  if (!phone || phone.replace(/\D/g, "").length < 10) {
    return json({ error: "Вкажіть коректний телефон" }, 400, request);
  }
  const messenger = str(body.messenger, 40);
  const messengerContact = str(body.messengerContact, 120);
  if (email && !EMAIL_RE.test(email)) return json({ error: "Некоректний email" }, 400, request);

  const messengerNote = messengerContact
    ? "Зв'язок: " + (messenger ? messenger + " " : "") + "(" + messengerContact + ")"
    : null;

  /* delivery / payment — лише якщо увімкнені окремі поля; інакше все в notes */
  const d = body.delivery && typeof body.delivery === "object" ? body.delivery : null;
  const pay = body.payment && typeof body.payment === "object" ? body.payment : null;
  const delivery = d ? { city: str(d.city, 200), branch: str(d.branch, 200) } : null;
  const deliveryNote = d
    ? "Доставка: " + [d.method, d.city, d.branch && "Відділення: " + d.branch, d.address]
        .map((v) => str(v, 200)).filter(Boolean).join(", ")
    : null;
  const payMethod = pay ? str(pay.method, 200) : null;
  const paymentNote = payMethod ? "Оплата: " + payMethod : null;

  const clientNotes = str(body.notes, 2000);
  const notes = clientNotes || [messengerNote, deliveryNote, paymentNote].filter(Boolean).join("\n") || null;
  const source = str(body.source, 300);
  const orderRef = str(body.orderId, 64);

  if (!Array.isArray(body.items) || !body.items.length) {
    return json({ error: "Кошик порожній" }, 400, request);
  }
  if (body.items.length > MAX_ITEMS) {
    return json({ error: "Забагато позицій" }, 400, request);
  }
  const items = [];
  for (const item of body.items) {
    if (!item || typeof item !== "object") return json({ error: "Некоректна позиція" }, 400, request);
    /* crmId може бути порожнім — тоді падаємо на sku / id товару. Це slug товару у «Складі» CRM. */
    const crmId = str(item.crmId, 100) || str(item.sku, 100) || str(item.id, 100) || str(item.slug, 100) ||
      str(String(item.fullSlug || "").split("/").filter(Boolean).pop(), 100);
    if (!crmId) return json({ error: "Позиція без ідентифікатора" }, 400, request);
    const fullSlug = str(item.fullSlug, 500) || str(item.url, 500) || str(item.slug, 500);
    items.push({
      crmId,
      slug: crmId,
      quantity: Math.max(1, Math.min(999, Math.floor(Number(item.quantity)) || 1)),
      fullSlug,
      name: str(item.title, 300) || slugTitle(fullSlug),
      // CRM рахує лише в гривнях: ціні з браузера в іншій валюті не довіряємо (кошик переводить USD за курсом сайту)
      clientPriceMinor: (str(item.currency, 3) || "UAH").toUpperCase() === "UAH"
        ? Math.max(0, Math.round(Number(item.unitPriceMinor)) || 0) : 0,
      unitPriceMinor: 0,
    });
  }

  /* Повторна відправка того самого orderId не створює дубль */
  const duplicate = async () => {
    if (!orderRef) return null;
    const dup = await env.DB.prepare("SELECT id, contact_id FROM deals WHERE order_id = ?").bind(orderRef).first();
    return dup
      ? json({ ok: true, duplicate: true, orderNumber: String(dup.id), deal_id: dup.id, contact_id: dup.contact_id }, 200, request)
      : null;
  };
  const dup = await duplicate();
  if (dup) return dup;

  const s = await getSettings(env, ["catalog_prices", "tg_token", "tg_chat_id"]);

  /* Товари зі «Складу» CRM: ціна й назва з каталогу, перевірка залишку */
  const slugs = [...new Set(items.map((i) => i.slug))];
  const { results: products } = await env.DB.prepare(
    "SELECT slug, name, price_minor, stock, track FROM products WHERE slug IN (" + slugs.map(() => "?").join(",") + ")"
  ).bind(...slugs).all();
  const bySlug = new Map(products.map((p) => [p.slug, p]));
  const need = new Map();
  for (const i of items) {
    const p = bySlug.get(i.slug);
    if (p && p.price_minor > 0) i.unitPriceMinor = p.price_minor;
    // Ціні з браузера довіряємо лише якщо в CRM вимкнено «Ціни з каталогу складу»
    else if (s.catalog_prices !== "1") i.unitPriceMinor = i.clientPriceMinor;
    if (p && p.name) i.name = i.name || p.name;
    need.set(i.slug, (need.get(i.slug) || 0) + i.quantity);
  }
  const short = products.filter((p) => p.track === 1 && p.stock < need.get(p.slug));
  if (short.length) {
    return json({
      error: STOCK_ERROR + ": " + short.map((p) => (p.name || p.slug) + " — є " + Math.max(0, p.stock) + ", потрібно " + need.get(p.slug)).join("; "),
      out_of_stock: short.map((p) => ({ crmId: p.slug, available: Math.max(0, p.stock) })),
    }, 409, request);
  }

  const amountMinor = items.reduce((sum, i) => sum + i.unitPriceMinor * i.quantity, 0);
  const title = items.length === 1
    ? items[0].name || "Товар #" + items[0].crmId
    : "Web order (" + items.length + " items)";
  const dealNotes = [
    "Website order",
    notes,
    orderRef ? "orderId: " + orderRef : null,
    source ? "Джерело: " + source : null,
  ]
    .filter(Boolean)
    .join("\n");

  const contact = await findOrCreateContact(env, { name, email, phone, notes: "Created from web order", delivery });

  let deal;
  try {
    deal = await env.DB
      .prepare(
        "INSERT INTO deals (title, contact_id, amount, currency, stage, notes, payment_method, order_id) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *"
      )
      .bind(title, contact.id, amountMinor / 100, "UAH", "new", dealNotes, payMethod, orderRef)
      .first();
  } catch (e) {
    // Одночасна повторна відправка: унікальний індекс по order_id не дав створити дубль
    if (orderRef && /UNIQUE/i.test(String(e.message || e))) {
      const again = await duplicate();
      if (again) return again;
    }
    throw e;
  }

  /* Позиції + списання залишків одним пакетом: або все, або нічого.
     Якщо паралельне замовлення встигло забрати товар, тригер trg_products_no_negative
     у базі відхилить пакет — тоді прибираємо угоду і відповідаємо 409. */
  try {
    await env.DB.batch([
      ...items.map((i) =>
        env.DB.prepare(
          "INSERT INTO deal_items (deal_id, slug, name, quantity, unit_price_minor, crm_id, full_slug) VALUES (?, ?, ?, ?, ?, ?, ?)"
        ).bind(deal.id, i.slug, i.name, i.quantity, i.unitPriceMinor, i.crmId, i.fullSlug)
      ),
      env.DB.prepare(
        "UPDATE products SET stock = stock - (SELECT COALESCE(SUM(di.quantity),0) FROM deal_items di WHERE di.deal_id = ?1 AND di.slug = products.slug) " +
        "WHERE track = 1 AND slug IN (SELECT slug FROM deal_items WHERE deal_id = ?1 AND slug IS NOT NULL)"
      ).bind(deal.id),
      env.DB.prepare("UPDATE deals SET stock_applied = 1 WHERE id = ?").bind(deal.id),
    ]);
  } catch (e) {
    await env.DB.prepare("DELETE FROM deals WHERE id = ?").bind(deal.id).run().catch(() => {});
    if (String(e.message || e).includes(STOCK_ERROR)) return json({ error: STOCK_ERROR }, 409, request);
    throw e;
  }

  ctx.waitUntil(notifyTelegram(env, s, orderMessage({ deal, contact, items, notes: dealNotes })).catch(() => {}));
  ctx.waitUntil(notifyLowStock(env, s, items.map((i) => i.slug)).catch(() => {}));

  const outItems = items.map((i) => ({
    crmId: i.crmId, quantity: i.quantity, fullSlug: i.fullSlug, name: i.name, unitPriceMinor: i.unitPriceMinor,
  }));
  return json(
    { ok: true, orderNumber: String(deal.id), deal_id: deal.id, contact_id: contact.id, amountMinor, items: outItems },
    201,
    request
  );
}

/* ---------- POST /api/public/contact ---------- */
async function handleContact(request, env) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: "Invalid JSON" }, 400, request);
  // Той самий захист, що й у замовленні: honeypot і Turnstile (без TURNSTILE_SECRET перевірка вимкнена)
  if (body.website) return json({ error: "Invalid request" }, 400, request);
  if (!(await turnstileOk(body.turnstileToken, request, env))) {
    return json({ error: "Перевірка «я не робот» не пройдена, спробуйте ще раз" }, 403, request);
  }

  const name = str(body.name, 120);
  const email = str(body.email, 200);
  const message = str(body.message, 4000);
  if (!name) return json({ error: "Вкажіть ім'я" }, 400, request);
  if (email && !EMAIL_RE.test(email)) return json({ error: "Некоректний email" }, 400, request);
  if (!message) return json({ error: "Введіть повідомлення" }, 400, request);

  const phone = str(body.phone, 40);
  const messenger = str(body.messenger, 40);
  const messengerContact = str(body.messengerContact, 120);
  if (!email && !phone && !messengerContact) {
    return json({ error: "Вкажіть телефон, email або месенджер" }, 400, request);
  }
  const messengerNote = messengerContact
    ? "\nЗв'язок: " + (messenger ? messenger + " " : "") + "(" + messengerContact + ")"
    : "";
  const subject = str(body.subject, 200) || "Повідомлення з сайту";
  const source = str(body.source, 300);

  const contact = await createContact(env, { name, email, phone, notes: message + messengerNote });

  await logActivity(env, {
    type: "note",
    subject,
    notes: message + messengerNote + (source ? "\nДжерело: " + source : ""),
    contact_id: contact.id,
    deal_id: null,
  });

  return json({ ok: true, contact_id: contact.id }, 201, request);
}

/* ---------- router ---------- */
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors(request) });
    }

    /* Ліміт запитів з однієї IP (binding ORDER_LIMIT у wrangler.toml) */
    if (request.method === "POST" && env.ORDER_LIMIT) {
      const { success } = await env.ORDER_LIMIT.limit({ key: request.headers.get("cf-connecting-ip") || "unknown" });
      if (!success) return json({ error: "Забагато запитів, спробуйте за хвилину" }, 429, request);
    }

    try {
      if (url.pathname === "/api/public/order" && request.method === "POST") {
        return await handleOrder(request, env, ctx);
      }
      if (url.pathname === "/api/public/contact" && request.method === "POST") {
        return await handleContact(request, env);
      }
      return json({ error: "Not found" }, 404, request);
    } catch (err) {
      console.error("crm-public:", err && err.message);
      return json({ error: "Помилка сервера, спробуйте пізніше" }, 500, request);
    }
  },
};
