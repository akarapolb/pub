"""The same walk-through from Python, with nothing but the standard library: the service is plain HTTP and JSON.

Start the service first (see the README), then:

    BILLING_URL=http://localhost:8080 BILLING_API_KEY=<a product key> python examples/integrate.py
"""
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = os.environ.get("BILLING_URL", "http://localhost:8080").rstrip("/")
KEY = os.environ["BILLING_API_KEY"]


def call(method, path, body=None):
    """One request. Returns (status, json). An answer such as 404 is returned, not raised."""
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(
        BASE + path,
        data=data,
        method=method,
        headers={"Authorization": f"Bearer {KEY}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            text = res.read().decode()
            return res.status, json.loads(text) if text else None
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode())


user = f"user-{int(time.time())}"
account = f"/v1/accounts/{urllib.parse.quote(user, safe='')}"

# 1. When a user signs up. Safe to call again for a user that exists.
print(call("POST", "/v1/accounts", {"account_id": user, "plan": "personal"}))

# 2. Before work that costs credits: ask. A refusal is an answer (status 200, allowed false), with words fit to show.
print(call("POST", f"{account}/authorize", {"estimate_credits": 80}))

# 3. After the work: send the tokens, and the service prices and charges them. The same key twice charges once.
status, charged = call("POST", f"{account}/usage", {
    "kind": "run",
    "idempotency_key": "run-1",
    "metered": {"model_id": "claude-sonnet-4-6", "input_tokens": 600, "output_tokens": 100},
})
print(status, "charged", charged["credits"], "credits")
print(call("GET", f"{account}/state")[1])

# 4. When a payment lands. The payment's own id is the key, so a webhook that arrives twice does nothing the second time.
print(call("PUT", f"{account}/plan", {"plan": "studio", "new_cycle": True, "idempotency_key": "order-1"}))
print(call("POST", f"{account}/grants", {"credits": 2000, "reason": "topup", "idempotency_key": "payment-1"}))
print(call("GET", f"{account}/state")[1])
