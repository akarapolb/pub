# The ledger

The half of the service that keeps the books: `@pub/core/ledger`, in [packages/core/src/ledger](../packages/core/src/ledger). It
takes its database as an argument and knows nothing of plans, prices, wording or HTTP; [`ledger-adapter.ts`](../packages/core/src/ledger-adapter.ts)
puts it behind the billing port and adds those. The tables are plain SQL ([`schema.ts`](../packages/core/src/ledger/schema.ts)),
applied by `migrate`.

## Model

| Table | What it holds |
| --- | --- |
| `ledger_accounts` | One per product and external id. If it is on a plan: the plan, the credits it grants each cycle, and when the latest cycle began |
| `ledger_operations` | One per request, unique on account and key. Stores a hash of the request, its result, and the credits its entries must add up to (`net`) |
| `ledger_grants` | Credits, with `remaining`, `priority`, `effective_at`, `expires_at`, and `period_start` for a plan's cycle. One extra `overdraft` row per account holds the debt, the only row allowed below zero |
| `ledger_entries` | Append-only. Every change to a grant's remaining credits is one row, with `at`, the time it took effect |
| `ledger_usage` | Append-only. One per metered charge that came with a description: what was metered, the model, the vendor's cost, the price, the margin, the rate card, what was counted and for whom. One per operation, written in its transaction |
| `ledger_schema_version` | The versions of the schema that have been applied |

## Rules, and what holds each one

| Rule | Held by |
| --- | --- |
| A grant's `remaining` is the sum of its entries | One transaction per request; `reconcile` checks it; entries cannot be updated or deleted (a trigger) |
| A request's entries add up to what it recorded | `net` on the operation, checked by `reconcile` |
| `remaining` stays between zero and `amount`, except on the debt row | CHECK constraints |
| A request carries a key; a repeat returns the first result; the same key for a different request is refused | A unique (account, key) and a hash of the request |
| Writers of one account take turns | Every write locks the account row first |
| One plan grant per account and cycle | A partial unique index (a cancelled grant does not count) |
| The balance is never stored: credits in effect and not expired, less the debt | Derived on read, so no column can drift |
| An event names the credits its charge took, and describes one charge of its own account | One event per operation (unique); `reconcile` (`usage_event_mismatch`); append-only (a trigger) |
| A charge and its event stand or fall together | `draw` writes both in one transaction; an event that cannot be kept is refused before anything is written |
| A charge made late is made faithfully or not at all | `lateDraw` decides under the account's lock, before it writes: it refuses a charge older than the account, from a cycle the account has left, or when a grant in effect then has expired since |

## Operations

Library functions; the column on the right says whether the HTTP API exposes them.

| Function | What it does | API |
| --- | --- | --- |
| `openAccount` | Opens an account, and starts it on a plan if one is given and it has none yet. Asking again changes nothing | `POST /v1/accounts` |
| `grant` | Adds credits. Credits that arrive while the account is in debt clear the debt first | `POST …/grants` |
| `draw` | Takes credits off the grants in spending order: lower `priority` first, then the soonest expiry, then the oldest grant, so a plan's grant goes before a top-up. Credits taken back (`kind: "adjustment"`) come off what was bought first and the plan's grant last. It never refuses: what no grant covers goes on the debt, and `shortfall` says how much. A usage charge can carry an event | `POST …/usage`, and a negative grant |
| `authorize`, `balanceOf` | Read. A grant counts once it is in effect and until it expires, even if nothing has written the expiry down yet | `POST …/authorize` |
| `setPlan` | Changes the plan. With `new_cycle` it starts a cycle now, as a purchase does; without, only what the next cycle grants changes | `PUT …/plan` |
| `renew` | Begins the next cycle of every account that has reached one, for one product or all. An account whose renewal fails is reported and the job goes on with the rest | the job, and `POST /v1/admin/jobs/renew` |
| `walletView`, `periodStart` | What a customer sees: the plan and its grant, when the cycle began, the cycle's top-ups and refunds, what is used and what is left | `GET …/state`, `…/period` |
| `expireDue` | Writes off the credits left on expired grants, once each, from any number of workers | library |
| `reconcile`, `parity` | Check an account's books: entries against grants, entries against their accounts, operations against what they recorded. An empty list means they agree. `parity` adds the figures a report of drift needs | `GET …/parity`, the job |
| `findAccount`, `getAccount`, `listAccounts` | Look accounts up by your id, by ledger id, and one page at a time for jobs that visit them all | library |
| `usageReport`, `listUsage` | Read the events: added up over a window, or one account's, newest first | `GET /v1/usage/report`, `GET …/usage` |
| `importAccount` | Brings over an account that already has a balance from a system that keeps one number | `POST /v1/admin/import` |
| `lateDraw`, `lateStatus` | Make a charge the ledger never got, found by setting it against your own records. The same operation as the live charge (same key, same request), dated when it happened. It writes nothing, and says why, when it cannot be made faithfully | library |
| `rebaselineAccount` | Starts an account over from a statement (below) | library |
| `migrate` | Brings the schema to the current version | at start, or `pnpm --filter @pub/server run migrate` |

## Cycles

A plan's grant for a cycle is a lot of its own: in effect from the cycle's start, gone 30 days later. So the unspent part of it
ends at the boundary, what was bought carries without anyone working out which part of a number it was, and the plan's grant
goes first because it expires first.

- **Who begins the next cycle.** Whichever comes first after the boundary: any read or write on the account, or `renew` for
  accounts nobody touches. All three do the same thing under the account's lock, so it happens once. It is not left to a daily
  job, so a late job cannot give anyone free usage or take credits away.
- **Boundaries stay where they were.** The next cycle starts a whole number of cycles after the last, not when something
  noticed. A job more than a cycle late starts only the latest.
- **Debt is forgiven** when a cycle begins, whether by the clock or by a purchase. Debt incurred after it stays.
- **A purchase** starts a cycle now: the grant held ends then (it is cancelled if it had not begun yet), debt is forgiven,
  bought credits carry, and the plan and its credits change.
- **A plan change without a new cycle** changes the plan and what the next cycle grants, and nothing else.
- **Usage dated before a boundary but arriving after it** draws from what is left of that cycle's grant, until `expireDue`
  writes it off.

## Starting an account over

`rebaselineAccount(db, statement, { expect_id })` is for an account that has fallen out of step with the books it was moved
from. Nothing is deleted or rewritten. In one transaction the account is **retired**: its product becomes `<product>#retired`
and its external id gets the time and its own id as a suffix (so the pair stays unique however often it is done), its plan, plan
grant and cycle start are cleared (so no renewal job ever touches it), and a note operation records where it went and what it
was. Its grants, entries and operations are exactly as they were, and `reconcile` still passes on it. Then the statement is
imported as a new account under your own id.

- Nothing finds the old account by your id, by its ledger id or by a job. Its history is there to read, and its sums are never
  counted with the new account's.
- `expect_id` is the account the caller looked at. If it has been replaced since, nothing is done and the answer is `already`:
  eight callers at once replace it once.
- A statement the ledger cannot hold is refused before anything is touched.

## Tests

Every file builds a schema of its own in the database named by `TEST_DATABASE_URL` (which must end in `_test`) and drops it
afterwards. `usage-event.test.ts` (what an event may be) and `import.test.ts` (how a balance is split, over 60,000 random
statements) need no database.
