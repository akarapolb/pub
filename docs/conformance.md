# Conformance

One suite, written against the billing port (`BillingPort` and `BillingJobs`) alone, that every implementation has to pass. It
states the contract, not whatever one implementation happens to do. It is `@pub/core/conformance`, and it needs `vitest`.

It runs against three things in this repository:

| Run | What it is |
| --- | --- |
| [`conformance/model.test.ts`](../packages/core/src/conformance/model.test.ts) | An in-memory reference worked out from the contract, not from the ledger's code. It runs anywhere, with no database, and is the evidence that the suite asks for a contract and not for the ledger's habits |
| [`conformance/ledger.db.test.ts`](../packages/core/src/conformance/ledger.db.test.ts) | The ledger behind the port, on a real Postgres |
| [`conformance.http.db.test.ts`](../packages/server/src/conformance.http.db.test.ts) | The whole path a caller uses: `@pub/client`, over HTTP, into the API, onto the ledger. If the HTTP layer changed what billing does, a test here fails |

It covers `authorize`, `recordUsage`, usage events, `state`, `grant`, `applyPlan`, `ensureAccount`, `parity` and `periodStart`,
`renewGrants`, `reconcile`, `acquireRate` and `quota`.

## What an implementation supplies

The port cannot make an account, move time or break itself, so each implementation brings a harness (`BillingHarness`):
`signUp`, `unprovisioned`, `spend`, `topUp` (both can be dated, which is how the renewal tests stage a job that runs late),
`corrupt`, `setNow` and `cleanup`, and, for an implementation that keeps usage events, `usageEvents` (the port has no read for
them). Everything else a test asserts goes through the port; the harness only arranges.

Balances are read through the port too, as the largest estimate `authorize` still allows (`expectBalance`).

Time: an implementation that renews by the clock, as the ledger does, reads the clock the harness holds. History is recorded at
the date a test names, and a story that moves forward moves the clock with `setNow` before it reads. The suite puts the clock
back to real time after each test.

## Gaps

An implementation may declare behaviour the contract asks for that it does not have yet. The tests for it show as todo, and
removing the line makes them run:

| Gap | What the contract says |
| --- | --- |
| `idempotency` | A request repeated with the same key is applied once |
| `grant-to-unknown-account` | A grant for an account that does not exist rejects, so a payment is retried and not lost |
| `usage-events` | A charge that comes with what the meter worked out leaves an event: the meter, the model, the credits, the vendor's cost and the price in whole micro-dollars, the margin, the rate card, what was counted and for whom. One event when a key repeats; none, and the charge still made, when there was no description or its money is not money |

The ledger declares none.

## Policy the suite pins

An account that overdrew is started on the next cycle with its full grant: the debt is forgiven. An app that carries debt
changes that one test.

Credits taken back (a refund, a clawback) come off what was bought before the plan's grant, which is gone at the boundary
anyway, so a refunded pack does not carry.

What the balance shows between a cycle's boundary and the job that renews it is not pinned: an implementation that renews by
the clock already has the new grant, and one that renews by a job still counts the old one. The late-job test pins what both
agree on: once the job has run, everything since the boundary counts in the new cycle.

## Adding an implementation

1. Write a harness for it, and call `describeBillingConformance("name", { gaps, setup, teardown, skip })`.
2. List the gaps it has, and nothing else. Anything else that fails is a bug in the implementation or in the suite.
3. Make a gap smaller by deleting it from the list.

```ts
import { describeBillingConformance } from "@pub/core/conformance";

describeBillingConformance("my billing", {
  async setup() {
    return { port, jobs, signUp, unprovisioned, spend, topUp, corrupt, setNow, cleanup };
  },
});
```

## How the suite itself was checked

A suite that cannot fail proves nothing. When it was written it was checked by breaking implementations on purpose and
confirming the right tests went red: seven changes to the in-memory reference (no forgiveness at renewal, the old plan's grant surviving a new cycle,
bought credits spent first, no idempotency, no rounding, the overdraft event only when already negative, the cycle stamped with
now), and eight changes to the clock calls and the ledger harness (renewal stories not moving the clock, the job's day not being
the clock's, a harness that ignores a date). Each turned the right tests red.
