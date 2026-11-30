# crm-public

Публічна форма замовлення для CRM. Окремий Worker **без Cloudflare Access**, пише в ту саму базу `crm-db`.

## Навіщо окремий Worker

Воркер `crm` захищений Access-застосунком `crm - Cloudflare Workers` (політика: лише учасники акаунта). Access захищає воркер **цілком** — прибрати його з `/api/*`, лишивши на `/`, неможливо. Тому публічна частина живе окремо.

```
crm.be4huu.workers.dev          → Access (CRM, приватна)
crm-public.be4huu.workers.dev   → без Access (форма + 2 POST-ендпоінти)
```

## Що відкрито

| Метод | Шлях | Дія |
|---|---|---|
| `POST` | `/api/public/order` | contact + deal + activity |
| `POST` | `/api/public/contact` | contact + activity |
| `GET` | `/` | сторінка форми |

Жодного `GET` до даних, жодного `bootstrap`, жодного `PUT`/`DELETE`. Навіть знаючи домен, сторонній може лише додати заявку — не прочитати базу.

## Файли

- `worker.js` — роутер, валідація, INSERT-и в D1
- `order.html` — сторінка з двома вкладками
- `wrangler.toml` — binding `DB` → `crm-db`, правило Text для `.html`

## Деплой

```bash
npm install -g wrangler
wrangler login
cd crm-public
wrangler deploy
```

Після деплою сторінка: `https://crm-public.<ваш-субдомен>.workers.dev/`
(субдомен у вас — `be4huu`, тобто `https://crm-public.be4huu.workers.dev/`)

## Перевірка

```bash
curl -i -X POST https://crm-public.be4huu.workers.dev/api/public/contact \
  -H "Content-Type: application/json" \
  -d '{"name":"Тест Тестовий","email":"test@example.com","message":"ping"}'
```

Очікувано: `201` і `{"ok":true,"contact_id":N}`. Заявка з'явиться в CRM як контакт + активність.

## CORS

`Access-Control-Allow-Origin` віддзеркалює `Origin` запиту, тому форму можна вставити на будь-який ваш сайт. Якщо хочете обмежити — замініть у `worker.js`:

```js
const ALLOWED_ORIGINS = ["https://ваш-сайт.com", "https://www.ваш-сайт.com"];
```

і в `cors()` повертайте `origin` лише якщо він у списку.

## Вставити форму на свій сайт

Варіант 1 — посилання: `<a href="https://crm-public.be4huu.workers.dev/">Замовити</a>`

Варіант 2 — iframe:

```html
<iframe src="https://crm-public.be4huu.workers.dev/"
        style="width:100%;max-width:660px;height:900px;border:0"
        title="Замовлення"></iframe>
```

Варіант 3 — перенести розмітку форм у свій сайт і змінити в `order.html` блок `CONFIG`:

```js
var CONFIG = {
  baseUrl: "https://crm-public.be4huu.workers.dev",
  orderPath: "/api/public/order",
  contactPath: "/api/public/contact",
  timeoutMs: 15000
};
```

## Якщо редактор у дашборді не дає вставити код

Помилка «Unable to read from the browser's clipboard» — це кнопка **Paste** у редакторі, а не ваш код. Обхід:

1. Клікніть у поле коду і натисніть **Ctrl+V** / **Cmd+V** напряму (без кнопки Paste).
2. Або дозвольте читання буфера: Chrome → іконка замка в адресному рядку → *Site settings* → **Clipboard** → *Allow*, потім перезавантажте сторінку.
3. Або взагалі не використовуйте редактор — `wrangler deploy` вище не потребує браузера.

Для багатомодульного воркера (`worker.js` + `order.html`) редактор у дашборді незручний: там доводиться додавати модуль вручну. Wrangler робить це автоматично.
