/*
 * Публічний API разом зі справжньою CRM: запит → crm-public → Orders (crm) → база в памʼяті. Без сервера й мережі.
 * Потрібен репозиторій crm поруч (../crm) з виконаним npm install.
 *
 *   node --test tests/worker.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { d1, limiter, context, network, vars } from "../../crm/tests/worker-env.mjs";

const { Orders } = await import("../../crm/worker.js");
const api = (await import("../worker.js")).default;
const SHOP = "https://shop.be4huu.workers.dev";

vars.PUBLIC_ORIGINS = SHOP + ", https://crm.be4huu.workers.dev,http://localhost";
const DB = d1(), ctx = context();
const setup = (extra) => ({ CATALOG_TOKEN: "tok", TURNSTILE_SECRET: "secret", CRM_ORDERS: new Orders(ctx, { DB }), ...extra });
network.net = (url, init) => url.host === "challenges.cloudflare.com" ? Response.json({ success: init.body.get("response") === "good" }) : null;
await setup().CRM_ORDERS.catalog("GET", "", "");
await DB.prepare("INSERT INTO products (slug, name, price_minor, stock, track) VALUES ('1', 'Фара', 150050, 5, 1)").run();

async function call(method, path, body, headers = {}, env = setup()) {
	const res = await api.fetch(new Request("https://pub.test" + path, {
		method, headers: { origin: SHOP, "cf-connecting-ip": "192.0.2.1", ...headers }, body: body && JSON.stringify(body),
	}), env);
	await ctx.settle();
	const text = await res.text();
	return { status: res.status, headers: res.headers, body: text.startsWith("{") ? JSON.parse(text) : null };
}
const consent = { given: true, text: "Згоден" };
const order = { name: "Іван", phone: "0671234567", consent, items: [{ crmId: "1", quantity: 1 }] };
const contact = { name: "Оля", email: "a@b.co", message: "Привіт", consent };
const count = async (table) => (await DB.prepare("SELECT COUNT(*) AS n FROM " + table).first()).n;

test("замовлення приймається без власного доступу до бази", async () => {
	const { status, body } = await call("POST", "/api/public/order", { ...order, orderId: "A1" });
	assert.equal(status, 201);
	assert.deepEqual(Object.keys(body), ["ok", "orderNumber", "deal_id", "amountMinor", "items", "chat"]);
	assert.deepEqual(body.items, [{ crmId: "1", quantity: 1, fullSlug: null, name: "Фара", unitPriceMinor: 150050 }]);
	assert.equal((await call("POST", "/api/public/order", { ...order, orderId: "A1" })).body.duplicate, true);
	assert.equal(await count("deals"), 1);
});

test("погане замовлення відхиляється й нічого не пише", async () => {
	for (const [change, status] of [[{ consent: null }, 400], [{ website: "x" }, 400], [{ name: "" }, 400], [{ phone: "1" }, 400], [{ items: [] }, 400],
		[{ items: [{ crmId: "нема" }] }, 409], [{ items: [{ crmId: "1", quantity: 6 }] }, 409]]) {
		assert.equal((await call("POST", "/api/public/order", { ...order, ...change })).status, status, JSON.stringify(change));
	}
	assert.equal(await count("deals"), 1);
});

test("старий артикул «AS-0001» — це «01» у «Складі», а не чужий товар «1»", async () => {
	await DB.prepare("INSERT INTO products (slug, name, price_minor, stock, track) VALUES ('01', 'Стара фара', 5000, 5, 1)").run();
	const { status, body } = await call("POST", "/api/public/order", { ...order, items: [{ crmId: "AS-0001", quantity: 1 }] });
	assert.deepEqual([status, body.items[0].crmId, body.items[0].name], [201, "01", "Стара фара"]);
	await DB.batch(["DELETE FROM deals WHERE id = " + body.deal_id, "DELETE FROM products WHERE slug = '01'"].map((sql) => DB.prepare(sql)));
});

test("понад 999 штук — відмова з поясненням, а не мовчки менше", async () => {
	const { status, body } = await call("POST", "/api/public/order", { ...order, items: [{ crmId: "1", title: "Фара", quantity: 1000 }] });
	assert.equal(status, 400);
	assert.match(body.error, /Фара.*до 999/);
	assert.match((await call("POST", "/api/public/order", { ...order, items: [{ crmId: "1", quantity: 999 }] })).body.error, /Недостатньо товару/, "999 — ще можна, але стільки немає на складі");
});

test("згода: на що погодились — пише сервер, напис із браузера — лише цитата, чужа адреса політики не береться", async () => {
	const saved = async (c) => {
		const { body } = await call("POST", "/api/public/order", { ...order, consent: { given: true, ...c } });
		return (await DB.prepare("SELECT consent_text, notes FROM deals WHERE id = ?").bind(body.deal_id).first());
	};
	const base = "Згода на обробку персональних даних, щоб виконати замовлення.";
	assert.deepEqual(await saved({ text: "Погоджуюсь", policyUrl: SHOP + "/privacy/" }), { consent_text: base + " Політика: " + SHOP + "/privacy/ Напис на сайті: «Погоджуюсь»", notes: "Замовлення з сайту" });
	assert.equal((await saved({ text: "Нічого не дозволяю", policyUrl: "https://evil.test/x" })).consent_text, base + " Напис на сайті: «Нічого не дозволяю»");
	assert.equal((await saved({ policyUrl: "javascript:alert(1)" })).consent_text, base);
	assert.equal(await count("deals"), 4);
});

test("контактна форма: Turnstile тимчасово вимкнено — 201 без токена, пастка й згода діють", async () => {
	assert.equal((await call("POST", "/api/public/contact", { ...contact, website: "bot" })).status, 400);
	assert.equal((await call("POST", "/api/public/contact", { ...contact, consent: null })).status, 400);
	assert.equal(await count("activities"), 0);
	assert.equal((await call("POST", "/api/public/contact", contact)).status, 201);
	assert.equal(await count("activities"), 1);
});

// TODO: повернути перед запуском разом із перевіркою в handleContact (і прибрати тест вище)
test.skip("контактна форма: без Turnstile — 403, зі справжнім — 201", async () => {
	assert.equal((await call("POST", "/api/public/contact", contact)).status, 403);
	assert.equal((await call("POST", "/api/public/contact", { ...contact, turnstileToken: "bad" })).status, 403);
	assert.equal(await count("activities"), 0);
	assert.equal((await call("POST", "/api/public/contact", { ...contact, turnstileToken: "good" })).status, 201);
	assert.equal(await count("activities"), 1);
});

test("склад — лише за токеном", async () => {
	const path = "/api/public/catalog";
	assert.equal((await call("GET", path)).status, 401);
	assert.equal((await call("GET", path, null, { authorization: "Bearer no" })).status, 401);
	assert.equal((await call("GET", path, null, { authorization: "Bearer tok" }, setup({ CATALOG_TOKEN: undefined }))).status, 404);
	const { status, body } = await call("GET", path, null, { authorization: "Bearer tok" });
	assert.deepEqual([status, body.products.length], [200, 1]);
});

test("CORS: лише сайти зі списку, решті заголовка немає", async () => {
	const allowed = async (origin, method, path, headers) => {
		const res = await call(method, path, null, { origin, ...headers });
		assert.equal(res.headers.get("vary"), "Origin");
		assert.equal(res.headers.get("access-control-allow-credentials"), null);
		return res.headers.get("access-control-allow-origin");
	};
	const bearer = { authorization: "Bearer tok" };
	const requests = [["OPTIONS", "/api/public/order"], ["GET", "/api/public/np/x"], ["GET", "/немає"], ["OPTIONS", "/api/public/catalog"], ["GET", "/api/public/catalog", bearer], ["GET", "/api/public/catalog"]];
	for (const [method, path, headers] of requests) {
		for (const good of [SHOP, "https://crm.be4huu.workers.dev", "http://localhost", "http://localhost:4321"]) assert.equal(await allowed(good, method, path, headers), good);
		for (const bad of ["https://evil.example", "null", "", "https://shop.be4huu.workers.dev.evil.example", "http://shop.be4huu.workers.dev", "http://localhost.evil.example", "http://localhost:1@evil.example", "https://localhost:1"]) {
			assert.equal(await allowed(bad, method, path, headers), null, bad + " " + path);
		}
	}
	vars.PUBLIC_ORIGINS = "";
	assert.equal(await allowed(SHOP, "GET", "/немає"), null);
	vars.PUBLIC_ORIGINS = SHOP;
});

test("CRM не відповідає — 500 без подробиць", async () => {
	const { status, body } = await call("POST", "/api/public/order", order, {}, setup({ CRM_ORDERS: { place: async () => { throw new Error("D1_ERROR: таємниця"); } } }));
	assert.deepEqual([status, body], [500, { error: "Помилка сервера, спробуйте пізніше" }]);
});

test("ліміти: понад норму — 429", async () => {
	const env = setup({ ORDER_LIMIT: limiter(2) });
	const codes = [];
	for (let i = 0; i < 3; i++) codes.push((await call("POST", "/api/public/order", { ...order, consent: null }, {}, env)).status);
	assert.deepEqual(codes, [400, 400, 429]);
});

test("до CRM іде лише /webhook/*", async () => {
	const seen = [], env = setup({ CRM: { fetch: async (r) => { seen.push(new URL(r.url).pathname); return new Response("ok"); } } });
	for (const p of ["/webhook/telegram", "/webhook/instagram", "/webhook/media/00000000-0000-4000-8000-000000000000.jpeg", "/webhook/../api/deals", "/webhook/x", "/api/deals", "/"]) await call("GET", p, null, {}, env);
	assert.deepEqual(seen, ["/webhook/telegram", "/webhook/instagram", "/webhook/media/00000000-0000-4000-8000-000000000000.jpeg"]);
});

test("пошук відділення: точний номер — першим, решта — у порядку Нової Пошти", async () => {
	const saved = network.net, branch = (n, extra) => ({ Ref: "r" + n, Number: n, Description: "Відділення №" + n, CategoryOfWarehouse: "Branch", WarehouseStatus: "Working", ...extra });
	network.net = () => Response.json({ success: true, data: [branch("3"), branch("130"), branch("30"), branch("31"), branch("300", { WarehouseStatus: "Closed" }), branch("3000", { CategoryOfWarehouse: "Postomat" })] });
	const list = async (q) => (await call("GET", "/api/public/np/warehouses?city=8d5a980d-391c-11dd-90d9-001a92567626&kind=branch&q=" + encodeURIComponent(q))).body.items.map((x) => x.number);
	try {
		assert.deepEqual(await list("30"), ["30", "3", "130", "31"]);
		assert.deepEqual(await list("Хрещатик"), ["3", "130", "30", "31"]);
	} finally { network.net = saved; }
});

test("імʼя й прізвище окремо доходять до замовлення; без них — лише повне імʼя", async () => {
	const saved = async (x) => { const { body } = await call("POST", "/api/public/order", { ...order, ...x }); return JSON.parse((await DB.prepare("SELECT delivery FROM deals WHERE id = ?").bind(body.deal_id).first()).delivery); };
	assert.deepEqual(await saved({ name: "Анна Марія Коваль", firstName: "Анна  Марія", lastName: " Коваль" }), { name: "Анна Марія Коваль", firstName: "Анна Марія", lastName: "Коваль", phone: "0671234567" });
	assert.deepEqual(await saved({}), { name: "Іван", phone: "0671234567" });
});
