import ORDER_HTML from "./order.html";

/* ============================================================
   crm-public — публічна форма замовлення для CRM
   Пише в ту саму D1 (crm-db) через binding DB.
   Відкрито ЛИШЕ два POST-ендпоінти. Жодного читання.
   ============================================================ */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
  if (!email || !EMAIL_RE.test(email)) return json({ error: "Некоректний email" }, 400, request);

  const phone = str(body.phone, 40);
  const notes = str(body.notes, 2000);
  const source = str(body.source, 300);

  let items = [];
  if (Array.isArray(body.items) && body.items.length) {
    items = body.items.map((item) => ({
      slug: str(item.slug, 300),
      name: str(item.name || item.slug, 300) || "Товар",
      quantity: Math.max(1, Math.min(999, Number(item.quantity) || 1)),
      unitPriceMinor: Math.max(0, Number(item.unitPriceMinor) || 0),
    }));
  } else {
    const product = str(body.product, 200) || "Замовлення";
    const qty = Math.max(1, Math.min(999, Number(body.quantity) || 1));
    const amount = Math.max(0, Number(body.amount) || 0);
    items = [{
      slug: null,
      name: product,
      quantity: qty,
      unitPriceMinor: qty ? Math.round(amount * 100 / qty) : 0,
    }];
  }

  const amountMinor = items.reduce((sum, item) =>
    sum + item.quantity * item.unitPriceMinor, 0);
  const title = items.length === 1
    ? items[0].name
    : "Web order (" + items.length + " items)";
  const dealNotes = [
    notes,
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
    .bind(title, contact.id, amountMinor / 100, "UAH", "new", dealNotes || null)
    .first();

  for (const item of items) {
    await env.DB
      .prepare(
        "INSERT INTO deal_items (deal_id, slug, name, quantity, unit_price_minor) " +
        "VALUES (?, ?, ?, ?, ?)"
      )
      .bind(deal.id, item.slug, item.name, item.quantity, item.unitPriceMinor)
      .run();
  }

  await logActivity(env, {
    type: "task",
    subject: "Нове замовлення: " + title,
    notes: dealNotes || null,
    contact_id: contact.id,
    deal_id: deal.id,
  });

  return json({ ok: true, deal_id: deal.id, contact_id: contact.id, items }, 201, request);
}

/* ---------- POST /api/public/contact ---------- */
async function handleContact(request, env) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: "Invalid JSON" }, 400, request);

  const name = str(body.name, 120);
  const email = str(body.email, 200);
  const message = str(body.message, 4000);
  if (!name) return json({ error: "Вкажіть ім'я" }, 400, request);
  if (!email || !EMAIL_RE.test(email)) return json({ error: "Некоректний email" }, 400, request);
  if (!message) return json({ error: "Введіть повідомлення" }, 400, request);

  const phone = str(body.phone, 40);
  const subject = str(body.subject, 200) || "Повідомлення з сайту";
  const source = str(body.source, 300);

  const contact = await createContact(env, { name, email, phone, notes: message });

  await logActivity(env, {
    type: "note",
    subject,
    notes: message + (source ? "\nДжерело: " + source : ""),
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
      if (url.pathname.startsWith("/api/")) {
        return json({ error: "Not found" }, 404, request);
      }

      return new Response(ORDER_HTML, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    } catch (err) {
      return json({ error: String(err.message || err) }, 500, request);
    }
  },
};
