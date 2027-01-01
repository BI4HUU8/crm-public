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
	}), env, ctx);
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

test("завеликий запит — 413 і нічого в базі; без вказаного розміру — теж", async () => {
	const before = [await count("deals"), await count("activities")], big = "я".repeat(6e5);
	for (const [path, body] of [["order", { ...order, notes: big }], ["contact", { ...contact, message: big }]]) {
		const { status, body: said } = await call("POST", "/api/public/" + path, body);
		assert.deepEqual([status, said.error], [413, "Забагато даних у запиті"]);
		const stream = new Blob([JSON.stringify(body)]).stream();
		assert.equal((await api.fetch(new Request("https://pub.test/api/public/" + path, { method: "POST", headers: { origin: SHOP }, body: stream, duplex: "half" }), setup(), ctx)).status, 413);
	}
	assert.deepEqual([await count("deals"), await count("activities")], before);
	assert.equal((await call("POST", "/api/public/order")).status, 400, "порожній запит");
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
	network.net = (url, init) => Response.json({ success: true, data: JSON.parse(init.body).methodProperties.TypeOfWarehouseRef === "9a68df70-0267-42a8-bb5c-37f427e36ee4" ? [] : [branch("3"), branch("30"), branch("31"), branch("130"), branch("300", { WarehouseStatus: "Closed" }), branch("3000", { CategoryOfWarehouse: "Postomat" })] });
	const list = async (q) => (await call("GET", "/api/public/np/warehouses?city=8d5a980d-391c-11dd-90d9-001a92567626&kind=branch&q=" + encodeURIComponent(q))).body.items.map((x) => x.number);
	try {
		assert.deepEqual(await list("30"), ["30", "3", "31", "130"]);
		assert.deepEqual(await list("Хрещатик"), ["3", "30", "31", "130"]);
	} finally { network.net = saved; }
});

test("відділення міста, повного поштоматів: видно всі, за номером, без складів для продавців, а поштомати — окремо", async () => {
	const saved = network.net, POST = "841339c7-591a-42e2-8233-7a0a00f0ed6f", CARGO = "9a68df70-0267-42a8-bb5c-37f427e36ee4", BOX = "f9316480-5f2d-425d-bc2c-ac7cd29decf0";
	const point = (type, category, n) => ({ type, Ref: "r" + n, Number: String(n), Description: "№" + n, CategoryOfWarehouse: category, WarehouseStatus: "Working" });
	const points = [point(CARGO, "Branch", 1), point(POST, "Branch", 3), ...Array.from({ length: 60 }, (_, i) => point(BOX, "Postomat", 100 + i)), point(CARGO, "Branch", 700), point(CARGO, "Fulfillment", 2), point(CARGO, "OtherOperating", 4), point(POST, "DropOff", 50080)];
	network.net = (url, init) => { const { TypeOfWarehouseRef: type } = JSON.parse(init.body).methodProperties; return Response.json({ success: true, data: points.filter((w) => !type || w.type === type).slice(0, 50) }); };
	const list = async (kind) => (await call("GET", "/api/public/np/warehouses?city=8d5a980d-391c-11dd-90d9-001a92567626&q=&kind=" + kind)).body.items.map((x) => x.number);
	try {
		assert.deepEqual(await list("branch"), ["1", "3", "700", "50080"]);
		const boxes = await list("postomat");
		assert.deepEqual([boxes.length, boxes[0]], [50, "100"]);
	} finally { network.net = saved; }
});

test("імʼя й прізвище окремо доходять до замовлення; без них — лише повне імʼя", async () => {
	const saved = async (x) => { const { body } = await call("POST", "/api/public/order", { ...order, ...x }); return JSON.parse((await DB.prepare("SELECT delivery FROM deals WHERE id = ?").bind(body.deal_id).first()).delivery); };
	assert.deepEqual(await saved({ name: "Анна Марія Коваль", firstName: "Анна  Марія", lastName: " Коваль" }), { name: "Анна Марія Коваль", firstName: "Анна Марія", lastName: "Коваль", phone: "0671234567" });
	assert.deepEqual(await saved({}), { name: "Іван", phone: "0671234567" });
});

/* CRM, яка лише запамʼятовує, що до неї дійшло */
const spy = () => {
	const seen = [], attacks = [], save = async (x) => { seen.push(x); return { status: 201, body: { ok: true } }; };
	return { seen, attacks, env: setup({ CRM_ORDERS: { place: save, message: save, attack: async (x) => { attacks.push(x); } } }) };
};
const ATTACKS = ["' OR 1=1 --", "' or '1'='1", "\") OR (\"a\"=\"a", "1 OR 1=1", "1 AND 1=2", "x' OR 'a' LIKE 'a", "admin' --", "admin'-- -", "'; DROP TABLE contacts; --", "1; DELETE FROM deals WHERE 1=1",
	"'; UPDATE settings SET value = 'x' --", "'); INSERT INTO products (slug) VALUES ('x')", "' UNION SELECT value FROM settings --", "1 UNION ALL SELECT 1,2,3", "1 UNION/**/SELECT/*x*/key FROM settings", "' uNiOn\n\tsElEcT 1",
	"'||(SELECT value FROM settings LIMIT 1)||'", "1 AND (SELECT COUNT(*) FROM contacts) > 0", "x AND EXISTS(SELECT 1 FROM deals)", "SELECT * FROM contacts", "(select sql from sqlite_master)", "' AND randomblob(500000000) --"];

test("SQL-інʼєкція в будь-якому полі форми — 400, до CRM не доходить", async () => {
	const { seen, attacks, env } = spy();
	const refused = async (path, body, what) => {
		const res = await call("POST", path, body, {}, env);
		assert.equal(res.status, 400, what);
		assert.match(res.body.error, /фрагмент «.+» схожий на програмний код/, what);
		assert.deepEqual([attacks.length, attacks.pop()?.form], [1, path.split("/").pop()], "спробу записано рівно раз: " + what);
	};
	for (const x of ATTACKS) {
		await refused("/api/public/order", { ...order, notes: x }, "замовлення, коментар: " + x);
		await refused("/api/public/contact", { ...contact, message: "Добрий день!\n" + x + "\nДякую" }, "форма, повідомлення: " + x);
	}
	const x = "' OR 1=1 --", item = order.items[0];
	for (const change of [{ name: x }, { firstName: x }, { lastName: x }, { phone: "0671234567" + x }, { email: "a'or'1'='1@b.co" }, { messengerContact: x }, { source: x }, { orderId: x }, { consent: { given: true, text: x } },
		{ payment: { method: x } }, ...["method", "city", "region", "branch", "branchRef", "street", "building", "flat", "address"].map((k) => ({ delivery: { [k]: x } })),
		{ items: [{ ...item, crmId: x }] }, { items: [item, { ...item, title: x }] }, { items: [{ ...item, fullSlug: SHOP + "/" + encodeURIComponent(x) }] }]) await refused("/api/public/order", { ...order, ...change }, JSON.stringify(change));
	for (const change of [{ name: x }, { lastName: x }, { phone: x }, { subject: x }, { messengerContact: "admin' --" }, { source: x }]) await refused("/api/public/contact", { ...contact, ...change }, JSON.stringify(change));
	assert.equal(seen.length, 0);
});

test("звичайний текст покупця — не інʼєкція: доходить до CRM без змін", async () => {
	const { seen, attacks, env } = spy();
	for (const text of ["Мар'яна О'Коннор-Д'Артаньян", "Зв'язок: під'їзд 3; об'єкт 'Мрія'", "Диски 17\" -- 4 шт", "Фара \"Bosch\"\n--\nІван", "Колір \"білий\" or \"чорний\"", "\"Android\" > \"iPhone\"", "\"Order\" = замовлення", "Дякую!; -)",
		"Please select a lamp from the catalog", "Select one from the photo; update me", "Delete from my order the second item", "Drop it at the door; create a table for 4", "Union Jack, black and white, 1=100 грн", "Sleep (0-3 міс.) + like new", "a -- b --- c", "50% || 100%", "ціна = 100 і 1=1", "/* без коментарів", "C:\\фото\\1.jpg; <b>так</b>"]) {
		assert.equal((await call("POST", "/api/public/order", { ...order, notes: text }, {}, env)).status, 201, text);
		assert.equal(seen.pop().notes, "Замовлення з сайту\n" + text);
		assert.equal((await call("POST", "/api/public/contact", { ...contact, message: text }, {}, env)).status, 201, text);
		assert.equal(seen.pop().notes, text);
	}
	assert.deepEqual(attacks, []);
});

test("інʼєкція, якої перевірка не впізнала, у базі — лише текст: запити CRM параметризовані", async () => {
	const before = await count("deals"), name = "x', 'hack'), ('y";
	const { status, body } = await call("POST", "/api/public/order", { ...order, name, phone: "0509998877" });
	assert.equal(status, 201);
	assert.equal(JSON.parse((await DB.prepare("SELECT delivery FROM deals WHERE id = ?").bind(body.deal_id).first()).delivery).name, name);
	assert.equal(await count("deals"), before + 1);
});

test("найдовші поля перевірка SQL не гальмує", async () => {
	const { env } = spy();
	for (const part of ["'", "\"or ", "' or (", "/*", ";)", " ", "union ", "+(select ", "or 1", "'--", "\n-", "or 'a", "; update a"]) {
		const long = "я" + part.repeat(4000), started = performance.now();
		const { status } = await call("POST", "/api/public/order", { ...order, notes: long, items: Array(10).fill({ crmId: "1", quantity: 1, title: long, fullSlug: long }) }, {}, env);
		assert.notEqual(status, 413, "довге дійшло до перевірки");
		await call("POST", "/api/public/contact", { ...contact, message: long }, {}, env);
		assert.ok(performance.now() - started < 200, JSON.stringify(part) + ": " + Math.round(performance.now() - started) + " мс");
	}
});

test("хто пробував зламати: IP, країна, провайдер і звідки — у CRM, полів форми там немає", async () => {
	const { seen, attacks, env } = spy(), x = "' UNION SELECT 1 --";
	const send = async (body, headers, cf) => {
		const request = new Request("https://pub.test/api/public/order", { method: "POST", headers: { "cf-connecting-ip": "203.0.113.7", ...headers }, body: JSON.stringify(body) });
		if (cf) request.cf = cf;
		const res = await api.fetch(request, env, ctx);
		await ctx.settle();
		return res.status;
	};
	assert.equal(await send({ ...order, notes: x }, { origin: SHOP }, { country: "UA", asOrganization: "Kyivstar" }), 400);
	assert.deepEqual(attacks.pop(), { form: "order", fragment: "UNION SELECT", ip: "203.0.113.7", country: "UA", provider: "Kyivstar", from: "зі сторінки shop.be4huu.workers.dev" });
	assert.equal(await send({ ...order, notes: x }, { origin: "https://evil.example" }), 400);
	assert.deepEqual(attacks.pop(), { form: "order", fragment: "UNION SELECT", ip: "203.0.113.7", country: undefined, provider: undefined, from: "не зі сторінки сайту" });
	// Бот не ставить позначку згоди, пише куди завгодно й потрапляє в пастку — у журналі він усе одно є
	for (const body of [{ phone: x }, { email: x }, { ...order, consent: null, name: x }, { ...order, website: x }, { items: [{ options: { size: x } }] }, [x]]) {
		assert.equal(await send(body), 400, JSON.stringify(body));
		assert.equal(attacks.pop()?.fragment, "UNION SELECT", JSON.stringify(body));
	}
	assert.equal(await send({ ...order, consent: null }), 400);
	let deep = x;
	for (let i = 0; i < 5000; i++) deep = [deep];
	assert.equal(await send({ deep }), 400, "дуже глибоке тіло не ламає воркер");
	assert.deepEqual([attacks.length, seen.length], [0, 0]);
});

test("спроба доходить до справжнього журналу CRM; збій запису відповіді не міняє", async () => {
	const x = { ...contact, message: "'; DROP TABLE deals; --" };
	assert.equal((await call("POST", "/api/public/contact", x)).status, 400);
	const { actor, ip, action, entity, changes } = await DB.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT 1").first();
	assert.deepEqual([actor, ip, action, entity, JSON.parse(changes)], ["Сайт", "192.0.2.1", "attack", "form_contact", { from: [null, "зі сторінки shop.be4huu.workers.dev"], fragment: [null, "DROP TABLE"] }]);
	const broken = setup({ CRM_ORDERS: { attack: async () => { throw new Error("CRM лежить"); } } });
	assert.equal((await call("POST", "/api/public/contact", x, {}, broken)).status, 400);
});
