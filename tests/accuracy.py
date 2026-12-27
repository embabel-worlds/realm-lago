#!/usr/bin/env python3
"""Every view of realm-lago against Lago itself: does it say what is true, and what it leaves out?

The expected rows are computed here from Lago's whole listings (customers, plans, subscriptions in every
status, invoices in every status) and from what each view's DESCRIPTION promises. Exits nonzero on any
difference. verify.sh checks figures and their cost; this checks what a caller is TOLD: that a list cut at
its limit says so, that a tie at the limit is named, which day an answer is as of, that a customer nobody
has heard of is answered "none" in words, and that a similarly named one never stands in for it.

  LAGO=http://127.0.0.1:3200 LAGO_API_KEY=... APPLIANCE=http://127.0.0.1:11043 AUTH=user:pass \\
  python3 tests/accuracy.py [only-these-sections ...]

LAGO may be tests/stub_lago.py, which serves the same book with drafts, voided invoices, ended
subscriptions and crowded searches added: what a live book often lacks, and a filter is only proven by the
records it leaves out. TRUTH=<file> keeps what was read for an hour. It only reads, one request at a time.
"""
import base64, calendar, collections, datetime, json, os, re, sys, time, urllib.error, urllib.request

LAGO = os.environ.get("LAGO", "http://127.0.0.1:3200") + "/api/v1"
APP = os.environ.get("APPLIANCE", "http://127.0.0.1:11043") + "/api/v1"
AUTH = "Basic " + base64.b64encode(os.environ["AUTH"].encode()).decode()
ONLY = set(sys.argv[1:])
SUFFIXES = ("AB", "Ltd", "Inc", "GmbH", "Pty", "SA", "Group", "Holdings")
STATUSES = ("active", "pending", "canceled", "terminated", "incomplete")
checks = failures = 0
cost = collections.defaultdict(lambda: [0, 0, 0])


def check(what, want, got):
    global checks, failures
    checks += 1
    if want == got:
        return
    failures += 1
    short = lambda v: (lambda s: s if len(s) < 260 else s[:260] + "…")(json.dumps(v, ensure_ascii=False, default=str))
    print(f"  FAIL {what}\n         want {short(want)}\n         got  {short(got)}")


def section(name):
    if ONLY and name not in ONLY:
        return False
    print(f"== {name} ==")
    return True


def every(path, key, query=""):
    out, page = [], 1
    while True:
        req = urllib.request.Request(f"{LAGO}{path}?per_page=200&page={page}{query}", headers={"Authorization": "Bearer " + os.environ["LAGO_API_KEY"]})
        got = json.load(urllib.request.urlopen(req))
        out += got[key]
        if len(got[key]) < 200:
            return out
        page += 1


def truth():
    path = os.environ.get("TRUTH")
    if path and os.path.exists(path) and time.time() - os.path.getmtime(path) < 3600:
        return json.load(open(path))
    got = {"customers": every("/customers", "customers"), "plans": every("/plans", "plans"), "invoices": every("/invoices", "invoices"),
           "subscriptions": every("/subscriptions", "subscriptions", "".join("&status[]=" + s for s in STATUSES))}
    if path:
        json.dump(got, open(path, "w"))
    return got


def view(called, /, **args):
    """The view's rows, as a caller gets them. A refusal is {"refused": why} and no rows."""
    req = urllib.request.Request(f"{APP}/views/{called}/invoke", data=json.dumps({"args": args}).encode(), method="POST",
                                 headers={"Authorization": AUTH, "Content-Type": "application/json"})
    try:
        got = json.load(urllib.request.urlopen(req))
    except urllib.error.HTTPError as e:
        return {"refused": e.read().decode()[:400], "rows": [], "text": ""}
    if got.get("error") or not isinstance(got.get("data"), list):
        return {"refused": str(got.get("error") or got)[:400], "rows": [], "text": ""}
    m = got.get("metrics") or {}
    cost[called][0] += 1; cost[called][1] += m.get("externalCalls") or 0; cost[called][2] += m.get("durationMs") or 0
    doubt = [got[k] for k in ("reason", "incomplete") if got.get(k)] + ([got["outcome"]] if got.get("outcome") == "PARTIAL" else [])
    if doubt:
        print(f"  note {called} {args}: {doubt}")
    return {"rows": got["data"], "text": json.dumps(got, ensure_ascii=False)}


def col(rows, *names):
    return [r.get(names[0]) if len(names) == 1 else [r.get(n) for n in names] for r in rows]


cents = lambda v: None if v is None else round(v * 100)
TODAY = datetime.date.today().isoformat()
T = truth()
CUSTOMERS = {c["external_id"]: c for c in T["customers"]}
PLANS = {p["code"]: p for p in T["plans"]}
INVOICES = [{"number": i["number"], "state": i["status"], "paid": i["payment_status"], "id": i["customer"]["external_id"], "name": i["customer"]["name"],
             "currency": i["currency"], "total": i["total_amount_cents"], "type": i["invoice_type"], "issued": i["issuing_date"], "due": i["payment_due_date"],
             "owed": i["total_due_amount_cents"] if i["status"] == "finalized" and i["payment_status"] != "succeeded" else 0} for i in T["invoices"]]
BILLS = [i for i in INVOICES if i["state"] == "finalized"]
UNPAID = [i for i in BILLS if i["paid"] != "succeeded"]
SUBS = T["subscriptions"]
ACTIVE = [s for s in SUBS if s["status"] == "active"]
IDS = collections.defaultdict(list)
for cid, c in CUSTOMERS.items():
    IDS[c["name"]].append(cid)
letters = lambda s: "".join(ch for ch in (s or "").lower() if ch.isalnum())
KEYS = {letters(n) for n in IDS}
spread = lambda xs, n: xs[:: max(1, len(xs) // n)][:n]
by_text_desc = lambda s: [-ord(c) for c in s or ""]

# ---- names, found on the books ----
longer = collections.defaultdict(list)
for n in sorted(IDS):
    for m in (n.rsplit(" ", 1)[0], " ".join(n.split(" ")[:2])):
        if m != n and n not in longer[m]:
            longer[m].append(n)
EXACT_WITH_NEAR = spread([n for n in sorted(longer) if n in IDS], 10)
EXACT_ALONE = spread([n for n in sorted(IDS) if n not in longer and n.rsplit(" ", 1)[0] not in IDS], 10)
MANY = [CUSTOMERS[i]["name"] for i, _ in collections.Counter(i["id"] for i in INVOICES).most_common(4)]
ENDED = spread(sorted({CUSTOMERS[s["external_customer_id"]]["name"] for s in SUBS if s["status"] != "active"}), 6)
NOT_BILLS = spread(sorted({i["name"] for i in INVOICES if i["state"] != "finalized"}), 6)
SHARED = [n for n, ids in sorted(IDS.items()) if len(ids) > 1][:3]
PRESENT = list(dict.fromkeys(EXACT_WITH_NEAR + EXACT_ALONE + MANY + ENDED + NOT_BILLS + SHARED))
NONE_ONE_NEAR = spread([n for n in sorted(longer) if letters(n) not in KEYS and len(longer[n]) == 1 and " " in n], 10)
NONE_MANY_NEAR = spread([n for n in sorted(longer) if letters(n) not in KEYS and len(longer[n]) > 1 and " " in n], 10)
NONE_SHORTER_NEAR = [m for n in EXACT_WITH_NEAR for m in [next(f"{n} {s}" for s in SUFFIXES if letters(f"{n} {s}") not in KEYS)]]
MISSING = NONE_ONE_NEAR + NONE_MANY_NEAR + NONE_SHORTER_NEAR + ["Zzyzx Quuxworks", "Nobody Has This Name 4711"]
retyped = lambda name: [name.lower(), name.upper(), name.replace(" ", "  "), name.replace(" ", "-"), f" {name}. "]


def says_none(what, got, asked, words):
    """The caller is told, in words and first, that nobody has the name, and is handed nobody else."""
    first = got["rows"][0] if got["rows"] else {}
    check(f"{what}: says there is none of that name", True, bool(first) and words in (first.get("note") or "") and asked in first["note"])
    check(f"{what}: says how to look for similar names, and not that there are any", True, "similar: true" in (first.get("note") or ""))
    check(f"{what}: echoes what was asked, and the words come before the empty columns", [asked, ["askedFor", "note"]], [first.get("askedFor"), list(first)[:2]])
    check(f"{what}: gives no customer, id, invoice or subscription", [],
          [v for r in got["rows"] for k in ("customer", "customerExternalId", "invoice", "subscription", "email", "website") for v in [r.get(k)] if v])


def no_neighbour(what, got, asked):
    check(f"{what}: no other customer's name or id anywhere in the answer", [],
          sorted({x for i, c in CUSTOMERS.items() for x in (i, c["name"]) if f'"{x}"' in got["text"] and letters(x) != letters(asked)}))


# ---- renewals, by the anniversary rule, written from the description ----

def add_months(anchor, n):
    y, m = divmod(anchor.year * 12 + anchor.month - 1 + n, 12)
    return datetime.date(y, m + 1, min(anchor.day, calendar.monthrange(y, m + 1)[1]))


def period(sub, as_of):
    """(first day, last day, renewal) of the period as_of falls in."""
    start, plan = datetime.date.fromisoformat(sub["subscription_at"][:10]), PLANS[sub["plan_code"]]
    months = {"monthly": 1, "quarterly": 3, "semiannual": 6, "yearly": 12}.get(plan["interval"])
    anchor = start if sub["billing_time"] != "calendar" else datetime.date(1970, 1, 5) if not months else datetime.date(start.year, 1, 1)
    at = lambda n: add_months(anchor, months * n) if months else anchor + datetime.timedelta(days=7 * n)
    n = 0
    while at(n) <= as_of or at(n) <= start:
        n += 1
    renews = at(n)
    began = None if as_of < start else max([start] + [at(k) for k in range(n) if at(k) <= as_of])
    last = renews - datetime.timedelta(days=1)
    ends = (sub["ending_at"] or "9999")[:10]
    return [str(began) if began else None, str(last) if began else None, str(renews) if str(renews) <= ends else None]


PER_YEAR = {"weekly": 52, "monthly": 12, "quarterly": 4, "semiannual": 2, "yearly": 1}

print(f"Lago: {len(CUSTOMERS)} customers, {len(INVOICES)} invoices {dict(collections.Counter(i['state'] for i in INVOICES))}, "
      f"{len(SUBS)} subscriptions {dict(collections.Counter(s['status'] for s in SUBS))}; today is {TODAY}")
print(f"names asked: {len(PRESENT)} present ({len(SHARED)} shared by two customers), {len(MISSING)} missing")

if section("LagoUnpaidInvoices"):
    rank = lambda xs: sorted(xs, key=lambda i: (-i["owed"], i["currency"], i["number"]))
    for args in ({}, {"paymentStatus": "failed"}, {"paymentStatus": "pending"}, {"currency": "GBP"}, {"overdueOnly": True}, {"issuedFrom": "2026-11-14", "issuedTo": "2026-11-20"},
                 {"overdueOnly": True, "asOf": "2026-11-20"}, {"limit": 1}, {"limit": 7}, {"limit": 100000}, {"currency": "EUR", "limit": 100000}):
        as_of = args.get("asOf", TODAY)
        want = rank(i for i in UNPAID if args.get("paymentStatus") in (None, i["paid"]) and args.get("currency") in (None, i["currency"])
                    and (not args.get("overdueOnly") or i["due"] < as_of) and args.get("issuedFrom", "") <= i["issued"] <= args.get("issuedTo", "9"))
        rows, n = view("LagoUnpaidInvoices", **args)["rows"], args.get("limit", 100)
        check(f"{args}: the largest unpaid, in order", [[i["number"], i["name"], i["owed"], i["currency"], i["paid"]] for i in want[:n]],
              [[r.get("invoice"), r.get("customer"), cents(r.get("amountDue")), r.get("currency"), r.get("paymentStatus")] for r in rows])
        check(f"{args}: overdue is past due as of the day the row shows", [[i["due"] < as_of, as_of] for i in want[:n]], col(rows, "overdue", "asOf"))
        check(f"{args}: says {len(want)} match, and how many tie with the last but are left out",
              {(len(want), sum(i["owed"] == want[:n][-1]["owed"] for i in want[n:]))} if want else set(), {tuple(x) for x in col(rows, "invoicesInAll", "tiedButNotListed")})
    check("a payment status that is not unpaid is refused", True, "refused" in view("LagoUnpaidInvoices", paymentStatus="succeeded"))

if section("LagoFindCustomer"):
    for name in PRESENT:
        got = view("LagoFindCustomer", name=name)
        check(f"{name!r}: that customer alone", sorted([True, name, i, None] for i in IDS[name]), sorted(col(got["rows"], "exactName", "customer", "customerExternalId", "similarCustomer")))
    for name in EXACT_ALONE[:3]:
        for typed in retyped(name) + IDS[name] + [CUSTOMERS[i]["email"] for i in IDS[name] if CUSTOMERS[i].get("email")]:
            check(f"{typed!r} is {name!r}", [[True, name]], col(view("LagoFindCustomer", name=typed)["rows"], "exactName", "customer"))
    for name in MISSING:
        got = view("LagoFindCustomer", name=name)
        says_none(repr(name), got, name, "NO CUSTOMER NAMED"); no_neighbour(repr(name), got, name)
        check(f"{name!r}: one row", 1, len(got["rows"]))
    for name in spread(NONE_MANY_NEAR, 3) + NONE_SHORTER_NEAR[:3]:
        rows = view("LagoFindCustomer", name=name, similar=True, limit=100000)["rows"]
        words = [name.lower()] + [w.lower() for w in name.split(" ") if len(w) > 2]
        found = {n for n, ids in IDS.items() for i in ids if any(w in " ".join(str(CUSTOMERS[i].get(k) or "") for k in ("name", "legal_name", "external_id", "email")).lower() for w in words)}
        check(f"{name!r} similar: every name a word of it finds", sorted(found), sorted(filter(None, col(rows, "similarCustomer"))))
        check(f"{name!r} similar: none with an id, each said to be another customer", True,
              len(rows) > 1 and all(r.get("customerExternalId") is None and "different customer" in str(r.get("note")) for r in rows[1:]))

if section("LagoCustomerInvoices"):
    def expect(name, args):
        for i in sorted(IDS[name]):
            mine = [x for x in INVOICES if x["id"] == i]
            state, paid = args.get("invoiceStatus", "finalized"), args.get("paymentStatus", "")
            kept = [x for x in mine if state in ("all", x["state"]) and (paid in ("", x["paid"]) or paid == "unpaid" and x["paid"] != "succeeded")
                    and args.get("issuedFrom", "") <= x["issued"] <= args.get("issuedTo", "9")]
            yield i, mine, sorted(kept, key=lambda x: (by_text_desc(x["issued"]), by_text_desc(x["number"])))

    for name in PRESENT:
        for args in ({}, {"paymentStatus": "unpaid"}, {"paymentStatus": "succeeded"}, {"invoiceStatus": "all"}, {"invoiceStatus": "voided"}, {"issuedFrom": "2026-11-14"}):
            if args and name not in MANY + ENDED + NOT_BILLS + SHARED:
                continue
            rows = view("LagoCustomerInvoices", customer=name, **args)["rows"]
            for i, mine, kept in expect(name, args):
                got, what = [r for r in rows if r.get("customerExternalId") == i], f"{name!r} {i} {args or ''}"
                if not mine:
                    continue
                check(f"{what}: exactly their invoices, in order", [[x["number"], x["state"], x["paid"], x["total"], x["owed"], x["issued"]] for x in kept],
                      [[r.get("invoice"), r.get("invoiceStatus"), r.get("paymentStatus"), cents(r.get("amount")), cents(r.get("amountDue")), r.get("issuedOn")] for r in got if r.get("invoice")])
                check(f"{what}: how many, what they owe together, for whom", [[len(kept), sum(y["owed"] for y in kept if y["currency"] == x["currency"]), name, name] for x in kept] or [[0, 0, name, name]],
                      [[r.get("invoices"), cents(r.get("stillOwed")), r.get("askedFor"), r.get("customer")] for r in got] if got and "stillOwed" in got[0] else None)
                left = len(mine) - len(kept)
                check(f"{what}: says {left} others were left out", str(left) if left else None, (re.search(r"left out by the filters[^:]*: (\d+)", str(got[0].get("note"))) or [0, None])[1] if got else "no row")
    for name in EXACT_ALONE[:3]:
        want = [x["number"] for i, _, kept in expect(name, {}) for x in kept]
        for typed in retyped(name) + IDS[name]:
            check(f"{typed!r} is {name!r}", want, col(view("LagoCustomerInvoices", customer=typed)["rows"], "invoice"))
    for name in MISSING:
        got = view("LagoCustomerInvoices", customer=name)
        says_none(repr(name), got, name, "NO INVOICE is made out to"); no_neighbour(repr(name), got, name)

if section("LagoInvoicesIssued"):
    days = sorted(i["issued"] for i in INVOICES)
    a, b = days[len(days) // 50], days[-len(days) // 50]
    for args in ({}, {"paymentStatus": "failed"}, {"currency": "GBP"}, {"invoiceType": "one_off"}, {"invoiceStatus": "all"}, {"invoiceStatus": "draft"}, {"invoiceStatus": "voided"}, {"limit": 100000}):
        for frm, to in ((a, b), (b, b)):
            want = sorted((i for i in INVOICES if frm <= i["issued"] <= to and args.get("invoiceStatus", "finalized") in ("all", i["state"]) and args.get("paymentStatus") in (None, i["paid"])
                           and args.get("currency") in (None, i["currency"]) and args.get("invoiceType") in (None, i["type"])), key=lambda i: (by_text_desc(i["issued"]), by_text_desc(i["number"])))
            rows = view("LagoInvoicesIssued", issuedFrom=frm, issuedTo=to, **args)["rows"]
            check(f"{frm}..{to} {args}: the newest, in order", [[i["number"], i["total"], i["state"]] for i in want[: args.get("limit", 500)]], [[r.get("invoice"), cents(r.get("amount")), r.get("invoiceStatus")] for r in rows])
            check(f"{frm}..{to} {args}: says {len(want)} match", {len(want)} if want else set(), set(col(rows, "invoicesInAll")))
    check("a window written as no date is refused, not answered 'none'", True, "refused" in view("LagoInvoicesIssued", issuedFrom="November 1", issuedTo=b))

if section("LagoReceivablesByCustomer"):
    for args in ({}, {"currency": "GBP"}, {"limit": 1}, {"limit": 10}, {"limit": 100000}):
        owes = collections.defaultdict(lambda: [0, 0, 0])
        for i in UNPAID:
            if args.get("currency") in (None, i["currency"]):
                row = owes[i["name"], i["id"], i["currency"]]; row[0] += 1; row[1] += i["paid"] == "failed"; row[2] += i["owed"]
        want, n = [[*k, *v] for k, v in sorted(owes.items(), key=lambda kv: (-kv[1][2], kv[0]))], args.get("limit", 50)
        rows = view("LagoReceivablesByCustomer", **args)["rows"]
        check(f"{args}: who owes most, in order", want[:n], [[r.get("customer"), r.get("customerExternalId"), r.get("currency"), r.get("unpaidInvoices"), r.get("failedInvoices"), cents(r.get("amountDue"))] for r in rows])
        check(f"{args}: says how many rows there are, and how many tie with the last but are left out", {(len(want), len({w[1] for w in want}), sum(w[5] == want[:n][-1][5] for w in want[n:]))},
              {tuple(x) for x in col(rows, "rowsInAll", "customersInAll", "tiedButNotListed")})

if section("LagoRecurringRevenue"):
    for args in ({}, {"asOf": "2026-10-31"}, {"limit": 3}, {"limit": 100000}):
        as_of, rev, n = args.get("asOf", TODAY), {}, args.get("limit", 50)
        for s in ACTIVE:
            c = CUSTOMERS[s["external_customer_id"]]; row = rev.setdefault((c["name"], c["external_id"], s["plan_amount_currency"]), [0, 0, []])
            row[0] += 1; row[1] += s["plan_amount_cents"] * PER_YEAR[PLANS[s["plan_code"]]["interval"]]; row[2].append(period(s, datetime.date.fromisoformat(as_of))[2] or "9")
        want = sorted(([*k, v[0], v[1], None if min(v[2]) == "9" else min(v[2])] for k, v in rev.items()), key=lambda w: (-w[4], w[:3]))
        total = collections.Counter()
        for w in want:
            total[w[2]] += w[4]
        rows = view("LagoRecurringRevenue", **args)["rows"]
        check(f"{args}: the largest, in order, with the next renewal", want[:n], [[r.get("customer"), r.get("customerExternalId"), r.get("currency"), r.get("activeSubscriptions"), cents(r.get("annualRecurring")), r.get("nextRenewal")] for r in rows])
        check(f"{args}: says as of which day, how many there are, how many tie, and the whole total per currency",
              sorted({(as_of, len(want), len({w[1] for w in want}), sum(w[4] == want[:n][-1][4] for w in want[n:]), w[2], total[w[2]]) for w in want[:n]}),
              sorted({(r.get("asOf"), r.get("rowsInAll"), r.get("customersInAll"), r.get("tiedButNotListed"), r.get("currency"), cents(r.get("totalAnnualRecurring"))) for r in rows}, key=str))

if section("LagoCustomerSubscriptions"):
    place = {"active": 0, "pending": 1, "incomplete": 2}
    for name in PRESENT:
        for args in ({}, {"asOf": "2026-10-31"}, {"asOf": "2027-02-28"}, {"status": "active"}, {"status": "terminated"}):
            if "status" in args and name not in MANY + ENDED + SHARED:
                continue
            as_of = args.get("asOf", TODAY)
            rows = view("LagoCustomerSubscriptions", customer=name, **args)["rows"]
            for i in sorted(IDS[name]):
                want = sorted((s for s in SUBS if s["external_customer_id"] == i and args.get("status") in (None, s["status"])),
                              key=lambda s: (place.get(s["status"], 3), by_text_desc(s["subscription_at"]), s["external_id"]))
                got, what = [r for r in rows if r.get("customerExternalId") == i], f"{name!r} {i} {args or ''}"
                check(f"{what}: each subscription, its plan's name and its period as of {as_of}",
                      [[s["external_id"], PLANS[s["plan_code"]]["name"], s["status"], *(period(s, datetime.date.fromisoformat(as_of)) if s["status"] == "active" else [None] * 3), s["plan_amount_cents"]] for s in want],
                      [[r.get("subscription"), r.get("plan"), r.get("status"), r.get("periodStart"), r.get("periodEnd"), r.get("renewsOn"), cents(r.get("amountPerPeriod"))] for r in got if r.get("subscription")])
                check(f"{what}: says how many, for whom and as of which day", [[len(want), name, name, as_of]] * max(1, len(want)), col(got, "subscriptions", "askedFor", "customer", "asOf"))
                if not want:
                    check(f"{what}: a customer with none says so", True, "has no" in str(got[0].get("note")) if got else False)
    for name in EXACT_ALONE[:3]:
        for typed in retyped(name) + IDS[name]:
            check(f"{typed!r} is {name!r}", {name}, set(col(view("LagoCustomerSubscriptions", customer=typed)["rows"], "customer")))
    for name in MISSING:
        got = view("LagoCustomerSubscriptions", customer=name)
        says_none(repr(name), got, name, "NO CUSTOMER NAMED"); no_neighbour(repr(name), got, name)

if section("LagoSubscriptionsByStatus"):
    for status in STATUSES:
        for limit in (None, 2, 100000):
            want = sorted((s for s in SUBS if s["status"] == status), key=lambda s: (by_text_desc(s["terminated_at"] or s["canceled_at"] or s["started_at"] or s["subscription_at"]), s["external_id"]))
            rows = view("LagoSubscriptionsByStatus", status=status, **({"limit": limit} if limit else {}))["rows"]
            check(f"{status} limit={limit or 'default'}: the latest, in order, with customer and plan named",
                  [[s["external_id"], CUSTOMERS[s["external_customer_id"]]["name"], PLANS[s["plan_code"]]["name"]] for s in want[: limit or 200]], col(rows, "subscription", "customer", "plan"))
            check(f"{status} limit={limit or 'default'}: says there are {len(want)}", {len(want)} if want else set(), set(col(rows, "subscriptionsInAll")))
    check("a status Lago does not have is refused, not answered 'none'", True, "refused" in view("LagoSubscriptionsByStatus", status="cancelled"))

if section("LagoPaymentStatusCounts"):
    for args in ({}, {"currency": "GBP"}, {"issuedFrom": "2026-11-14", "issuedTo": "2026-11-20"}, {"asOf": "2026-11-20"}):
        want, as_of = collections.defaultdict(lambda: [0, 0, 0, 0, 0]), args.get("asOf", TODAY)
        for i in BILLS:
            if args.get("currency") in (None, i["currency"]) and args.get("issuedFrom", "") <= i["issued"] <= args.get("issuedTo", "9"):
                row = want[i["paid"], i["currency"]]; row[0] += 1; row[1] += i["total"]; row[2] += i["owed"]
                if i["owed"] and i["due"] < as_of:
                    row[3] += 1; row[4] += i["owed"]
        check(f"{args}: bills, totals, what is owed and what is overdue, per status and currency", {f"{k}": v for k, v in sorted(want.items())},
              {f"{(r['paymentStatus'], r['currency'])}": [r.get("invoices"), cents(r.get("totalAmount")), cents(r.get("amountDue")), r.get("overdueInvoices"), cents(r.get("overdueAmount"))] for r in sorted(view("LagoPaymentStatusCounts", **args)["rows"], key=lambda r: (r["paymentStatus"], r["currency"]))})

if section("LagoCustomers"):
    check("every customer", sorted([c["name"], i, c["url"], c["email"], c["currency"]] for i, c in CUSTOMERS.items()), sorted(col(view("LagoCustomers")["rows"], "customer", "customerExternalId", "website", "email", "currency")))

if section("LagoPlanMix"):
    on = collections.defaultdict(list)
    for s in ACTIVE:
        on[s["plan_code"]].append(s["external_customer_id"])
    check("active subscriptions and customers per plan, plans with none included", [[p["name"], k, len(on[k]), len(set(on[k]))] for k, p in sorted(PLANS.items(), key=lambda kv: (-len(on[kv[0]]), kv[1]["name"], kv[0]))],
          sorted(col(view("LagoPlanMix")["rows"], "plan", "code", "activeSubscriptions", "customers"), key=lambda r: (-r[2], r[0], r[1])))

if section("BILLED_AS"):
    # An account reaches its customer by a search of its domain, which finds every address holding it.
    domain = lambda c: re.sub(r"^(https?://)?(www\.)?", "", (c["url"] or "").lower()).strip("/")
    finds = lambda d: sum(d in " ".join(str(c.get(k) or "") for k in ("name", "legal_name", "external_id", "email")).lower() for c in CUSTOMERS.values())
    crowded = [c for c in CUSTOMERS.values() if domain(c).count(".") == 1 and domain(c).startswith("quay") and finds(domain(c)) > 200]
    if not crowded:
        print("  skip: no domain here finds more than one page of customers (tests/stub_lago.py has one)")
    for c in crowded + list(CUSTOMERS.values())[-3:]:
        body = {"cypher": f"MATCH (a:CustomerAccount {{accountKey: '{domain(c)}'}})-[:BILLED_AS]->(c:BillingCustomer) RETURN c.externalId AS id"}
        req = urllib.request.Request(f"{APP}/admin/kg/execute", data=json.dumps(body).encode(), method="POST", headers={"Authorization": AUTH, "Content-Type": "application/json"})
        check(f"the account {domain(c)} reaches its own customer, {finds(domain(c))} found by its domain", [c["external_id"]], col(json.load(urllib.request.urlopen(req)).get("rows") or [], "id"))

if section("statuses"):
    # The subscription doors name five statuses as "all of them". Lago answers an unknown status with every
    # status, so the two counts differ the day Lago has a sixth.
    def count(query):
        req = urllib.request.Request(f"{LAGO}/subscriptions?per_page=1{query}", headers={"Authorization": "Bearer " + os.environ["LAGO_API_KEY"]})
        return json.load(urllib.request.urlopen(req))["meta"]["total_count"]
    check("the five statuses the realm names are every subscription Lago has", count("&status[]=not-a-status"), count("".join("&status[]=" + s for s in STATUSES)))
    check("and every one read carries one of the five", [], sorted({s["status"] for s in SUBS} - set(STATUSES)))
    check("every invoice read carries a status the realm declares", [], sorted({i["state"] for i in INVOICES} - {"finalized", "draft", "voided", "failed", "pending"}))

if section("descriptions"):
    import yaml
    for v in yaml.safe_load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "views", "lago.yml"))):
        check(f"{v['name']} does not claim to be THE answer: every view has a limit, a filter or a default", None, re.search(r"\bthe\s+answer\s+for\b", v["description"], re.I))

print("\nview: invocations, calls to Lago, mean ms")
for name, (n, calls, ms) in sorted(cost.items()):
    print(f"  {name}: {n}, {calls}, {ms // max(1, n)}")
print(f"\n{checks} checks, {failures} failures")
sys.exit(1 if failures else 0)
