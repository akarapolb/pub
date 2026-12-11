# Configuration

Everything is an environment variable. The server reads them once, at start, and refuses to start if any is wrong, listing
every problem in one message (a key is never printed).

## Settings

| Variable | Default | |
| --- | --- | --- |
| `BILLING_DATABASE_URL` | required | The ledger's Postgres, as `postgres://user:password@host:5432/database` |
| `BILLING_API_KEYS` | required | `product=key` pairs separated by commas. A product can have several keys, which is how a key is rotated |
| `BILLING_ADMIN_KEY` | none | Opens the `/v1/admin` routes. Without it they are shut |
| `BILLING_ALLOW_INSECURE_KEYS` | `false` | Allows keys shorter than 16 characters or starting `change-me`. For development only |
| `BILLING_HOST` | `0.0.0.0` | |
| `BILLING_PORT` | `8080` | |
| `BILLING_DB_POOL_MAX` | `10` | Connections to the database |
| `BILLING_AUTO_MIGRATE` | `true` | Bring the ledger's schema up to date at start. With `false`, run `pnpm --filter @pub/server run migrate` yourself |
| `BILLING_PLANS_FILE` | built in | A JSON file of plans (below) |
| `BILLING_FALLBACK_PLAN` | the first plan that costs nothing | The plan an account on an unknown plan is treated as. Needs `BILLING_PLANS_FILE` |
| `BILLING_PRICES_FILE` | built in | A JSON file of model prices (below) |
| `BILLING_USD_PER_CREDIT` | `0.0001` | What a credit is worth |
| `BILLING_MARGIN_MULTIPLIER` | `1.15` | The vendor's price times this is the price. `1.0` bills at cost |
| `BILLING_SOFT_LIMITS` | off | `1` lets through a request `authorize` would refuse, and logs a warning |
| `BILLING_LEASE_TTL_SECONDS` | `1800` | How long a slot for a call in flight is held before it is given back on its own |
| `BILLING_RENEW_INTERVAL_SECONDS` | `900` | How often to start the next cycle of accounts nobody touches. `0` turns it off |
| `BILLING_RECONCILE_INTERVAL_SECONDS` | `86400` | How often to check every account's books. `0` turns it off |
| `BILLING_MAX_BODY_BYTES` | `1048576` | Largest request body |

`BILLING_USD_PER_CREDIT` and `BILLING_MARGIN_MULTIPLIER` are numbers above zero, and are read when the process starts. A client
that prices locally takes the server's two numbers from `GET /v1/prices` (`syncPrices()` in the TypeScript client), so the two
agree.

Docker Compose also reads `BILLING_HOST_PORT` (default `8080`) for the port it publishes.

### Keys

A key is at least 16 characters. Make one with `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`.
Keys are kept as their SHA-256 in memory, are compared that way, and never reach the log. To rotate a product's key, list both
(`myapp=old,myapp=new`), move your app to the new one, then remove the old.

## Plans

A plan catalog is a JSON array, **cheapest first**: the order is how a refusal names the plan to upgrade to (the one after
the account's own, when it grants more credits).

```json
[
  {
    "slug": "free",
    "label": "Free",
    "monthly_price_usd": 0,
    "monthly_grant_credits": 1000,
    "self_serve": true,
    "hard_caps": { "max_projects": 3, "max_seats": 1 },
    "rate_limits": { "requests_per_minute": 30, "concurrent_requests": 2 }
  }
]
```

| Field | |
| --- | --- |
| `slug` | Required. Lowercase letters, digits, `_` and `-`, up to 64 characters. Accounts are on a plan by its slug |
| `label` | Required. What a refusal calls the plan: "Your Free wallet is exhausted" |
| `monthly_grant_credits` | Required. A whole number, or `-1` for no credit limit |
| `monthly_price_usd` | For display. `-1` means contact sales. Default 0 |
| `self_serve` | Whether it can be taken without talking to anyone. Default true |
| `rate_limits` | Name to limit, for [`/rate`](concepts.md#limits-on-calls). A name starting `concurrent_` counts calls in flight; others count a rolling minute. `-1` is no limit. A name not listed is not limited |
| `hard_caps` | Name to the most of a resource the plan allows. Your app counts and asks [`/quota`](concepts.md#caps-on-what-an-account-has), or reads the numbers from `GET /v1/plans`; the service does not count your resources |
| `tagline`, `features` | Display copy, passed through |

A file with mistakes is refused at start, with each one named: `BILLING_PLANS_FILE (plans.json): plans[1].slug: …`. See
[examples/plans.json](../examples/plans.json).

The catalog that is built in is the one the code was extracted with (`personal`, `studio`, `standard`, `growth`, `advance`,
`team`, `business`, `enterprise`; see [packages/core/src/plans.ts](../packages/core/src/plans.ts)). It is what the tests are
written for. Use your own.

An account is on a plan **by slug**, and the catalog is read when the server starts, so changing a plan's credits changes what
the next cycle grants, not what the current one already did. An account on a slug that is no longer in the catalog is treated
as being on the fallback plan.

## Prices

A price book is a JSON array. Only four fields are required.

```json
[
  {
    "model_id": "acme-large",
    "vendor": "acme",
    "input_cost_per_m_usd": 3,
    "output_cost_per_m_usd": 15,
    "cache_read_cost_per_m_usd": 0.3,
    "cache_write_cost_per_m_usd": 3.75,
    "effective_at": "2026-01-01"
  }
]
```

`input_cost_per_m_usd` and `output_cost_per_m_usd` are what **the vendor charges you** for a million tokens; the margin is
added on top. `cache_*` default to 0, and `vendor`, `family` and `label` to something sensible. To change a price, add a row
with the new `effective_at` and give the old one a `superseded_at`: a charge is priced at the row in force on the day of the call, so
history stays what it was. [examples/prices.json](../examples/prices.json) does that.

A file **replaces** the built-in book. It does not add to it. Calls to a model that is in neither get the fallback price and
say so (`price_source: "fallback"`).

The built-in book holds the vendors' published prices as of its last sync (the date is in
[packages/core/src/prices.ts](../packages/core/src/prices.ts)). Prices move; check them before you bill from it.

## Running it for real

- **TLS.** The server speaks plain HTTP. Put it behind something that terminates TLS, and do not publish its port to the internet
  without that. It is meant to be called by your servers, not by browsers (it sends no CORS headers).
- **Keys.** One per product, long, in your secret store. The admin key is separate, and only needed to import balances or run
  the jobs by hand.
- **The database.** Postgres (the tests run on 16), with a role of its own that can create tables (it makes the schema at start; or set
  `BILLING_AUTO_MIGRATE=false` and run the migration with a different role). **Back it up.** The ledger is the only copy of
  what every account has been granted and has spent, and its tables are append-only.
- **Servers.** You can run several. The ledger is shared and exact, renewal is safe to run from all of them, and reconcile only
  reads. The one thing each keeps for itself is the count behind [limits on calls](concepts.md#limits-on-calls).
- **Monitoring.** `GET /readyz` is 200 only when the database answers. Logs are one JSON object per line; `level: "error"` is a
  request that failed inside the server, and `msg: "billing event"` lines are the [events](concepts.md#events).
- **Upgrades.** The schema is versioned (`ledger_schema_version`). A new version is applied once, in one transaction, under a
  lock, so servers starting together agree on who does it.
- **Shutdown.** On SIGTERM the server stops taking requests, finishes the ones in flight and closes the database.
