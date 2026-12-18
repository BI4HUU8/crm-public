# crm-public

Публічний API замовлень для CRM. Окремий Worker **без Cloudflare Access**, пише в ту саму базу `crm-db`.

## Навіщо окремий Worker

Воркер `crm` захищений Access-застосунком `crm - Cloudflare Workers` (політика: лише учасники акаунта). Access захищає воркер **цілком** — прибрати його з `/api/*`, лишивши на `/`, неможливо. Тому публічна частина живе окремо.

```
crm.be4huu.workers.dev          → Access (CRM, приватна)
crm-public.be4huu.workers.dev   → без Access (2 POST-ендпоінти)
```

## Що відкрито

| Метод | Шлях | Дія |
|---|---|---|
| `POST` | `/api/public/order` | contact + deal + activity |
| `POST` | `/api/public/contact` | contact + activity |

Жодного `GET` до даних, жодного `bootstrap`, жодного `PUT`/`DELETE`. Навіть знаючи домен, сторонній може лише додати заявку — не прочитати базу.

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

Необов'язково: `notes`, `source`. Ціну клієнт не передає: угода створюється з `amount = 0`, назву й ціну CRM підтягує за `crm_id`.

Відповідь `201`: `{"ok":true,"orderNumber":"N","deal_id":N,"contact_id":N,"items":[...]}`.
Помилки `400`: порожній `items`, більше 50 позицій, позиція без ідентифікатора (`crmId`, інакше `sku`, інакше `id`), немає імені, `phone` коротший за 10 цифр, некоректний email. `email`, `messenger`, `messengerContact`, `delivery`, `payment`, `orderId` — необов'язкові; якщо `notes` порожні, їх збирає воркер із `delivery`/`payment`. Ціни з браузера ігноруються.

Потрібні колонки в `deal_items`:

```sql
ALTER TABLE deal_items ADD COLUMN crm_id TEXT;
ALTER TABLE deal_items ADD COLUMN full_slug TEXT;
```

(`name` і `unit_price_minor` воркер більше не пише: вони мають бути nullable або мати DEFAULT.)

## Файли

- `worker.js` — роутер, валідація, INSERT-и в D1
- `wrangler.toml` — binding `DB` → `crm-db`

## Деплой

```bash
npm install -g wrangler
wrangler login
cd crm-public
wrangler deploy
```

Після деплою API: `https://crm-public.be4huu.workers.dev/api/public/...`

## Перевірка

```bash
curl -i -X POST https://crm-public.be4huu.workers.dev/api/public/contact \
  -H "Content-Type: application/json" \
  -d '{"name":"Тест Тестовий","email":"test@example.com","message":"ping"}'
```

Очікувано: `201` і `{"ok":true,"contact_id":N}`. Заявка з'явиться в CRM як контакт + активність.

## CORS

`Access-Control-Allow-Origin` віддзеркалює `Origin` запиту, тому запити можна слати з будь-якого вашого сайту. Якщо хочете обмежити — замініть у `worker.js`:

```js
const ALLOWED_ORIGINS = ["https://ваш-сайт.com", "https://www.ваш-сайт.com"];
```

і в `cors()` повертайте `origin` лише якщо він у списку.

## Якщо редактор у дашборді не дає вставити код

Помилка «Unable to read from the browser's clipboard» — це кнопка **Paste** у редакторі, а не ваш код. Обхід:

1. Клікніть у поле коду і натисніть **Ctrl+V** / **Cmd+V** напряму (без кнопки Paste).
2. Або дозвольте читання буфера: Chrome → іконка замка в адресному рядку → *Site settings* → **Clipboard** → *Allow*, потім перезавантажте сторінку.
3. Або взагалі не використовуйте редактор — `wrangler deploy` вище не потребує браузера.
