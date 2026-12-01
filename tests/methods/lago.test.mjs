import { test } from "node:test";
import assert from "node:assert/strict";
import { LagoCustomer, LagoInvoice, LagoSubscription } from "../../wasm/handlers.ts";
import { nextPeriodEnd, periodEndsBetween } from "../../wasm/periods.ts";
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

test("a period ends one interval after it starts, less a day, short months held", () => {
  assert.equal(nextPeriodEnd("2026-01-21", "monthly"), "2026-02-21");
  assert.equal(nextPeriodEnd("2026-01-30", "monthly", 31), "2026-02-27");
  assert.equal(nextPeriodEnd("2026-02-27", "monthly", 31), "2026-03-30");
  assert.equal(nextPeriodEnd("2026-03-30", "monthly", 31), "2026-04-29");
  assert.equal(nextPeriodEnd("2026-01-31", "monthly", 1), "2026-02-28");
  assert.equal(nextPeriodEnd("2026-12-31", "yearly"), "2027-12-31");
  assert.equal(nextPeriodEnd("2026-03-31", "quarterly"), "2026-06-30");
  assert.equal(nextPeriodEnd("2026-06-07", "weekly"), "2026-06-14");
  assert.throws(() => nextPeriodEnd("2026-01-01", "fortnightly"), /no period length/);
});

test("renewals are every period end in the window, stopping where it is set to end", () => {
  assert.deepEqual(periodEndsBetween("2026-07-21", "monthly", "2026-07-01", "2026-10-31", null), ["2026-07-21", "2026-08-21", "2026-09-21", "2026-10-21"]);
  assert.deepEqual(periodEndsBetween("2026-07-21", "monthly", "2026-08-01", "2026-10-31", "2026-09-30"), ["2026-08-21", "2026-09-21"]);
  assert.deepEqual(periodEndsBetween("2026-12-31", "yearly", "2026-01-01", "2026-06-30", null), []);
  assert.deepEqual(periodEndsBetween("2026-01-30", "monthly", "2026-01-01", "2026-05-31", null, 31), ["2026-01-30", "2026-02-27", "2026-03-30", "2026-04-29", "2026-05-30"]);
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

test("standing: in arrears on an unpaid invoice Lago flags overdue, with failed and disputes", async () => {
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
  const good = stubGateway([["HAS_INVOICE", { rows: [{ paymentStatus: "pending", overdue: false, currency: "GBP", amountDue: 5 }] }]]);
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
    ["paymentStatus IN", { rows: [{ currency: "USD", amountDue: 7 }] }],
  ]);
  const e = await instance(LagoCustomer, { externalId: "C-1" }, g).exposure();
  assert.deepEqual(e.annualRecurring, [{ amount: 2400, currency: "USD" }, { amount: 1000, currency: "EUR" }]);
  assert.deepEqual(e.owed, [{ amount: 7, currency: "USD" }]);
  assertOwnReads(g);
});

test("renewals are every period end of the active subscriptions in the window", async () => {
  const g = stubGateway([["HAS_SUBSCRIPTION]", { rows: [
    { externalId: "s1", interval: "monthly", amount: 100, currency: "USD", periodEndsOn: "2026-07-21T23:59:59Z", billingTime: "anniversary", subscriptionAt: "2025-01-22T00:00:00Z" },
    { externalId: "s2", interval: "yearly", amount: 900, currency: "USD", periodEndsOn: "2026-08-31T23:59:59Z", billingTime: "calendar" },
  ] }]]);
  const r = await instance(LagoCustomer, { externalId: "C-1" }, g).renewals({ from: "2026-07-01", to: "2026-09-30" });
  assert.deepEqual(r.renewals.map((x) => [x.renewsOn, x.subscription]), [["2026-07-21", "s1"], ["2026-08-21", "s1"], ["2026-08-31", "s2"], ["2026-09-21", "s1"]]);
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
});

test("a subscription's annual value and renewals step by its plan's interval", async () => {
  const g = stubGateway([["ON_PLAN", { rows: [{ code: "pro", name: "Pro", interval: "monthly", amount: 99, currency: "USD" }] }]]);
  const s = instance(LagoSubscription, { externalId: "s1", periodEndsOn: "2026-07-21T23:59:59Z", endingOn: null }, g);
  assert.deepEqual((await s.annualValue()).annualValue, { amount: 1188, currency: "USD" });
  assert.deepEqual((await s.renewals({ from: "2026-07-01", to: "2026-09-30" })).renewals, ["2026-07-21", "2026-08-21", "2026-09-21"]);
  await assert.rejects(() => s.renewals({ from: "2026-01-01", to: "2030-01-01" }), /at most three years/);
});

test("the compiled tier's commands are carried over with the same Lago calls", async () => {
  const g = stubGateway([], { __apis: { lago: {
    lagoSubscriptionCreate: { subscription: { lago_id: "l1", external_id: "s9", status: "active", plan_code: "pro" } },
    lagoInvoiceVoid: { invoice: { lago_id: "i1", status: "voided" } },
  } } });
  const sub = await instance(LagoCustomer, { externalId: "C-1" }, g).subscribe({ planCode: "pro", subscriptionId: "s9" });
  assert.equal(sub.external_id, "s9");
  assert.deepEqual(g.sent[0].args, { subscription: { external_customer_id: "C-1", plan_code: "pro", external_id: "s9" } });
  assert.equal(await instance(LagoInvoice, { id: "i1", paymentStatus: "pending" }, g).writeOff(), "voided");
  await assert.rejects(() => instance(LagoInvoice, { id: "i2", number: "N", paymentStatus: "succeeded" }, g).writeOff(), /is paid/);
  assert.equal(g.sent.length, 2);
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
  for (const name of ["standing", "exposure", "renewals", "collection", "annualValue"]) {
    assert.equal((source.match(declared(name)) ?? []).length, (source.match(all(name)) ?? []).length, `${name} is declared @Reads() wherever it is defined`);
  }
  for (const name of ["subscribe", "writeOff"]) assert.equal((source.match(declared(name)) ?? []).length, 0, `${name} writes`);
});
