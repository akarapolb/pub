// What an app does with billing, start to finish: sign a user up, check before work, report the work, take a payment, read
// the totals. Start the service first (see the README), then:
//
//   BILLING_URL=http://localhost:8080 BILLING_API_KEY=<a product key> node examples/integrate.mjs
import { createBillingClient } from "@pub/client";

const billing = createBillingClient({
  baseUrl: process.env.BILLING_URL ?? "http://localhost:8080",
  apiKey: process.env.BILLING_API_KEY,
});

console.log("product:", (await billing.whoami()).product);
// Read the service's price book and margin, so that `price` below answers as the service would.
console.log("models in the price book:", (await billing.syncPrices()).models);

// 1. When a user signs up. Safe to call again for a user that exists.
const user = `user-${Date.now()}`;
await billing.ensureAccount({ account_id: user, plan: "personal" });

// 2. Before work that costs credits: ask. The refusal has words fit to show the person.
const call = { account_id: user, model_id: "claude-sonnet-4-6", input_tokens: 600, output_tokens: 100 };
const estimate = billing.price(call).cost_credits;
console.log(`estimate: ${estimate} credits ->`, await billing.authorize({ account_id: user, estimate_credits: estimate }));

// 3. After the work: report it, under the id of the thing that was done. Sending it twice charges it once.
const charged = await billing.recordMetered({ ...call, idempotency_key: "run-1", dimensions: { agent_id: "agent-7" } });
console.log(`charged ${charged.credits} credits at ${charged.priced.rate_card}`);
console.log("state:", await billing.state({ account_id: user }));

// 4. An account that cannot cover the next job is refused.
const refused = await billing.authorize({ account_id: user, estimate_credits: 5_000 });
console.log("a 5,000 credit job:", refused.allowed ? "allowed" : refused.message);

// 5. When a payment lands. Use the payment's own id as the key, so a webhook that arrives twice does nothing the second time.
await billing.applyPlan({ account_id: user, plan: "studio", new_cycle: true, idempotency_key: "order-1" });
await billing.grant({ account_id: user, credits: 2_000, reason: "topup", idempotency_key: "payment-1" });
console.log("after the purchase:", await billing.state({ account_id: user }));

// 6. What it cost, and what it left.
const report = await billing.usageReport({ account: user, group_by: "model" });
console.log("usage by model:", report.rows.map((r) => `${r.key}: ${r.credits} credits, margin $${(r.margin_usd_micros / 1e6).toFixed(5)}`));
