/* ============================================================
   crm-public — публічний API замовлень для CRM
   Бази не бачить і SQL не містить: перевіряє запит і кличе методи CRM через binding CRM_ORDERS
   (клас Orders у crm/worker.js, запис — crm/weborders.js).
   Для сайту: два POST-ендпоінти (замовлення і зворотний зв'язок). Замовлення приймає лише цей воркер.
   Для форми доставки в кошику: GET /api/public/np/… — довідник Нової Пошти (міста, відділення, поштомати, вулиці).
   Для адмінки сайту: GET / POST /api/public/catalog (склад) — за Bearer-токеном CATALOG_TOKEN.
   Сам склад веде CRM (crm/catalog.js), тут — лише токен, ліміт і CORS.
   ============================================================ */
import { env as vars } from "cloudflare:workers";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_ITEMS = 50;
const MAX_QTY = 999; // штук одного товару; той самий максимум у кошику сайту (generator.js)

/* "https://be4huu.workers.dev/Назватовару" → "Назватовару" */
function slugTitle(fullSlug) {
  if (!fullSlug) return null;
  let path = fullSlug;
  try { path = new URL(fullSlug).pathname; } catch (e) { /* не URL — беремо як є */ }
  const last = path.split("/").filter(Boolean).pop();
  if (!last) return null;
  try { return decodeURIComponent(last).slice(0, 300); } catch (e) { return last.slice(0, 300); }
}

/* Сайти, яким браузер віддасть відповідь: PUBLIC_ORIGINS у wrangler.toml, через кому; «http://localhost» — будь-який порт.
   Решті заголовка немає зовсім. Vary — завжди: інакше кеш віддав би відповідь без заголовка і своєму сайту */
function knownSite(origin) {
  const list = String(vars.PUBLIC_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.includes(origin) || (list.includes("http://localhost") && /^http:\/\/localhost:\d+$/.test(origin));
}
function allowOrigin(request) {
  const origin = request.headers.get("Origin");
  return { ...(knownSite(origin) ? { "Access-Control-Allow-Origin": origin } : {}), "Vary": "Origin" };
}

function cors(request) {
  return {
    ...allowOrigin(request),
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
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

/* Однорядкове поле (імʼя, телефон, місто, назва): перенос рядка підробив би рядки сповіщення в Telegram */
const line = (v, max) => str(v === undefined || v === null ? null : String(v).replace(/\s+/g, " "), max);

/* Отримувач і адреса саме цього замовлення → deals.delivery (JSON). Контакт із тим самим телефоном може бути збережений
   на інше імʼя чи адресу, і публічна форма його не переписує, а посилка має йти тому, хто замовив. */
const DELIVERY_KEYS = ["method", "type", "city", "region", "cityRef", "branch", "branchRef", "street", "streetRef", "building", "flat", "address"];
function orderDelivery(buyer, d) {
  const out = { ...buyer };
  for (const k of DELIVERY_KEYS) out[k] = line(d && d[k], 200);
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v));
}

/* ---------- SQL-інʼєкції у формах ----------
   Базу захищає не це, а .bind() у кожному запиті CRM: текст із форми там завжди значення, а не код. Це другий шар:
   спроба не доходить ні до бази, ні до сповіщень. Тому шукаємо лише будову інʼєкції, а не слова: «Мар'яна», «17" -- 4 шт»
   чи «select a lamp from the catalog» мають проходити, бо зайва відмова — втрачене замовлення.
   Пробіли перед перевіркою стиснуто до одного, а повтори обмежено: довгий текст не сповільнить воркер. */
const SQL_ATTACKS = [
  /\bunion(?:\s(?:all|distinct))?\s?\(?\s?select\b/i,                                             // UNION SELECT
  /['"]\s?\)*\s?(?:or|and)\b\s?\(*\s?(?:not\s)?['"]?[\w.]*['"]?\s?(?:=|<|>|!=|like\s?['"(])/i,     // ' OR 1=1, ") or ("a"="a
  /\b(?:or|and)\s\(*\d+\s?=\s?\(*\d/i,                                                          // 1 OR 1=1
  /\b(?:or|and)\s?\(*(['"])[^'"\n]{0,40}\1\s?(?:=|<|>|!=|like\b)\s?['"]/i,                       // x OR 'a'='a
  /['"]\s?\|\|\s?['"(\w]/,                                                                       // '||(…)||'
  /(?:\b(?:or|and|not|exists|in|when|by)|[=<>|+])\s?\(+\s?select\b[^\n]{0,200}\bfrom\b/i,        // AND (SELECT … FROM …)
  /\bselect\s\*\sfrom\b/i,
  /\b(?:drop|alter|truncate|create)\s(?:table|database|index|trigger|view)\b/i,
  /[;'")]\s?(?:delete\sfrom\s[\w"`.]{1,60}\s?(?:;|--|where\b|$)|(?:insert|replace)\sinto\s|update\s[\w"`.]{1,60}\sset\s|attach\sdatabase\b|pragma\s)/im,
  /['";][ );]{0,6}--[ )-]*$/m,                                                                    // admin' --
  /\b(?:sqlite_(?:master|schema|temp_master|temp_schema|sequence)|information_schema|xp_cmdshell|waitfor\sdelay)\b|\b(?:load_extension|randomblob|pg_sleep)\(/i,
];

// UNION/**/SELECT → UNION SELECT: коментарем SQL заміняють пробіл
function withoutSqlComments(text) {
  let out = "", at = 0;
  for (;;) {
    const from = text.indexOf("/*", at), to = from < 0 ? -1 : text.indexOf("*/", from + 2);
    if (to < 0) return out + text.slice(at);
    out += text.slice(at, from) + " ";
    at = to + 2;
  }
}

/* Перший фрагмент, схожий на SQL-інʼєкцію, серед усіх текстів data (з вкладеними), або null.
   left і depth — межі для тіла запиту, яке може бути будь-яким; усе, що йде в CRM, у них уміщується */
function sqlAttack(data, left = { chars: 200000 }, depth = 0) {
  if (data && typeof data === "object" && depth < 6) {
    for (const v of Object.values(data)) {
      const found = left.chars > 0 && sqlAttack(v, left, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof data !== "string") return null;
  left.chars -= data.length;
  const text = withoutSqlComments(data.slice(0, 10000)).replace(/\s+/g, (s) => s.includes("\n") ? "\n" : " ");
  for (const re of SQL_ATTACKS) {
    const m = re.exec(text);
    if (m) return line(m[0], 60);
  }
  return null;
}

/* Відмова або null. Кличеться двічі: з тілом запиту — на самому вході, бо спроба без згоди чи з кривим телефоном далі отримала б звичайну
   відмову й не потрапила б у журнал; і з тим, що йде в CRM, — воно вже обрізане, складене й розкодоване (slugTitle), саме це ляже в базу.
   Фрагмент показуємо: якщо це помилка, людина знатиме, що змінити. Хто це був — IP, країна й провайдер від Cloudflare — у журнал дій CRM
   і Telegram (Orders.attack), без полів форми. Відповідь на це не чекає, і збій запису її не міняє */
function refuseSql(data, form, request, env, ctx) {
  const found = sqlAttack(data);
  if (!found) return null;
  const cf = request.cf || {}, origin = request.headers.get("Origin");
  ctx.waitUntil(env.CRM_ORDERS.attack({
    form, fragment: found, ip: request.headers.get("cf-connecting-ip"), country: cf.country, provider: cf.asOrganization,
    from: knownSite(origin) ? "зі сторінки " + new URL(origin).host : "не зі сторінки сайту", // так роблять програми: заголовок Origin ставить браузер
  }).catch((err) => console.error("crm-public attack:", err && err.message)));
  return json({ error: "Не вдалося надіслати: фрагмент «" + found + "» схожий на програмний код. Змініть його у формі й спробуйте ще раз." }, 400, request);
}

/* Згода на обробку персональних даних: без неї нічого не зберігаємо. Повертає запис про згоду або null.
   На що саме погодилась людина (purpose), пише сервер. Те, що надіслав браузер, він лише цитує: напис біля позначки —
   у лапках, адресу політики — тільки якщо вона на сайті зі списку PUBLIC_ORIGINS */
function consentText(body, purpose) {
  const c = body.consent;
  if (!c || c.given !== true) return null;
  const label = line(c.text, 500);
  let policy = null;
  try { policy = new URL(line(c.policyUrl, 300)); } catch (err) { /* політики немає */ }
  return "Згода на обробку персональних даних, " + purpose + "." +
    (policy && knownSite(policy.origin) ? " Політика: " + policy.href : "") +
    (label ? " Напис на сайті: «" + label + "»" : "");
}
const NO_CONSENT = "Потрібна згода на обробку персональних даних: поставте позначку у формі. Якщо позначки немає, оновіть сторінку.";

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

/* Тіло форми: обʼєкт, null — не JSON, TOO_BIG — понад MAX_BODY. Зайвого не дочитуємо, навіть коли розмір не вказано */
const MAX_BODY = 1e6, TOO_BIG = Symbol();
async function readBody(request) {
  if (Number(request.headers.get("content-length")) > MAX_BODY) return TOO_BIG;
  if (!request.body) return null;
  const reader = request.body.getReader(), parts = [];
  for (let size = 0; ;) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((size += value.length) > MAX_BODY) { await reader.cancel(); return TOO_BIG; }
    parts.push(value);
  }
  try { return JSON.parse(await new Blob(parts).text()); } catch (e) { return null; }
}

/* ---------- POST /api/public/order ---------- */
async function handleOrder(request, env, ctx, body) {
  if (!body) return json({ error: "Invalid JSON" }, 400, request);
  const attack = refuseSql(body, "order", request, env, ctx);
  if (attack) return attack;
  if (body.website) return json({ error: "Invalid request" }, 400, request);
  // TODO: повернути перед запуском — Turnstile для замовлень тимчасово вимкнено
  // if (!(await turnstileOk(body.turnstileToken, request, env))) {
  //   return json({ error: "Перевірка «я не робот» не пройдена, спробуйте ще раз" }, 403, request);
  // }
  const consent = consentText(body, "щоб виконати замовлення");
  if (!consent) return json({ error: NO_CONSENT }, 400, request);

  const name = line(body.name, 120);
  const email = line(body.email, 200);
  if (!name) return json({ error: "Вкажіть ім'я" }, 400, request);
  const phone = line(body.phone, 40);
  if (!phone || phone.replace(/\D/g, "").length < 10) {
    return json({ error: "Вкажіть коректний телефон" }, 400, request);
  }
  // Кошик питає прізвище окремо; давніше опублікований сайт надсилає лише name
  const firstName = line(body.firstName, 120), lastName = line(body.lastName, 120);
  const messenger = line(body.messenger, 40);
  const messengerContact = line(body.messengerContact, 120);
  if (email && !EMAIL_RE.test(email)) return json({ error: "Некоректний email" }, 400, request);

  const messengerNote = messengerContact
    ? "Зв'язок: " + (messenger ? messenger + " " : "") + "(" + messengerContact + ")"
    : null;

  /* delivery / payment — лише якщо увімкнені окремі поля; інакше все в notes */
  const d = body.delivery && typeof body.delivery === "object" ? body.delivery : null;
  const pay = body.payment && typeof body.payment === "object" ? body.payment : null;
  // Місто контакта — з областю: однойменних сіл багато, а CRM шукає його за цим текстом
  const delivery = d ? { city: line([d.city, d.region].filter(Boolean).join(", "), 200), branch: line(d.branch, 200) } : null;
  const deliveryNote = d
    ? "Доставка: " + [d.method, d.city, d.region, d.branch && "Відділення: " + d.branch, d.address]
        .map((v) => line(v, 200)).filter(Boolean).join(", ")
    : null;
  const payMethod = pay ? line(pay.method, 200) : null;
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
    const crmId = crmIdRaw.replace(/^AS-0*(\d+)$/i, "0$1"); // старі артикули «AS-0001» → «01», як у базі CRM (schema.js)
    const fullSlug = str(item.fullSlug, 500) || str(item.url, 500) || str(item.slug, 500);
    const title = line(item.title, 300) || slugTitle(fullSlug);
    const quantity = Math.max(1, Math.floor(Number(item.quantity)) || 1);
    // Мовчки зменшити не можна: покупець думав би, що замовив більше
    if (quantity > MAX_QTY) {
      return json({ error: "Забагато штук: " + (title || crmId) + " — за раз можна замовити до " + MAX_QTY + ". Зменште кількість або зв'яжіться з нами." }, 400, request);
    }
    items.push({
      crmId,
      quantity,
      fullSlug,
      name: title,
      // CRM рахує лише в гривнях: ціні з браузера в іншій валюті не довіряємо (кошик переводить USD за курсом сайту)
      clientPriceMinor: (str(item.currency, 3) || "UAH").toUpperCase() === "UAH"
        ? Math.max(0, Math.round(Number(item.unitPriceMinor)) || 0) : 0,
    });
  }

  const dealNotes = [
    "Замовлення з сайту",
    notes,
    orderRef ? "orderId: " + orderRef : null,
    source ? "Джерело: " + source : null,
  ]
    .filter(Boolean)
    .join("\n");

  const order = {
    orderRef, name, firstName, lastName, phone, email,
    city: (delivery && delivery.city) || null, branch: (delivery && delivery.branch) || null,
    delivery: orderDelivery({ name, firstName, lastName, phone, email }, d),
    payMethod, notes: dealNotes, consent, checkPrices: !!body.checkPrices, items,
  };
  const refused = refuseSql(order, "order", request, env, ctx);
  if (refused) return refused;

  // Ціни, залишок, дубль за orderId, запис, сповіщення й журнал — справа CRM (Orders.place)
  const r = await env.CRM_ORDERS.place({ ...order, delivery: JSON.stringify(order.delivery) });
  return json(r.body, r.status, request);
}

/* ---------- POST /api/public/contact ---------- */
async function handleContact(request, env, ctx, body) {
  if (!body) return json({ error: "Invalid JSON" }, 400, request);
  const attack = refuseSql(body, "contact", request, env, ctx);
  if (attack) return attack;
  // Той самий захист, що й у замовленні: honeypot і Turnstile
  if (body.website) return json({ error: "Invalid request" }, 400, request);
  // TODO: повернути перед запуском — Turnstile для форми зв'язку тимчасово вимкнено
  // if (!(await turnstileOk(body.turnstileToken, request, env))) {
  //   return json({ error: "Перевірка «я не робот» не пройдена, спробуйте ще раз" }, 403, request);
  // }

  const consent = consentText(body, "щоб відповісти на звернення");
  if (!consent) return json({ error: NO_CONSENT }, 400, request);

  const name = line(body.name, 120);
  const email = line(body.email, 200);
  const message = str(body.message, 4000);
  if (!name) return json({ error: "Вкажіть ім'я" }, 400, request);
  if (email && !EMAIL_RE.test(email)) return json({ error: "Некоректний email" }, 400, request);
  if (!message) return json({ error: "Введіть повідомлення" }, 400, request);

  const phone = line(body.phone, 40);
  const messenger = line(body.messenger, 40);
  const messengerContact = line(body.messengerContact, 120);
  if (!email && !phone && !messengerContact) {
    return json({ error: "Вкажіть телефон, email або месенджер" }, 400, request);
  }
  const messengerNote = messengerContact
    ? "\nЗв'язок: " + (messenger ? messenger + " " : "") + "(" + messengerContact + ")"
    : "";
  const subject = line(body.subject, 200) || "Повідомлення з сайту";
  const source = str(body.source, 300);

  const sent = {
    name, firstName: line(body.firstName, 120), lastName: line(body.lastName, 120), email, phone, subject,
    notes: message + messengerNote,
    details: message + messengerNote + (source ? "\nДжерело: " + source : "") + "\nЗгода на обробку даних: " + consent,
  };
  const refused = refuseSql(sent, "contact", request, env, ctx);
  if (refused) return refused;

  const r = await env.CRM_ORDERS.message(sent);
  return json(r.body, r.status, request);
}

/* ---------- GET /api/public/np/cities | warehouses | streets: довідник Нової Пошти для форми в кошику ----------
   cities?q=…; warehouses?city=<ref>&kind=branch|postomat&q=…; streets?city=<ref>&q=… → { items: [...] }
   Це відкриті довідники НП: ключ API не потрібен, тож токен магазину тут не використовується. */
const NP_PATH = "/api/public/np/";
const NP_TYPES = { // типи точок у довіднику НП: серед перших 50 точок міста без типу потрібних може не бути. Те саме — у CRM (npWarehouses)
  postomat: ["f9316480-5f2d-425d-bc2c-ac7cd29decf0"],
  branch: ["841339c7-591a-42e2-8233-7a0a00f0ed6f", "9a68df70-0267-42a8-bb5c-37f427e36ee4"], // поштові разом із пунктами; вантажні
};
const NP_CLOSED = ["Fulfillment", "OtherOperating"]; // склади для продавців і чужих фірм серед вантажних: посилку там не видають, а довідник цього не каже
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
      const found = await Promise.all(NP_TYPES[postomat ? "postomat" : "branch"].map((type) => npDirectory("getWarehouses", {
        CityRef: city, FindByString: q, Limit: "50", Page: "1", TypeOfWarehouseRef: type,
      })));
      items = found.flat()
        .filter((w) => (w.CategoryOfWarehouse === "Postomat") === postomat && !NP_CLOSED.includes(w.CategoryOfWarehouse) && (!w.WarehouseStatus || w.WarehouseStatus === "Working"))
        .map((w) => ({ ref: w.Ref, name: w.Description || "", number: w.Number || "" }))
        .sort((a, b) => (b.number === q) - (a.number === q) || a.number - b.number); // «30» — спершу №30: Enter у кошику бере перший рядок; далі — за номером, як і в Нової Пошти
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
   Те саме, що GET/POST /api/catalog у CRM (Orders.catalog → catalog.js), але для адмінки поза доменом CRM.
   Секрет CATALOG_TOKEN (wrangler secret put CATALOG_TOKEN). Без секрету ендпоінт вимкнено (404),
   з неправильним токеном — 401. Окремий ліміт CATALOG_LIMIT; ORDER_LIMIT каталог не зачіпає. */
const CAT_PATH = "/api/public/catalog";
function catJson(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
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

  const r = await env.CRM_ORDERS.catalog(request.method, url.search, request.method === "POST" ? await request.text() : "");
  return catJson(r.body, r.status);
}

/* ---------- router ---------- */
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    /* Каталог складу: свій CORS, токен і ліміт (CATALOG_LIMIT) — ORDER_LIMIT його не зачіпає */
    if (url.pathname === CAT_PATH) {
      const res = await handleCatalog(request, env, url).catch((err) => {
        console.error("crm-public catalog:", err && err.message);
        return catBad("Помилка сервера, спробуйте пізніше", 500);
      });
      for (const [k, v] of Object.entries(allowOrigin(request))) res.headers.set(k, v);
      return res;
    }

    /* Вебхуки Instagram / Telegram і фото для них: обробляє CRM (messengers.js), підпис і секрет перевіряє теж вона.
       Лише /webhook/*: решта CRM ззовні недоступна. Без ORDER_LIMIT — Meta і Telegram шлють багато подій */
    if (/^\/webhook\/(instagram|telegram|media\/[0-9a-f-]{36}\.jpeg)$/.test(url.pathname)) {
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
      const form = request.method === "POST" && { "/api/public/order": handleOrder, "/api/public/contact": handleContact }[url.pathname];
      if (form) {
        const body = await readBody(request);
        return body === TOO_BIG ? json({ error: "Забагато даних у запиті" }, 413, request) : await form(request, env, ctx, body);
      }
      return json({ error: "Not found" }, 404, request);
    } catch (err) {
      console.error("crm-public:", err && err.message);
      return json({ error: "Помилка сервера, спробуйте пізніше" }, 500, request);
    }
  },
};
