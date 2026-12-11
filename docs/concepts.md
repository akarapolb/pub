# Concepts

## Products and accounts

A **product** is one of your apps that calls this service. It has an API key (`BILLING_API_KEYS=myapp=<key>`), and the key is
what names it: there is no product name in a request. A product sees its own accounts and no others. Two products can use
the same account id and they are two accounts.

An **account** is whatever you bill: a user, a workspace, an organisation. You choose its id (up to 200 characters) and use it
in every call. The service never invents an id of its own for you to keep.

## Credits

Credits are whole numbers, and one credit is worth $0.0001 by default (`BILLING_USD_PER_CREDIT`), so $1 is 10,000 credits.
Everything the service moves is credits. Dollars appear only in the price book, the usage events and the reports.

## Plans and cycles

A **plan** grants a number of credits each **cycle**, which is 30 days. The plan also sets limits on how fast the account may
call. The plans come from a catalog you supply ([configuration](configuration.md)).

- An account's first cycle starts when the account is opened.
- The next cycle starts a whole number of cycles after the last one, not when something noticed. A job that is a week late
  does not move the boundary.
- **What the plan granted and was not used ends at the boundary.** What was bought (a top-up) carries over. That is built into how
  the credits are kept, not worked out afterwards: the plan's grant is a lot of credits that expires, and a top-up is a lot that
  does not.
- **Debt is forgiven** when a new cycle begins. Debt incurred after that stays.
- Who starts the next cycle: whichever comes first, any call about the account or the renewal job. They do the same thing under
  the same lock, so it happens once. A late job cannot give anyone free usage or take credits away.
- **Buying a plan** (`PUT /v1/accounts/{id}/plan` with `new_cycle`) starts a cycle now: the unused credits of the old plan end,
  debt is forgiven, what was bought carries over, and the new plan's credits are granted. Without `new_cycle` only the plan
  changes, and the next cycle grants the new plan's credits.
- A plan with `monthly_grant_credits: -1` has no credit limit. An account on it is never refused and its `state` always reads
  `ok`. Its usage is still recorded and reported.

## Spending

Credits are spent from the lot that **expires soonest**, so the plan's credits go before a top-up. Credits taken back (a
refund, a clawback) come off what was bought first and the plan's credits last, because the plan's credits end at the boundary
anyway and a refunded pack must not carry.

### Asking before, charging after

`authorize` asks whether the account can cover an estimate. A refusal is an ordinary answer (status 200, `allowed: false`),
with a `message` written to be shown to a person.

`usage` charges work that **has already happened**, so it is never refused. If the account cannot cover it, the shortfall
becomes **debt**, and the account is refused by `authorize` until credits arrive or a new cycle begins. Credits that arrive
while an account is in debt clear the debt first.

That is the reason for asking first: the check keeps accounts out of debt, and the charge keeps the books true when it was
wrong.

### What `state` says

| Field | Meaning |
| --- | --- |
| `monthly_grant_credits` | What the plan grants each cycle |
| `adjustments_credits` | This cycle's top-ups, promotions and refunds, less credits taken back |
| `effective_grant_credits` | The two added: what the account had to spend this cycle |
| `used_credits` | The effective grant less what is left, never below zero |
| `pct_used` | `used / effective`, 0 to 100 |
| `state` | `ok`, `warn` from 80% used, `blocked` at 100% |
| `available_credits` | What the account can still spend: the balance `authorize` decides on. Never below zero; `-1` on a plan with no credit limit |

Read `available_credits` for "credits left". It counts what was carried in from earlier cycles, which the cycle's grant does
not, so `effective_grant_credits` less `used_credits` is not what can be spent once credits are carried in: an account that
carried 500 into a plan of 100 reads `effective_grant_credits: 100`, `used_credits: 0` and `available_credits: 600`.

The balance itself is never stored as a number. It is worked out from the credits in effect and not expired, less any debt, so
there is no balance column that can disagree with the entries.

## Idempotency

Every request that changes anything carries an `idempotency_key`: a charge, a top-up, a plan change. Use the id of the thing
that happened: the run id, the payment id, the order id.

- The same key with the same request returns the first result and changes nothing. That is what makes it safe to send again
  after a timeout, a crash or a retry.
- The same key with a **different** request (a different amount) is refused with `409 idempotency_conflict`. It almost always
  means two different things are sharing an id.
- Keys are per account, and a `run` charge and a `usage` charge with the same key are different charges.

## The meter and the price book

The **price book** lists what each model costs the vendor, in USD per million input, output, cache-read and cache-write
tokens, with the day the price took effect and, when it has ended, the day it was superseded. The **meter** turns tokens into
credits:

```
vendor cost  = input/1M × input price + output/1M × output price + cache read + cache write
price        = vendor cost × margin multiplier        (1.15 by default)
credits      = max(1, round up(price / $ per credit))
```

- It rounds **up**, and never below 1, so fractions that add up across millions of calls are never lost and nothing is free by
  accident.
- A call is priced at the row that was **in force on the day of the call** (`at`), so a charge recorded late costs what it
  would have then, and a price change never rewrites history.
- A model that is not in the book is priced at a fallback rate (a mid-range one, so it overestimates for cheap models) and
  `price_source` says `fallback`. Look for those in the report and add the model.
- `rate_card` names the row that priced a call (`claude-sonnet-4-6@2026-04-01`), so which version of the rates was charged is
  never in doubt.

You can price in two ways. **Send the tokens** (`metered`) and the service prices and charges in one call. Or **price it
yourself** and send `credits`, optionally with the `detail` the meter worked out, which is how an in-process caller does it.

## Usage events and reports

A charge that comes with a description of what it was leaves a **usage event**: the meter (`run`, or the `meter_sku` you
named), the model, the rate card, the quantities (tokens), who and what it was for (`dimensions`, such as the agent id), what
it cost the vendor, what it was priced at, and the margin. Money is kept in whole **micro-dollars** (millionths of a dollar),
so sums are exact.

The event is written in the same transaction as the charge, so a charge and its event stand or fall together. A description
that does not hold up (not a number, too long) is left out and **the charge is still made**: billing never loses a charge
because of what came with it.

`GET /v1/usage/report` adds events up over a window, grouped by meter, model, rate card, price source, account, day or any
dimension. Its `coverage` says how much of what was charged has an event, so you know how far to trust a total.

## Limits on calls

A plan sets limits by name (`rate_limits`). A limit is checked with `POST /v1/accounts/{id}/rate` before a call.

- A name starting `concurrent_` counts **calls in flight**. An allowed call returns a `lease_id`, which you give back with
  `DELETE /v1/leases/{lease_id}` when the call ends. A lease you never give back is freed on its own after 30 minutes
  (`BILLING_LEASE_TTL_SECONDS`, or `ttl_seconds` on the request), so a caller that crashed does not hold a slot for ever.
- Any other name counts **calls in a rolling minute**, weighted: `weight` says how much of the limit a call uses, so one
  limit can count calls, or tokens, or dollars.
- A name the plan does not mention is not limited. `-1` means no limit.
- `report_only: true` counts apart from the calls that are limited and raises no event, to see who a limit would refuse before
  you apply it.
- The server keeps the counts in its own memory (see [what it does not do yet](../README.md#what-it-does-not-do-yet)). The
  library, in your own process, can [share them through Redis](integration.md#in-your-own-process).

## Caps on what an account has

A plan's `hard_caps` are about things only your app can count: projects, seats, agents. Ask `POST /v1/accounts/{id}/quota`
before you create one, saying how many there are.

- It is refused when `used + adding` is more than the plan's number (`adding` is 1 unless you say), so an account at its cap
  cannot add one more. The answer has `reason: "quota_reached"`, the number, and a message naming the next plan that allows more.
- `adding: 0` asks only whether the account is already over, as it can be after moving to a smaller plan.
- It also judges one of the `rate_limits` against what you measured yourself, such as the tokens of the last minute
  (`reason: "rate_limited"`).
- A name the plan does not list, or lists as `-1`, is not limited.
- Nothing is counted or held, so two things checked at the same moment can both pass. If a cap must be exact, check and create
  under one lock.

## Events

The service reports what happened to accounts, as JSON lines in its log (and to listeners, when the library is used in your
own process):

| Event | When |
| --- | --- |
| `balance.exhausted` | `authorize` refused a request because the balance was short |
| `balance.overdrawn` | A charge took an account into debt |
| `balance.drifted` | The reconcile job found books that disagree. This should never happen |
| `rate.limited` | A call was refused by a plan's limit |
| `quota.reached` | A plan's cap refused one more |

## Soft limits

`BILLING_SOFT_LIMITS=1` makes `authorize` let a request through that it would have refused, and log a warning instead. It is for
trying a new plan catalog on live traffic without refusing anyone.
