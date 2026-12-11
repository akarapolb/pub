# Pricing, Usage and Billing Platform

Credits for any app, as a service. Your app tells it who the customers are and what they did; it keeps the books, prices the
work, says whether a customer may spend, and reports what everything cost. You keep your own users, your own payments and
your own screens.

- **Accounts on plans.** Each account is on a plan that grants credits every 30-day cycle. What was bought carries over;
  what was granted and not used ends at the boundary.
- **A ledger.** Every credit granted and spent is a row that is never changed. Every request carries an idempotency key, so a
  request whose answer was lost can be sent again without being applied twice.
- **A meter and a price book.** Send the tokens of a call and the model; get credits. The vendor's price, the margin and the
  rate that was in force are kept with each charge, so you can report what a customer cost you and what you made.
- **Limits on how fast an account may call**, set by its plan: calls a minute, calls in flight, tokens a minute, or any
  dimension you name.
- **One HTTP API** (see [openapi.yaml](openapi.yaml)), a TypeScript client, and the ledger as a library if you would rather
  call it in-process.

It does not take payments. When a payment lands in whatever you use for that, you tell this service which plan the customer
is on or how many credits they bought. See [docs/integration.md](docs/integration.md).

## Try it

You need Docker. Make a key, put it in `.env`, and start the service and a Postgres for it:

```bash
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

Paste the key into `.env` as `BILLING_API_KEYS=myapp=<the key>`, then:

```bash
docker compose up --build
```

In another terminal (the key is the one you made):

```bash
export KEY=<the key> URL=http://localhost:8080
curl -s $URL/v1/whoami -H "Authorization: Bearer $KEY"
# {"product":"myapp"}

curl -s -X POST $URL/v1/accounts -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"account_id":"user-1","plan":"personal"}'

curl -s -X POST $URL/v1/accounts/user-1/usage -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"kind":"run","idempotency_key":"run-1","metered":{"model_id":"claude-sonnet-4-6","input_tokens":600,"output_tokens":100}}'
# {"ok":true,"credits":38,"priced":{...}}

curl -s $URL/v1/accounts/user-1/state -H "Authorization: Bearer $KEY"
# {"tier_slug":"personal","monthly_grant_credits":100,...,"used_credits":38,"pct_used":38,"state":"ok",...,"available_credits":62}
```

[examples/integrate.mjs](examples/integrate.mjs) and [examples/integrate.py](examples/integrate.py) do the whole thing from
code: Node with the client in this repository, and Python with nothing but its standard library.

## How an app uses it

Three calls cover most of it:

| When | Call | What you get |
| --- | --- | --- |
| A customer signs up | `POST /v1/accounts` | An account on a plan. Safe to repeat. |
| Before work that costs credits | `POST /v1/accounts/{id}/authorize` | `allowed: true`, or a refusal with words fit to show. |
| After the work | `POST /v1/accounts/{id}/usage` | The work charged, once, however often you send it. |

And two for money coming in: `PUT /v1/accounts/{id}/plan` when someone buys or changes a plan, and
`POST /v1/accounts/{id}/grants` for a top-up, a promotion or a refund. Both take an idempotency key (use the payment's own
id), so a payment webhook that arrives twice does nothing the second time.

With the TypeScript client:

```ts
import { createBillingClient } from "@pub/client";

const billing = createBillingClient({ baseUrl: process.env.BILLING_URL!, apiKey: process.env.BILLING_API_KEY! });

await billing.ensureAccount({ account_id: user.id, plan: "free" });

const ok = await billing.authorize({ account_id: user.id, estimate_credits: 40 });
if (!ok.allowed) return showUpgradePrompt(ok.message);

const answer = await runTheModel();
await billing.recordMetered({ account_id: user.id, idempotency_key: run.id, model_id: "claude-sonnet-4-6", input_tokens: answer.input, output_tokens: answer.output });
```

## What is in the box

| | |
| --- | --- |
| [`packages/core`](packages/core) | `@pub/core`: the ledger on Postgres, the meter and price book, the plan catalog, the billing port every implementation keeps, and the conformance suite that defines what the port must do. A library: use it in your own process if you do not want a service. |
| [`packages/server`](packages/server) | `@pub/server`: the HTTP API around the ledger, with an API key for each of your products, the scheduled jobs, and the Dockerfile. |
| [`packages/client`](packages/client) | `@pub/client`: a client that implements the same port over HTTP, so code written against the port works against the service. It uses `fetch` and runs in a browser, a worker or a server. |
| [`examples`](examples) | Programs that use the service the way an app would, and example plan and price files. |
| [`docs`](docs) | [Concepts](docs/concepts.md), [integration](docs/integration.md), [API](docs/api.md), [configuration](docs/configuration.md), [the ledger](docs/ledger.md), [conformance](docs/conformance.md). |

## Make it yours

The service starts with a plan catalog and a price book so that it runs out of the box. Those are examples, not
recommendations. To use your own, point it at two JSON files:

```bash
BILLING_PLANS_FILE=/etc/billing/plans.json
BILLING_PRICES_FILE=/etc/billing/prices.json
BILLING_MARGIN_MULTIPLIER=1.3        # the vendor's price times this is what you charge. Default 1.15
BILLING_USD_PER_CREDIT=0.0001        # what a credit is worth. Default $0.0001, so $1 buys 10,000 credits
```

[examples/plans.json](examples/plans.json) and [examples/prices.json](examples/prices.json) show the format, and a bad file
is refused at start with every problem listed. A plan can set limits of any name, so you are not tied to the five that the
built-in catalog uses. See [docs/configuration.md](docs/configuration.md).

## What it does not do yet

Read this before depending on it.

- **No payments.** It is told about payments; it does not take them.
- **The server counts limits on calls in its own memory.** Several servers each count their own, so an account can get up
  to that many times its limit. One server, or a load balancer that sends an account to the same server, gives exact limits.
  The library can [share the counts through Redis](docs/integration.md#in-your-own-process); the server cannot yet. The
  ledger itself is shared and exact however many servers there are.
- **It cannot count your projects or seats.** You send it the count and it answers against the plan's `hard_caps`
  ([caps](docs/concepts.md#caps-on-what-an-account-has)). Stopping the creation is your app's part.
- **One price book and one margin for the whole deployment**, not one for each product.
- **Events** (a balance ran out, an account was overdrawn, a limit was hit) are written to the log as JSON lines. There are
  no outgoing webhooks yet.
- **Charges that arrive late, and starting an account over from a statement**, are in the library and not in the API.
- **No dashboard.** The usage report is an API call.

## Running it for real

[docs/configuration.md](docs/configuration.md) has every setting and a checklist. The short version: put TLS in front of it
(it speaks plain HTTP), give each product its own long key, give it a Postgres role of its own, and back the database up,
because the ledger is the only copy of what everyone has spent. Schema changes are applied at start, or with
`pnpm --filter @pub/server run migrate` if you would rather run them yourself (`BILLING_AUTO_MIGRATE=false`).

Without Docker:

```bash
corepack enable
pnpm install
pnpm build
BILLING_DATABASE_URL=postgres://user:password@localhost:5432/billing \
BILLING_API_KEYS=myapp=<a key of 16 or more characters> \
pnpm start
```

## Development

```bash
pnpm install
pnpm build          # the packages depend on each other's built output, so build before you test
pnpm test           # tests that need no database
```

The tests that need a database run when `TEST_DATABASE_URL` names a database whose name ends in `_test` (they refuse any
other, and each file builds a schema of its own and drops it):

```bash
docker run --rm -d --name ledger-test -p 55432:5432 -e POSTGRES_PASSWORD=pg -e POSTGRES_DB=ledger_test postgres:16-alpine
TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/ledger_test pnpm test
```

The most important test is the conformance suite ([docs/conformance.md](docs/conformance.md)): one list of everything a
billing implementation must do, run against an in-memory model, against the ledger in process, and against the whole path a
caller uses (client, HTTP, API, ledger). If the HTTP layer ever changed what billing does, it fails.

## Where it came from

The ledger, the meter and the conformance suite were extracted from the billing module of the PromptX platform, where the
ledger was run beside the old wallet and the two were compared. The built-in plan catalog is that product's. There is no
license file yet.
