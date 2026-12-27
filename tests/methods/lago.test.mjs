import { test } from "node:test";
import assert from "node:assert/strict";
import { LagoCustomer, LagoInvoice, LagoSubscription } from "../../wasm/handlers.ts";
import { periodAt, renewalsBetween } from "../../wasm/periods.ts";
import { history } from "../../wasm/history.ts";
import { instance, shape, stubGateway } from "./gateway.mjs";

const OWN = new Set(["LagoBooks", "LagoCustomerSearch", "LagoCustomer", "LagoSubscription", "LagoPlan", "LagoInvoice", "LagoInvoiceMetadata"]);
function assertOwnReads(g) {
  for (const { cypher } of g.sent.filter((s) => s.cypher)) {
    const { labels, limit, unlabelled, anonymous } = shape(cypher);
    assert.deepEqual(anonymous, [], `every node is named: ${cypher}`);
    assert.deepEqual(unlabelled, [], `every node carries a label: ${cypher}`);
    for (const l of labels) assert.ok(OWN.has(l), `${l}: ${cypher}`);
    assert.equal(limit, "512", cypher);
  }
}

test("a period starts on the anchor every interval, a short month's last day standing in", () => {
  const at = (start, interval, asOf, billing = "anniversary") => Object.values(periodAt(start, interval, billing, asOf)).join(" ");
  assert.equal(at("2026-01-31", "monthly", "2026-02-15"), "2026-01-31 2026-02-27 2026-02-28");
  assert.equal(at("2026-01-31", "monthly", "2026-02-28"), "2026-02-28 2026-03-30 2026-03-31");
  assert.equal(at("2026-01-31", "monthly", "2026-04-15"), "2026-03-31 2026-04-29 2026-04-30");
  assert.equal(at("2026-01-31", "monthly", "2026-11-22"), "2026-10-31 2026-11-29 2026-11-30");
  assert.equal(at("2026-01-31", "monthly", "2026-11-30"), "2026-11-30 2026-12-30 2026-12-31");
  assert.equal(at("2024-02-29", "yearly", "2025-06-01"), "2025-02-28 2026-02-27 2026-02-28");
  assert.equal(at("2026-01-31", "quarterly", "2026-05-01"), "2026-04-30 2026-07-30 2026-07-31");
  assert.equal(at("2026-06-03", "weekly", "2026-06-12"), "2026-06-10 2026-06-16 2026-06-17");
  assert.equal(at("2025-08-31", "semiannual", "2026-03-01"), "2026-02-28 2026-08-30 2026-08-31");
  assert.equal(at("2026-06-03", "weekly", "2026-06-12", "calendar"), "2026-06-08 2026-06-14 2026-06-15"); // Mondays
  assert.equal(at("2026-01-15", "monthly", "2026-01-20", "calendar"), "2026-01-15 2026-01-31 2026-02-01");
  assert.deepEqual(periodAt("2026-06-15", "monthly", "anniversary", "2026-06-01"), { periodStart: null, periodEnd: null, renewsOn: "2026-07-15" });
  assert.throws(() => periodAt("2026-01-01", "fortnightly", "anniversary", "2026-02-01"), /no period length/);
});

test("renewals are every period start in the window after the start, stopping where it is set to end", () => {
  assert.deepEqual(renewalsBetween("2025-01-22", "monthly", "anniversary", "2026-07-01", "2026-10-31", null), ["2026-07-22", "2026-08-22", "2026-09-22", "2026-10-22"]);
  assert.deepEqual(renewalsBetween("2025-01-22", "monthly", "anniversary", "2026-08-01", "2026-10-31", "2026-09-30"), ["2026-08-22", "2026-09-22"]);
  assert.deepEqual(renewalsBetween("2025-12-31", "yearly", "anniversary", "2026-01-01", "2026-06-30", null), []);
  assert.deepEqual(renewalsBetween("2026-01-31", "monthly", "anniversary", "2026-01-01", "2026-05-31", null), ["2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31"]);
  assert.deepEqual(renewalsBetween("2026-01-31", "monthly", "anniversary", "2026-11-22", "2026-12-31", null), ["2026-11-30", "2026-12-31"]);
});

test("history parses the book's metadata into dates, attempts, refunds and disputes", () => {
  const h = history([
    { key: "source", value: "inv_9|INV-1001|paid" },
    { key: "dates", value: "issued=2026-03-01;due=2026-03-31;paid=2026-04-12" },
    { key: "attempt_2", value: "pay_2;2026-04-12;succeeded;card" },
    { key: "attempt_1", value: "pay_1;2026-03-31;failed;card;insufficient_funds" },
    { key: "refund", value: "re_1;2026-05-01;25.50 gbp;duplicate" },
  ]);
  assert.equal(h.bookNumber, "INV-1001");
  assert.deepEqual([h.issuedOn, h.dueOn, h.paidOn], ["2026-03-01", "2026-03-31", "2026-04-12"]);
  assert.deepEqual(h.attempts.map((a) => [a.n, a.status, a.failureCode]), [[1, "failed", "insufficient_funds"], [2, "succeeded", null]]);
  assert.equal(h.failedAttempts, 1);
  assert.deepEqual([h.refunds[0].amount, h.refunds[0].currency], [25.5, "GBP"]);
  assert.equal(history([{ key: "dates", value: "issued=2026-03-01;due=2026-03-31;paid=" }]).paidOn, null);
});

test("standing: in arrears on an unpaid invoice past its due day, with failed and disputes", async () => {
  const g = stubGateway([["HAS_INVOICE", { rows: [
    { number: "A-1", paymentStatus: "failed", overdue: true, currency: "GBP", amountDue: 100, dueOn: "2026-05-01" },
    { number: "A-2", paymentStatus: "pending", overdue: false, currency: "GBP", amountDue: 50.25, dueOn: "2026-07-01" },
    { number: "A-3", paymentStatus: "pending", overdue: true, currency: "USD", amountDue: 10, dueOn: "2026-04-01" },
    { number: "A-4", paymentStatus: "succeeded", overdue: false, currency: "GBP", amountDue: 0, disputeLostOn: "2026-02-01T00:00:00Z" },
  ] }]]);
  const s = await instance(LagoCustomer, { externalId: "C-1" }, g).standing();
  assert.deepEqual([s.standing, s.since, s.failedCollections, s.disputesLost, s.unpaidInvoices], ["in-arrears", "2026-04-01", 1, 1, 3]);
  assert.deepEqual(s.arrears, [{ amount: 100, currency: "GBP" }, { amount: 10, currency: "USD" }]);
  assert.deepEqual(s.outstanding, [{ amount: 150.25, currency: "GBP" }, { amount: 10, currency: "USD" }]);
  assert.deepEqual(g.sent[0].params, { customer: "C-1" });
  assert.match(g.sent[0].cypher, /i\.invoiceStatus = 'finalized'/);
  const good = stubGateway([["HAS_INVOICE", { rows: [{ paymentStatus: "pending", overdue: false, dueOn: "2026-07-01", currency: "GBP", amountDue: 5 }] }]]);
  assert.equal((await instance(LagoCustomer, { externalId: "C-1" }, good).standing()).standing, "good");
  assertOwnReads(g);
});

test("exposure annualizes active subscriptions through the plan's interval, per currency", async () => {
  const g = stubGateway([
    ["HAS_SUBSCRIPTION]", { rows: [
      { externalId: "s1", interval: "monthly", amount: 100, currency: "USD" },
      { externalId: "s2", interval: "quarterly", amount: 300, currency: "USD" },
      { externalId: "s3", interval: "yearly", amount: 1000, currency: "EUR" },
    ] }],
    ["HAS_INVOICE]", { rows: [{ number: "A-1", paymentStatus: "failed", currency: "USD", amountDue: 7 }] }],
  ]);
  const e = await instance(LagoCustomer, { externalId: "C-1" }, g).exposure();
  assert.deepEqual(e.annualRecurring, [{ amount: 2400, currency: "USD" }, { amount: 1000, currency: "EUR" }]);
  assert.deepEqual(e.owed, [{ amount: 7, currency: "USD" }]);
  // The edges reach every status, so an ended subscription or a voided invoice would be counted.
  assert.match(g.sent[0].cypher, /s\.status = 'active'/);
  assert.match(g.sent[1].cypher, /i\.invoiceStatus = 'finalized'/);
  assertOwnReads(g);
});

test("renewals are every period start of the active subscriptions in the window", async () => {
  const g = stubGateway([["HAS_SUBSCRIPTION]", { rows: [
    { externalId: "s1", interval: "monthly", amount: 100, currency: "USD", billingTime: "anniversary", subscriptionAt: "2025-01-22T00:00:00Z" },
    { externalId: "s2", interval: "yearly", amount: 900, currency: "USD", billingTime: "calendar", subscriptionAt: "2024-03-10T00:00:00Z" },
    { externalId: "s3", interval: "monthly", amount: 50, currency: "USD", billingTime: "anniversary", subscriptionAt: "2026-01-31T00:00:00Z" },
  ] }]]);
  const r = await instance(LagoCustomer, { externalId: "C-1" }, g).renewals({ from: "2026-07-01", to: "2026-09-30" });
  assert.deepEqual(r.renewals.map((x) => [x.renewsOn, x.subscription]), [["2026-07-22", "s1"], ["2026-07-31", "s3"], ["2026-08-22", "s1"], ["2026-08-31", "s3"], ["2026-09-22", "s1"], ["2026-09-30", "s3"]]);
  assert.deepEqual(r.periods.find((p) => p.subscription === "s3"), { subscription: "s3", periodStart: "2026-06-30", periodEnd: "2026-07-30", renewsOn: "2026-07-31", endingOn: null, nextPlanCode: null });
  const y = await instance(LagoCustomer, { externalId: "C-1" }, g).renewals({ from: "2026-12-15", to: "2027-01-15" });
  assert.deepEqual(y.renewals.filter((x) => x.subscription === "s2").map((x) => x.renewsOn), ["2027-01-01"]);
});

test("collection reads attempts and the business's dates from the invoice's metadata", async () => {
  const g = stubGateway([["HAS_METADATA", { rows: [
    { number: "L-1", paymentStatus: "succeeded", overdue: false, key: "dates", value: "issued=2026-01-01;due=2026-01-31;paid=2026-02-10" },
    { number: "L-1", paymentStatus: "succeeded", overdue: false, key: "attempt_1", value: "p1;2026-01-31;failed;card;expired_card" },
  ] }]]);
  const c = await instance(LagoInvoice, { id: "x", number: "L-1", customerExternalId: "C-1" }, g).collection();
  assert.deepEqual([c.dueOn, c.paidOn, c.daysLate, c.failedAttempts, c.paymentStatus], ["2026-01-31", "2026-02-10", 10, 1, "succeeded"]);
  assert.deepEqual(g.sent[0].params, { customer: "C-1", id: "x" });
  assertOwnReads(g);
  const undated = stubGateway([["HAS_METADATA", { rows: [{ number: "L-1", paymentStatus: "succeeded", overdue: false, key: "dates", value: "issued=2026-01-01;due=;paid=2026-02-10" }] }]]);
  const u = await instance(LagoInvoice, { id: "x", customerExternalId: "C-1" }, undated).collection();
  assert.deepEqual([u.paidOn, u.dueOn, u.daysLate, u.attempts, u.refunds, u.disputes], ["2026-02-10", null, null, [], [], []]);
});

test("a subscription's annual value and renewals step by its plan's interval", async () => {
  const g = stubGateway([["ON_PLAN", { rows: [{ code: "pro", name: "Pro", interval: "monthly", amount: 99, currency: "USD", status: "active", subscriptionAt: "2025-01-22T00:00:00Z", billingTime: "anniversary" }] }]]);
  const s = instance(LagoSubscription, { externalId: "s1" }, g);
  assert.deepEqual((await s.annualValue()).annualValue, { amount: 1188, currency: "USD" });
  assert.deepEqual((await s.renewals({ from: "2026-07-01", to: "2026-09-30" })).renewals, ["2026-07-22", "2026-08-22", "2026-09-22"]);
  await assert.rejects(() => s.renewals({ from: "2026-01-01", to: "2030-01-01" }), /at most three years/);
});

test("two subscriptions of one external id, as a plan change leaves them, are told apart by Lago's id", async () => {
  const rows = [
    { id: "old", status: "terminated", code: "basic", name: "Basic", interval: "monthly", amount: 10, currency: "USD", subscriptionAt: "2026-01-31T00:00:00Z", billingTime: "anniversary" },
    { id: "new", status: "active", code: "pro", name: "Pro", interval: "yearly", amount: 900, currency: "USD", subscriptionAt: "2026-01-31T00:00:00Z", billingTime: "anniversary" },
  ];
  const ask = (id) => instance(LagoSubscription, { ...(id ? { id } : {}), externalId: "s1" }, stubGateway([["ON_PLAN", { rows }]]));
  const now = await ask("new").annualValue();
  assert.deepEqual([now.status, now.plan.code, now.annualValue], ["active", "pro", { amount: 900, currency: "USD" }]);
  assert.deepEqual([(await ask("old").annualValue()).annualValue.amount, (await ask("old").annualValue()).status], [120, "terminated"]);
  await assert.rejects(() => ask().annualValue(), /2 subscriptions have the externalId s1/);
  await assert.rejects(() => ask("other").annualValue(), /Lago has no subscription s1 with the id other/);
  // An ended subscription doesn't renew, though its record says no end date.
  assert.deepEqual((await ask("old").renewals({ from: "2026-02-01", to: "2026-04-30" })).renewals, []);
  assert.deepEqual((await ask("new").renewals({ from: "2026-02-01", to: "2027-02-01" })).renewals, ["2027-01-31"]);
});

test("a window: today for 90 days when left out, both ends in, and refused when it isn't one", async () => {
  const c = () => instance(LagoCustomer, { externalId: "C-1" }, stubGateway([["HAS_SUBSCRIPTION]", { rows: [
    { externalId: "s1", interval: "monthly", amount: 100, currency: "USD", billingTime: "anniversary", subscriptionAt: "2026-01-31T23:59:59Z" },
  ] }]]));
  const today = new Date().toISOString().slice(0, 10);
  const { window } = await c().renewals();
  assert.equal(window.from, today);
  assert.equal(Date.parse(window.to) - Date.parse(today), 90 * 86_400_000);
  assert.deepEqual((await c().renewals({ from: "2026-02-28", to: "2026-03-31" })).renewals.map((r) => r.renewsOn), ["2026-02-28", "2026-03-31"]);
  await assert.rejects(() => c().renewals({ from: "next week" }), /from must be a day/);
  await assert.rejects(() => c().renewals({ from: "2026-02-01", to: "2026-01-01" }), /is before from/);
});

test("figures keep their cents, and one currency is never added to another", async () => {
  const g = () => stubGateway([
    ["HAS_SUBSCRIPTION]", { rows: [
      { externalId: "s1", interval: "weekly", amount: 0.1, currency: "EUR" }, { externalId: "s2", interval: "semiannual", amount: 19.99, currency: "EUR" }, { externalId: "s3", interval: "yearly", amount: 19.99, currency: "USD" },
    ] }],
    ["i.amountDue AS amountDue", { rows: [
      { paymentStatus: "pending", amountDue: 0.1, overdue: false, dueOn: "2026-07-01", currency: "EUR" }, { paymentStatus: "failed", amountDue: 0.2, overdue: false, dueOn: "2026-07-01", currency: "EUR" }, { paymentStatus: "pending", amountDue: 0.3, overdue: false, dueOn: "2026-07-01", currency: "USD" },
    ] }],
  ]);
  const e = await instance(LagoCustomer, { externalId: "C-1" }, g()).exposure();
  assert.deepEqual(e.annualRecurring, [{ amount: 45.18, currency: "EUR" }, { amount: 19.99, currency: "USD" }]);
  const owed = [{ amount: 0.3, currency: "EUR" }, { amount: 0.3, currency: "USD" }];
  assert.deepEqual(e.owed, owed);
  assert.deepEqual((await instance(LagoCustomer, { externalId: "C-1" }, g()).standing()).outstanding, owed);
  const unpriced = stubGateway([["HAS_SUBSCRIPTION]", { rows: [{ externalId: "s9", interval: null, amount: 5, currency: "USD" }] }]]);
  await assert.rejects(() => instance(LagoCustomer, { externalId: "C-1" }, unpriced).exposure(), /cannot annualize s9/);
});

test("a date in the metadata that isn't a whole day reads as absent", async () => {
  const h = history([{ key: "dates", value: "issued=2026-03-01T10:00:00Z;due=soon;paid=2026-04" }]);
  assert.deepEqual([h.issuedOn, h.dueOn, h.paidOn], ["2026-03-01", null, null]);
});

test("a customer with nothing to find is answered as having none, and a record that leads nowhere is not", async () => {
  const warnings = ["PARTIAL_RESULT: NOT_FOUND — producer 'lagoPlanByCode' (anchor): (:LagoSubscription) with customerExternalId = 'C-1' was not found"];
  const ask = (method, rows) => instance(LagoCustomer, { externalId: "C-1" }, stubGateway([["HAS_CUSTOMER]", { rows: [{ externalId: "C-1" }] }], ["MATCH", { rows, warnings }]]))[method]();
  assert.deepEqual(await ask("exposure", []), { annualRecurring: [], activeSubscriptions: [], owed: [] });
  assert.deepEqual((await ask("renewals", [])).renewals, []);
  assert.equal((await ask("standing", [])).standing, "good");
  // The subscription is there and its plan is not: its price can't be annualized, so nothing is said.
  const planless = [{ externalId: "s1", amount: 1, currency: "USD", subscriptionAt: "2026-01-01T00:00:00Z" }];
  for (const method of ["exposure", "renewals"]) {
    await assert.rejects(() => ask(method, planless), /could not be read in full/, method);
    const quiet = stubGateway([["MATCH", { rows: planless }]]);
    await assert.rejects(() => instance(LagoCustomer, { externalId: "C-1" }, quiet)[method](), /cannot (annualize|say when) s1/, method);
  }
  await assert.rejects(() => instance(LagoSubscription, { id: "s", externalId: "s1" }, stubGateway([["MATCH", { rows: [{ id: "s", status: "active", interval: "monthly" }] }]])).renewals(), /s1 renews: no start day or plan interval was read/);
});

test("no records are 'none' only for a customer Lago has", async () => {
  // Lago answering 404 for a list, and an id it doesn't know, are both no rows and no warning.
  const sub = { externalId: "s1", interval: "monthly", amount: 1, currency: "USD", billingTime: "anniversary", subscriptionAt: "2026-01-01T00:00:00Z" };
  for (const [method, subs] of [["standing", []], ["exposure", []], ["exposure", [sub]], ["renewals", []]]) {
    const g = stubGateway([["HAS_CUSTOMER]", { rows: [] }], ["HAS_SUBSCRIPTION]", { rows: subs }], ["HAS_INVOICE]", { rows: [] }]]);
    await assert.rejects(() => instance(LagoCustomer, { externalId: "C-1" }, g)[method](), /Lago has no customer C-1, or could not be read/, method);
    assert.deepEqual(g.sent.at(-1).params, { customer: "C-1" });
    assertOwnReads(g);
  }
});

test("a scheduled plan change is named beside renewals that leave it out", async () => {
  const sub = { id: "s", externalId: "s1", interval: "monthly", amount: 100, currency: "USD", status: "active", billingTime: "anniversary", subscriptionAt: "2026-01-15T00:00:00Z", nextPlanCode: "basic-yearly" };
  const g = stubGateway([["MATCH", { rows: [sub] }]]);
  const r = await instance(LagoCustomer, { externalId: "C-1" }, g).renewals({ from: "2026-07-01", to: "2026-07-31" });
  assert.deepEqual(r.periods, [{ subscription: "s1", periodStart: "2026-06-15", periodEnd: "2026-07-14", renewsOn: "2026-07-15", endingOn: null, nextPlanCode: "basic-yearly" }]);
  assert.match(g.sent[0].cypher, /s\.nextPlanCode AS nextPlanCode/);
  assert.equal((await instance(LagoSubscription, sub, g).renewals()).nextPlanCode, "basic-yearly");
});

test("an amount that was not read is never answered as nothing owed", async () => {
  for (const method of ["standing", "exposure"]) {
    const g = stubGateway([["HAS_CUSTOMER]", { rows: [{ externalId: "C-1" }] }], ["HAS_SUBSCRIPTION]", { rows: [] }], ["HAS_INVOICE", { rows: [{ number: "A-1", paymentStatus: "pending", overdue: true, dueOn: "2026-05-01", currency: "USD", amountDue: null }] }]]);
    await assert.rejects(() => instance(LagoCustomer, { externalId: "C-1" }, g)[method](), /no amount was read for invoice A-1/, method);
    assert.match(g.sent.at(-1).cypher, /i\.number AS number/);
  }
});

test("what is owed is never guessed from an invoice read in part or in words this realm does not know", async () => {
  const invoice = { number: "A-1", paymentStatus: "pending", overdue: false, dueOn: "2026-07-01", currency: "USD", amountDue: 5 };
  const ask = (method, change) => instance(LagoCustomer, { externalId: "C-1" }, stubGateway([["HAS_CUSTOMER]", { rows: [{ externalId: "C-1" }] }], ["HAS_SUBSCRIPTION]", { rows: [] }], ["HAS_INVOICE", { rows: [{ ...invoice, ...change }] }]]))[method]();
  for (const method of ["standing", "exposure"]) {
    await assert.rejects(() => ask(method, { paymentStatus: "processing" }), /A-1 has the payment status processing/, method);
    await assert.rejects(() => ask(method, { paymentStatus: null }), /A-1 has the payment status null/, method);
    await assert.rejects(() => ask(method, { currency: null }), /no currency was read for invoice A-1/, method);
    await assert.rejects(() => ask(method, { amountDue: -5 }), /A-1 reads -5/, method);
  }
  // Not overdue is a statement about the due day, so it needs one.
  for (const change of [{ overdue: null }, { dueOn: null }]) await assert.rejects(() => ask("standing", change), /cannot say whether A-1 is overdue/);
  // An unpaid invoice with nothing left on it puts nobody in arrears.
  const settled = await ask("standing", { overdue: true, dueOn: "2026-05-01", amountDue: 0 });
  assert.deepEqual([settled.standing, settled.outstanding, settled.reasons], ["good", [], ["nothing is unpaid"]]);
  assert.deepEqual((await ask("exposure", { amountDue: 0 })).owed, []);
  // The query must bring a status it does not know, for the method to refuse it.
  const g = stubGateway([["HAS_CUSTOMER]", { rows: [{ externalId: "C-1" }] }], ["HAS_SUBSCRIPTION]", { rows: [] }], ["HAS_INVOICE", { rows: [] }]]);
  await instance(LagoCustomer, { externalId: "C-1" }, g).exposure();
  assert.match(g.sent.find((s) => s.cypher.includes("HAS_INVOICE")).cypher, /i\.paymentStatus <> 'succeeded' OR i\.paymentStatus IS NULL/);
});

test("a paid invoice owes nothing, whatever it lacks, and its lost dispute still counts", async () => {
  const paid = { number: "A-0", paymentStatus: "succeeded", overdue: false, dueOn: null, currency: null, amountDue: null, disputeLostOn: "2026-02-01T00:00:00Z" };
  const owing = { number: "A-1", paymentStatus: "pending", overdue: false, dueOn: "2026-07-01", currency: "USD", amountDue: 5 };
  const s = await instance(LagoCustomer, { externalId: "C-1" }, stubGateway([["HAS_INVOICE", { rows: [paid, owing] }]])).standing();
  assert.deepEqual([s.standing, s.outstanding, s.unpaidInvoices, s.disputesLost], ["good", [{ amount: 5, currency: "USD" }], 1, 1]);
});

test("a subscription Lago ended with its deleted plan is still answered for, and still counted beside its successor", async () => {
  const start = { amount: 10, currency: "USD", subscriptionAt: "2026-01-15T00:00:00Z", billingTime: "anniversary" };
  const old = { ...start, id: "old", status: "terminated", code: "retired", name: null, interval: null };
  const now = { ...start, id: "new", status: "active", code: "pro", name: "Pro", interval: "monthly" };
  const g = stubGateway([["ON_PLAN", { rows: [old, now] }]]);
  const on = (id) => instance(LagoSubscription, { ...(id ? { id } : {}), externalId: "s1" }, g);
  const v = await on("old").annualValue();
  assert.deepEqual([v.status, v.plan.code, v.price, v.annualValue], ["terminated", "retired", { amount: 10, currency: "USD" }, null]);
  const r = await on("old").renewals();
  assert.deepEqual([r.status, r.interval, r.renewals], ["terminated", null, []]);
  assert.equal((await on("new").annualValue()).annualValue.amount, 120);
  // A plan matched outright drops the ended one, and an object with no id would be answered for the other.
  assert.match(g.sent[0].cypher, /OPTIONAL MATCH \(s:LagoSubscription\)-\[:ON_PLAN\]/);
  await assert.rejects(() => on().annualValue(), /2 subscriptions have the externalId s1/);
  const planless = stubGateway([["ON_PLAN", { rows: [{ ...now, interval: null }] }]]);
  await assert.rejects(() => instance(LagoSubscription, { id: "new", externalId: "s1" }, planless).renewals(), /no start day or plan interval was read/);
  // Only an ended one may lack its plan: a null beside "active" would read as worth nothing.
  await assert.rejects(() => instance(LagoSubscription, { id: "new", externalId: "s1" }, planless).annualValue(), /cannot annualize s1/);
});

test("a price with no currency is no price, and a billing time that was not read gives no date", async () => {
  const sub = { id: "s", externalId: "s1", interval: "monthly", amount: 100, currency: "USD", status: "active", billingTime: "anniversary", subscriptionAt: "2026-01-15T00:00:00Z" };
  const on = (Cls, change) => instance(Cls, { id: "s", externalId: "s1" }, stubGateway([["MATCH", { rows: [{ ...sub, ...change }] }]]));
  await assert.rejects(() => on(LagoCustomer, { currency: null }).exposure(), /cannot annualize s1/);
  await assert.rejects(() => on(LagoSubscription, { currency: null }).annualValue(), /cannot annualize s1/);
  const v = await on(LagoSubscription, { currency: null, status: "terminated" }).annualValue();
  assert.deepEqual([v.price, v.annualValue], [null, null]);
  for (const Cls of [LagoCustomer, LagoSubscription]) await assert.rejects(() => on(Cls, { billingTime: null }).renewals(), /not anniversary or calendar/);
});

test("a plan interval this realm does not know, or a start day that was not read, gives no figure and no date", async () => {
  const sub = { id: "s", externalId: "s1", interval: "monthly", amount: 100, currency: "USD", status: "active", billingTime: "anniversary", subscriptionAt: "2026-01-15T00:00:00Z" };
  const on = (Cls, change) => instance(Cls, { id: "s", externalId: "s1" }, stubGateway([["MATCH", { rows: [{ ...sub, ...change }] }]]));
  await assert.rejects(() => on(LagoCustomer, { interval: "daily" }).exposure(), /cannot annualize s1/);
  for (const Cls of [LagoCustomer, LagoSubscription]) {
    await assert.rejects(() => on(Cls, { interval: "daily" }).renewals(), /cannot say when s1 renews|no period length/);
    await assert.rejects(() => on(Cls, { subscriptionAt: null }).renewals(), /cannot say when s1 renews/);
  }
  // Only a subscription that has ended may go without its yearly value.
  for (const interval of [null, "daily"]) {
    for (const status of ["active", "pending", "incomplete"]) await assert.rejects(() => on(LagoSubscription, { interval, status }).annualValue(), /cannot annualize s1/, status);
    for (const status of ["terminated", "canceled"]) assert.equal((await on(LagoSubscription, { interval, status }).annualValue()).annualValue, null, status);
  }
});

test("an end or a plan change is named beside every yearly figure and period, as Lago has it now", async () => {
  const sub = { id: "s", externalId: "s1", interval: "yearly", amount: 100, currency: "USD", status: "active", billingTime: "anniversary", subscriptionAt: "2026-01-15T00:00:00Z", endingOn: "2027-01-10T00:00:00Z", nextPlanCode: "basic" };
  const g = stubGateway([["HAS_CUSTOMER]", { rows: [{ externalId: "C-1" }] }], ["HAS_INVOICE]", { rows: [] }], ["MATCH", { rows: [sub] }]]);
  const c = instance(LagoCustomer, { externalId: "C-1" }, g);
  const named = (x) => [x.endingOn, x.nextPlanCode];
  assert.deepEqual(named((await c.exposure()).activeSubscriptions[0]), ["2027-01-10", "basic"]);
  const r = await c.renewals({ from: "2027-02-01" });
  assert.deepEqual([...named(r.periods[0]), r.periods[0].renewsOn], ["2027-01-10", "basic", null]);
  // The object is from before either was set; the answer is not.
  const s = instance(LagoSubscription, { id: "s", externalId: "s1", subscriptionAt: "2020-06-01T00:00:00Z", billingTime: "calendar" }, g);
  assert.deepEqual(named(await s.annualValue()), ["2027-01-10", "basic"]);
  const own = await s.renewals({ from: "2026-01-01", to: "2028-01-01" });
  assert.deepEqual([...named(own), own.status, own.renewals], ["2027-01-10", "basic", "active", []]);
});

test("whether an invoice is overdue is null when it was not read, not false", async () => {
  const ask = async (overdue) => (await instance(LagoInvoice, { id: "x", customerExternalId: "C-1" }, stubGateway([["HAS_METADATA", { rows: [{ number: "L-1", paymentStatus: "pending", overdue }] }]])).collection()).overdue;
  assert.deepEqual([await ask(null), await ask(false), await ask(true)], [null, false, true]);
});

test("a subscription is answered for only by a status this realm knows", async () => {
  const sub = { id: "s", externalId: "s1", interval: "monthly", amount: 100, currency: "USD", status: "active", billingTime: "anniversary", subscriptionAt: "2026-01-15T00:00:00Z" };
  const on = (Cls, change) => instance(Cls, { id: "s", externalId: "s1" }, stubGateway([["MATCH", { rows: [{ ...sub, ...change }] }]]));
  for (const status of [null, "paused"]) for (const method of ["annualValue", "renewals"]) await assert.rejects(() => on(LagoSubscription, { status })[method](), /cannot say whether s1 bills/, method);
  for (const status of ["pending", "incomplete", "terminated", "canceled"]) assert.deepEqual((await on(LagoSubscription, { status }).renewals()).renewals, [], status);
});

test("a renewal is not given without its price, and a customer with none in the window needs no price", async () => {
  const sub = { externalId: "s1", interval: "monthly", amount: 100, currency: "USD", billingTime: "anniversary", subscriptionAt: "2026-01-15T00:00:00Z" };
  const on = (change) => instance(LagoCustomer, { externalId: "C-1" }, stubGateway([["MATCH", { rows: [{ ...sub, ...change }] }]]));
  const july = { from: "2026-07-01", to: "2026-07-31" };
  for (const change of [{ amount: null }, { currency: null }]) {
    await assert.rejects(() => on(change).renewals(july), /no price was read for s1/);
    assert.deepEqual((await on(change).renewals({ from: "2026-07-01", to: "2026-07-02" })).renewals, []);
  }
});

test("an invoice with nothing left on it owes nothing, whatever currency it lacks", async () => {
  const settled = stubGateway([["HAS_CUSTOMER]", { rows: [{ externalId: "C-1" }] }], ["HAS_SUBSCRIPTION]", { rows: [] }], ["HAS_INVOICE]", { rows: [{ number: "A-1", paymentStatus: "pending", amountDue: 0, currency: null }] }]]);
  assert.deepEqual((await instance(LagoCustomer, { externalId: "C-1" }, settled).exposure()).owed, []);
  assert.equal((await instance(LagoCustomer, { externalId: "C-1" }, settled).standing()).unpaidInvoices, 0);
});

test("an invoice whose payment status this realm does not know is not called overdue", async () => {
  // The type's own `overdue` takes any status but succeeded as unpaid.
  for (const paymentStatus of ["processing", null]) {
    const odd = stubGateway([["HAS_METADATA", { rows: [{ number: "L-1", paymentStatus, overdue: true }] }]]);
    const c = await instance(LagoInvoice, { id: "x", customerExternalId: "C-1" }, odd).collection();
    assert.deepEqual([c.paymentStatus, c.overdue], [paymentStatus, null]);
  }
});

test("no answer from a read that failed, was cut short, or did not find the record", async () => {
  const methods = [
    [LagoCustomer, { externalId: "C-1" }, "standing"], [LagoCustomer, { externalId: "C-1" }, "exposure"], [LagoCustomer, { externalId: "C-1" }, "renewals"],
    [LagoInvoice, { id: "x", customerExternalId: "C-1" }, "collection"],
    [LagoSubscription, { id: "s", externalId: "s1" }, "annualValue"], [LagoSubscription, { id: "s", externalId: "s1", subscriptionAt: "2026-01-01T00:00:00Z" }, "renewals"],
  ];
  const row = { id: "s", interval: "monthly", amount: 1, currency: "USD", paymentStatus: "pending", amountDue: 1 };
  for (const [Cls, self, method] of methods) {
    const ask = (answer) => instance(Cls, self, stubGateway([["MATCH", answer]]))[method]();
    // A 404 from a list, and a warning this realm has never heard of, are refused with no rows too.
    for (const warning of ["PARTIAL_RESULT: NOT_FOUND — producer 'lagoInvoicesAll' (lagoInvoicesList): HTTP 404", "SOMETHING_NEW: said by a later engine", "Some records could not be read."]) {
      await assert.rejects(() => ask({ rows: [], warnings: [warning] }), /could not be read in full/, method);
    }
    await assert.rejects(() => ask({}), /could not be read, so no answer/, method);
    for (const warning of ["PRODUCER_ERROR: Lago answered 500", "PARTIAL_RESULT: 20 pages were read", "COMPUTE_FAILED: overdue on 1 record", "UNLINKED_CHILDREN: 1 entry has no id", "FILTER_REJECTED: status",
      "STALE_COPY: read an hour ago", "RESTRICTED_AT_SOURCE: status", "FIELDS_WITHHELD: amountDueCents", "PROPERTY_NOT_STORED: dueOn", "UNPUSHED_FILTER: status", "COMPARED_PROPERTY_ABSENT: paymentStatus", "RULE_VIOLATED: 1 record", "PARTIAL_RESULT: NOT_FOUND — producer 'lagoPlanByCode' (anchor): no plan"]) {
      await assert.rejects(() => ask({ rows: [row], warnings: [warning] }), /could not be read in full/, method);
    }
  }
  for (const method of ["standing", "exposure", "renewals"]) {
    const full = stubGateway([["MATCH", { rows: Array.from({ length: 512 }, () => row) }]]);
    await assert.rejects(() => instance(LagoCustomer, { externalId: "C-1" }, full)[method](), /more than 511 records/, method);
    await assert.rejects(() => instance(LagoCustomer, {}, full)[method](), /not a Lago customer/, method);
  }
  await assert.rejects(() => instance(LagoInvoice, { id: "x", number: "N-1", customerExternalId: "C-1" }, stubGateway([["MATCH", { rows: [] }]])).collection(), /N-1 is not among C-1's finalized invoices/);
});

test("advice about a read that was whole refuses nothing", async () => {
  const warnings = ["FILTERED_IN_GRAPH: a cost note", "EMPTY_NOT_KEPT: a cost note", "AGGREGATE_NOT_PUSHED: a cost note", "PUSHDOWN_VALUE_UNMATCHED: a cost note", "AUDIT_TRAIL: one hop", "RULE_UNCHECKED: no record had it",
    "These rows span 2 different `currency` values (USD, EUR). Do NOT add or average `amountDue` across rows when composing your answer"];
  const rows = ["USD", "EUR"].map((currency) => ({ number: currency, paymentStatus: "pending", overdue: false, dueOn: "2026-07-01", currency, amountDue: 5 }));
  assert.equal((await instance(LagoCustomer, { externalId: "C-1" }, stubGateway([["MATCH", { rows, warnings }]])).standing()).outstanding.length, 2);
});

test("neighbors asks the graph about this record, and passes the options on", async () => {
  const asked = [];
  const g = { kg: { neighbors: async (args) => { asked.push(args); return []; } } };
  await instance(LagoCustomer, { id: "l-1", externalId: "C-1" }, g).neighbors();
  await instance(LagoInvoice, { id: "i-1" }, g).neighbors({ hops: 2 });
  assert.deepEqual(asked, [{ id: "l-1" }, { id: "i-1", hops: 2 }]);
});

test("the commands run as the host builds them, and call the API realm.ts declares for them", async () => {
  const customer = { external_id: "C-1", name: "Acme" };
  const waiting = { held: true, status: "pending", request: "req_1", note: "it waits" };
  const g = stubGateway([["s.status = 'pending'", { rows: [] }]], { __apis: { lagobilling: {
    lagoSubscriptionShow: { subscriptions: [], meta: { total_count: 0 } },
    lagoCustomerShow: { customers: [customer] },
    lagoPlanShow: { plan: { code: "pro", name: "Pro", amount_cents: 9900, amount_currency: "USD", interval: "monthly", pay_in_advance: true } },
    lagoInvoiceShow: { invoice: { number: "N-1", status: "finalized", payment_status: "pending", total_amount_cents: 500, total_due_amount_cents: 500, currency: "USD", customer } },
    lagoSubscriptionCreate: waiting, lagoInvoiceVoid: waiting,
  } } });
  assert.equal((await instance(LagoCustomer, { externalId: "C-1" }, g).subscribe({ planCode: "pro", subscriptionId: "s9" })).status, "pending");
  assert.equal((await instance(LagoInvoice, { id: "i1" }, g).writeOff()).status, "pending");
  assert.deepEqual(g.sent.filter((s) => s.api).map((s) => s.api.replace("lagobilling.", "")),
    ["lagoSubscriptionShow", "lagoCustomerShow", "lagoPlanShow", "lagoSubscriptionShow", "lagoSubscriptionCreate", "lagoInvoiceShow", "lagoInvoiceVoid"]);
  const { cypher } = g.sent.find((s) => s.cypher);
  assert.deepEqual([shape(cypher).anonymous, shape(cypher).unlabelled, shape(cypher).limit], [[], [], "512"]);
});

/*
 * What the host's describer reads: a method carrying `@Reads()` is dispatched with writes refused and
 * leaves a tracked entity current; one without it may write, and its entity is read again after it.
 * So every method that only reads must carry it, and a command that writes must never.
 */
test("the methods that only read are declared so, and the commands that write are not", async () => {
  const { readFileSync } = await import("node:fs");
  const source = ["handlers.ts", "commands.ts"].map((f) => readFileSync(new URL(`../../wasm/${f}`, import.meta.url), "utf8")).join("\n");
  const declared = (name) => new RegExp(`@Reads\\(\\)\\s*\\n\\s*async ${name}\\(`, "g");
  const all = (name) => new RegExp(`async ${name}\\(`, "g");
  for (const name of ["standing", "exposure", "renewals", "collection", "annualValue", "neighbors"]) {
    assert.equal((source.match(declared(name)) ?? []).length, (source.match(all(name)) ?? []).length, `${name} is declared @Reads() wherever it is defined`);
  }
  for (const name of ["subscribe", "writeOff"]) assert.equal((source.match(declared(name)) ?? []).length, 0, `${name} writes`);
});
