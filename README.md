# crm-public

Публічний API замовлень для CRM. Окремий Worker **без Cloudflare Access**, пише в ту саму базу `crm-db`.

## Навіщо окремий Worker

Воркер `crm` захищений Access-застосунком `crm - Cloudflare Workers` (політика: лише учасники акаунта). Access захищає воркер **цілком** — прибрати його з `/api/*`, лишивши на `/`, неможливо. Тому публічна частина живе окремо.

```
crm.be4huu.workers.dev          → Access (CRM, приватна)
crm-public.be4huu.workers.dev   → без Access (2 POST-ендпоінти: замовлення і зворотний зв'язок)
```

## Що відкрито

| Метод | Шлях | Дія |
|---|---|---|
| `POST` | `/api/public/order` | contact + deal + позиції + списання складу + Telegram |
| `POST` | `/api/public/contact` | contact + activity |

Жодного `GET` до даних, жодного `bootstrap`, `PUT` чи `DELETE`: сторонній, навіть знаючи домен, може тільки додати заявку чи замовлення — не прочитати базу.

Склад для адмінки сайту (назва, ціна, залишок) живе в самій CRM: `GET` / `POST /api/catalog` на `crm.be4huu.workers.dev`
за Cloudflare Access. Адмінка відкривається там же (`/admin/`), тож окремого токена немає.

## Формат замовлення

`POST /api/public/order`:

```json
{
  "name": "Іван Петренко",
  "email": "ivan@example.com",
  "phone": "+380501234567",
  "messenger": "Viber",
  "messengerContact": "@ivan",
  "items": [
    { "crmId": "12345", "quantity": 2, "fullSlug": "https://be4huu.workers.dev/Назватовару" }
  ]
}
```

Необов'язково: `notes`, `source`, `email`, `messenger`, `messengerContact`, `delivery`, `payment`, `orderId`.

Замовлення обробляються так само, як `POST /api/orders` у CRM:
- `crmId` (або `sku`/`id`) = **SKU/slug товару у «Складі» CRM**. Ціна й назва беруться з каталогу; ціна з браузера —
  лише якщо в CRM вимкнено «Ціни з каталогу складу» і товару немає в каталозі.
- Залишки списуються. Не вистачає товару → `409` `{"error":"Недостатньо товару на складі: …","out_of_stock":[{"crmId","available"}]}`.
- Той самий телефон у будь-якому форматі → той самий контакт. Той самий `orderId` → `200 {"duplicate":true,…}`, без дубля.
- `payment.method` → `deals.payment_method`; сповіщення в Telegram з налаштувань CRM.
- Ліміт: 5 POST за 60 с з однієї IP → `429`.
- Існуючий контакт (за телефоном) не перезаписується: email і дані доставки заповнюються лише там, де були порожні; адреса замовлення лишається в нотатках угоди.
- Honeypot `website` і Turnstile (`turnstileToken`, секрет `TURNSTILE_SECRET`) діють і на `/api/public/order`, і на `/api/public/contact`. Без секрету перевірка Turnstile вимкнена.
- Після списання залишок ≤ мінімуму → окреме сповіщення в Telegram (як у CRM).

Відповідь `201`: `{"ok":true,"orderNumber":"N","deal_id":N,"contact_id":N,"amountMinor":N,"items":[...]}`.
Ціни лише в гривнях: позиція з `currency` ≠ `"UAH"` — ціна з браузера ігнорується (береться з каталогу). Кошик адмінки переводить USD у гривні за курсом сайту й шле `currency: "UAH"`, а ціну сайту — в `siteCurrency` / `sitePriceMinor`.
Помилки `400`: порожній `items`, більше 50 позицій, позиція без ідентифікатора, немає імені, `phone` коротший за 10 цифр, некоректний email.

Колонки `deal_items.crm_id` і `full_slug` CRM створює сама (міграція в `crm/schema.js`) — **спершу задеплойте `crm`**.

## Файли

- `worker.js` — роутер, валідація, INSERT-и в D1
- `wrangler.toml` — binding `DB` → `crm-db`, ліміт запитів `ORDER_LIMIT`

## Деплой

```bash
npm install -g wrangler
wrangler login
cd crm-public
wrangler secret put TURNSTILE_SECRET   # один раз: секрет Turnstile (захист кошика й контактної форми від ботів)
```

Деплой — сам після пушу в `main` репозиторію BI4HUU8/crm-public (Workers Builds); вручну: `wrangler deploy`.
Спершу деплойте `crm` (міграція бази), потім `crm-public`.

Після деплою API: `https://crm-public.be4huu.workers.dev/api/public/...`

## Перевірка

```bash
curl -i -X POST https://crm-public.be4huu.workers.dev/api/public/contact \
  -H "Content-Type: application/json" \
  -d '{"name":"Тест Тестовий","email":"test@example.com","message":"ping"}'
```

Очікувано: `201` і `{"ok":true,"contact_id":N}`. Заявка з'явиться в CRM як контакт + активність.

Локально: `wrangler dev` з локальною D1 (`wrangler d1 execute crm-db --local --file=../crm/schema.sql`).

## CORS

`Access-Control-Allow-Origin` віддзеркалює `Origin` запиту, тому запити можна слати з будь-якого вашого сайту. Дозволено `POST, OPTIONS` і `Content-Type`. Якщо хочете обмежити — замініть у `worker.js`:

```js
const ALLOWED_ORIGINS = ["https://ваш-сайт.com", "https://www.ваш-сайт.com"];
```

і в `cors()` повертайте `origin` лише якщо він у списку.

## Якщо редактор у дашборді не дає вставити код

Помилка «Unable to read from the browser's clipboard» — це кнопка **Paste** у редакторі, а не ваш код. Обхід:

1. Клікніть у поле коду і натисніть **Ctrl+V** / **Cmd+V** напряму (без кнопки Paste).
2. Або дозвольте читання буфера: Chrome → іконка замка в адресному рядку → *Site settings* → **Clipboard** → *Allow*, потім перезавантажте сторінку.
3. Або взагалі не використовуйте редактор — `wrangler deploy` вище не потребує браузера.
