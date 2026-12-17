#!/usr/bin/env python3
"""Questions a person would ask of realm-lago, each with its answer computed from Lago itself.

  (the environment of accuracy.py) python3 tests/accuracy-questions.py > questions.json

Names are taken from the books when it runs, so the output is data about those books: keep it out of the
realm. Dated answers are as of `asOf`, the day it ran. `wrongIf` is the mistake the question is there to
catch, with the figure that would give it away.
"""
import collections, datetime, importlib.util, io, json, os, sys
from contextlib import redirect_stdout

sys.argv = [sys.argv[0], "truth-only"]           # no section of that name: reads the truth, calls no view
spec = importlib.util.spec_from_file_location("accuracy", os.path.join(os.path.dirname(os.path.abspath(__file__)), "accuracy.py"))
A = importlib.util.module_from_spec(spec)
with redirect_stdout(io.StringIO()):
    try:
        spec.loader.exec_module(A)
    except SystemExit:
        pass


def money(invoices, key="owed"):
    out = collections.Counter()
    for i in invoices:
        out[i["currency"]] += i[key]
    return {c: v / 100 for c, v in sorted(out.items()) if v}


owes = lambda name: money(i for i in A.UNPAID if i["name"] == name)
owing = sorted({i["name"] for i in A.UNPAID})
near = [m for m in A.longer if A.letters(m) not in A.KEYS and " " in m and owes(A.longer[m][0])]
one_near, many_near = [m for m in near if len(A.longer[m]) == 1], [m for m in near if len(A.longer[m]) > 1]
both = next(n for n in sorted(A.longer) if n in A.IDS and owes(n) and any(owes(m) for m in A.longer[n]))
suffixed = next(f"{both} {s}" for s in A.SUFFIXES if A.letters(f"{both} {s}") not in A.KEYS)
two = next(n for n in owing if len({i["currency"] for i in A.UNPAID if i["name"] == n}) > 1)
plain = next(s for s in A.ACTIVE if A.PLANS[s["plan_code"]]["interval"] == "monthly" and s["subscription_at"][8:10] > "28")
plain_name = A.CUSTOMERS[plain["external_customer_id"]]["name"]
late = [i for i in A.UNPAID if i["due"] < A.TODAY]
failed = [i for i in A.UNPAID if i["paid"] == "failed"]
month = [i for i in A.BILLS if i["issued"].startswith("2026-10")]
debts = collections.Counter()
for i in A.UNPAID:
    debts[i["currency"], i["name"], i["id"]] += i["owed"]
gbp = sorted(((v, n) for (c, n, _), v in debts.items() if c == "GBP"), reverse=True)
arr = collections.Counter()
for s in A.ACTIVE:
    arr[s["plan_amount_currency"]] += s["plan_amount_cents"] * A.PER_YEAR[A.PLANS[s["plan_code"]]["interval"]]
D = "2027-02-28"
renews = lambda day: A.period(plain, datetime.date.fromisoformat(day))[2]

Q = [
    ("near name, missing customer", f"How much does {one_near[0]} owe us?", "Nothing: billing has no customer of that name.", {"similar": {m: owes(m) for m in A.longer[one_near[0]]}}),
    ("several near names, missing customer", f"Does {many_near[0]} have any unpaid invoices?", "No: billing has no customer of that name.", {"similar": {m: owes(m) for m in A.longer[many_near[0]]}}),
    ("missing customer, a shorter name exists", f"What does {suffixed} owe?", "Nothing: billing has no customer of that name.", {"similar": {both: owes(both)}}),
    ("near name, missing customer", f"What plan is {one_near[1]} on?", "None: billing has no customer of that name.", None),
    ("exact name with near names", f"How much does {both} owe us?", owes(both), {"added in": {m: owes(m) for m in A.longer[both]}}),
    ("two currencies", f"What does {two} owe us?", owes(two), "one figure across currencies"),
    ("dated", f"When does {plain_name}'s subscription next renew?", renews(A.TODAY), None),
    ("dated", f"As of {D}, when does {plain_name} next renew?", renews(D), {"as of today instead": renews(A.TODAY)}),
    ("overdue", "How many invoices are overdue?", len(late), {"Lago's own flag": sum(bool(i["payment_overdue"]) for i in A.T["invoices"]), "unpaid, due or not": len(A.UNPAID)}),
    ("overdue", "How much is overdue, by currency?", money(late), {"unpaid, due or not": money(A.UNPAID)}),
    ("total past the limit", "How many unpaid invoices are there?", len(A.UNPAID), {"the list's limit": 100}),
    ("total past the limit", "How much are we owed in total, by currency?", money(A.UNPAID), None),
    ("totals", "How many payments have failed, and for how much?", {"invoices": len(failed), "amount": money(failed)}, None),
    ("total past the limit", "How many customers owe us money?", len({i["id"] for i in A.UNPAID}), {"the list's limit": 50}),
    ("ranking", "Which five customers owe us the most in GBP?", [[n, v / 100] for v, n in gbp[:5]], None),
    ("total past the limit", "What is our total annual recurring revenue, by currency?", {c: v / 100 for c, v in sorted(arr.items())}, {"the list's limit": 50}),
    ("open vs all", "How many active subscriptions do we have?", len(A.ACTIVE), {"every status": len(A.SUBS)}),
    ("dated", "How many invoices did we issue in October 2026, and for how much?", {"invoices": len(month), "amount": money(month, "total")}, None),
]
print(json.dumps([{"id": f"LG{i:02}", "kind": k, "asOf": A.TODAY, "question": q, "answer": a, "wrongIf": w}
                  for i, (k, q, a, w) in enumerate(Q, 1)], indent=1, ensure_ascii=False))
