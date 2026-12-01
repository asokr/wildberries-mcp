# MCP-сервер для Wildberries Seller API — 30 инструментов для ИИ-агента

Если вы искали, как подключить кабинет продавца Wildberries к Claude или другому ИИ-агенту, — этот сервер даёт агенту прямой доступ к Seller API: остатки и цены, заказы и продажи, поставки FBS, аналитика, отзывы, вопросы, возвраты и реклама. Спрашиваете обычными словами — «какие товары кончаются на складе Коледино», «подними цену на SW-4410 до 3490 ₽» — и получаете готовый ответ таблицей, а не выгрузку, которую ещё надо разбирать. Маршрутизация по хостам категорий, соблюдение лимитов запросов и защита от 409-штрафа — на стороне сервера.

[![npm](https://img.shields.io/npm/v/@theyahia/wildberries-mcp)](https://www.npmjs.com/package/@theyahia/wildberries-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

![Демонстрация: вопрос «какие товары кончаются на складе Коледино» — агент вызывает get_fbw_stocks и отвечает таблицей остатков](https://raw.githubusercontent.com/theYahia/WWmcp/main/servers/wildberries/assets/demo.svg)

## Быстрый старт

```bash
npm install -g @theyahia/wildberries-mcp

# транспорт stdio (для Claude Desktop, Cursor и других) — один токен в окружении
WB_API_TOKEN=your_token wildberries-mcp

# транспорт Streamable HTTP — много кабинетов, токен приходит с каждым запросом
MCP_INTERNAL_SECRET=long-random-secret wildberries-mcp --http
```

### Claude Desktop

Добавьте в `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "wildberries": {
      "command": "npx",
      "args": ["-y", "@theyahia/wildberries-mcp"],
      "env": { "WB_API_TOKEN": "your_token_here" }
    }
  }
}
```

Cursor, Windsurf и VS Code (Copilot) используют тот же блок `mcpServers` в своих настройках MCP.

### HTTP для нескольких кабинетов

Режим `--http` рассчитан на платформу, которая сама ходит в MCP от имени разных кабинетов (например, Laravel). Глобальный `WB_API_TOKEN` в этом режиме **не используется** и не обязателен. Процесс слушает только `HOST` (по умолчанию `127.0.0.1`) и `PORT` (по умолчанию `3000`).

Каждый `POST /mcp` — отдельный stateless-запрос: свой сервер, свой транспорт и свой клиент WB. Токен живёт только на время этого запроса и не попадает в соседний запрос, в ключи rate-limiter и в логи.

| Заголовок | Обязателен | Назначение |
|-----------|------------|------------|
| `X-MCP-Secret` | да, кроме `GET /health` | Общий секрет процесса (`MCP_INTERNAL_SECRET`). Сравнение через `crypto.timingSafeEqual`. Нет заголовка или он неверный — `401`. |
| `X-WB-API-Token` | да | Токен Seller API **этого** кабинета. Нет заголовка — `400`. |
| `X-WB-Cabinet-Id` | нет | Стабильный id кабинета (`[A-Za-z0-9._:-]`, до 128 символов). Если заголовка нет или значение небезопасное, ключом становится короткий SHA-256 токена — сам токен в ключ не записывается. |

`GET /health` секрет не требует и не возвращает токены, секреты и идентификаторы кабинетов:

```json
{ "status": "ok", "version": "1.1.0", "tools": 23, "readOnly": true }
```

`tools` — число инструментов, которые сейчас зарегистрированы. `readOnly: true`, пока не включены инструменты записи.

Пример запроса от платформы:

```bash
curl -s http://127.0.0.1:3000/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "X-MCP-Secret: $MCP_INTERNAL_SECRET" \
  -H "X-WB-API-Token: $CABINET_TOKEN" \
  -H "X-WB-Cabinet-Id: cabinet-42" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

Без `MCP_INTERNAL_SECRET` процесс завершается при старте и не поднимает порт.

### Smithery

```bash
npx @smithery/cli install @theyahia/wildberries-mcp
```

## Авторизация и категории токена

`Authorization: Bearer {WB_API_TOKEN}` (JWT, срок жизни 180 дней). Токен выдаётся в
[кабинете продавца](https://seller.wildberries.ru/supplier-settings/access-to-api) в разделе
**Настройки → Доступ к API**.

Один токен может нести сразу несколько **категорий доступа**. Поскольку каждый инструмент ходит
на свой хост API, при отсутствующей категории `401` вернёт именно *этот* хост, а остальные
инструменты продолжат работать. Включайте нужные категории:

| Категория | Какие инструменты питает |
|-------|--------------|
| Контент | `list_products`, `get_product` |
| Цены и скидки | `update_prices` |
| Маркетплейс | `update_stocks`, `get_stocks`, `get_orders`, `get_new_orders`, `get_warehouses`, `get_supply`, `create_supply`, `add_orders_to_supply`, `deliver_supply`, `get_supply_barcode` |
| Статистика | `get_sales`, `get_incomes`, `get_fbw_stocks`, `get_statistics`, `get_abc_analysis` |
| Аналитика | `get_funnel`, `get_paid_storage` |
| Тарифы (Общее) | `get_commission`, `get_tariffs` |
| Отзывы и вопросы | `get_feedbacks`, `reply_feedback`, `get_questions`, `reply_question` |
| Возвраты | `get_returns` |
| Реклама | `get_balance`, `list_campaigns`, `get_campaign_stats` |

Когда вызов падает с `401` или `403`, в тексте ошибки указаны хост, `requestId` и **категория доступа**, которой не хватает в ключе (например, «Реклама» для `advert-api.wildberries.ru`, «Статистика» для `statistics-api.wildberries.ru`). Сам токен в текст ошибки не попадает.

## Архитектура — хост на каждую категорию

Seller API Wildberries — это **не** единый шлюз. `seller.wildberries.ru` — это веб-кабинет,
а API разнесён по хостам категорий. Каждый запрос маршрутизируется на нужный:

| Категория | Хост |
|----------|------|
| Контент | `content-api.wildberries.ru` |
| Цены и скидки | `discounts-prices-api.wildberries.ru` |
| Маркетплейс (FBS) | `marketplace-api.wildberries.ru` |
| Статистика | `statistics-api.wildberries.ru` |
| Аналитика | `seller-analytics-api.wildberries.ru` |
| Общее / Тарифы | `common-api.wildberries.ru` |
| Отзывы и вопросы | `feedbacks-api.wildberries.ru` |
| Возвраты | `returns-api.wildberries.ru` |
| Реклама | `advert-api.wildberries.ru` |

## Инструменты (30)

По умолчанию сервер **только читает**. Семь инструментов записи не попадают в `tools/list` и не вызываются, пока процесс не запущен с `WB_ALLOW_WRITE_TOOLS=true`:

`update_prices`, `update_stocks`, `create_supply`, `add_orders_to_supply`, `deliver_supply`, `reply_feedback`, `reply_question`.

В этом режиме `GET /health` показывает `"readOnly": true` и `tools: 23`. С флагом записи — `"readOnly": false` и `tools: 30`.

### Товары и контент
| Инструмент | Метод | Хост · Эндпоинт |
|------|--------|-----------------|
| `list_products` | POST | content · `/content/v2/get/cards/list` |
| `get_product` | POST | content · `/content/v2/get/cards/detail` |
| `update_prices` | POST | prices · `/api/v2/upload/task` |
| `update_stocks` | PUT | marketplace · `/api/v3/stocks/{warehouseId}` |
| `get_stocks` | POST | marketplace · `/api/v3/stocks/{warehouseId}` |

### Заказы и продажи
| Инструмент | Метод | Хост · Эндпоинт |
|------|--------|-----------------|
| `get_orders` | GET | marketplace · `/api/v3/orders` |
| `get_new_orders` | GET | marketplace · `/api/v3/orders/new` |
| `get_sales` | GET | statistics · `/api/v1/supplier/sales` |
| `get_incomes` | GET | statistics · `/api/v1/supplier/incomes` |
| `get_fbw_stocks` | GET | statistics · `/api/v1/supplier/stocks` |

### Склады и поставки FBS
| Инструмент | Метод | Хост · Эндпоинт |
|------|--------|-----------------|
| `get_warehouses` | GET | marketplace · `/api/v3/offices` |
| `get_supply` | GET | marketplace · `/api/v3/supplies` |
| `create_supply` | POST | marketplace · `/api/v3/supplies` |
| `add_orders_to_supply` | PATCH | marketplace · `/api/v3/supplies/{id}/orders/{orderId}` |
| `deliver_supply` | PATCH | marketplace · `/api/v3/supplies/{id}/deliver` |
| `get_supply_barcode` | GET | marketplace · `/api/v3/supplies/{id}/barcode` |

### Аналитика
| Инструмент | Метод | Хост · Эндпоинт |
|------|--------|-----------------|
| `get_statistics` | GET | statistics · `/api/v5/supplier/reportDetailByPeriod` |
| `get_abc_analysis` | GET | statistics · `reportDetailByPeriod` (Парето считается на месте) |
| `get_funnel` | POST | analytics · `/api/v2/nm-report/detail` |
| `get_paid_storage` | GET | analytics · `/api/v1/paid_storage` (асинхронный отчёт) |

### Справочники по ценообразованию
| Инструмент | Метод | Хост · Эндпоинт |
|------|--------|-----------------|
| `get_commission` | GET | common · `/api/v1/tariffs/commission` |
| `get_tariffs` | GET | common · `/api/v1/tariffs/box` |

### Отзывы и вопросы
| Инструмент | Метод | Хост · Эндпоинт |
|------|--------|-----------------|
| `get_feedbacks` | GET | feedbacks · `/api/v1/feedbacks` |
| `reply_feedback` | PATCH | feedbacks · `/api/v1/feedbacks` |
| `get_questions` | GET | feedbacks · `/api/v1/questions` |
| `reply_question` | PATCH | feedbacks · `/api/v1/questions` |

### Возвраты и реклама
| Инструмент | Метод | Хост · Эндпоинт |
|------|--------|-----------------|
| `get_returns` | GET | returns · `/api/v1/claims` |
| `get_balance` | GET | advert · `/adv/v1/balance` |
| `list_campaigns` | GET | advert · `/adv/v1/promotion/count` |
| `get_campaign_stats` | POST | advert · `/adv/v2/fullstats` |

## Ограничение частоты запросов

Wildberries считает запросы **по каждой категории API отдельно**, а не одним общим пулом, и
возвращает `409` как штраф за всплески. Клиент держит по одному token-bucket лимитеру **на хост**
плюс более узкие корзины для самых строгих эндпоинтов:

- Token-bucket на каждый хост с минимальным интервалом между запросами.
- Обработка штрафа `409`: читает `X-Ratelimit-Retry-After` / `X-Ratelimit-Remaining`,
  списывает штрафные токены и ждёт указанное время перед повтором — штраф остаётся
  изолированным внутри провинившейся категории.
- Жёсткие лимиты по эндпоинтам (создание и скачивание платного хранения 1/мин, статус 1/5 с; цены ~10/6 с).

Значения по умолчанию сознательно консервативны — их безопасно поднять, когда вы увидите реальные
лимиты своего аккаунта. Настраивать ничего не нужно.

В HTTP-режиме такие корзины ведутся **отдельно для каждого кабинета** (`X-WB-Cabinet-Id` или хэш токена). Штраф `409` одного кабинета не тормозит остальные. Неактивные кабинеты выбрасываются из памяти (TTL 30 минут и LRU-потолок на число кабинетов), токены при этом нигде не хранятся.

## Конфигурация

| Переменная | Обяз. | Описание |
|----------|----------|-------------|
| `WB_API_TOKEN` | только stdio | Токен Wildberries Seller API (JWT). В режиме `--http` не читается: токен кабинета передаётся заголовком `X-WB-API-Token`. |
| `MCP_INTERNAL_SECRET` | только `--http` | Секрет внутреннего контура. Без него HTTP-процесс не стартует. Клиент присылает его в `X-MCP-Secret`. |
| `HOST` | нет | Адрес HTTP-сервера (по умолчанию `127.0.0.1`). |
| `PORT` | нет | HTTP-порт при `--http` (по умолчанию `3000`). |
| `WB_ALLOW_WRITE_TOOLS` | нет | `true` — включить 7 инструментов записи. Любое другое значение или отсутствие переменной — режим только чтения. |
| `WB_MAX_RESPONSE_CHARS` | нет | Потолок размера ответа инструмента (по умолчанию `30000`, минимум `256`). Длинные списки и отчёты обрезаются, числа не округляются; в ответ добавляются `truncated`, `totalCount`, `returnedCount` и краткая сводка. |
| `WB_TIMEOUT_MS` | нет | Таймаут запроса в мс (по умолчанию 30000). |

HTTP-эндпоинты (`--http`): `POST /mcp` (запросы MCP, обязательны `X-MCP-Secret` и `X-WB-API-Token`), `GET /health` (`{ status, version, tools, readOnly }`, без секрета).

В тексты ошибок и в логи не попадают `X-WB-API-Token`, `WB_API_TOKEN` и `X-MCP-Secret`.

## Демо-промпты

> «Покажи первые 50 товаров каталога с текущими ценами.»
> «Сделай ABC-анализ за последние 30 дней — какие товары дают 80% выручки?»
> «Создай поставку FBS „Утро 2026-06-23“, добавь заказы 1001 и 1002, закрой её на отгрузку и дай штрихкод.» (нужен `WB_ALLOW_WRITE_TOOLS=true`)
> «Покажи неотвеченные вопросы и набросай ответ на первый.» (опубликовать ответ — тоже инструмент записи)
> «Какой у меня рекламный баланс и какие кампании активны?»

## Разработка

```bash
git clone https://github.com/theYahia/wildberries-mcp.git
cd wildberries-mcp
npm install
npm run build
npm test
```

## Лицензия

MIT — см. [LICENSE](./LICENSE).

---

Часть [WWmcp](https://github.com/theYahia/WWmcp) · Telegram: [@vhodvai](https://t.me/vhodvai)
