import { describe, it, expect, vi } from "vitest";
import * as handlers from "../wasm/handlers";
import { LagoCustomer, LagoInvoice } from "../wasm/handlers";
import { entityForTest } from "./realm-types";

const CUSTOMER = { external_id: "acme.example", name: "Acme" };
const PLAN = { code: "pro", name: "Pro", amount_cents: 9900, amount_currency: "USD", interval: "monthly", pay_in_advance: true, charges: [] };
const INVOICE = {
  lago_id: "inv-9", number: "ACM-0042", status: "finalized", payment_status: "failed", total_amount_cents: 120000, total_due_amount_cents: 120000,
  currency: "USD", self_billed: false, customer: CUSTOMER,
};

/** What the host answers in place of Lago while a call is held for the owner, and once they decided. */
const held = (status: string) => ({ held: true, request: "req_1", requested: "req_1", status, note: `it is ${status}` });

/** Lago as the methods reach it: what it has now, the subscriptions yet to start as the realm's own read has them, and each write kept. */
function lago(has: { customer?: object | null; plan?: object | null; active?: object[]; scheduled?: object[]; onPlan?: object[]; onPlanInAll?: number; invoice?: object | null; answer?: object } = {}) {
  const found = (key: string, record: object | null) => vi.fn(async (_: object) => { if (!record) throw new Error("api-status"); return { [key]: record }; });
  const lagobilling = {
    // Lago's listing: an id it doesn't have is an empty list, not an error.
    lagoCustomerShow: found("customers", has.customer === null ? [] : [has.customer ?? CUSTOMER]),
    lagoPlanShow: found("plan", has.plan === undefined ? PLAN : has.plan),
    // Asked for one id, or for what this customer has on the plan.
    lagoSubscriptionShow: vi.fn(async (args: { external_id?: string }) => (args.external_id
      ? { subscriptions: has.active ?? [] }
      : { subscriptions: has.onPlan ?? [], meta: { total_count: has.onPlanInAll ?? has.onPlan?.length ?? 0 } })),
    lagoInvoiceShow: found("invoice", has.invoice === undefined ? INVOICE : has.invoice),
    lagoSubscriptionCreate: vi.fn(async (_: object) => has.answer ?? held("pending")),
    lagoInvoiceVoid: vi.fn(async (_: object) => has.answer ?? held("pending")),
  };
  return { lagobilling, realm: { query: vi.fn(async (_: object) => ({ rows: has.scheduled ?? [], warnings: [] })) } };
}
type Lago = ReturnType<typeof lago>;
const customer = (gateway: Lago, fields: object = { id: "l-1", externalId: "acme.example", name: "Not Acme" }) => entityForTest(LagoCustomer, fields, gateway);
const invoice = (gateway: Lago, fields: object = { id: "inv-9" }) => entityForTest(LagoInvoice, fields, gateway);
const nothingSent = ({ lagobilling }: Lago) => {
  expect(lagobilling.lagoSubscriptionCreate).not.toHaveBeenCalled();
  expect(lagobilling.lagoInvoiceVoid).not.toHaveBeenCalled();
};
const pro = { planCode: "pro", subscriptionId: "deal-4054" };

describe("LagoCustomer.subscribe", () => {
  it("asks with what Lago has of the customer and the plan, not with what the object says", async () => {
    const g = lago();
    expect(await customer(g).subscribe({ ...pro, name: "Acme Pro", startsAt: "2027-01-01" })).toEqual({ sent: false, status: "pending", request: "req_1", note: "it is pending", subscription: null });
    expect(g.lagobilling.lagoSubscriptionCreate.mock.calls).toEqual([[{ body: {
      customer: "Acme", customer_id: "acme.example", plan: "Pro", plan_code: "pro", price: "99.00 USD monthly in advance",
      starts: "2027-01-01 00:00 UTC", subscription_id: "deal-4054", invoice_text: "Acme Pro",
      subscription: { external_customer_id: "acme.example", plan_code: "pro", external_id: "deal-4054", name: "Acme Pro", subscription_at: "2027-01-01" },
    } }]]);
  });

  it("sends no start day when none is given, and says it starts when approved", async () => {
    const g = lago();
    await customer(g).subscribe(pro);
    const [{ body }] = g.lagobilling.lagoSubscriptionCreate.mock.calls[0] as [{ body: Record<string, object> }];
    expect(body.starts).toBe("when approved");
    expect(body.subscription).toEqual({ external_customer_id: "acme.example", plan_code: "pro", external_id: "deal-4054" });
  });

  it("states a price in its currency's own decimals, and that more is charged", async () => {
    for (const [plan, price] of [
      [{ amount_currency: "JPY", interval: "yearly", pay_in_advance: false }, "9900 JPY yearly in arrears"],
      [{ amount_currency: "KWD", charges: [{ code: "seats" }] }, "9.900 KWD monthly in advance, plus charges"],
      [{ amount_currency: "HUF", fixed_charges: [{ code: "setup" }] }, "9900 HUF monthly in advance, plus charges"],
      [{ amount_currency: "BHD" }, "9.900 BHD monthly in advance"],
      [{ amount_currency: "CLF" }, "0.9900 CLF monthly in advance"],
    ] as const) {
      const g = lago({ plan: { ...PLAN, ...plan } });
      await customer(g).subscribe(pro);
      expect(g.lagobilling.lagoSubscriptionCreate.mock.calls[0][0]).toMatchObject({ body: { price } });
    }
  });

  it("says what a plan bills at least, and that it starts with a trial", async () => {
    const g = lago({ plan: { ...PLAN, amount_cents: 0, minimum_commitment: { amount_cents: 500000 }, trial_period: 14.0 } });
    await customer(g).subscribe(pro);
    expect(g.lagobilling.lagoSubscriptionCreate.mock.calls[0][0]).toMatchObject({ body: { price: "0.00 USD monthly in advance", minimum: "5000.00 USD monthly", trial: "14 days from this id's first start" } });
    const plain = lago({ plan: { ...PLAN, trial_period: 0.0 } });
    await customer(plain).subscribe(pro);
    const [{ body }] = plain.lagobilling.lagoSubscriptionCreate.mock.calls[0] as [{ body: object }];
    expect(Object.keys(body)).toEqual(["customer", "customer_id", "plan", "plan_code", "price", "starts", "subscription_id", "subscription"]);
  });

  // Lago reads a day as midnight UTC, which is still the day before in New York, and goes by that day.
  it("says when a start day begins, and the customer's time zone where that can be another day", async () => {
    for (const [startsAt, zone, said] of [
      ["2027-01-01", "UTC", { starts: "2027-01-01 00:00 UTC" }],
      ["2027-01-01", "America/New_York", { starts: "2027-01-01 00:00 UTC", customer_time_zone: "America/New_York" }],
      ["2027-01-01T09:30", "UTC", { starts: "2027-01-01T09:30 UTC" }],
      ["2027-01-01T00:00:00-05:00", "America/New_York", { starts: "2027-01-01T00:00:00-05:00", customer_time_zone: "America/New_York" }],
    ] as const) {
      const g = lago({ customer: { ...CUSTOMER, applicable_timezone: zone } });
      await customer(g).subscribe({ ...pro, startsAt });
      const [{ body }] = g.lagobilling.lagoSubscriptionCreate.mock.calls[0] as [{ body: Record<string, unknown> }];
      expect(body).toMatchObject({ ...said, subscription: { subscription_at: startsAt } });
      expect("customer_time_zone" in body).toBe("customer_time_zone" in said);
    }
  });

  // A request shows the first 60 characters of a value.
  it("shows both ends of a long id, and sends it whole", async () => {
    const long = (end: string) => `${"a".repeat(80)}-${end}`;
    const g = lago({ customer: { external_id: long("east"), name: "Acme" }, plan: { ...PLAN, code: long("gold") } });
    await customer(g, { externalId: long("east") }).subscribe({ planCode: long("gold"), subscriptionId: long("0001") });
    const [{ body }] = g.lagobilling.lagoSubscriptionCreate.mock.calls[0] as [{ body: Record<string, string> }];
    for (const [field, end] of [["customer_id", "-east"], ["plan_code", "-gold"], ["subscription_id", "-0001"]]) {
      expect(body[field]).toHaveLength(60);
      expect(body[field].endsWith(end)).toBe(true);
    }
    expect(body.subscription).toEqual({ external_customer_id: long("east"), plan_code: long("gold"), external_id: long("0001") });
  });

  it("keeps the price of any plan within the 60 characters a request shows", async () => {
    const g = lago({ plan: { ...PLAN, amount_cents: 99999999, interval: "semiannual", pay_in_advance: false, charges: [{ code: "seats" }] } });
    await customer(g).subscribe(pro);
    const [{ body }] = g.lagobilling.lagoSubscriptionCreate.mock.calls[0] as [{ body: Record<string, string> }];
    expect(body.price.slice(0, 60)).toContain("999999.99 USD semiannual in arrears, plus charges");
  });

  it("asks nobody for a subscription that is there, active or yet to start, and returns it", async () => {
    const active = { lago_id: "s1", external_id: "deal-4054", external_customer_id: "acme.example", status: "active", plan_code: "pro", started_at: "2026-01-01T00:00:00Z", name: "x" };
    const g = lago({ active: [active] });
    expect(await customer(g).subscribe({ ...pro, startsAt: "2027-01-01" })).toEqual({
      sent: true, status: "already", request: null, note: expect.stringMatching(/deal-4054 on the plan pro already \(active\), and its name and start stay/),
      subscription: { lago_id: "s1", external_id: "deal-4054", status: "active", plan_code: "pro", started_at: "2026-01-01T00:00:00Z" },
    });
    nothingSent(g);
    const later = lago({ scheduled: [{ lago_id: "s2", external_id: "deal-4054", external_customer_id: "acme.example", status: "pending", plan_code: "pro" }] });
    expect(await customer(later).subscribe(pro)).toMatchObject({ status: "already", subscription: { lago_id: "s2", status: "pending" } });
    expect(later.realm.query.mock.calls[0][0]).toMatchObject({ params: { customer: "acme.example" } });
    nothingSent(later);
  });

  // The likeliest way to bill twice, and sometimes meant: so it is said, and not refused.
  it("says when the customer is on this plan already, under another id", async () => {
    const s = (id: string, more: object) => ({ lago_id: id, external_id: id, external_customer_id: "acme.example", status: "active", plan_code: "pro", started_at: "2026-01-31T09:00:00.000Z", ...more });
    const later = (id: string, more: object = {}) => s(id, { status: "pending", started_at: null, subscription_at: "2999-03-01T00:00:00Z", ...more });
    const long = `${"a".repeat(80)}-0001`;
    for (const [has, said] of [
      [{ onPlan: [s("deal-1", {})] }, "as deal-1 since 2026-01-31"],
      [{ scheduled: [later("deal-2")] }, "as deal-2 from 2999-03-01"],
      // A plan change that waits for the period's end carries the day its subscription first started.
      [{ scheduled: [later("deal-2", { subscription_at: "2025-03-01T00:00:00Z" })] }, "as deal-2, yet to start"],
      [{ onPlan: [s("deal-1", {}), s("deal-0", {})], scheduled: [later("deal-2")] }, "as deal-1 since 2026-01-31, and 2 more"],
      // The realm's own read, minutes old, may still have as scheduled what has started.
      [{ onPlan: [s("deal-1", {})], scheduled: [later("deal-1")] }, "as deal-1 since 2026-01-31"],
      [{ onPlan: [s(long, {}), s("deal-0", {})] }, `as ${"a".repeat(13)}…${"a".repeat(9)}-0001 since 2026-01-31, and 1 more`],
      [{ scheduled: [later("deal-3", { plan_code: "basic" })] }, undefined],
      [{}, undefined],
      // Lago has more than it listed: neither silence nor a part of them would be true.
      [{ onPlan: [s("deal-1", {})], onPlanInAll: 101 }, "could not be checked"],
    ] as const) {
      const g = lago(has as never);
      expect((await customer(g).subscribe(pro)).status).toBe("pending");
      const [{ body }] = g.lagobilling.lagoSubscriptionCreate.mock.calls[0] as [{ body: Record<string, string> }];
      expect(body.already_on_this_plan).toBe(said);
      expect(body.already_on_this_plan?.length ?? 0).toBeLessThanOrEqual(60);
      expect(g.lagobilling.lagoSubscriptionShow.mock.calls).toEqual([[{ external_id: "deal-4054" }], [{ external_customer_id: "acme.example", plan_code: "pro" }]]);
    }
  });

  it("never changes a plan, and never takes another customer's id", async () => {
    const there = { lago_id: "s1", external_id: "deal-4054", external_customer_id: "acme.example", status: "active", plan_code: "basic" };
    for (const [has, why] of [
      [{ active: [there] }, /is on the plan basic already/],
      [{ scheduled: [{ ...there, status: "pending" }] }, /is on the plan basic already/],
      [{ active: [{ ...there, plan_code: "pro", external_customer_id: "other.example" }] }, /in use for another customer/],
    ] as const) {
      const g = lago(has as never);
      expect(await customer(g).subscribe(pro)).toMatchObject({ sent: false, status: "refused", request: null, note: expect.stringMatching(why) });
      nothingSent(g);
    }
  });

  it("asks nobody when it can't say what they would agree to", async () => {
    for (const [has, args, why] of [
      [{}, { planCode: "", subscriptionId: "x" }, /planCode and a subscriptionId/],
      [{}, undefined, /planCode and a subscriptionId/],
      [{}, { ...pro, startsAt: "next month" }, /not an ISO date/],
      [{}, { ...pro, startsAt: "2027-02-30" }, /not an ISO date/],
      [{ customer: null }, pro, /Lago has no customer acme\.example.*nothing was sent/],
      [{ customer: { ...CUSTOMER, external_id: "acme" } }, pro, /Lago has no customer acme\.example/],
      // The request would show it as deal-4054, and Lago would bill it as a second subscription.
      [{}, { ...pro, subscriptionId: "deal-4054\u200b" }, /characters that can't be seen/],
      [{ plan: { ...PLAN, minimum_commitment: { amount_cents: null } } }, pro, /minimum of plan pro has no amount/],
      [{ plan: null }, pro, /plan pro could not be read.*nothing was sent/],
      [{ plan: { ...PLAN, amount_cents: null } }, pro, /plan pro has no amount/],
      // Lago prices some plans by rate cards, which its plan record leaves out: the amount alone would read as free.
      [{ plan: { ...PLAN, amount_cents: 0, interval: null } }, pro, /plan pro has no billing interval/],
    ] as const) {
      const g = lago(has);
      await expect(customer(g).subscribe(args as never)).rejects.toThrow(why);
      nothingSent(g);
    }
    await expect(customer(lago(), { id: "l-1" }).subscribe(pro)).rejects.toThrow(/no externalId/);
    const silent = lago();
    silent.lagobilling.lagoSubscriptionShow.mockRejectedValue(new Error("api-status"));
    await expect(customer(silent).subscribe(pro)).rejects.toThrow(/subscription deal-4054 could not be read.*nothing was sent/);
    nothingSent(silent);
    const partly = lago();
    partly.realm.query.mockResolvedValue({ rows: [], warnings: ["PARTIAL_RESULT: the source failed"] } as never);
    await expect(customer(partly).subscribe(pro)).rejects.toThrow(/could not be read in full/);
    nothingSent(partly);
    // One of those left out could be this very id.
    const cut = lago({ scheduled: Array.from({ length: 512 }, (_, i) => ({ external_id: `s-${i}`, plan_code: "basic" })) });
    await expect(customer(cut).subscribe(pro)).rejects.toThrow(/yet to start has more than 511/);
    nothingSent(cut);
  });
});

describe("LagoInvoice.writeOff", () => {
  it("asks with whose invoice it is and what is owed on it, as Lago has them now", async () => {
    const g = lago();
    expect(await invoice(g, { id: "inv-9", number: "OLD-1", paymentStatus: "succeeded" }).writeOff()).toEqual({ sent: false, status: "pending", request: "req_1", note: "it is pending" });
    expect(g.lagobilling.lagoInvoiceVoid.mock.calls).toEqual([[{ lago_id: "inv-9", body: { invoice_number: "ACM-0042", customer: "Acme", customer_id: "acme.example", amount_owed: "1200.00 USD" } }]]);
    const part = lago({ invoice: { ...INVOICE, total_due_amount_cents: 70000 } });
    await invoice(part).writeOff();
    expect(part.lagobilling.lagoInvoiceVoid.mock.calls[0][0]).toMatchObject({ body: { amount_owed: "700.00 USD of 1200.00 USD" } });
  });

  // Voiding costs this too: Lago puts the prepaid credits back in the customer's wallet, and lets a coupon be used again.
  it("says what the customer can use again once the invoice is void", async () => {
    for (const [has, said] of [
      [{ prepaid_credit_amount_cents: 90000, coupons_amount_cents: 5000 }, "900.00 USD prepaid credits, 50.00 USD coupons"],
      [{ prepaid_credit_amount_cents: 999999999, coupons_amount_cents: 999999999 }, "9999999.99 USD prepaid credits, 9999999.99 USD coupons"],
      [{ prepaid_credit_amount_cents: 90000, coupons_amount_cents: 0 }, "900.00 USD prepaid credits"],
      [{ prepaid_credit_amount_cents: 0, coupons_amount_cents: 5000 }, "50.00 USD coupons"],
      [{ prepaid_credit_amount_cents: 0, coupons_amount_cents: 0 }, undefined],
    ] as const) {
      const g = lago({ invoice: { ...INVOICE, ...has } });
      await invoice(g).writeOff();
      const [{ body }] = g.lagobilling.lagoInvoiceVoid.mock.calls[0] as [{ body: Record<string, string> }];
      expect(body.customer_can_use_again).toBe(said);
      expect("customer_can_use_again" in body).toBe(said !== undefined);
      expect(said?.length ?? 0).toBeLessThanOrEqual(60);
    }
  });

  // Lago's void gives back prepaid credits and coupons only, and a progressive invoice that is void no longer counts as billed.
  it("says what the customer loses, and what Lago will bill again", async () => {
    for (const [has, said] of [
      [{ credit_notes_amount_cents: 30000 }, { customer_loses: "300.00 USD of credit notes" }],
      [{ credit_notes_amount_cents: 0, invoice_type: "subscription" }, {}],
      [{ invoice_type: "progressive_billing" }, { billed_again: "its usage, unless its period is invoiced already" }],
    ] as const) {
      const g = lago({ invoice: { ...INVOICE, ...has } });
      await invoice(g).writeOff();
      const [{ body }] = g.lagobilling.lagoInvoiceVoid.mock.calls[0] as [{ body: object }];
      expect(body).toEqual({ invoice_number: "ACM-0042", customer: "Acme", customer_id: "acme.example", amount_owed: "1200.00 USD", ...said });
    }
  });

  it("shows ids where Lago has no name or number", async () => {
    const g = lago({ invoice: { ...INVOICE, number: null, customer: { external_id: "acme.example", name: "" } }, plan: { ...PLAN, name: "" }, customer: { ...CUSTOMER, name: null } });
    await invoice(g).writeOff();
    expect(g.lagobilling.lagoInvoiceVoid.mock.calls[0][0]).toMatchObject({ body: { invoice_number: "inv-9", customer: "acme.example" } });
    await customer(g).subscribe(pro);
    expect(g.lagobilling.lagoSubscriptionCreate.mock.calls[0][0]).toMatchObject({ body: { customer: "acme.example", plan: "pro" } });
    const paid = lago({ invoice: { ...INVOICE, number: null, payment_status: "succeeded" } });
    expect((await invoice(paid).writeOff()).note).toContain("invoice inv-9 is paid");
    const long = lago({ invoice: { ...INVOICE, customer: { external_id: `${"a".repeat(80)}-east`, name: "Acme" } } });
    await invoice(long).writeOff();
    expect(long.lagobilling.lagoInvoiceVoid.mock.calls[0][0]).toMatchObject({ body: { customer_id: expect.stringMatching(/^a{29}….{25}-east$/) } });
  });

  it("asks nobody about an invoice that is void already", async () => {
    const g = lago({ invoice: { ...INVOICE, status: "voided", total_due_amount_cents: 0 } });
    expect(await invoice(g).writeOff()).toEqual({ sent: true, status: "already", request: null, note: expect.stringMatching(/ACM-0042 voided already/) });
    nothingSent(g);
  });

  it("refuses one that is paid now, or isn't money the customer owes, and says why", async () => {
    for (const [has, why] of [
      [{ payment_status: "succeeded" }, /is paid/], [{ status: "draft" }, /is draft/], [{ total_due_amount_cents: 0 }, /nothing is owed/], [{ self_billed: true }, /self-billed/],
    ] as const) {
      const g = lago({ invoice: { ...INVOICE, ...has } });
      expect(await invoice(g, { id: "inv-9", paymentStatus: "failed" }).writeOff()).toEqual({ sent: false, status: "refused", request: null, note: expect.stringMatching(why) });
      nothingSent(g);
    }
  });

  it("asks nobody when it can't say what they would agree to", async () => {
    for (const [has, why] of [
      [{ payment_status: undefined }, /cannot say whether/], [{ total_due_amount_cents: null }, /no amount/], [{ currency: null }, /no currency/], [{ customer: undefined }, /names no customer/],
    ] as const) {
      const g = lago({ invoice: { ...INVOICE, ...has } });
      await expect(invoice(g).writeOff()).rejects.toThrow(why);
      nothingSent(g);
    }
    const gone = lago({ invoice: null });
    await expect(invoice(gone).writeOff()).rejects.toThrow(/invoice inv-9 could not be read.*nothing was sent/);
    await expect(invoice(gone, {}).writeOff()).rejects.toThrow(/no id/);
    nothingSent(gone);
  });
});

describe("what a command returns", () => {
  it("is where the owner's answer stands, and never that it was sent when it wasn't", async () => {
    for (const [status, sent] of [["pending", false], ["approved", true], ["rejected", false], ["unknown", false]] as const) {
      const g = lago({ answer: held(status) });
      expect(await invoice(g).writeOff()).toEqual({ sent, status, request: "req_1", note: `it is ${status}` });
      expect(await customer(g).subscribe(pro)).toEqual({ sent, status, request: "req_1", note: `it is ${status}`, subscription: null });
    }
    const made = lago({ answer: { subscription: { lago_id: "s1", external_id: "deal-4054", status: "active", plan_code: "pro" } } });
    expect(await customer(made).subscribe(pro)).toMatchObject({ sent: true, status: "sent", subscription: { lago_id: "s1" } });
  });
});

/*
 * A namespace two installed realms both contribute is withdrawn from both, every function in it,
 * so a name a CRM realm also uses ("customer") takes subscribe away whenever that realm is
 * installed beside this one. The namespace is the class's name in lower case.
 */
describe("the published namespaces", () => {
  it("are this realm's own", () => {
    expect(Object.keys(handlers).map((name) => name.toLowerCase()).sort()).toEqual(["lagocustomer", "lagoinvoice", "lagosubscription"]);
  });
});
