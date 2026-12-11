# API

[openapi.yaml](../openapi.yaml) is the complete description, for generating a client in any language. This page is the tour:
what the conventions are, what each call is for, and what an answer looks like. Every example is a real answer from the
running service.

## Conventions

- **JSON in, JSON out.** Send `content-type: application/json`.
- **Authentication.** `Authorization: Bearer <key>` on everything but the health checks. A product key opens that product's
  accounts. The admin key opens `/v1/admin/*` and nothing else.
- **Account ids** go in the path. Percent-encode them (`org/42` is `org%2F42`). Up to 200 characters.
- **Idempotency keys** go in the body of every call that changes anything. See [concepts](concepts.md#idempotency).
- **A refusal is an answer, not an error.** `authorize`, `rate` and `quota` answer 200 with `allowed: false`.
- **Dates** are ISO 8601. **Money** in reports is whole micro-dollars. **Credits** are whole numbers.

### Errors

Always `{ "error": { "code", "message", "details" } }`. The `code` is for your program and the `message` is for a person.

| Status | `code` | Meaning |
| --- | --- | --- |
| 400 | `invalid_json` | The body is not JSON |
| 400 | `invalid_request` | A field is missing or the wrong type. `details` lists each, with its `path` |
| 401 | `unauthorized` | No key, or a key that does not open this route |
| 404 | `account_not_found` | The product has no such account. Open it with `POST /v1/accounts` |
| 404 | `unknown_plan` | The plan is not in the catalog. The message lists the ones that are |
| 404 | `not_found` | No such route |
| 409 | `idempotency_conflict` | The key was already used for a different request |
| 413 | `payload_too_large` | The body is over `BILLING_MAX_BODY_BYTES` (1 MiB by default) |
| 422 | `invalid_input` | Well formed, but the ledger cannot take it: credits that are not whole, a report grouped by something it cannot group by |
| 503 | `unavailable` | The database cannot be reached. Send it again |
| 500 | `internal` | Something went wrong in the server, and the log says what. The answer never does |

After a 503 or a timeout, send again: every read, `authorize`, `quota`, `price`, and every call that carries an idempotency key is safe to
repeat. Two are not: `rate` takes a slot each time it answers `allowed`, and a `plan` change sent without a key is applied each time.

## The calls

| | |
| --- | --- |
| `POST /v1/accounts` | Open an account on a plan, if there is none. An account that exists is left as it is |
| `GET /v1/accounts/{id}/state` | What the account has and has used |
| `GET /v1/accounts/{id}/period` | When its cycle began |
| `GET /v1/accounts/{id}/parity` | Check its books against themselves |
| `PUT /v1/accounts/{id}/plan` | Change its plan, optionally starting a cycle now |
| `POST /v1/accounts/{id}/authorize` | May it spend about this much? |
| `POST /v1/accounts/{id}/usage` | Charge it for work that was done |
| `GET /v1/accounts/{id}/usage` | Its usage events, newest first |
| `POST /v1/accounts/{id}/grants` | Add credits (top-up, promotion) or take some back (refund) |
| `POST /v1/accounts/{id}/rate` | May it make another call now? |
| `DELETE /v1/leases/{lease_id}` | Give back the slot of a call that ended |
| `POST /v1/accounts/{id}/quota` | Is what it has within its plan's numbers? |
| `POST /v1/price` | What a call costs, without charging it |
| `GET /v1/plans`, `GET /v1/prices` | The catalog, and the price book with the margin |
| `GET /v1/usage/report` | Usage added up over a window |
| `GET /v1/whoami` | The product the key opens |
| `POST /v1/admin/import` | Bring over an account that has a balance already |
| `POST /v1/admin/jobs/renew`, `…/reconcile` | Run the scheduled work now |
| `GET /healthz`, `GET /readyz` | Up; up with its database |

## Examples

### Open an account, and read it

```
POST /v1/accounts
{"account_id":"user-1","plan":"personal"}
→ 200 {"account_id":"user-1"}

GET /v1/accounts/user-1/state
→ 200 {"tier_slug":"personal","monthly_grant_credits":100,"adjustments_credits":0,"effective_grant_credits":100,
       "used_credits":0,"pct_used":0,"state":"ok","source":"column","available_credits":100}
```

### Ask before work

```
POST /v1/accounts/user-1/authorize
{"estimate_credits":50}
→ 200 {"allowed":true}

POST /v1/accounts/user-1/authorize
{"estimate_credits":500}
→ 200 {"allowed":false,"reason":"insufficient_credits",
       "message":"Your Free trial wallet is exhausted. Used 0 of 100 effective credits this period; this run would add ~500 more. Upgrade to Studio for 1,000 credits/month."}
```

The estimate can be a fraction, and is rounded up. `null` is read as "not a number" and asks for nothing.

### Charge work that was done

Send the tokens and let the service price it:

```
POST /v1/accounts/user-1/usage
{"kind":"run","idempotency_key":"run-1",
 "metered":{"model_id":"claude-sonnet-4-6","input_tokens":2000,"output_tokens":800,"dimensions":{"agent_id":"a-7"}}}
→ 200 {"ok":true,"credits":207,
       "priced":{"cost_usd":0.0207,"cost_credits":207,"vendor_usd":0.018,"margin_usd":0.0027,"margin_pct":15,
                 "price_source":"canonical","matched_model":"claude-sonnet-4-6","rate_card":"claude-sonnet-4-6@2026-04-01",...}}
```

Or price it yourself and send `credits` (a run is rounded up, a usage charge is rounded and never below 1). `kind` is `run` for a
call of your product's main kind, and `usage` for anything else, which also needs a `meter_sku` naming what was metered
(`"kb_search"`, `"image"`):

```
POST /v1/accounts/user-1/usage
{"kind":"usage","idempotency_key":"search-991","credits":4,"meter_sku":"kb_search","cost_usd":0.0004}
→ 200 {"ok":true}
```

Send the same key again and you get the same answer and no second charge.

With `credits` you may also send `detail`, what you worked out (`model`, `quantities`, `meter`, `dimensions`), and the charge
leaves a usage event. A `detail` that does not hold up is left out, and the charge is made without it.

### Read what was charged

```
GET /v1/accounts/user-1/usage?limit=5
→ 200 {"events":[{"id":"…","account_id":"user-1","occurred_at":"2026-12-05T09:37:11.151Z","meter":"run",
        "model":"claude-sonnet-4-6","rate_card":"claude-sonnet-4-6@2026-04-01","price_source":"canonical","credits":207,
        "vendor_usd_micros":18000,"price_usd_micros":20700,"margin_usd_micros":2700,
        "quantities":{"input_tokens":2000,"output_tokens":800},"dimensions":{"agent_id":"a-7"},"ref":null}]}

GET /v1/usage/report?group_by=model
→ 200 {"total":{"events":1,"credits":207,"vendor_usd_micros":18000,"price_usd_micros":20700,"margin_usd_micros":2700,"quantities":{…}},
       "rows":[{"key":"claude-sonnet-4-6","events":1,"credits":207,…}],"truncated":false,
       "coverage":{"charges":1,"charged_credits":207,"described":1,"described_credits":207}}
```

The report takes `since`, `until`, `account`, `meter`, `model`, `price_source`, `rate_card`, `group_by` (`meter`, `model`,
`price_source`, `rate_card`, `account`, `day`, or `dimension:<name>`), `quantities` and `limit`. Read `coverage` before you
trust a total: it says how much of what was charged has an event behind it.

### Take money in

```
PUT /v1/accounts/user-1/plan
{"plan":"studio","new_cycle":true,"idempotency_key":"order-77"}
→ 200 {"applied":true}

POST /v1/accounts/user-1/grants
{"credits":5000,"reason":"topup","idempotency_key":"pay-1001"}
→ 200 {"ok":true}

POST /v1/accounts/user-1/grants
{"credits":-5000,"reason":"refund","idempotency_key":"refund-1001"}
→ 200 {"ok":true}
```

### Limit calls

```
POST /v1/accounts/user-1/rate
{"dimension":"concurrent_runs"}
→ 200 {"allowed":true,"lease_id":"2658…","expires_at":"2026-12-05T10:07:11.955Z"}

DELETE /v1/leases/2658…
→ 204

POST /v1/accounts/user-1/rate
{"dimension":"runs_per_minute","weight":1}
→ 200 {"allowed":true}            (a window of calls needs nothing given back)
→ 200 {"allowed":false,"reason":"rate_limited","message":"Rate limit hit on runs_per_minute (Free trial plan: 10/min). Wait a moment or upgrade your plan."}

POST /v1/accounts/user-1/rate
{"dimension":"runs_per_minute","report_only":true}   (counted apart, to see what a limit would do)
→ 200 {"allowed":true}
```

### Ask about a cap

```
POST /v1/accounts/user-1/quota
{"name":"max_agents","used":5}
→ 200 {"allowed":false,"reason":"quota_reached","limit":5,"message":"Your Free trial plan allows 5 agents. You're at 5. Upgrade to Studio for 25."}
```

### Price a call without charging it

```
POST /v1/price
{"model_id":"claude-sonnet-4-6","input_tokens":2000,"output_tokens":800}
→ 200 {"cost_usd":0.0207,"cost_credits":207,"vendor_usd":0.018,"margin_usd":0.0027,"margin_pct":15,"price_source":"canonical",…}
```

`GET /v1/prices` returns the price book and the margin the service prices with, so a client can price locally and agree.

### Bring over an account that already has a balance (admin key)

```
POST /v1/admin/import
{"product":"myapp","external_id":"user-9","plan":"studio","plan_grant":1000,
 "cycle_start":"2026-11-20T00:00:00Z","balance":700,"adjustments":0,"used":300}
→ 200 {"imported":true,"account_id":"…","books":{…}}
```

The account is opened on its plan in the cycle it is in, and the balance is laid out as what is left of the plan's credits, what
was bought, and any debt. Asking again changes nothing (`imported: false`, `reason: "already_imported"`). `product` is the
product the account belongs to, by the name in `BILLING_API_KEYS`.
