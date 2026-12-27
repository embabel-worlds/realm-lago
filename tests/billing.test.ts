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
function lago(has: { customer?: object | null; plan?: object | null; active?: object[]; scheduled?: object[]; invoice?: object | null; answer?: object } = {}) {
  const found = (key: string, record: object | null) => vi.fn(async (_: object) => { if (!record) throw new Error("api-status"); return { [key]: record }; });
  const lagobilling = {
    lagoCustomerShow: found("customer", has.customer === undefined ? CUSTOMER : has.customer),
    lagoPlanShow: found("plan", has.plan === undefined ? PLAN : has.plan),
    lagoSubscriptionShow: found("subscriptions", has.active ?? []),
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
      customer: "Acme", customer_id: "acme.example", plan: "Pro", plan_code: "pro", price: "99.00 USD monthly before tax, in advance",
      starts: "2027-01-01", subscription_id: "deal-4054", invoice_text: "Acme Pro",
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
      [{ amount_currency: "JPY", interval: "yearly", pay_in_advance: false }, "9900 JPY yearly before tax, in arrears"],
      [{ amount_currency: "KWD", charges: [{ code: "seats" }] }, "9.900 KWD monthly before tax, plus charges, in advance"],
    ] as const) {
      const g = lago({ plan: { ...PLAN, ...plan } });
      await customer(g).subscribe(pro);
      expect(g.lagobilling.lagoSubscriptionCreate.mock.calls[0][0]).toMatchObject({ body: { price } });
    }
  });

  it("asks nobody for a subscription that is there, active or yet to start, and returns it", async () => {
    const active = { lago_id: "s1", external_id: "deal-4054", external_customer_id: "acme.example", status: "active", plan_code: "pro", started_at: "2026-01-01T00:00:00Z", name: "x" };
    const g = lago({ active: [active] });
    expect(await customer(g).subscribe({ ...pro, startsAt: "2027-01-01" })).toEqual({
      sent: true, status: "already", request: null, note: expect.stringMatching(/deal-4054 on the plan pro already \(active\), and its name and start stay/),
      subscription: { lago_id: "s1", external_id: "deal-4054", status: "active", plan_code: "pro", started_at: "2026-01-01T00:00:00Z" },
    });
    nothingSent(g);
    const later = lago({ scheduled: [{ lago_id: "s2", external_id: "deal-4054", status: "pending", plan_code: "pro" }] });
    expect(await customer(later).subscribe(pro)).toMatchObject({ status: "already", subscription: { lago_id: "s2", status: "pending" } });
    expect(later.realm.query.mock.calls[0][0]).toMatchObject({ params: { id: "deal-4054", customer: "acme.example" } });
    nothingSent(later);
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
      [{ customer: null }, pro, /customer acme\.example could not be read.*nothing was sent/],
      [{ plan: null }, pro, /plan pro could not be read.*nothing was sent/],
      [{ plan: { ...PLAN, amount_cents: null } }, pro, /plan pro has no amount/],
    ] as const) {
      const g = lago(has);
      await expect(customer(g).subscribe(args as never)).rejects.toThrow(why);
      nothingSent(g);
    }
    await expect(customer(lago(), { id: "l-1" }).subscribe(pro)).rejects.toThrow(/no externalId/);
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
