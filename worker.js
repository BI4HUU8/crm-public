/* ============================================================
   crm-public — публічний API замовлень для CRM
   Пише в ту саму D1 (crm-db) через binding DB.
   Відкрито ЛИШЕ два POST-ендпоінти. Жодного читання.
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

/* ---------- POST /api/public/order ---------- */
async function handleOrder(request, env) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: "Invalid JSON" }, 400, request);
  if (body.website) return json({ error: "Invalid request" }, 400, request);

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
  const deliveryNote = d
    ? "Доставка: " + [d.method, d.city, d.branch && "Відділення: " + d.branch, d.address]
        .map((v) => str(v, 200)).filter(Boolean).join(", ")
    : null;
  const paymentNote = pay && str(pay.method, 200) ? "Оплата: " + str(pay.method, 200) : null;

  const clientNotes = str(body.notes, 2000);
  const notes = clientNotes || [messengerNote, deliveryNote, paymentNote].filter(Boolean).join("\n") || null;
  const source = str(body.source, 300);
  const orderRef = str(body.orderId, 80);

  /* items: ціни з браузера НЕ довіряємо — amount = 0, ціну перераховує CRM за crm_id */
  if (!Array.isArray(body.items) || !body.items.length) {
    return json({ error: "Кошик порожній" }, 400, request);
  }
  if (body.items.length > MAX_ITEMS) {
    return json({ error: "Забагато позицій" }, 400, request);
  }
  const items = [];
  for (const item of body.items) {
    if (!item || typeof item !== "object") return json({ error: "Некоректна позиція" }, 400, request);
    /* crmId може бути порожнім — тоді падаємо на sku / id товару */
    const crmId = str(item.crmId, 100) || str(item.sku, 100) || str(item.id, 100);
    if (!crmId) return json({ error: "Позиція без ідентифікатора" }, 400, request);
    items.push({
      crmId,
      quantity: Math.max(1, Math.min(999, Math.floor(Number(item.quantity)) || 1)),
      fullSlug: str(item.fullSlug, 500) || str(item.url, 500) || str(item.slug, 500),
      title: str(item.title, 300),
    });
  }

  const title = items.length === 1
    ? items[0].title || slugTitle(items[0].fullSlug) || "Товар #" + items[0].crmId
    : "Web order (" + items.length + " items)";
  const dealNotes = [
    notes,
    orderRef ? "Замовлення сайту: " + orderRef : null,
    source ? "Джерело: " + source : null,
  ]
    .filter(Boolean)
    .join("\n");

  const contact = await createContact(env, { name, email, phone, notes });

  const deal = await env.DB
    .prepare(
      "INSERT INTO deals (title, contact_id, amount, currency, stage, notes) " +
      "VALUES (?, ?, ?, ?, ?, ?) RETURNING *"
    )
    .bind(title, contact.id, 0, "UAH", "new", dealNotes || null)
    .first();

  /* Сума угоди = 0: ціни знає CRM, вона перерахує amount за crm_id. */
  await env.DB.batch(items.map((item) =>
    env.DB
      .prepare(
        "INSERT INTO deal_items (deal_id, crm_id, full_slug, quantity) " +
        "VALUES (?, ?, ?, ?)"
      )
      .bind(deal.id, item.crmId, item.fullSlug, item.quantity)
  ));

  await logActivity(env, {
    type: "task",
    subject: "Нове замовлення: " + title,
    notes: dealNotes || null,
    contact_id: contact.id,
    deal_id: deal.id,
  });

  const outItems = items.map(({ title: _t, ...rest }) => rest);
  return json(
    { ok: true, orderNumber: String(deal.id), deal_id: deal.id, contact_id: contact.id, items: outItems },
    201,
    request
  );
}

/* ---------- POST /api/public/contact ---------- */
async function handleContact(request, env) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: "Invalid JSON" }, 400, request);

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
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors(request) });
    }

    try {
      if (url.pathname === "/api/public/order" && request.method === "POST") {
        return await handleOrder(request, env);
      }
      if (url.pathname === "/api/public/contact" && request.method === "POST") {
        return await handleContact(request, env);
      }
      return json({ error: "Not found" }, 404, request);
    } catch (err) {
      return json({ error: String(err.message || err) }, 500, request);
    }
  },
};
