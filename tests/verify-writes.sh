#!/bin/sh
# relentless-testing for realm-lago's WRITE verbs, against a DISPOSABLE Lago, never the one holding
# the book. Lago keeps what these verbs make: a voided invoice stays voided, a subscription's
# invoices outlive it, and a deleted customer's invoices are still listed. So this script starts its
# own Lago from stack/compose.yml under a separate project on other ports, exercises the verbs there,
# and removes that Lago, volumes included.
#
# It runs the realm's methods (wasm/) in Node with a gateway that sends each verb exactly as
# apis/lago-writes.json declares it, so it proves method, verb and Lago together. It does not go through an
# appliance: the appliance's Lago is the demo's, and these writes cannot be undone there. So nobody is asked
# here, as Worlds asks the owner before each, and a write answers at once with `status: "sent"`.
#
#   sh tests/verify-writes.sh          (needs Docker and Node 23 or later; KEEP=1 leaves the disposable Lago up)
set -e
DIR="$(cd "$(dirname "$0")/.." && pwd)"
PROJECT=lago-verify
PORT="${VERIFY_LAGO_PORT:-3290}"
export LAGO_API_PORT="$PORT" LAGO_FRONT_PORT="${VERIFY_LAGO_FRONT_PORT:-8190}"

compose() { docker compose -p "$PROJECT" -f "$DIR/stack/compose.yml" "$@"; }
[ "$KEEP" = 1 ] || trap 'compose down -v >/dev/null 2>&1' EXIT
compose up -d >/dev/null 2>&1
for i in $(seq 1 60); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/health")" = 200 ] && break; sleep 5
done
KEY=$(docker run --rm -v "${PROJECT}_lago-state:/state" alpine sh -c '. /state/lago.env; echo $LAGO_ORG_API_KEY')

LAGO="http://127.0.0.1:$PORT/api/v1" KEY="$KEY" SPEC="$DIR/apis/lago-writes.json" HANDLERS="$DIR/wasm/handlers.ts" node --no-warnings --import "$DIR/tests/methods/realm-types.mjs" --input-type=module - <<'JSEOF'
import fs from "node:fs";
import { pathToFileURL } from "node:url";
const spec = JSON.parse(fs.readFileSync(process.env.SPEC, "utf8"));
const base = process.env.LAGO, key = process.env.KEY;
let bad = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "  ok   " : "  FAIL ") + name + (ok ? "" : `: ${detail}`)); if (!ok) bad++; };

async function http(method, path, body) {
  const r = await fetch(base + path, { method, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  const json = text ? JSON.parse(text) : null;
  if (!r.ok) { const e = new Error(`${r.status} ${json && json.code}`); e.code = json && json.code; throw e; }
  return json;
}

// A gateway built from the spec, not by hand: each operationId sends its own method and path, with
// path and query parameters taken from the arguments and the body from `body`, as the appliance does.
const ops = {};
for (const [path, methods] of Object.entries(spec.paths))
  for (const [method, op] of Object.entries(methods)) ops[op.operationId] = { method: method.toUpperCase(), path, params: op.parameters || [] };
const lagobilling = {};
for (const [id, op] of Object.entries(ops)) lagobilling[id] = (args = {}) => {
  let path = op.path; const query = new URLSearchParams();
  for (const p of op.params) p.in === "path" ? (path = path.replace(`{${p.name}}`, encodeURIComponent(args[p.name]))) : args[p.name] !== undefined && query.set(p.name, args[p.name]);
  return http(op.method, query.size ? `${path}?${query}` : path, args.body);
};
// The realm's own read, which finds a subscription that has yet to start: none here.
const gateway = { lagobilling, realm: { query: async () => ({ rows: [], warnings: [] }) } };
const bind = (Klass, fields) => Object.assign(Object.assign(new Klass(), fields), { gateway });
const { LagoCustomer, LagoInvoice } = await import(pathToFileURL(process.env.HANDLERS).href);

(async () => {
  const tag = `verify-${Date.now()}.example`; // with a dot, which Lago takes in some paths and not in others
  // Setup through Lago directly: a plan billed in advance, an add-on, a customer.
  await http("POST", "/plans", { plan: { name: tag, code: tag, interval: "monthly", amount_cents: 10000, amount_currency: "USD", pay_in_advance: true } });
  await http("POST", "/add_ons", { add_on: { name: tag, code: tag, amount_cents: 5000, amount_currency: "USD" } });
  const cust = (await http("POST", "/customers", { customer: { external_id: tag, name: tag, currency: "USD" } })).customer;
  console.log(`== disposable Lago on ${base}, customer ${tag} ==`);

  console.log("-- LagoCustomer.subscribe");
  const customer = bind(LagoCustomer, { id: cust.lago_id, externalId: tag, name: tag });
  const s1 = await customer.subscribe({ planCode: tag, subscriptionId: `${tag}-deal` });
  check("subscription is active on the plan", s1.status === "sent" && s1.subscription.status === "active" && s1.subscription.plan_code === tag, JSON.stringify(s1));
  const s2 = await customer.subscribe({ planCode: tag, subscriptionId: `${tag}-deal` });
  check("the same subscription id returns the same subscription", s2.status === "already" && s2.subscription.lago_id === s1.subscription.lago_id, JSON.stringify(s2));
  // What two approvals of one id come to: Lago itself is sent the same id again, with another start and name.
  const again = (await lagobilling.lagoSubscriptionCreate({ body: { subscription: { external_customer_id: tag, plan_code: tag, external_id: `${tag}-deal`, name: "other", subscription_at: "2020-01-01" } } })).subscription;
  check("Lago itself makes no second one, and leaves its start", again.lago_id === s1.subscription.lago_id && again.started_at === s1.subscription.started_at, JSON.stringify(again));
  const subs = (await http("GET", `/subscriptions?external_customer_id=${tag}`)).subscriptions;
  check("so there is exactly one", subs.length === 1, `${subs.length}`);

  // What the request's warning rests on: another id is another subscription, listed by customer and plan with how many there are.
  await customer.subscribe({ planCode: tag, subscriptionId: `${tag}-other` });
  const both = await lagobilling.lagoSubscriptionShow({ external_customer_id: tag, plan_code: tag });
  check("another id is a second one, and Lago lists both by customer and plan", both.subscriptions.length === 2 && both.meta.total_count === 2, JSON.stringify(both.meta));

  console.log("-- LagoInvoice.writeOff");
  const inv = (await http("POST", "/invoices", { invoice: { external_customer_id: tag, currency: "USD", fees: [{ add_on_code: tag, units: 1 }] } })).invoice;
  const invoice = bind(LagoInvoice, { id: inv.lago_id });
  check("writeOff voids it", (await invoice.writeOff()).status === "sent");
  const after = (await http("GET", `/invoices/${inv.lago_id}`)).invoice;
  check("Lago holds it voided", after.status === "voided", after.status);
  check("a second write-off says it is voided already", (await invoice.writeOff()).status === "already");
  let refused = null;
  try { await lagobilling.lagoInvoiceVoid({ lago_id: inv.lago_id, body: {} }); } catch (e) { refused = e.code; }
  check("Lago itself refuses to void it again", refused === "not_voidable", String(refused));
  const other = (await http("POST", "/invoices", { invoice: { external_customer_id: tag, currency: "USD", fees: [{ add_on_code: tag, units: 1 }] } })).invoice;
  await http("PUT", `/invoices/${other.lago_id}`, { invoice: { payment_status: "succeeded" } });
  const local = await bind(LagoInvoice, { id: other.lago_id }).writeOff();
  check("a paid invoice is refused before it is voided", local.status === "refused" && /is paid/.test(local.note), JSON.stringify(local));
  // The request the owner reads says Lago would void it all the same.
  const voided = (await lagobilling.lagoInvoiceVoid({ lago_id: other.lago_id, body: {} })).invoice;
  check("Lago itself voids a paid invoice", voided.status === "voided", voided.status);

  process.exit(bad ? 1 : 0);
})().catch((e) => { console.log("  FAIL " + e.stack); process.exit(1); });
JSEOF
