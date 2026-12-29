# crm-public

Публічний API замовлень для CRM. Окремий Worker **без Cloudflare Access** і **без доступу до бази**: перевіряє запит, а читає й пише CRM.

## Навіщо окремий Worker

Воркер `crm` захищений Access-застосунком `crm - Cloudflare Workers` (політика: лише учасники акаунта). Access захищає воркер **цілком** — прибрати його з `/api/*`, лишивши на `/`, неможливо. Тому публічна частина живе окремо.

```
crm.be4huu.workers.dev          → Access (CRM, приватна)
crm-public.be4huu.workers.dev   → без Access (замовлення, зворотний зв'язок, довідник Нової Пошти)
```

## Що відкрито

| Метод | Шлях | Дія |
|---|---|---|
| `POST` | `/api/public/order` | contact + deal + позиції; про нове замовлення сповіщає CRM |
| `POST` | `/api/public/contact` | contact + activity |
| `GET` | `/api/public/np/cities?q=` | міста Нової Пошти: `{items:[{ref,name,region,label}]}` |
| `GET` | `/api/public/np/warehouses?city=<ref>&kind=branch\|postomat&q=` | відділення або поштомати |
| `GET` | `/api/public/np/streets?city=<ref>&q=` | вулиці (для кур'єра) |

`/np/*` — відкриті довідники Нової Пошти для форми в кошику (без ключа API, ліміт `NP_LIMIT` — 90 за хвилину з IP). Жодного `GET` до даних CRM, жодного `bootstrap`, `PUT` чи `DELETE`: сторонній, навіть знаючи домен, може тільки додати заявку чи замовлення — не прочитати базу.

### Склад для адмінки: `/api/public/catalog`

| Метод | Шлях | Дія |
|---|---|---|
| `GET` | `/api/public/catalog[?slugs=a,b]` | товари складу (`slug, name, price_minor, stock, min_stock, track`); без `slugs` — усі |
| `POST` | `/api/public/catalog` | `{ products: [...] }` — створити/оновити (до 200 за раз), відповідь `added / updated / unchanged / conflicts / products` |

Це той самий склад, що й `GET`/`POST /api/catalog` у самій CRM (за Cloudflare Access), але для адмінки поза доменом CRM. Відповідає сама CRM (`Orders.catalog` → `catalog.js` у `crm`), зміни потрапляють у її журнал дій («Токен складу»). Правила: назва й ціна (`price_minor`, копійки) пишуться завжди, `min_stock`/`track` — якщо передані, залишок — лише compare-and-set (`stock` + `expected_stock`: застосується, якщо в базі досі `expected_stock`, інакше `conflicts`). Увесь запис — один `batch` із 4 запитів, скільки б товарів не було.

- **Захист:** `Authorization: Bearer <CATALOG_TOKEN>`, порівняння за сталий час. Секрет задає власник: `wrangler secret put CATALOG_TOKEN`. Без секрету ендпоінт вимкнено (`404`), з неправильним токеном — `401`.
- **Ліміт:** `CATALOG_LIMIT` — 30 запитів за 60 с з IP (перевіряється до токена). `ORDER_LIMIT` каталог не зачіпає.
- **CORS:** `GET, POST, OPTIONS`, заголовки `Authorization, Content-Type`; сайти — ті самі `PUBLIC_ORIGINS`.

## Формат замовлення

`POST /api/public/order`:

```json
{
  "name": "Іван Петренко",
  "email": "ivan@example.com",
  "phone": "+380501234567",
  "messenger": "Telegram",
  "messengerContact": "@ivan",
  "items": [
    { "crmId": "12345", "quantity": 2, "fullSlug": "https://be4huu.workers.dev/Назватовару" }
  ],
  "consent": { "given": true, "text": "Я погоджуюся на обробку моїх персональних даних", "policyUrl": "https://shop.be4huu.workers.dev/privacy/" }
}
```

Необов'язково: `notes`, `source`, `email`, `messenger`, `messengerContact`, `delivery`, `payment`, `orderId`.

**Згода обов'язкова** (`consent`): `given` має бути саме `true`, тобто людина сама поставила позначку у формі. Без неї — `400` `{"error":"Потрібна згода на обробку персональних даних: …"}`, нічого не зберігається. Текст згоди формулює сервер (`consentText`): мета, адреса політики — лише з сайту зі списку `PUBLIC_ORIGINS`; напис біля позначки з браузера — цитатою. Час і текст лежать у `deals.consent_at` і `deals.consent_text`, CRM показує їх у картці. Те саме для `/api/public/contact`: згода записується в нотатку завдання.

Замовлення приймає лише цей воркер, у CRM окремого прийому немає:
- `crmId` (або `sku`/`id`) = **SKU/slug товару у «Складі» CRM**. Ціна береться лише з каталогу, ціна з браузера — тільки для звірки
  (`client_price_minor`). Товару немає у «Складі» → `409` `{"error":"Товару вже немає в каталозі: …","unknown_items":["crmId"]}`.
- Залишки тут не списуються: CRM робить це, коли замовлення виходить зі статусу «Новий». Не вистачає товару → `409` `{"error":"Недостатньо товару на складі: …","out_of_stock":[{"crmId","available"}]}`.
- Той самий телефон у будь-якому форматі → той самий контакт. Той самий `orderId` → `200 {"duplicate":true,…}`, без дубля.
- `payment.method` → `deals.payment_method`. Це лише назва способу: онлайн-оплати немає й не буде.
- Ціни, залишок, дублі, запис, сповіщення в Telegram (з повторною спробою) і журнал дій — справа CRM: `Orders.place` (binding `CRM_ORDERS`, `crm/weborders.js`). Збій сповіщення замовлення не скасовує.
- Відповідь містить `chat` (`null`, якщо кнопок немає): `{ text, links: [{channel,label,url,hint?}] }`. Посилання Telegram та Instagram несуть код замовлення (`deals.chat_token`), Viber — лише дзвінок на номер магазину (`settings.viber_phone`, `viber://keypad`); `hint` сайт показує після натискання.
- Ліміт: 5 POST за 60 с з однієї IP → `429`.
- `firstName`, `lastName` — необовʼязкові: кошик і форма зв'язку надсилають їх поруч із повним `name`. Новий контакт записується з ними; без них CRM ділить `name` за першим пробілом.
- `name`, `firstName`, `lastName`, `phone`, `email` і `delivery` (`method, type, city, region, cityRef, branch, branchRef, street, streetRef, building, flat, address`) зберігаються в `deals.delivery` (JSON): отримувач саме цього замовлення, з нього CRM заповнює ТТН.
- Існуючий контакт (за телефоном) не перезаписується: email і дані доставки заповнюються лише там, де були порожні; адреса замовлення лишається в нотатках угоди.
- Honeypot `website` і Turnstile (`turnstileToken`, секрет `TURNSTILE_SECRET`) діють і на `/api/public/order`, і на `/api/public/contact`. Без секрету перевірка Turnstile вимкнена. **Тимчасово:** для замовлень і форми зв'язку її закоментовано в `handleOrder` і `handleContact` (`TODO: повернути перед запуском`).
- **SQL-інʼєкції** (`refuseSql`, обидві форми): поле з будовою інʼєкції (`' OR 1=1`, `UNION SELECT`, `'; DROP TABLE …`) → `400` `{"error":"Не вдалося надіслати: фрагмент «…» схожий на програмний код. …"}`, замовлення чи повідомлення не створюється. Перевіряється двічі: тіло запиту на вході й те, що йде в CRM. IP, країну, провайдера й фрагмент (без полів форми) `Orders.attack` пише в журнал дій CRM і раз на годину про одну IP — у Telegram. Це другий шар: базу захищає `.bind()` у кожному запиті CRM, і нові запити мають бути такими самими. Окремі слова й апострофи («Мар'яна», «select a lamp from the catalog») проходять; новий шаблон у `SQL_ATTACKS` — разом із прикладом в обох тестах: що ловить і що пропускає.
- Назва позиції береться зі «Складу»; якщо сайт надіслав іншу — вона в `deal_items.client_name` і в сповіщенні.
- `checkPrices: true` (шле кошик): ціна сайту відрізняється від «Складу» → `409` `{"error":"Ціна змінилася: …","price_changed":[{"index","crmId","unitPriceMinor"}]}`, замовлення не створюється; кошик оновлює ціни, клієнт надсилає ще раз. На «Складі» ціна 0, а на сайті — ні (її стерли) → `409` `{"error":"Ціну зараз уточнюємо: …","unpriced_items":["crmId"]}`.

Відповідь `201`: `{"ok":true,"orderNumber":"N","deal_id":N,"amountMinor":N,"items":[...]}`. Номера контакта немає навмисно: за ним було б видно, чи є телефон або email у базі.
Ціни лише в гривнях: позиція з `currency` ≠ `"UAH"` — ціна з браузера ігнорується (береться з каталогу). Кошик адмінки переводить USD у гривні за курсом сайту й шле `currency: "UAH"`, а ціну сайту — в `siteCurrency` / `sitePriceMinor`.
Помилки `400`: немає згоди, порожній `items`, більше 50 позицій, понад 999 штук однієї позиції, позиція без ідентифікатора, немає імені, `phone` коротший за 10 цифр, некоректний email, SQL-інʼєкція в полі.

Клас `Orders` живе в `crm/worker.js` — **спершу задеплойте `crm`**, потім `crm-public`. Базу CRM мігрує сама за першого ж виклику.

## Файли

- `worker.js` — роутер, валідація, перевірка на SQL-інʼєкції, Turnstile, CORS, довідник Нової Пошти; SQL тут немає й не має бути
- `wrangler.toml` — `CRM` і `CRM_ORDERS` → воркер `crm` (вебхуки месенджерів; замовлення, повідомлення, склад); ліміти запитів
- `tests/worker.mjs` — API разом зі справжньою CRM, без сервера: `node --test tests/worker.mjs` (потрібен `../crm` після `npm install`)

## Деплой

```bash
npm install -g wrangler
wrangler login
cd crm-public
wrangler secret put TURNSTILE_SECRET   # один раз: секрет Turnstile (захист кошика й контактної форми від ботів)
```

Деплой — сам після пушу в `main` репозиторію BI4HUU8/crm-public (Workers Builds); вручну: `wrangler deploy`.
Спершу деплойте `crm` (методи `Orders`), потім `crm-public`.

Після деплою API: `https://crm-public.be4huu.workers.dev/api/public/...`

## Перевірка

```bash
curl -i -X POST https://crm-public.be4huu.workers.dev/api/public/order \
  -H "Content-Type: application/json" \
  -d '{"name":"Тест Тестовий","phone":"+380000000001","items":[{"crmId":"2","quantity":1}]}'
```

Очікувано: `400` «Потрібна згода на обробку персональних даних…». Воркер працює, нічого не записано.
Щоб створити справжнє тестове замовлення, додайте `"consent":{"given":true,"text":"Тест"}`: прийде `201`, замовлення й запис у журналі з'являться в CRM.
`/api/public/contact` без токена Turnstile відповідає `403` (тимчасово ні: перевірку вимкнено).

## CORS

Читати відповіді API можуть лише сторінки сайтів зі списку `PUBLIC_ORIGINS` (`wrangler.toml`, через кому, без `/` у кінці): магазин, сайти на GitHub Pages (`bi4huu8.github.io`), адмінка в CRM
і `http://localhost` з будь-яким портом. Решта не отримує `Access-Control-Allow-Origin` зовсім. Те саме для каталогу; `*` ніде немає, cookie не дозволено.

**Новий сайт або власний домен — допишіть його адресу в `PUBLIC_ORIGINS` і запуште**, інакше його кошик не надішле замовлення.
CORS стосується лише браузерів: від запитів без нього захищають ліміти, Turnstile, згода й токен каталогу.

## Якщо редактор у дашборді не дає вставити код

Помилка «Unable to read from the browser's clipboard» — це кнопка **Paste** у редакторі, а не ваш код. Обхід:

1. Клікніть у поле коду і натисніть **Ctrl+V** / **Cmd+V** напряму (без кнопки Paste).
2. Або дозвольте читання буфера: Chrome → іконка замка в адресному рядку → *Site settings* → **Clipboard** → *Allow*, потім перезавантажте сторінку.
3. Або взагалі не використовуйте редактор — `wrangler deploy` вище не потребує браузера.
