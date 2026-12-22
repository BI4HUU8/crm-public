/* ============================================================
   crm-public — публічний API замовлень для CRM
   Пише в ту саму D1 (crm-db) через binding DB.
   Для сайту: два POST-ендпоінти (замовлення і зворотний зв'язок).
   Для форми доставки в кошику: GET /api/public/np/… — довідник Нової Пошти (міста, відділення, поштомати, вулиці).
   Для адмінки сайту: GET / POST /api/public/catalog (склад) — за Bearer-токеном CATALOG_TOKEN.
   Та сама логіка є в самій CRM (/api/catalog, за Cloudflare Access) — міняючи одне, міняйте й інше.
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
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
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

/* ---------- Кнопки месенджерів після замовлення ----------
   Кожне замовлення отримує випадковий deals.chat_token. Сайт показує кнопки з ним; коли клієнт відкриває чат,
   месенджер передає код у вебхук, і CRM (messengers.js) привʼязує розмову до замовлення. */
const CHAT_KEYS = ["order_chat_links", "order_chat_text", "tgc_username", "viber_uri", "ig_username", "ig_account_name"];
const DEFAULT_CHAT_TEXT = "Оберіть, де вам зручно спілкуватися щодо замовлення:";

const newChatToken = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");

/* Без бота Viber кнопка не має url: сайт лише надсилає вибір на chat.choose, менеджер пише клієнту сам за номером */
function chatLinks(s, token, origin) {
  if (!token || !/^[0-9a-f]{16}$/.test(token) || s.order_chat_links === "0") return null;
  const links = [];
  if (/^\w{5,64}$/.test(s.tgc_username || "")) {
    links.push({ channel: "telegram", label: "Telegram", url: "https://t.me/" + s.tgc_username + "?start=" + token });
  }
  if (s.viber_uri) {
    links.push({ channel: "viber", label: "Viber", url: "viber://pa?chatURI=" + encodeURIComponent(s.viber_uri) + "&context=" + token });
  } else {
    links.push({ channel: "viber", label: "Viber", done: "Дякуємо! Напишемо вам у Viber на номер із замовлення." });
  }
  const ig = /^@?([\w.]{1,30})$/.exec(s.ig_username || (/^@/.test(s.ig_account_name || "") ? s.ig_account_name : ""));
  if (ig) links.push({ channel: "instagram", label: "Instagram", url: "https://ig.me/m/" + ig[1] + "?ref=" + token });
  return { text: s.order_chat_text || DEFAULT_CHAT_TEXT, links, token, choose: origin + CHOOSE_PATH };
}

/* ---------- POST /api/public/order/messenger ----------
   { token, messenger } — який месенджер клієнт обрав після покупки. Код замовлення випадковий і відомий лише покупцю. */
const CHOOSE_PATH = "/api/public/order/messenger";
async function handleChoose(request, env, ctx) {
  const body = await request.json().catch(() => null);
  const token = String((body && body.token) || ""), messenger = String((body && body.messenger) || "");
  if (!/^[0-9a-f]{16}$/.test(token) || !["viber", "telegram", "instagram"].includes(messenger)) {
    return json({ error: "Invalid request" }, 400, request);
  }
  const deal = await env.DB.prepare(
    "SELECT d.id, d.messenger, c.first_name, c.last_name, c.phone FROM deals d LEFT JOIN contacts c ON c.id = d.contact_id WHERE d.chat_token = ?"
  ).bind(token).first();
  if (!deal) return json({ error: "Not found" }, 404, request);
  if (deal.messenger === messenger) return json({ ok: true }, 200, request); // повторний клік — без нового сповіщення
  await env.DB.prepare("UPDATE deals SET messenger = ? WHERE id = ?").bind(messenger, deal.id).run();
  if (messenger === "viber") {
    // Telegram та Instagram сповіщають самі, коли клієнт відкриє чат; Viber без бота — лише звідси
    const s = await getSettings(env, ["tg_token", "tg_chat_id", "tg_notify_messages", "viber_uri"]);
    if (s.tg_notify_messages !== "0" && !s.viber_uri) {
      ctx.waitUntil(notifyTelegram(env, s, "🟣 <b>Замовлення #" + deal.id + ": клієнт чекає у Viber</b>\n👤 " +
        esc([deal.first_name, deal.last_name].filter(Boolean).join(" ")) + " · " + esc(deal.phone) +
        "\nНапишіть йому першим: у картці замовлення є кнопка «Viber».", "message").catch(() => {}));
    }
  }
  return json({ ok: true }, 200, request);
}

/* ---------- Telegram (ті самі налаштування, що в CRM: tg_token, tg_chat_id) ---------- */
const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const money = (minor) => String(Math.round(minor) / 100).replace(/\B(?=(\d{3})+(?!\d))/g, " ");

function orderMessage({ deal, contact, items, notes }) {
  return [
    "🛒 <b>Нове замовлення #" + deal.id + "</b> (сайт)",
    "👤 " + esc([contact.first_name, contact.last_name].filter(Boolean).join(" ")) + " · " + esc(contact.phone),
    ...items.map((i) => "• " + esc(i.name || i.slug) + " × " + i.quantity +
      (i.unitPriceMinor ? " — " + money(i.unitPriceMinor * i.quantity) + " грн" : "") +
      (i.clientPriceMinor > 0 && i.clientPriceMinor !== i.unitPriceMinor
        ? "\n   ⚠️ ціна на сайті " + money(i.clientPriceMinor) + " грн, у базі " + money(i.unitPriceMinor) + " грн — можливо, сайт не оновився" : "")),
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

/* Канал Viber: ті самі сповіщення без даних клієнта (канал можуть читати сторонні).
   Дубль crm/viberchannel.js — міняючи одне, міняйте й інше */
function channelText(html) {
  return String(html).replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .split("\n").filter((l) => /^(🛒|•|💰|⚠️)/u.test(l)).join("\n").slice(0, 7000);
}
async function notifyViberChannel(s, html) {
  if (!s.viber_ch_token || !s.viber_ch_from || s.viber_ch_on === "0") return;
  try {
    const res = await fetch("https://chatapi.viber.com/pa/post", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ auth_token: s.viber_ch_token, from: s.viber_ch_from, type: "text", text: channelText(html) }),
    });
    const data = await res.json().catch(() => null);
    if (!data || data.status !== 0) console.error("viber channel:", (data && data.status_message) || "HTTP " + res.status);
  } catch (e) {
    console.error("viber channel:", e && e.message);
  }
}

async function notifyTelegram(env, s, text, kind = "order") {
  const viber = notifyViberChannel(s, text); // паралельно: збій Viber не затримує Telegram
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
  await viber;
}

const STOCK_ERROR = "Недостатньо товару на складі";
const UNKNOWN_ERROR = "Товару вже немає в каталозі";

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
  // TODO: повернути перед запуском — на час розробки Turnstile для замовлень вимкнено
  // if (!(await turnstileOk(body.turnstileToken, request, env))) {
  //   return json({ error: "Перевірка «я не робот» не пройдена, спробуйте ще раз" }, 403, request);
  // }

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
    ? "Доставка: " + [d.method, d.city, d.region, d.branch && "Відділення: " + d.branch, d.address]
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
    const crmIdRaw = str(item.crmId, 100) || str(item.sku, 100) || str(item.id, 100) || str(item.slug, 100) ||
      str(String(item.fullSlug || "").split("/").filter(Boolean).pop(), 100);
    if (!crmIdRaw) return json({ error: "Позиція без ідентифікатора" }, 400, request);
    const crmId = crmIdRaw.replace(/^AS-0*(\d+)$/i, "$1"); // старі артикули «AS-0001» → «1»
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
    // SELECT *: колонки chat_token може ще не бути, поки CRM не оновила схему
    const dup = await env.DB.prepare("SELECT * FROM deals WHERE order_id = ?").bind(orderRef).first();
    if (!dup) return null;
    const chat = chatLinks(await getSettings(env, CHAT_KEYS), dup.chat_token, new URL(request.url).origin);
    return json({ ok: true, duplicate: true, orderNumber: String(dup.id), deal_id: dup.id, contact_id: dup.contact_id, chat }, 200, request);
  };
  const dup = await duplicate();
  if (dup) return dup;

  const s = await getSettings(env, ["tg_token", "tg_chat_id", "viber_ch_token", "viber_ch_from", "viber_ch_on", ...CHAT_KEYS]);

  /* Товари зі «Складу» CRM: ціна й назва з каталогу, перевірка залишку */
  const slugs = [...new Set(items.map((i) => i.slug))];
  const { results: products } = await env.DB.prepare(
    "SELECT slug, name, price_minor, stock, track FROM products WHERE slug IN (" + slugs.map(() => "?").join(",") + ")"
  ).bind(...slugs).all();
  const bySlug = new Map(products.map((p) => [p.slug, p]));
  // Товару немає у «Складі» — замовлення не приймаємо: ціну нема звідки взяти, а ціні з браузера не довіряємо
  const unknown = items.filter((i) => !bySlug.has(i.slug));
  if (unknown.length) {
    return json({
      error: UNKNOWN_ERROR + ": " + [...new Set(unknown.map((i) => i.name || i.slug))].join("; ") + ". Приберіть з кошика або зв'яжіться з нами.",
      unknown_items: unknown.map((i) => i.crmId),
    }, 409, request);
  }
  const need = new Map();
  for (const i of items) {
    const p = bySlug.get(i.slug);
    i.unitPriceMinor = Math.max(0, p.price_minor || 0); // лише з каталогу; ціна сайту йде в client_price_minor для звірки
    if (p.name) i.name = i.name || p.name;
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
          "INSERT INTO deal_items (deal_id, slug, name, quantity, unit_price_minor, crm_id, full_slug, client_price_minor) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        ).bind(deal.id, i.slug, i.name, i.quantity, i.unitPriceMinor, i.crmId, i.fullSlug, i.clientPriceMinor > 0 ? i.clientPriceMinor : null)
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

  // Окремим запитом: якщо CRM ще не додала колонку chat_token, замовлення все одно приймається, лише без кнопок
  let chatToken = newChatToken();
  await env.DB.prepare("UPDATE deals SET chat_token = ? WHERE id = ?").bind(chatToken, deal.id).run()
    .catch((e) => { console.error("chat_token:", e && e.message); chatToken = null; });

  ctx.waitUntil(notifyTelegram(env, s, orderMessage({ deal, contact, items, notes: dealNotes })).catch(() => {}));
  ctx.waitUntil(notifyLowStock(env, s, items.map((i) => i.slug)).catch(() => {}));

  const outItems = items.map((i) => ({
    crmId: i.crmId, quantity: i.quantity, fullSlug: i.fullSlug, name: i.name, unitPriceMinor: i.unitPriceMinor,
  }));
  return json(
    { ok: true, orderNumber: String(deal.id), deal_id: deal.id, contact_id: contact.id, amountMinor, items: outItems, chat: chatLinks(s, chatToken, new URL(request.url).origin) },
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

/* ---------- GET /api/public/np/cities | warehouses | streets: довідник Нової Пошти для форми в кошику ----------
   cities?q=…; warehouses?city=<ref>&kind=branch|postomat&q=…; streets?city=<ref>&q=… → { items: [...] }
   Це відкриті довідники НП: ключ API не потрібен, тож токен магазину тут не використовується. */
const NP_PATH = "/api/public/np/";
const NP_POSTOMAT = "f9316480-5f2d-425d-bc2c-ac7cd29decf0"; // тип «Поштомат» у довіднику НП
const REF_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function npDirectory(calledMethod, methodProperties) {
  const res = await fetch("https://api.novaposhta.ua/v2.0/json/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ apiKey: "", modelName: "Address", calledMethod, methodProperties }),
    signal: AbortSignal.timeout(8000),
  });
  const data = await res.json();
  if (!data.success) throw new Error((data.errors || []).join("; ") || "HTTP " + res.status);
  return data.data || [];
}

async function handleNp(request, env, url) {
  if (env.NP_LIMIT) {
    const { success } = await env.NP_LIMIT.limit({ key: request.headers.get("cf-connecting-ip") || "unknown" });
    if (!success) return json({ error: "Забагато запитів, спробуйте за хвилину" }, 429, request);
  }
  const action = url.pathname.slice(NP_PATH.length);
  const q = (url.searchParams.get("q") || "").trim().slice(0, 60);
  const city = url.searchParams.get("city") || "";
  if (action !== "cities" && !REF_RE.test(city)) return json({ error: "Invalid city" }, 400, request);

  let items;
  try {
    if (action === "cities") {
      const found = q.length < 2 ? [] : await npDirectory("searchSettlements", { CityName: q, Limit: "20", Page: "1" });
      items = ((found[0] && found[0].Addresses) || []).filter((a) => a.DeliveryCity).map((a) => ({
        ref: a.DeliveryCity,
        name: a.MainDescription || "",
        region: [a.Region && a.Region + " " + (a.RegionTypesCode || "р-н"), a.Area && a.Area + " " + (a.ParentRegionCode || "обл.")].filter(Boolean).join(", "),
        label: a.Present || a.MainDescription || "",
      }));
    } else if (action === "warehouses") {
      const postomat = url.searchParams.get("kind") === "postomat";
      const found = await npDirectory("getWarehouses", {
        CityRef: city, FindByString: q, Limit: "50", Page: "1", ...(postomat ? { TypeOfWarehouseRef: NP_POSTOMAT } : {}),
      });
      items = found
        .filter((w) => (w.CategoryOfWarehouse === "Postomat") === postomat && (!w.WarehouseStatus || w.WarehouseStatus === "Working"))
        .map((w) => ({ ref: w.Ref, name: w.Description || "", number: w.Number || "" }));
    } else if (action === "streets") {
      const found = q.length < 2 ? [] : await npDirectory("getStreet", { CityRef: city, FindByString: q, Limit: "20", Page: "1" });
      items = found.map((x) => ({ ref: x.Ref, name: [x.StreetsType, x.Description].filter(Boolean).join(" ") }));
    } else return json({ error: "Not found" }, 404, request);
  } catch (e) {
    console.error("np:", action, e && e.message);
    return json({ error: "Довідник Нової Пошти не відповідає" }, 502, request); // кошик дасть ввести адресу вручну
  }
  const res = json({ items }, 200, request);
  res.headers.set("cache-control", "public, max-age=3600");
  return res;
}

/* ---------- /api/public/catalog: склад для адмінки (Bearer-токен) ----------
   Те саме, що GET/POST /api/catalog у CRM (catalog.js), але для адмінки поза доменом CRM.
   Секрет CATALOG_TOKEN (wrangler secret put CATALOG_TOKEN). Без секрету ендпоінт вимкнено (404),
   з неправильним токеном — 401. Окремий ліміт CATALOG_LIMIT; ORDER_LIMIT каталог не зачіпає. */
const CAT_PATH = "/api/public/catalog";
const CAT_MAX = 200;
const CAT_COLS = "slug, name, price_minor, stock, min_stock, track";
const isUint = (v) => Number.isInteger(v) && v >= 0;

function catJson(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "Access-Control-Allow-Origin": "*", // токен у заголовку, cookie немає — * безпечно
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Max-Age": "86400",
    },
  });
}
const catBad = (error, status = 400) => catJson({ error }, status);

/* Порівняння за сталий час: хеші однакової довжини + XOR без раннього виходу */
async function tokenOk(given, secret) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(secret)),
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/* Перевірка тіла POST: повертає { items } або { error } */
function parseCatalog(body) {
  const list = body && Array.isArray(body.products) ? body.products : null;
  if (!list) return { error: "Очікується { products: [...] }" };
  if (!list.length) return { error: "Порожній список товарів" };
  if (list.length > CAT_MAX) return { error: "Не більше " + CAT_MAX + " товарів за раз" };
  const items = [], seen = new Set();
  for (const [i, p] of list.entries()) {
    const at = "Товар №" + (i + 1) + ": ";
    if (!p || typeof p !== "object") return { error: at + "некоректний запис" };
    const slug = p.slug;
    if (typeof slug !== "string" || !slug || slug.length > 100 || slug !== slug.trim()) {
      return { error: at + "slug — непорожній рядок до 100 символів без пробілів по краях" };
    }
    if (seen.has(slug)) return { error: at + "slug «" + slug + "» повторюється" };
    seen.add(slug);
    if (p.name != null && (typeof p.name !== "string" || p.name.length > 200)) return { error: at + "name — рядок до 200 символів" };
    if (!isUint(p.price_minor)) return { error: at + "price_minor — ціле число ≥ 0 (копійки)" };
    for (const k of ["stock", "min_stock", "expected_stock"]) {
      if (p[k] != null && !isUint(p[k])) return { error: at + k + " — ціле число ≥ 0" };
    }
    if (p.track != null && p.track !== 0 && p.track !== 1) return { error: at + "track — 0 або 1" };
    const hasStock = p.stock != null;
    items.push({
      slug,
      name: p.name == null ? null : p.name.trim() || null,
      price_minor: p.price_minor,
      min_stock: p.min_stock ?? null,
      track: p.track ?? null,
      stock: hasStock ? p.stock : null,
      expected: hasStock && p.expected_stock != null ? p.expected_stock : null,
      // Новий товар: без кількості — без обліку, інакше залишок 0 блокував би замовлення
      new_stock: hasStock ? p.stock : 0,
      new_min: p.min_stock ?? 0,
      new_track: hasStock ? (p.track ?? 1) : 0,
    });
  }
  return { items };
}

async function catalogGet(env, url) {
  const raw = url.searchParams.get("slugs");
  if (raw === null) {
    const { results } = await env.DB.prepare("SELECT " + CAT_COLS + " FROM products ORDER BY slug").all();
    return catJson({ products: results });
  }
  const slugs = [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
  if (slugs.length > CAT_MAX) return catBad("Не більше " + CAT_MAX + " slug за раз");
  if (!slugs.length) return catJson({ products: [] });
  const { results } = await env.DB.prepare(
    "SELECT " + CAT_COLS + " FROM products WHERE slug IN (SELECT value FROM json_each(?1)) ORDER BY slug"
  ).bind(JSON.stringify(slugs)).all();
  return catJson({ products: results });
}

/* Увесь запис — одним batch із 4 запитів, скільки б товарів не було (D1 Free) */
async function catalogPost(request, env) {
  const body = await request.json().catch(() => null);
  if (!body) return catBad("Invalid JSON");
  const { items, error } = parseCatalog(body);
  if (error) return catBad(error);

  const data = JSON.stringify(items);
  const J = (cols) => "(SELECT " + cols.map((c) => "json_extract(value, '$." + c + "') AS " + c).join(", ") + " FROM json_each(?1))";
  const [ins, upd, stk, cur] = await env.DB.batch([
    // 1) нові товари
    env.DB.prepare(
      "INSERT OR IGNORE INTO products (slug, name, price_minor, stock, min_stock, track) " +
      "SELECT slug, name, price_minor, new_stock, new_min, new_track FROM " +
      J(["slug", "name", "price_minor", "new_stock", "new_min", "new_track"]) + " RETURNING slug"
    ).bind(data),
    // 2) назва й ціна завжди, мінімум і облік — якщо передані; лише рядки, що справді змінилися
    env.DB.prepare(
      "UPDATE products SET name = j.name, price_minor = j.price_minor, " +
      "min_stock = COALESCE(j.min_stock, products.min_stock), track = COALESCE(j.track, products.track) " +
      "FROM " + J(["slug", "name", "price_minor", "min_stock", "track"]) + " AS j " +
      "WHERE products.slug = j.slug AND (products.name IS NOT j.name OR products.price_minor <> j.price_minor " +
      "OR products.min_stock <> COALESCE(j.min_stock, products.min_stock) OR products.track <> COALESCE(j.track, products.track)) " +
      "RETURNING products.slug"
    ).bind(data),
    // 3) залишок — лише compare-and-set: застосовується, якщо в базі досі expected_stock
    env.DB.prepare(
      "UPDATE products SET stock = j.stock FROM " + J(["slug", "stock", "expected"]) + " AS j " +
      "WHERE products.slug = j.slug AND j.stock IS NOT NULL AND j.expected IS NOT NULL " +
      "AND products.stock = j.expected AND products.stock <> j.stock RETURNING products.slug"
    ).bind(data),
    // 4) поточний стан цих товарів (у тій самій транзакції)
    env.DB.prepare(
      "SELECT " + CAT_COLS + " FROM products WHERE slug IN (SELECT json_extract(value, '$.slug') FROM json_each(?1)) ORDER BY slug"
    ).bind(data),
  ]);

  const added = new Set(ins.results.map((r) => r.slug));
  const changed = new Set([...upd.results, ...stk.results].map((r) => r.slug));
  const now = new Map(cur.results.map((r) => [r.slug, r]));
  const out = { added: [], updated: [], unchanged: [], conflicts: [], products: cur.results };
  for (const i of items) {
    if (added.has(i.slug)) { out.added.push(i.slug); continue; }
    const actual = now.get(i.slug)?.stock;
    const conflict = i.expected !== null && actual !== i.stock;
    if (conflict) out.conflicts.push({ slug: i.slug, expected: i.expected, actual });
    if (changed.has(i.slug)) out.updated.push(i.slug);
    else if (!conflict) out.unchanged.push(i.slug);
  }
  return catJson(out);
}

async function handleCatalog(request, env, url) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: catJson(null).headers });
  if (!env.CATALOG_TOKEN) return catBad("Not found", 404); // секрет не задано — ендпоінт вимкнено
  if (request.method !== "GET" && request.method !== "POST") return catBad("Method not allowed", 405);

  /* Ліміт до перевірки токена: підбір токена теж впирається в нього */
  if (env.CATALOG_LIMIT) {
    const { success } = await env.CATALOG_LIMIT.limit({ key: request.headers.get("cf-connecting-ip") || "unknown" });
    if (!success) return catBad("Забагато запитів, спробуйте за хвилину", 429);
  }
  const m = /^Bearer\s+(.+)$/i.exec(request.headers.get("Authorization") || "");
  if (!m || !(await tokenOk(m[1].trim(), String(env.CATALOG_TOKEN)))) return catBad("Unauthorized", 401);

  return request.method === "GET" ? catalogGet(env, url) : catalogPost(request, env);
}

/* ---------- router ---------- */
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    /* Каталог складу: свій CORS, токен і ліміт (CATALOG_LIMIT) — ORDER_LIMIT його не зачіпає */
    if (url.pathname === CAT_PATH) {
      try {
        return await handleCatalog(request, env, url);
      } catch (err) {
        console.error("crm-public catalog:", err && err.message);
        return catBad("Помилка сервера, спробуйте пізніше", 500);
      }
    }

    /* Вебхуки Instagram / Viber / Telegram і фото для них: обробляє CRM (messengers.js), підпис і секрет перевіряє теж вона.
       Лише /webhook/*: решта CRM ззовні недоступна. Без ORDER_LIMIT — Meta і Viber шлють багато подій */
    if (/^\/webhook\/(instagram|viber|viber-channel|telegram|media\/[0-9a-f-]{36}\.jpeg)$/.test(url.pathname)) {
      if (Number(request.headers.get("content-length")) > 1e6) return new Response("Too large", { status: 413 });
      return env.CRM.fetch(request);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors(request) });
    }

    /* Ліміт запитів з однієї IP (binding ORDER_LIMIT у wrangler.toml) */
    if (request.method === "POST" && env.ORDER_LIMIT) {
      const { success } = await env.ORDER_LIMIT.limit({ key: request.headers.get("cf-connecting-ip") || "unknown" });
      if (!success) return json({ error: "Забагато запитів, спробуйте за хвилину" }, 429, request);
    }

    try {
      if (url.pathname.startsWith(NP_PATH) && request.method === "GET") return await handleNp(request, env, url);
      if (url.pathname === "/api/public/order" && request.method === "POST") {
        return await handleOrder(request, env, ctx);
      }
      if (url.pathname === CHOOSE_PATH && request.method === "POST") {
        return await handleChoose(request, env, ctx);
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
