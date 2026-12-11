# Integrating an app

This is the order of things in an app that bills with credits, and what to decide at each step. The code is TypeScript with
`@pub/client`; every call is a plain HTTP request ([API](api.md)), so any language does the same, and
[examples/integrate.py](../examples/integrate.py) is the walk-through in Python.

```ts
import { createBillingClient } from "@pub/client";

export const billing = createBillingClient({
  baseUrl: process.env.BILLING_URL!,
  apiKey: process.env.BILLING_API_KEY!,
  onUsageError: (error, usage) => logger.error({ error, usage }, "a charge could not be sent"),
});
await billing.syncPrices(); // at start, and now and then: prices locally as the service does
```

## 1. When a customer appears

```ts
await billing.ensureAccount({ account_id: workspace.id, plan: "free" });
```

Call it when the account is created, and again whenever you meet one you are not sure about: it changes nothing for an account
that exists. An account you never opened answers every other call with `404 account_not_found`.

## 2. Before work that costs credits

```ts
const estimate = billing.price({ account_id, model_id, input_tokens: promptTokens, output_tokens: expectedOutput }).cost_credits;
const answer = await billing.authorize({ account_id, estimate_credits: estimate });
if (!answer.allowed) return { error: answer.message }; // fit to show
```

`price` answers at once, with no request, from the price book it last read. The estimate does not have to be exact: it keeps
accounts that are already empty from starting work, and the charge afterwards keeps the books true when the estimate was wrong
(an account can go into debt by that much, and is then refused until it has credits again).

## 3. After the work

```ts
await billing.recordMetered({ account_id, idempotency_key: run.id, model_id, input_tokens, output_tokens, dimensions: { agent_id } });
```

Use the id of the thing that was done as the key: the run, the request, the job. Then it does not matter how often this is
sent. `dimensions` is what you want to group a report by (an agent, a workspace, a feature); it is kept with the charge.

Things that are not model calls (a search, an image, a minute of audio) are charged with `kind: "usage"`, a `meter_sku` naming
them, and the `credits` you decided on:

```ts
await billing.recordUsage({ kind: "usage", account_id, idempotency_key: search.id, credits: 4, meter_sku: "kb_search", cost_usd: 0.0004 });
```

**`recordUsage` never throws**, because the work has been done and must not fail on a bookkeeping error. It retries under the
same key, and then calls `onUsageError`. If a charge must survive your own process dying, write it to a table of yours first and
send from there: because of the key, sending it twice is harmless.

## 4. When money comes in

Do this from whatever receives your payment events. **Use the payment's own id as the key**, so an event delivered twice does
nothing the second time.

```ts
// A customer bought, or changed, a plan.
await billing.applyPlan({ account_id, plan: "pro", new_cycle: true, idempotency_key: checkoutSession.id });

// A customer bought a pack of credits, or you gave them some.
await billing.grant({ account_id, credits: 50_000, reason: "topup", idempotency_key: payment.id });

// Giving some back.
await billing.grant({ account_id, credits: -50_000, reason: "refund", idempotency_key: refund.id });
```

`grant` throws if it could not be recorded. Let that fail your webhook, so the sender tries again: a payment that is lost
because of a swallowed error is the one thing this service must not do.

The cycle renews by the clock, 30 days after the last. If your invoices and the cycle drift apart and you want credits to arrive
with each paid invoice, call `applyPlan` with `new_cycle: true` when it is paid (the invoice id as the key). That starts a cycle
at the moment of payment.

## 5. Showing it

```ts
const s = await billing.state({ account_id });
// s.available_credits left to spend; s.used_credits of s.effective_grant_credits, s.pct_used, and s.state: "ok" | "warn" | "blocked"
```

`available_credits` is the balance that `authorize` decides on, so a "credits left" line built from it agrees with what the
account is allowed to do. It includes credits carried in from earlier cycles, which neither the cycle's grant nor the credits
used show. It is never below 0, and it is `-1` on a plan with no credit limit.

`warn` begins at 80% used and `blocked` at 100%. `billing.periodStart` says when the cycle began, for a "resets on…" line. For
what a customer used, by model or agent or day, `billing.usageReport({ account, group_by: "dimension:agent_id" })`.

## 6. Limits on calls

```ts
const slot = await billing.acquireRate({ account_id, dimension: "concurrent_runs" });
if (!slot.allowed) return { error: slot.message };
try {
  await doTheWork();
} finally {
  slot.release(); // does nothing for a dimension counted over a minute
}
```

Dimensions are the names in the account's plan. `weight` makes one limit count tokens, or dollars, instead of calls:
`{ dimension: "tokens_per_minute", weight: promptTokens }`. Before you apply a new limit, ask with `report_only: true` and log
the refusals instead of acting on them.

A cap on what an account has is yours to count and billing's to judge:

```ts
const cap = await billing.quota({ account_id, name: "max_agents", used: await countAgents(account_id) });
if (!cap.allowed) return { error: cap.message }; // names the plan, the number and the plan that allows more
```

## When billing is down

You choose, call by call, and the client's defaults are the strict ones.

| Call | If it cannot be reached |
| --- | --- |
| `recordUsage` | Retries under the same key, then `onUsageError`. Never throws. Keep your own copy if you cannot afford to lose one |
| `grant`, `applyPlan` | Throws. Let it fail and be retried |
| `authorize`, `acquireRate`, `quota` | Throws. With `failOpen: true` it lets the call through instead |

`failOpen` is right for work that is cheap or whose loss is cheap to absorb, because every charge is still recorded when billing
is back and an overdrawn account is simply refused from then on. It is wrong where the cost of unpaid work is large: leave it
off there, and your product is as available as billing is.

## In your own process

If you are in TypeScript and do not want a network hop or another service, the same ledger is a library. Everything above is the
same, because the client and the library both implement `BillingPort`:

```ts
import postgres from "postgres";
import { createLedgerBilling, migrate } from "@pub/core/ledger";

const db = postgres(process.env.DATABASE_URL!);
await migrate(db); // creates or updates the ledger's tables
const { port, jobs } = createLedgerBilling({ db, product: "myapp" }); // plans: your own catalog, if you have one

setInterval(() => void jobs.renewGrants(), 15 * 60_000); // accounts nobody touches
```

The library calls `billing.price` the same way, and raises [events](concepts.md#events) to whoever subscribed with
`onBillingEvent`. Write your code against `BillingPort` and you can swap one for the other.

Each process counts the [limits on calls](concepts.md#limits-on-calls) in its own memory. Give them a Redis and they share one
count:

```ts
import { Redis } from "ioredis"; // or anything with the same `eval` and `zrem`
import { createLedgerBilling, memoryRateStore, redisRateStore, withFallback } from "@pub/core/ledger";

const redis = new Redis(process.env.REDIS_URL!);
redis.on("error", (e) => console.warn("redis:", e.message));
const rates = withFallback(redisRateStore(redis), memoryRateStore());
const { port } = createLedgerBilling({ db, product: "myapp", rates });
```

`withFallback` keeps a Redis that is away from refusing anyone: each process counts alone until it answers again. A slot held
by a process that dies is freed within a minute.

## Moving from a balance you already keep

If your app has a number of credits per customer today, `POST /v1/admin/import` brings each one over with its balance
([the call](api.md#bring-over-an-account-that-already-has-a-balance-admin-key)). Give it the plan, the credits the plan grants,
when the current cycle began, the balance, this cycle's top-ups and what this cycle has used, and it lays the balance out as what
is left of the plan's credits, what was bought and any debt, so that carry-over and renewal work on it from then on as on any
other account. Asking twice changes nothing. Run it, then compare your old numbers with `GET /v1/accounts/{id}/state` before you
switch your app over.

## A checklist

- [ ] Every charge and every payment carries the id of the thing that happened as its key.
- [ ] You decided what happens to `authorize` when billing is down.
- [ ] A payment event that cannot be recorded fails, and is sent again.
- [ ] You open an account before you charge it.
- [ ] You look at `price_source: "fallback"` in the usage report now and then: it is a model missing from the price book.
