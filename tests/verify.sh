#!/bin/sh
# Ground truth for realm-lago: every figure this realm reports, re-asked of Lago directly
# through its own API, and required to agree EXACTLY. Exits nonzero on any drift.
#
#   LAGO=http://127.0.0.1:3200 LAGO_API_KEY=... \
#   APPLIANCE=http://127.0.0.1:11043 AUTH=user:pass sh tests/verify.sh
#
# Four layers, each against the one before: Lago itself; what a narrow question COSTS (it must
# be sent to Lago narrowed, so one customer is a call or two, not the book); a traversal through
# the business vocabulary's labels; the saved views. A figure that reconciles at the view and not
# at the traversal means the view is compensating for something, and that is a finding. Beside them,
# Lm checks through the code door which methods are declared read-only, and what reading a tracked
# customer again by its identity costs.
#
# The cost layer reads the appliance's own count of source calls (`apiCalls` on a query,
# `metrics.externalCalls` on a view). Set LAGO_CONTAINER to the Lago API container's name
# (account-health-demo-lago-api-1 for the demo stack) and it also reads Lago's request log — the
# raw HTTP the source received — and requires the pushed filter to be on the request. It runs
# BEFORE anything sweeps the books: a read the cache answers costs 0 calls, which passes the bound
# but proves nothing about the request, and the battery says so when it happens.
#
# L3 needs a CRM realm installed whose accounts key the CustomerAccount spine (realm-odoo):
# it is the join this realm exists for, and an account join that returns zero rows passes
# every other check here. Set SKIP_ACCOUNT_JOIN=1 to run without one.
set -e
# Either AUTH=user:pass or TOKEN=<appliance API key>. Both go to curl through a config file, so
# neither appears on a command line where `ps` would show it.
AUTHCFG=$(mktemp); TRUTHF=$(mktemp); trap 'rm -f "$AUTHCFG" "$TRUTHF"' EXIT
if [ -n "${TOKEN:-}" ]; then printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" > "$AUTHCFG"
else printf 'user = "%s"\n' "${AUTH:?set AUTH (user:pass) or TOKEN}" > "$AUTHCFG"; fi
LAGO="${LAGO:-http://127.0.0.1:3200}"
APPLIANCE="${APPLIANCE:-http://127.0.0.1:11043}"
: "${LAGO_API_KEY:?set LAGO_API_KEY}"
fail=0
check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "  ok   $1 = $2"
  else echo "  FAIL $1: expected $2, got $3"; fail=1; fi
}
# at_most name bound actual — a cost: the source calls a question made, which must not exceed the bound.
at_most() {
  case "$3" in ''|*[!0-9]*) echo "  FAIL $1: no call count ($3)"; fail=1; return ;; esac
  if [ "$3" -le "$2" ]; then
    if [ "$3" -eq 0 ]; then echo "  ok   $1: 0 source calls (answered from cache — rerun after the cache window to see the request)"
    else echo "  ok   $1: $3 source call(s), bound $2"; fi
  else echo "  FAIL $1: $3 source calls, bound $2 — the filter was not sent to Lago"; fail=1; fi
}
kg() { curl -s -K "$AUTHCFG" -X POST "$APPLIANCE/api/v1/admin/kg/execute" -H 'Content-Type: application/json' \
         -d "$(python3 -c 'import json,sys; print(json.dumps({"cypher": sys.argv[1]}))' "$1")"; }
view() { curl -s -K "$AUTHCFG" -X POST "$APPLIANCE/api/v1/views/$1/invoke" -H 'Content-Type: application/json' -d "{\"args\":$2}"; }
# A refused query has no rows and an `error`; reading that as 0 once passed an exactness check
# whose query the engine had refused outright. So a refusal prints REFUSED, which no check expects.
n() { python3 -c 'import json,sys; d=json.load(sys.stdin); r=d.get("rows") or []; print("REFUSED: " + str(d["error"])[:160] if d.get("error") else (r[0]["n"] if r else 0))'; }
calls() { printf '%s' "$1" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("apiCalls", ""))'; }
vcalls() { printf '%s' "$1" | python3 -c 'import json,sys; print((json.load(sys.stdin).get("metrics") or {}).get("externalCalls", ""))'; }
# Read from stdin: a whole book of rows passed as an argument is past the system's argument limit.
rows() { printf '%s' "$1" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(len(d["data"]) if isinstance(d.get("data"), list) else "REFUSED: " + str(d.get("error") or d)[:160])'; }
t() { python3 -c 'import json,sys; v=json.load(open(sys.argv[1]))[sys.argv[2]]; print(v)' "$TRUTHF" "$1"; }

echo "== L0: ground truth, from Lago directly =="
LAGO="$LAGO" python3 - "$TRUTHF" <<'PY'
import json, os, sys, urllib.request, collections
base, key = os.environ["LAGO"] + "/api/v1", os.environ["LAGO_API_KEY"]
def every(path, name):
    page = 1
    while page:
        sep = "&" if "?" in path else "?"
        req = urllib.request.Request(f"{base}{path}{sep}per_page=200&page={page}", headers={"Authorization": "Bearer " + key})
        d = json.load(urllib.request.urlopen(req))
        yield from d[name]
        page = d["meta"].get("next_page")
ALL = "status[]=active&status[]=pending&status[]=canceled&status[]=terminated&status[]=incomplete"
customers = list(every("/customers", "customers"))
invoices = list(every("/invoices?status=finalized", "invoices"))
subs = list(every("/subscriptions", "subscriptions"))           # Lago's default: active only
anysubs = list(every("/subscriptions?" + ALL, "subscriptions"))
plans = {p["code"]: p for p in every("/plans", "plans")}
unpaid = [i for i in invoices if i["payment_status"] != "succeeded"]
owed = collections.Counter()
for i in unpaid: owed[i["customer"]["name"]] += i["total_due_amount_cents"]
top = sorted(owed.items(), key=lambda kv: (-kv[1], kv[0]))[0]
by_plan = collections.Counter(plans.get(s["plan_code"], {}).get("name", "?") for s in subs)
top_plan, top_plan_n = by_plan.most_common(1)[0]
# The probe customer: a name no other customer shares (so "exactly this name" has one answer), the
# most invoices among those with something unpaid, ties to the smallest external id.
names = collections.Counter(c["name"] for c in customers)
mine = collections.defaultdict(list)
for i in invoices: mine[i["customer"]["external_id"]].append(i)
probe = sorted((c for c in customers if names[c["name"]] == 1
                and any(i["payment_status"] != "succeeded" for i in mine[c["external_id"]])),
               key=lambda c: (-len(mine[c["external_id"]]), c["external_id"]))[0]
probe_invoices = mine[probe["external_id"]]
# Two more customers, each read only by its identity, once: nothing else in the battery reads them
# before, so each read is cold and its call count is the request's.
others = sorted(c["external_id"] for c in customers if c["external_id"] != probe["external_id"])[:2]
probe_owed = collections.Counter()
for i in probe_invoices:
    if i["payment_status"] != "succeeded": probe_owed[i["currency"]] += i["total_due_amount_cents"]
# The window: the earliest issue day holding between 1 and 200 invoices, so it fits one page.
per_day = collections.Counter(i["issuing_date"] for i in invoices)
day = sorted(d for d, k in per_day.items() if 1 <= k <= 200)[0]
plan_code, plan_n = collections.Counter(s["plan_code"] for s in subs).most_common(1)[0]
periods = {"weekly": 52, "monthly": 12, "quarterly": 4, "semiannual": 2, "yearly": 1}
annual = collections.Counter()
for s in subs:
    annual[s["plan_amount_currency"]] += s["plan_amount_cents"] * periods[plans[s["plan_code"]]["interval"]]
json.dump({
    "customers": len(customers), "invoices": len(invoices), "subs": len(subs), "anysubs": len(anysubs),
    "ended": sum(s["status"] in ("terminated", "canceled") for s in anysubs),
    "unpaid": len(unpaid), "failed": sum(i["payment_status"] == "failed" for i in invoices),
    "dueCents": sum(i["total_due_amount_cents"] for i in unpaid),
    "unpaidGBP": sum(i["currency"] == "GBP" for i in unpaid),
    "top": top[0], "topCents": top[1], "plans": len(plans), "topPlan": f"{top_plan}:{top_plan_n}",
    "probeId": probe["external_id"], "probeName": probe["name"], "otherIds": " ".join(others), "probeInvoices": len(probe_invoices),
    "probeOwed": ",".join(f"{c}:{v}" for c, v in sorted(probe_owed.items())),
    "day": day, "dayInvoices": per_day[day], "planCode": plan_code, "planSubs": plan_n,
    "annual": ",".join(f"{c}:{v}" for c, v in sorted(annual.items())),
}, open(sys.argv[1], "w"))
PY
CUSTOMERS=$(t customers) INVOICES=$(t invoices) SUBS=$(t subs) ANYSUBS=$(t anysubs) UNPAID=$(t unpaid)
FAILED=$(t failed) DUE_CENTS=$(t dueCents) TOP=$(t top) TOP_CENTS=$(t topCents)
PROBE_ID=$(t probeId) PROBE_NAME=$(t probeName) PROBE_INVOICES=$(t probeInvoices) PROBE_OWED=$(t probeOwed)
DAY=$(t day) DAY_INVOICES=$(t dayInvoices) PLAN_CODE=$(t planCode) PLAN_SUBS=$(t planSubs)
echo "  customers=$CUSTOMERS invoices=$INVOICES subscriptions=$SUBS (every status $ANYSUBS) unpaid=$UNPAID failed=$FAILED dueCents=$DUE_CENTS owesMost=$TOP:$TOP_CENTS"
echo "  probe customer $PROBE_ID ($PROBE_NAME): $PROBE_INVOICES invoices, owes $PROBE_OWED; day $DAY: $DAY_INVOICES invoices; plan $PLAN_CODE: $PLAN_SUBS active"

echo "== Lc: a narrow question is sent to Lago narrowed (run before anything sweeps the books) =="
T0=$(date -u +%Y-%m-%dT%H:%M:%SZ)
# A customer found by its IDENTITY alone, which is how a tracked entity is read again (refresh, a
# save's version check, the read after a write): externalId is the identity, and a pin on it takes
# LagoCustomerId's door, Lago's single-customer endpoint. One call, never the book.
set -- $(t otherIds)
R=$(kg "UNWIND ['$1'] AS k MATCH (n:LagoCustomer {externalId: k}) WITH k, collect(n) AS found RETURN size(found) AS n")
check "one customer by its identity, as a re-read asks it" "1" "$(echo "$R" | n)"
at_most "one customer by its identity, as a re-read asks it" 1 "$(calls "$R")"
R=$(kg "MATCH (c:LagoCustomer {externalId: '$2'}) RETURN c.externalId AS n")
check "one customer by its identity, pinned" "$2" "$(echo "$R" | n)"
at_most "one customer by its identity, pinned" 1 "$(calls "$R")"
R=$(kg "MATCH (b:LagoBooks)-[:HAS_CUSTOMER]->(c:BillingCustomer) WHERE c.externalId = '$PROBE_ID' RETURN c.name AS n")
check "one customer by external id" "$PROBE_NAME" "$(echo "$R" | n)"
at_most "one customer by external id" 1 "$(calls "$R")"
R=$(kg "MATCH (b:LagoBooks)-[:HAS_INVOICE]->(i:BillingInvoice) WHERE i.customerExternalId = '$PROBE_ID' RETURN count(i) AS n")
check "one customer's invoices, by external id" "$PROBE_INVOICES" "$(echo "$R" | n)"
at_most "one customer's invoices, by external id" 1 "$(calls "$R")"
V=$(view LagoCustomerInvoices "$(python3 -c 'import json,sys; print(json.dumps({"customer": sys.argv[1]}))' "$PROBE_NAME")")
check "view: one customer's invoices, by exact name" "$PROBE_INVOICES" "$(rows "$V")"
at_most "view: one customer's invoices, by exact name (search + invoices)" 2 "$(vcalls "$V")"
V=$(view LagoCustomerInvoices "$(python3 -c 'import json,sys; print(json.dumps({"customer": sys.argv[1], "paymentStatus": "unpaid"}))' "$PROBE_NAME")")
check "view: what that customer owes, per currency (cents)" "$PROBE_OWED" "$(echo "$V" | python3 -c '
import json,sys,collections; c=collections.Counter()
for r in json.load(sys.stdin)["data"]: c[r["currency"]] += round(r["amountDue"] * 100)
print(",".join(f"{k}:{v}" for k, v in sorted(c.items())))')"
R=$(kg "MATCH (b:LagoBooks)-[:HAS_INVOICE]->(i:BillingInvoice) WHERE i.issuedOn = '$DAY' RETURN count(i) AS n")
check "invoices Lago issued on $DAY" "$DAY_INVOICES" "$(echo "$R" | n)"
at_most "invoices Lago issued on one day" 1 "$(calls "$R")"
# LagoInvoicesIssued's window is the business's issue day, which Lago cannot filter on: it is
# reconciled in Ld below, and Lago's own day stays a one-call traversal, checked above.
R=$(kg "MATCH (b:LagoBooks)-[:HAS_SUBSCRIPTION]->(s:BillingSubscription) WHERE s.planCode = '$PLAN_CODE' RETURN count(s) AS n")
check "active subscriptions on plan $PLAN_CODE" "$PLAN_SUBS" "$(echo "$R" | n)"
at_most "a count on one plan is Lago's own total" 1 "$(calls "$R")"
R=$(kg "MATCH (b:LagoBooks)-[:HAS_ANY_SUBSCRIPTION]->(s:BillingSubscription) WHERE s.status IN ['terminated', 'canceled'] RETURN count(s) AS n")
check "subscriptions that ended or never started" "$(t ended)" "$(echo "$R" | n)"
at_most "a count over two statuses is Lago's own total" 1 "$(calls "$R")"
R=$(kg "MATCH (b:LagoBooks)-[:HAS_CUSTOMER]->(c:BillingCustomer) RETURN count(c) AS n")
check "customers, counted" "$CUSTOMERS" "$(echo "$R" | n)"
# Reported, not bounded: on a cold cache the engine walks every page for an UNFILTERED count although
# lagoCustomersAll declares `aggregates: count` (35 calls at 100 a page, measured 2026-11-25), and asks
# Lago's total in one call once the records are cached. A filtered count (the two above) is pushed cold.
echo "  note a count of customers, unfiltered: $(calls "$R") source call(s) (an engine planning gap when cold; see the comment)"
if [ -n "${LAGO_CONTAINER:-}" ] && docker logs --since "$T0" "$LAGO_CONTAINER" >/dev/null 2>&1; then
  # Lago logs one JSON line per request (lograge), with its params. Other clients share the Lago, so
  # the check is that the narrow requests carry their filter — never a count of everything it served.
  docker logs --since "$T0" "$LAGO_CONTAINER" 2>/dev/null | python3 -c '
import json, sys
probe_id, probe_name, day, plan = sys.argv[1:5]
seen = []
for line in sys.stdin:
    try: r = json.loads(line)
    except ValueError: continue
    if r.get("method") == "GET" and str(r.get("path", "")).startswith("/api/v1/"): seen.append((r["path"], r.get("params") or {}))
want = {
  "customer by external id": lambda p, q: p == "/api/v1/customers" and q.get("external_id") == probe_id,
  "invoices by customer":    lambda p, q: p == "/api/v1/invoices" and q.get("external_customer_id") == probe_id,
  "customer search by name": lambda p, q: p == "/api/v1/customers" and q.get("search_term") == probe_name,
  "invoices on one day":     lambda p, q: p == "/api/v1/invoices" and q.get("issuing_date_from") == day and q.get("issuing_date_to") == day,
  "subscriptions on a plan": lambda p, q: p == "/api/v1/subscriptions" and q.get("plan_code") == plan,
}
for name, match in want.items():
    hits = [q for p, q in seen if match(p, q)]
    print(("  ok   " if hits else "  note ") + "Lago received " + name + ": " + (json.dumps(hits[0]) if hits else "no such request (the appliance answered from cache)"))
' "$PROBE_ID" "$PROBE_NAME" "$DAY" "$PLAN_CODE"
else
  echo "  SKIP Lago's request log: set LAGO_CONTAINER to the Lago API container to read the raw requests"
fi

echo "== Lm: the types' methods, as a code-mode script sees them =="
# Through the appliance's MCP code door (code_mode), as an agent calls them: the methods that only
# read are declared so (`@Reads()`, read by the host into the world's method table), and a tracked
# customer read again by its identity — what refresh() sends, live, past every cache — is one call.
# Set SKIP_CODE_MODE=1 where the code door is not reachable.
if [ -z "${SKIP_CODE_MODE:-}" ]; then
  M=$(PROBE_ID="$PROBE_ID" APPLIANCE="$APPLIANCE" python3 - <<'PY'
import base64, json, os, urllib.request
url = os.environ["APPLIANCE"] + os.environ.get("MCP_PATH", "/mcp/chat")
auth = ("Bearer " + os.environ["TOKEN"]) if os.environ.get("TOKEN") else "Basic " + base64.b64encode(os.environ["AUTH"].encode()).decode()
H = {"Authorization": auth, "Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
def post(body, sid=None):
    r = urllib.request.urlopen(urllib.request.Request(url, json.dumps(body).encode(), dict(H, **({"Mcp-Session-Id": sid} if sid else {}))), timeout=300)
    return r.headers.get("Mcp-Session-Id"), r.read().decode()
script = """
const methods = JSON.parse(await files.read('/world/state/program/methods.json'));
/* The world's type schemas: one file per type where the host writes them so (types/<Label>.json), else the
   single entities.json. Either answers the same question: what LagoCustomer's identity is. */
const identityOf = async (t) => {
  try { return JSON.parse(await files.read('/world/state/program/types/' + t + '.json')).entity.identity; }
  catch (e) { const all = JSON.parse(await files.read('/world/state/program/entities.json')); return all[t] && all[t].identity; }
};
const reads = (t) => Object.fromEntries((methods[t] || []).map((m) => [m.name, !!m.reads]));
const reread = await gateway.kg.query({ live: true, params: JSON.stringify({ keys: [ID] }),
  cypher: 'UNWIND $keys AS k MATCH (n:LagoCustomer {externalId: k}) WITH k, collect(n) AS found RETURN k AS key, found[0..2] AS ns' });
const { c } = (await gateway.kg.query({ cypher: 'MATCH (c:LagoCustomer {externalId: $x}) RETURN c', params: JSON.stringify({ x: ID }) })).rows[0];
await c.refresh();
return { identity: await identityOf('LagoCustomer'), found: reread.rows[0] ? reread.rows[0].ns.length : 0,
  apiCalls: reread.cost ? reread.cost.apiCalls : null, refreshed: c.externalId,
  reads: { LagoCustomer: reads('LagoCustomer'), LagoInvoice: reads('LagoInvoice'), LagoSubscription: reads('LagoSubscription') } };
""".replace("ID", json.dumps(os.environ["PROBE_ID"]))
sid, _ = post({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "realm-lago-verify", "version": "1"}}})
post({"jsonrpc": "2.0", "method": "notifications/initialized"}, sid)
_, out = post({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "code_mode", "arguments": {"script": script}}}, sid)
text = ""
for line in out.splitlines():
    if line.startswith("data:"):
        d = json.loads(line[5:])
        text += "".join(c.get("text") or "" for c in d.get("result", {}).get("content", [])) + (str(d["error"]) if "error" in d else "")
# The door may put an orientation block before the result: the result is the first line opening an object.
i = text.find("\n{"); body = text[i + 1:] if i >= 0 else text[text.find("{"):]
body = body[:body.find("\n[Data notes")] if "\n[Data notes" in body else body
try: print(json.dumps(json.loads(body, strict=False)))
except ValueError: print(json.dumps({"error": text[:300]}))
PY
)
  mval() { printf '%s' "$M" | python3 -c 'import json,sys; d=json.load(sys.stdin); v=eval(sys.argv[1], {"d": d}); print(v)' "$1" 2>/dev/null || echo "unreadable: $(printf '%s' "$M" | head -c 200)"; }
  check "a customer's identity" "externalId" "$(mval 'd["identity"]')"
  check "a live re-read by identity finds the one customer" "1" "$(mval 'd["found"]')"
  at_most "a live re-read by identity" 1 "$(mval 'd["apiCalls"]')"
  check "refresh() reads the tracked customer again" "$PROBE_ID" "$(mval 'd["refreshed"]')"
  for m in LagoCustomer.standing LagoCustomer.exposure LagoCustomer.renewals LagoInvoice.collection LagoSubscription.annualValue LagoSubscription.renewals; do
    check "$m is declared read-only" "True" "$(mval "d['reads']['${m%%.*}']['${m#*.}']")"
  done
  for m in LagoCustomer.subscribe LagoInvoice.writeOff; do
    check "$m writes, and is not declared read-only" "False" "$(mval "d['reads']['${m%%.*}'].get('${m#*.}')")"
  done
else
  echo "  SKIP the code door: unset SKIP_CODE_MODE to check the methods' declarations and a re-read's cost"
fi

echo "== L1: the traversal, by the VOCABULARY's labels, reconciles =="
check "customers, asked for as BillingCustomer" "$CUSTOMERS" "$(kg "MATCH (b:LagoBooks)-[:HAS_CUSTOMER]->(c:BillingCustomer) RETURN count(c) AS n" | n)"
check "the same customers, asked for as LagoCustomer" "$CUSTOMERS" "$(kg "MATCH (b:LagoBooks)-[:HAS_CUSTOMER]->(c:LagoCustomer) RETURN count(c) AS n" | n)"
check "invoices, asked for as BillingInvoice" "$INVOICES" "$(kg "MATCH (b:LagoBooks)-[:HAS_INVOICE]->(i:BillingInvoice) RETURN count(i) AS n" | n)"
check "active subscriptions" "$SUBS" "$(kg "MATCH (b:LagoBooks)-[:HAS_SUBSCRIPTION]->(s:BillingSubscription) RETURN count(s) AS n" | n)"
# Two doors lead to subscriptions; a bare label takes the one declared implicitDoor, the active one.
check "a bare BillingSubscription means the active ones" "$SUBS" "$(kg "MATCH (s:BillingSubscription) RETURN count(s) AS n" | n)"
check "subscriptions in every status" "$ANYSUBS" "$(kg "MATCH (b:LagoBooks)-[:HAS_ANY_SUBSCRIPTION]->(s:BillingSubscription) RETURN count(s) AS n" | n)"
check "subscriptions reached THROUGH their customers" "$SUBS" "$(kg "MATCH (b:LagoBooks)-[:HAS_CUSTOMER]->(c:BillingCustomer)-[:HAS_SUBSCRIPTION]->(s:BillingSubscription) RETURN count(s) AS n" | n)"
check "invoices reached THROUGH their customers" "$INVOICES" "$(kg "MATCH (b:LagoBooks)-[:HAS_CUSTOMER]->(c:BillingCustomer)-[:HAS_INVOICE]->(i:BillingInvoice) RETURN count(i) AS n" | n)"
check "cents still owed" "$DUE_CENTS" "$(kg "MATCH (b:LagoBooks)-[:HAS_INVOICE]->(i:BillingInvoice) WHERE i.paymentStatus <> 'succeeded' RETURN sum(i.amountDueCents) AS n" | n)"

echo "== L1b: plans, and every subscription reaches its plan =="
check "plans, asked for as BillingPlan" "$(t plans)" "$(kg "MATCH (b:LagoBooks)-[:HAS_PLAN]->(p:BillingPlan) RETURN count(p) AS n" | n)"
check "subscriptions that reach their plan by ON_PLAN" "$SUBS" "$(kg "MATCH (b:LagoBooks)-[:HAS_SUBSCRIPTION]->(s:BillingSubscription)-[:ON_PLAN]->(p:BillingPlan) RETURN count(s) AS n" | n)"
V=$(view LagoPlanMix '{}')
check "view: the plan most subscriptions are on, by name" "$(t topPlan)" "$(echo "$V" | python3 -c 'import json,sys; r=json.load(sys.stdin)["data"][0]; print("%s:%d" % (r["plan"], r["activeSubscriptions"]))')"
check "view: plan mix covers every active subscription" "$SUBS" "$(echo "$V" | python3 -c 'import json,sys; print(sum(r["activeSubscriptions"] for r in json.load(sys.stdin)["data"]))')"

echo "== L2: the views reconcile =="
V=$(view LagoPaymentStatusCounts '{}')
check "view: failed invoices" "$FAILED" "$(echo "$V" | python3 -c 'import json,sys; print(sum(r["invoices"] for r in json.load(sys.stdin)["data"] if r["paymentStatus"] == "failed"))')"
V=$(view LagoUnpaidInvoices '{"limit":100000}')
check "view: unpaid invoices (empty filters must not filter)" "$UNPAID" "$(rows "$V")"
V=$(view LagoUnpaidInvoices '{"paymentStatus":"failed","limit":100000}')
check "view: unpaid, failed only" "$FAILED" "$(rows "$V")"
V=$(view LagoUnpaidInvoices '{"currency":"GBP","limit":100000}')
check "view: unpaid, in GBP" "$(t unpaidGBP)" "$(rows "$V")"
V=$(view LagoReceivablesByCustomer '{}')
check "view: who owes most, and how much" "$TOP:$TOP_CENTS" "$(echo "$V" | python3 -c 'import json,sys; r=json.load(sys.stdin)["data"][0]; print("%s:%d" % (r["customer"], round(r["amountDue"] * 100)))')"
V=$(view LagoRecurringRevenue '{"limit":100000}')
check "view: active subscriptions" "$SUBS" "$(echo "$V" | python3 -c 'import json,sys; print(sum(r["activeSubscriptions"] for r in json.load(sys.stdin)["data"]))')"
check "view: annual recurring revenue per currency (cents), through each plan's interval" "$(t annual)" "$(echo "$V" | python3 -c '
import json,sys,collections; c=collections.Counter()
for r in json.load(sys.stdin)["data"]: c[r["currency"]] += round(r["annualRecurring"] * 100)
print(",".join(f"{k}:{v}" for k, v in sorted(c.items())))')"
check "view: every customer row carries a name" "0" "$(echo "$V" | python3 -c 'import json,sys; print(sum(1 for r in json.load(sys.stdin)["data"] if not r["customer"]))')"
V=$(view LagoSubscriptionsByStatus '{"status":"active","limit":100000}')
check "view: subscriptions by status, active" "$SUBS" "$(rows "$V")"

echo "== Ln: a near name is a different customer, and a fragment finds candidates, never figures =="
# The battery's own readers, so this block reads the same whichever helpers the file above defines.
# A refusal prints REFUSED, which no check expects.
vans() { printf '%s' "$1" | python3 -c "import json,sys
d = json.loads(sys.stdin.read(), strict=False)
if d.get('error') or not isinstance(d.get('data'), list): print('REFUSED: ' + str(d.get('error') or d)[:160]); sys.exit(0)
$2"; }
kans() { printf '%s' "$1" | python3 -c "import json,sys
d = json.loads(sys.stdin.read(), strict=False)
if d.get('error') or not isinstance(d.get('rows'), list): print('REFUSED: ' + str(d.get('error') or d)[:160]); sys.exit(0)
$2"; }
jargs() { python3 -c 'import json,sys; a=sys.argv[1:]; print(json.dumps(dict(zip(a[::2], [int(v) if v.isdigit() else v for v in a[1::2]]))))' "$@"; }
# The near name: the probe's name without its last word, which Lago's search still finds the probe by.
# Its truth is Lago's own search: who it finds, and how many of them carry that name exactly.
NEARF=$(mktemp)
LAGO="$LAGO" python3 - "$PROBE_NAME" "$NEARF" <<'PY'
import json, os, sys, urllib.parse, urllib.request
name, out = sys.argv[1], sys.argv[2]
near = name.rsplit(" ", 1)[0] if " " in name else name[: max(3, len(name) - 2)]
found, page = [], 1
while page:
    q = urllib.parse.urlencode({"search_term": near, "per_page": 200, "page": page})
    req = urllib.request.Request(os.environ["LAGO"] + "/api/v1/customers?" + q, headers={"Authorization": "Bearer " + os.environ["LAGO_API_KEY"]})
    d = json.load(urllib.request.urlopen(req)); found += d["customers"]; page = d["meta"].get("next_page")
json.dump({"near": near, "found": len(found), "exact": sum(c["name"] == near for c in found)}, open(out, "w"))
PY
nt() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$NEARF" "$1"; }
NEAR=$(nt near)
echo "  near name '$NEAR' (from '$PROBE_NAME'): Lago's search finds $(nt found), $(nt exact) named exactly that"
V=$(view LagoFindCustomer "$(jargs name "$NEAR" limit 100000)")
check "view: candidates for a fragment are Lago's search" "$(nt found)" "$(vans "$V" 'print(len(d["data"]))')"
check "view: candidates named exactly the fragment" "$(nt exact)" "$(vans "$V" 'print(sum(1 for r in d["data"] if r["exactName"]))')"
check "view: the customer the fragment came from is a candidate" "True" "$(vans "$V" "print(any(r['customerExternalId'] == '$PROBE_ID' for r in d['data']))")"
check "view: a candidate row carries no figure" "customer,customerExternalId,email,exactName,legalName,website" "$(vans "$V" 'print(",".join(sorted(set().union(*[r.keys() for r in d["data"]]))))')"
V=$(view LagoFindCustomer "$(jargs name "$PROBE_NAME")")
check "view: the exact name is the one candidate marked exact" "$PROBE_ID" "$(vans "$V" 'print(",".join(r["customerExternalId"] for r in d["data"] if r["exactName"]))')"
check "view: the exact match is the FIRST candidate" "$PROBE_ID:True" "$(vans "$V" 'r=d["data"][0]; print("%s:%s" % (r["customerExternalId"], r["exactName"]))')"
# The order is closeness, never the alphabet: exact first, then names containing what was asked,
# nearest (fewest characters added) first. Read off the view's own rows for the near name, whose
# candidates are the probe and every customer sharing its stem.
V=$(view LagoFindCustomer "$(jargs name "$NEAR" limit 100000)")
export NEAR
check "view: candidates for a fragment are ranked exact first, then nearest name" "ranked" "$(vans "$V" '
import os
want = os.environ["NEAR"].lower()
def key(r):
    n = (r["customer"] or "").lower()
    return (not r["exactName"], want not in n, abs(len(n) - len(want)))
keys = [key(r) for r in d["data"]]
print("ranked" if keys == sorted(keys) else "NOT RANKED: " + ", ".join(str(r["customer"]) for r in d["data"][:6]))')"
if [ "$(nt exact)" = 0 ]; then
  # Asked by a name no customer has, a figure view answers nothing: the probe's invoices must not
  # come back under a name that is not theirs. A caller still asking for a fragment match is refused
  # by the engine (the views no longer declare customerMatch) and gets no figures either.
  V=$(view LagoCustomerInvoices "$(jargs customer "$NEAR")")
  check "view: one customer's invoices, by a near name" "0" "$(vans "$V" 'print(len(d["data"]))')"
  V=$(view LagoUnpaidInvoices "$(jargs customer "$NEAR" limit 100000)")
  check "view: unpaid invoices, by a near name" "0" "$(vans "$V" 'print(len(d["data"]))')"
  V=$(view LagoCustomerInvoices "$(jargs customer "$NEAR" customerMatch contains)")
  check "view: a fragment match asked of a figure view returns no figures" "0" "$(printf '%s' "$V" | python3 -c 'import json,sys; d=json.loads(sys.stdin.read(), strict=False); print(len(d.get("data") or []))')"
else
  echo "  SKIP a near name some customer has exactly: '$NEAR' is a real customer's name here"
fi
rm -f "$NEARF"

echo "== Ld: the business's issue, due and paid days, read from the metadata with Lago's as fallback =="
# Truth: every finalized invoice from Lago, its `dates` metadata parsed here, independently of the
# realm's compute. The window is a day, else a calendar month, by the business's day that holds both
# a migrated invoice and one Lago raised itself, where the book has one, so the fallback is inside
# the figure. The mixed customer has invoices on both clocks too; Lb reads it again.
BDF=$(mktemp)
LAGO="$LAGO" python3 - "$PROBE_ID" "$BDF" <<'PY'
import json, os, sys, collections, urllib.request
probe, out = sys.argv[1], sys.argv[2]
def every(path, name):
    page = 1
    while page:
        req = urllib.request.Request(f"{os.environ['LAGO']}/api/v1{path}&per_page=200&page={page}", headers={"Authorization": "Bearer " + os.environ["LAGO_API_KEY"]})
        d = json.load(urllib.request.urlopen(req)); yield from d[name]; page = d["meta"].get("next_page")
def own(i, part):
    for m in i.get("metadata") or []:
        if m["key"] == "dates":
            for p in m["value"].split(";"):
                k, _, v = p.partition("=")
                if k == part and len(v) >= 10: return v[:10]
    return None
inv = list(every("/invoices?status=finalized", "invoices"))
issued = {i["lago_id"]: own(i, "issued") or i["issuing_date"] for i in inv}
import calendar
def spans(width):
    n = collections.defaultdict(lambda: [0, 0])
    for i in inv: n[issued[i["lago_id"]][:width]][0 if own(i, "issued") else 1] += 1
    return {k: v for k, v in n.items() if sum(v) <= 500}
days, months = spans(10), spans(7)
both = sorted(k for k, v in days.items() if all(v)) or sorted(k for k, v in months.items() if all(v))
span = both[-1] if both else sorted(months)[-1]
if len(span) == 10: frm = to = span
else:
    y, mo = map(int, span.split("-")); frm, to = f"{span}-01", f"{span}-{calendar.monthrange(y, mo)[1]:02d}"
kinds = collections.defaultdict(set)
for i in inv: kinds[i["customer"]["external_id"]].add(bool(own(i, "issued")))
mixed = min((c for c, k in kinds.items() if len(k) == 2), default=probe)
mine = sorted(f"{i['number']}:{issued[i['lago_id']]}" for i in inv if i["customer"]["external_id"] == mixed)
json.dump({"differ": sum(issued[i["lago_id"]] != i["issuing_date"] for i in inv),
           "paid": sum(own(i, "paid") is not None for i in inv),
           "from": frm, "to": to, "inWindow": sum(frm <= issued[i["lago_id"]] <= to for i in inv),
           "mixed": "both clocks" if both else "one clock", "mixedId": mixed, "mixedDays": ",".join(mine)}, open(out, "w"))
PY
bt() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$BDF" "$1"; }
FROM=$(bt from) TO=$(bt to) MIXED_ID=$(bt mixedId)
echo "  window $FROM..$TO by the business's day ($(bt mixed)): $(bt inWindow) invoices; $(bt differ) whose own day is not Lago's; $(bt paid) with a paid day; customer $MIXED_ID on both clocks"
R=$(kg "MATCH (b:LagoBooks)-[:HAS_INVOICE]->(i:BillingInvoice) WHERE i.businessIssuedOn <> i.issuedOn RETURN count(i) AS n")
check "invoices whose business issue day is not Lago's" "$(bt differ)" "$(kans "$R" 'print(d["rows"][0]["n"])')"
R=$(kg "MATCH (b:LagoBooks)-[:HAS_INVOICE]->(i:BillingInvoice) WHERE i.businessPaidOn IS NOT NULL RETURN count(i) AS n")
check "invoices with a business paid day" "$(bt paid)" "$(kans "$R" 'print(d["rows"][0]["n"])')"
R=$(kg "MATCH (b:LagoBooks)-[:HAS_INVOICE]->(i:BillingInvoice) WHERE i.businessIssuedOn >= '$FROM' AND i.businessIssuedOn <= '$TO' RETURN count(i) AS n")
check "invoices issued in the window, by the business's day" "$(bt inWindow)" "$(kans "$R" 'print(d["rows"][0]["n"])')"
V=$(view LagoInvoicesIssued "{\"issuedFrom\":\"$FROM\",\"issuedTo\":\"$TO\",\"limit\":100000}")
check "view: invoices issued in the window, by the business's day" "$(bt inWindow)" "$(vans "$V" 'print(len(d["data"]))')"
# Every business-dated window reads the same shared copy of the book (HAS_INVOICE_COPY), so a second
# window with other filters, asked straight after, is answered from that one read with no call.
V=$(view LagoUnpaidInvoices "{\"issuedFrom\":\"$FROM\",\"issuedTo\":\"$TO\",\"paymentStatus\":\"failed\",\"limit\":100000}")
check "view: a second business-dated window, other filters, reads the shared book" "0" "$(vcalls "$V")"
V=$(view LagoPaymentStatusCounts "{\"issuedFrom\":\"$FROM\",\"issuedTo\":\"$TO\"}")
check "view: payment status counts over the window reconcile, from the shared book" "$(bt inWindow):0" "$(vans "$V" 'print(sum(r["invoices"] for r in d["data"]))'):$(vcalls "$V")"
V=$(view LagoCustomerInvoices "$(jargs customer "$MIXED_ID")")
check "view: one customer's invoices carry the business's issue day, on both clocks" "$(bt mixedDays)" "$(vans "$V" 'print(",".join(sorted(r["invoice"] + ":" + r["issuedOn"] for r in d["data"])))')"
rm -f "$BDF"

echo "== Ls: one customer's subscriptions, and names on subscription rows =="
# Truth from Lago: the probe customer's subscriptions in every status, each plan's name from the
# plans list, and every customer's name for the rows of one status.
SBF=$(mktemp)
LAGO="$LAGO" python3 - "$PROBE_ID" "$SBF" <<'PY'
import json, os, sys, urllib.request
probe, out = sys.argv[1], sys.argv[2]
def every(path, name):
    page = 1
    while page:
        req = urllib.request.Request(f"{os.environ['LAGO']}/api/v1{path}&per_page=200&page={page}", headers={"Authorization": "Bearer " + os.environ["LAGO_API_KEY"]})
        d = json.load(urllib.request.urlopen(req)); yield from d[name]; page = d["meta"].get("next_page")
ALL = "status[]=active&status[]=pending&status[]=canceled&status[]=terminated&status[]=incomplete"
plans = {p["code"]: p["name"] for p in every("/plans?", "plans")}
names = {c["external_id"]: c["name"] for c in every("/customers?", "customers")}
mine = list(every(f"/subscriptions?external_customer_id={probe}&{ALL}", "subscriptions"))
active = list(every("/subscriptions?", "subscriptions"))
json.dump({"mine": ",".join(sorted(f"{s['external_id']}:{plans.get(s['plan_code'])}:{s['status']}" for s in mine)),
           "activeNamed": ",".join(sorted({f"{s['external_id']}:{names.get(s['external_customer_id'])}:{plans.get(s['plan_code'])}" for s in active}))},
          open(out, "w"))
PY
st() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$SBF" "$1"; }
V=$(view LagoCustomerSubscriptions "$(jargs customer "$PROBE_NAME")")
check "view: one customer's subscriptions, every status, with the plan's name" "$(st mine)" "$(vans "$V" 'print(",".join(sorted("%s:%s:%s" % (r["subscription"], r["plan"], r["status"]) for r in d["data"])))')"
V=$(view LagoSubscriptionsByStatus '{"status":"active","limit":100000}')
# Compared as one digest, not printed: the book's rows are thousands long.
check "view: subscriptions by status name their customer and plan" "$(st activeNamed | shasum | cut -c1-12)" "$(vans "$V" 'print(",".join(sorted({"%s:%s:%s" % (r["subscription"], r["customer"], r["plan"]) for r in d["data"]})))' | shasum | cut -c1-12)"
rm -f "$SBF"

echo "== Lr: a renewal is the next period START, by the anniversary rule, as of a day =="
# Truth, two ways. Lago's own current period (asked today, at Lago's clock) for every active
# subscription: the view's period as of today must BE Lago's, and its renewal the second after
# Lago's period end. And the anniversary rule, computed here independently, for a subscription
# anchored on the latest day of the month the book has (the 31st where one exists), as of the days
# around a month too short for it: the clamp is where a renewal date goes wrong.
LRF=$(mktemp)
LAGO="$LAGO" python3 - "$LRF" <<'PY'
import json, os, sys, calendar, collections, datetime as dt, urllib.request
out = sys.argv[1]
def every(path, name):
    page = 1
    while page:
        req = urllib.request.Request(f"{os.environ['LAGO']}/api/v1{path}&per_page=200&page={page}", headers={"Authorization": "Bearer " + os.environ["LAGO_API_KEY"]})
        d = json.load(urllib.request.urlopen(req)); yield from d[name]; page = d["meta"].get("next_page")
def ts(v): return dt.datetime.fromisoformat(v.replace("Z", "+00:00"))
plans = {p["code"]: p for p in every("/plans?", "plans")}
customers = list(every("/customers?", "customers"))
names = collections.Counter(c["name"] for c in customers)
byid = {c["external_id"]: c for c in customers}
subs = list(every("/subscriptions?", "subscriptions"))
def lago(s):  # Lago's current period, as days: its start, its end, and the next period's start
    end = ts(s["current_billing_period_ending_at"])
    return ts(s["current_billing_period_started_at"]).date(), end.date(), (end + dt.timedelta(seconds=1)).date()
# Every customer's earliest renewal per currency, from Lago's own periods.
nxt = {}
for s in subs:
    k = (s["external_customer_id"], s["plan_amount_currency"]); r = str(lago(s)[2])
    nxt[k] = min(nxt.get(k, r), r)
# The probe: an anniversary-billed monthly subscription on the latest anchor day, whose customer's
# name is unique and who has one active subscription, so the view's one active row is it.
active = collections.Counter(s["external_customer_id"] for s in subs)
def ok(s):
    c = byid.get(s["external_customer_id"])
    return (c is not None and names[c["name"]] == 1 and active[s["external_customer_id"]] == 1
            and s["billing_time"] == "anniversary" and plans[s["plan_code"]]["interval"] == "monthly")
s = sorted((s for s in subs if ok(s)), key=lambda s: (-ts(s["subscription_at"]).day, s["external_id"]))[0]
start = ts(s["subscription_at"]).date(); D = start.day
def addm(n):  # the n-th monthly period start: the anchor day, or the month's last when it is shorter
    y, m = divmod(start.month - 1 + n, 12); y += start.year; m += 1
    return dt.date(y, m, min(D, calendar.monthrange(y, m)[1]))
def period(asof):
    starts = [addm(i) for i in range(0, 12 * (asof.year - start.year + 2))]
    cur = max(d for d in starts if d <= asof); nx = min(d for d in starts if d > asof)
    return f"{cur}:{nx - dt.timedelta(days=1)}:{nx}"
# The first month after the start too short for the anchor day (any month when the anchor is the
# 28th or earlier), asked the day before it begins, on its 1st, and on its last day.
def short(i):
    y, m = divmod(start.month - 1 + i, 12); y += start.year; m += 1
    return calendar.monthrange(y, m)[1] < D
i = next((i for i in range(1, 40) if short(i)), 1)
first = addm(i).replace(day=1); last = first.replace(day=calendar.monthrange(first.year, first.month)[1])
before = first - dt.timedelta(days=1)
cur = lago(s)
json.dump({"probe": byid[s["external_customer_id"]]["name"], "probeId": s["external_customer_id"], "probeSub": s["external_id"], "anchorDay": D,
           "today": f"{cur[0]}:{cur[1]}:{cur[2]}",
           "before": str(before), "beforeWant": period(before), "inShort": str(first), "inShortWant": period(first),
           "onShortEnd": str(last), "onShortEndWant": period(last),
           "nextRenewals": ",".join(f"{c}:{k}:{d}" for (c, k), d in sorted(nxt.items()))}, open(out, "w"))
PY
rt() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$LRF" "$1"; }
RPROBE=$(rt probe)
echo "  probe '$RPROBE' (subscription $(rt probeSub), anchored on day $(rt anchorDay)); Lago's current period and next start: $(rt today)"
per() { vans "$1" 'r=[r for r in d["data"] if r["status"] == "active"][0]; print("%s:%s:%s" % (r["periodStart"], r["periodEnd"], r["renewsOn"]))'; }
V=$(view LagoCustomerSubscriptions "$(jargs customer "$RPROBE")")
check "view: as of today, the period is Lago's own and the renewal the next period's start" "$(rt today)" "$(per "$V")"
for when in before inShort onShortEnd; do
  D=$(rt $when)
  V=$(view LagoCustomerSubscriptions "$(jargs customer "$RPROBE" asOf "$D")")
  check "view: as of $D, period and renewal by the anniversary rule" "$(rt ${when}Want)" "$(per "$V")"
done
# The same rule through the customer's method, as a code-mode script calls it: renewals({from})
# gives the period `from` falls in and the renewal after it, today and around the short month.
if [ -z "${SKIP_CODE_MODE:-}" ]; then
  RM=$(LRF="$LRF" APPLIANCE="$APPLIANCE" python3 - <<'PY'
import base64, json, os, urllib.request
t = json.load(open(os.environ["LRF"]))
url = os.environ["APPLIANCE"] + os.environ.get("MCP_PATH", "/mcp/chat")
auth = ("Bearer " + os.environ["TOKEN"]) if os.environ.get("TOKEN") else "Basic " + base64.b64encode(os.environ["AUTH"].encode()).decode()
H = {"Authorization": auth, "Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
def post(body, sid=None):
    r = urllib.request.urlopen(urllib.request.Request(url, json.dumps(body).encode(), dict(H, **({"Mcp-Session-Id": sid} if sid else {}))), timeout=300)
    return r.headers.get("Mcp-Session-Id"), r.read().decode()
script = """
const { c } = (await gateway.kg.query({ cypher: 'MATCH (c:LagoCustomer {externalId: $x}) RETURN c', params: JSON.stringify({ x: ID }) })).rows[0];
const out = {};
for (const [k, from] of Object.entries(DAYS)) {
  const p = (await c.renewals(from ? { from } : {})).periods.find((p) => p.subscription === SUB);
  out[k] = p ? p.periodStart + ':' + p.periodEnd + ':' + p.renewsOn : 'none';
}
return out;
""".replace("ID", json.dumps(t["probeId"])).replace("SUB", json.dumps(t["probeSub"])).replace(
    "DAYS", json.dumps({"today": "", "before": t["before"], "inShort": t["inShort"], "onShortEnd": t["onShortEnd"]}))
sid, _ = post({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "realm-lago-verify", "version": "1"}}})
post({"jsonrpc": "2.0", "method": "notifications/initialized"}, sid)
_, out = post({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "code_mode", "arguments": {"script": script}}}, sid)
text = ""
for line in out.splitlines():
    if line.startswith("data:"):
        d = json.loads(line[5:])
        text += "".join(c.get("text") or "" for c in d.get("result", {}).get("content", [])) + (str(d["error"]) if "error" in d else "")
i = text.find("\n{"); body = text[i + 1:] if i >= 0 else text[text.find("{"):]
body = body[:body.find("\n[Data notes")] if "\n[Data notes" in body else body
try: print(json.dumps(json.loads(body, strict=False)))
except ValueError: print(json.dumps({"error": text[:300]}))
PY
)
  rmv() { printf '%s' "$RM" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get(sys.argv[1], "unreadable: " + json.dumps(d)[:200]))' "$1"; }
  check "method: as of today, renewals() gives Lago's period and the next period's start" "$(rt today)" "$(rmv today)"
  for when in before inShort onShortEnd; do
    check "method: as of $(rt $when), renewals() gives the period and renewal by the anniversary rule" "$(rt ${when}Want)" "$(rmv $when)"
  done
else
  echo "  SKIP the code door: unset SKIP_CODE_MODE to check renewals() against the same days"
fi
V=$(view LagoRecurringRevenue '{"limit":100000}')
# Compared as one digest: one entry per customer and currency, thousands long.
check "view: every customer's next renewal is the earliest next period start Lago reports" "$(rt nextRenewals | shasum | cut -c1-12)" "$(vans "$V" 'print(",".join(sorted("%s:%s:%s" % (r["customerExternalId"], r["currency"], r["nextRenewal"]) for r in d["data"])))' | shasum | cut -c1-12)"
rm -f "$LRF"

echo "== Lb: the subscription an invoice bills =="
# Truth: Lago's single-invoice read, for each invoice of the customer Ld found billed on both
# clocks: its subscription invoices bill a subscription and its one-off invoices bill none.
LBF=$(mktemp)
LAGO="$LAGO" python3 - "$MIXED_ID" "$LBF" <<'PY'
import json, os, sys, urllib.request
probe, out = sys.argv[1], sys.argv[2]
def get(path):
    return json.load(urllib.request.urlopen(urllib.request.Request(os.environ["LAGO"] + "/api/v1" + path, headers={"Authorization": "Bearer " + os.environ["LAGO_API_KEY"]})))
inv = get(f"/invoices?status=finalized&external_customer_id={probe}&per_page=200")["invoices"]
links = []
for i in inv:
    subs = get("/invoices/" + i["lago_id"])["invoice"].get("subscriptions") or []
    links += [f"{i['number']}:{s['external_id']}" for s in subs] or [f"{i['number']}:None"]
json.dump({"links": ",".join(sorted(links))}, open(out, "w"))
PY
R=$(kg "MATCH (b:LagoBooks)-[:HAS_INVOICE]->(i:BillingInvoice) WHERE i.customerExternalId = '$MIXED_ID' OPTIONAL MATCH (i)-[:BILLED_FOR]->(s:BillingSubscription) RETURN i.number AS invoice, s.externalId AS subscription")
check "one customer's invoices reach the subscriptions they bill" "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["links"])' "$LBF")" "$(kans "$R" 'print(",".join(sorted("%s:%s" % (r["invoice"], r["subscription"]) for r in d["rows"])))')"
rm -f "$LBF"

if [ -z "$SKIP_ACCOUNT_JOIN" ]; then
  echo "== L3: an account the CRM knows reaches what billing knows =="
  # Accounts exist once a CRM realm's customers have been read; read them.
  kg "MATCH (b:OdooBook)-[:HAS_CUSTOMER]->(c:OdooCustomer) RETURN count(c) AS n" >/dev/null
  # The books' customers are swept first, so BILLED_AS rides them (ridesHub) at any book size.
  BILLED=$(kg "MATCH (b:LagoBooks)-[:HAS_CUSTOMER]->(c:BillingCustomer) MATCH (a:CustomerAccount)-[:BILLED_AS]->(c) RETURN count(DISTINCT a) AS n" | n)
  if [ "$BILLED" -gt 0 ]; then echo "  ok   accounts joined to a billing customer = $BILLED (non-zero)"
  else echo "  FAIL accounts joined to a billing customer: 0 — the cross-realm join is not there"; fail=1; fi
  # Exactness: every link is the SAME company. Lago's search is a substring match.
  WRONG=$(kg "MATCH (b:LagoBooks)-[:HAS_CUSTOMER]->(c:BillingCustomer) MATCH (a:CustomerAccount)-[:BILLED_AS]->(c) WHERE NOT toLower(c.url) CONTAINS a.accountKey RETURN count(c) AS n" | n)
  check "billing customers linked to an account that is not theirs" "0" "$WRONG"
fi

echo "== the write verbs, against a disposable Lago =="
# Opt-in: it starts and removes a second Lago in Docker, which takes a minute and some memory.
if [ "$VERIFY_WRITES" = 1 ]; then
  sh "$(dirname "$0")/verify-writes.sh" || fail=1
else
  echo "  SKIP: set VERIFY_WRITES=1 to exercise the write verbs"
fi

[ $fail -eq 0 ] && echo "ALL CHECKS PASS" || { echo "SOME CHECKS FAILED"; exit 1; }
