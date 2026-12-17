#!/usr/bin/env python3
"""A stand-in Lago: a real book, plus the records a filter exists to leave out.

A live book can hold only active subscriptions and finalized invoices, and then a view that forgets a filter
and one that has it give the same answer. This serves the book read from a real Lago with some subscriptions
ended, pending or canceled, some invoices drafted or voided, two customers of one name, weekly, quarterly,
semiannual and calendar billing, and more than 200 customers found by one domain. It answers the listings the
realm reads, with the filters as producers/lago.yml records them from Lago's source, quirks included.

  LAGO=http://127.0.0.1:3200 LAGO_API_KEY=... python3 tests/stub_lago.py 3299

It takes GET and nothing else. Point a COPY of the realm at it (the server URL in apis/lago.json), and
tests/accuracy.py at the same address.
"""
import http.server, json, os, sys, urllib.parse, urllib.request

SRC = os.environ.get("LAGO", "http://127.0.0.1:3200") + "/api/v1"
STATUSES = ("active", "pending", "canceled", "terminated", "incomplete")


def every(path, key, query=""):
    out, page = [], 1
    while True:
        req = urllib.request.Request(f"{SRC}{path}?per_page=200&page={page}{query}", headers={"Authorization": "Bearer " + os.environ["LAGO_API_KEY"]})
        got = json.load(urllib.request.urlopen(req))[key]
        out += got
        if len(got) < 200:
            return out
        page += 1


customers, plans, invoices = every("/customers", "customers"), every("/plans", "plans"), every("/invoices", "invoices")
subs = every("/subscriptions", "subscriptions", "".join("&status[]=" + s for s in STATUSES))

for n, s in enumerate(sorted(subs, key=lambda s: s["external_id"])):
    day = "2026-%02d-%02dT09:00:00Z" % (n % 11 + 1, n % 27 + 1)
    if n % 40 == 1: s.update(status="terminated", terminated_at=day)
    if n % 40 == 2: s.update(status="canceled", canceled_at=day, started_at=None, cancellation_reason="manual")
    if n % 40 == 3: s.update(status="pending", started_at=None, subscription_at="2027-01-31T00:00:00Z")
    if n % 400 == 4: s.update(status="incomplete", started_at=None)
    if n % 40 == 5: s.update(billing_time="calendar")
    if n % 40 == 6: s.update(ending_at="2027-01-15T00:00:00Z")
    if n % 40 == 7: s.update(subscription_at="2025-08-31T00:00:00Z")
used = sorted({s["plan_code"] for s in subs}, key=lambda c: -sum(s["plan_code"] == c for s in subs))
for code, interval in zip(used[1:], ("weekly", "quarterly", "semiannual", "monthly")):
    next(p for p in plans if p["code"] == code)["interval"] = interval
for n, i in enumerate(sorted(invoices, key=lambda i: i["number"])):
    state = {1: "draft", 2: "voided", 3: "failed", 4: "pending"}.get(n % 30) if n % 30 < 3 or n % 300 < 5 else None
    if state: i["status"] = state
# Two customers of one name, and a domain whose search finds more than a page, its own customer last.
a, b = customers[10], customers[20]
for i in invoices:
    if i["customer"]["external_id"] == b["external_id"]: i["customer"]["name"] = a["name"]
b["name"] = a["name"]
filler = [dict(customers[0], lago_id=f"stub-{n}", external_id=f"stub_{n}", name=f"Quayside Filler {n}", legal_name=None, email=f"billing@n{n}.quayside.example",
               url=f"https://n{n}.quayside.example", slug=f"STUB-{n}", created_at="2026-12-01T00:00:00Z") for n in range(250)]
customers = filler + customers + [dict(customers[0], lago_id="stub-own", external_id="stub_own", name="Quayside", legal_name=None, email="ap@quayside.example",
                                       url="https://www.quayside.example/", slug="STUB-OWN", created_at="2020-01-01T00:00:00Z")]
invoices.sort(key=lambda i: (i["issuing_date"], i["created_at"], i["lago_id"]), reverse=True)
has = lambda term, *texts: any(term.lower() in (t or "").lower() for t in texts)


def listing(path, q):
    one = lambda k: q.get(k, [None])[0]
    term = one("search_term")
    if path == "/customers":
        return "customers", [c for c in customers if (not term or has(term, c["name"], c.get("legal_name"), c["external_id"], c["email"])) and one("external_id") in (None, c["external_id"])]
    if path == "/plans":
        return "plans", plans
    if path == "/subscriptions":
        want = q.get("status[]") or ["active"]                       # absent, or a scalar status=: the active ones
        want = want if all(w in STATUSES for w in want) else STATUSES  # one unknown word drops the filter
        return "subscriptions", [s for s in subs if s["status"] in want and one("external_customer_id") in (None, s["external_customer_id"]) and one("external_id") in (None, s["external_id"])
                                 and one("plan_code") in (None, s["plan_code"]) and one("currency") in (None, s["plan_amount_currency"])]
    if path == "/invoices":
        return "invoices", [i for i in invoices if one("status") in (None, i["status"]) and one("payment_status") in (None, i["payment_status"]) and one("currency") in (None, i["currency"])
                            and one("invoice_type") in (None, i["invoice_type"]) and one("external_customer_id") in (None, i["customer"]["external_id"])
                            and (one("issuing_date_from") or "") <= i["issuing_date"] <= (one("issuing_date_to") or "9")
                            and (one("payment_overdue") is None or i["payment_overdue"] == (one("payment_overdue") == "true"))
                            and (not term or has(term, i["number"], i["customer"]["name"], i["customer"]["external_id"], i["customer"]["email"]))]
    return None, None


class Stub(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    log_message = lambda *_: None

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        path, q = url.path.removeprefix("/api/v1"), urllib.parse.parse_qs(url.query)
        key, found = listing(path, q)
        code, body = 404, {"status": 404, "code": "not_found"}
        if key:
            size, page = int(q.get("per_page", ["20"])[0]), int(q.get("page", ["1"])[0])
            last = -(-len(found) // size)
            code, body = 200, {key: found[(page - 1) * size: page * size], "meta": {"current_page": page, "next_page": page + 1 if page < last else None, "total_pages": last, "total_count": len(found)}}
        elif path.startswith("/plans/"):
            plan = next((p for p in plans if p["code"] == urllib.parse.unquote(path[7:])), None)
            code, body = (200, {"plan": plan}) if plan else (code, body)
        raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(raw)))
        self.end_headers(); self.wfile.write(raw)


print(f"stub Lago on {sys.argv[1]}: {len(customers)} customers, {len(subs)} subscriptions, {len(invoices)} invoices", flush=True)
http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Stub).serve_forever()
