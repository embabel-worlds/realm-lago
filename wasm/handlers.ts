/*
 * Lago's records as objects that answer for themselves.
 *
 *   MATCH (b:LagoBooks)-[:HAS_CUSTOMER]->(c:LagoCustomer) WHERE c.externalId = 'C-1042' RETURN c
 *   c.standing()  c.exposure()  c.renewals({from, to})
 *
 * Each class is one of this realm's types; each public method answers a question finance asks of
 * the record and applies a rule this realm or the business vocabulary already declares, quoted in
 * its doc comment. A method reads this realm's own types through `this.gateway.realm.query`, with
 * the customer's external id sent to Lago, so it costs one customer's calls and never the book.
 *
 * HAS_INVOICE and HAS_SUBSCRIPTION reach every status, so each statement says which it means: a bill is
 * finalized, and a subscription that bills is active. Overdue is the realm's own: past dueOn today and
 * unpaid, not Lago's flag, which lags.
 *
 * Every method here only reads, and says so with `@Reads()`: the host then dispatches it with writes
 * refused and leaves the entity it was called on as it was, rather than reading it again afterwards.
 *
 * Money is a value of one currency, major units, and is never added across currencies.
 */
import { Entity, Reads } from "@embabel/realm-types";
import { LagoCustomerCommands, LagoInvoiceCommands } from "./commands.ts";
import { history } from "./history.ts";
import { day, periodAt, PERIODS_PER_YEAR, renewalsBetween, startDay, window } from "./periods.ts";
import { CAP, daysBetween, money, num, perCurrency, read, text, uncapped } from "./read.ts";
import type { Money, Row } from "./read.ts";

/*
 * One customer's bills, through the books' invoice door (lagoInvoicesAll), which sends the customer's id to
 * Lago. Lago's total beside them is the whole book's, so that producer's `totalIgnores` leaves it unread.
 */
const INVOICES =
  "MATCH (books:LagoBooks {scope:'all'})-[:HAS_INVOICE]->(i:LagoInvoice) WHERE i.customerExternalId = $customer AND i.invoiceStatus = 'finalized'";

interface ActiveSubscription {
  externalId: string | null;
  product: string | null;
  planName: string | null;
  interval: string | null;
  price: Money | null;
  annualized: Money | null;
  endingOn: string | null;
  billingTime: string | null;
  subscriptionAt: string | null;
  startedOn: string | null;
  nextPlanCode: string | null;
}

function customerKey(externalId: unknown): string {
  const key = text(externalId);
  if (!key) throw new Error("not a Lago customer: the object has no externalId; find one with MATCH (b:LagoBooks)-[:HAS_CUSTOMER]->(c:LagoCustomer) WHERE c.externalId = '…' RETURN c");
  return key;
}

/* A price per one period, annualized through the plan's interval, the way LagoRecurringRevenue counts it. */
function annualize(amount: number | null, interval: string | null, currency: string | null): Money | null {
  const perYear = interval ? PERIODS_PER_YEAR[interval] : undefined;
  return amount === null || perYear === undefined ? null : { amount: money(amount * perYear), currency };
}

/* A customer's ACTIVE subscriptions with their plans. */
async function activeSubscriptions(gateway: unknown, customer: string): Promise<ActiveSubscription[]> {
  const rows = await read(gateway, "this customer's active subscriptions",
    `MATCH (books:LagoBooks {scope:'all'})-[:HAS_SUBSCRIPTION]->(s:LagoSubscription) WHERE s.customerExternalId = $customer AND s.status = 'active'
     OPTIONAL MATCH (s:LagoSubscription)-[:ON_PLAN]->(p:LagoPlan)
     RETURN s.externalId AS externalId, s.product AS product, p.name AS planName, p.interval AS interval,
            s.amount AS amount, s.currency AS currency, s.endingOn AS endingOn,
            s.billingTime AS billingTime, s.subscriptionAt AS subscriptionAt, s.startedOn AS startedOn,
            s.nextPlanCode AS nextPlanCode
     LIMIT ${CAP}`, { customer });
  return uncapped(rows, "this customer's active subscriptions").map((r: Row) => {
    const currency = text(r.currency);
    const amount = num(r.amount);
    return {
      externalId: text(r.externalId),
      product: text(r.product),
      planName: text(r.planName),
      interval: text(r.interval),
      price: amount === null ? null : { amount, currency },
      annualized: annualize(amount, text(r.interval), currency),
      endingOn: text(r.endingOn),
      billingTime: text(r.billingTime),
      subscriptionAt: text(r.subscriptionAt),
      startedOn: text(r.startedOn),
      nextPlanCode: text(r.nextPlanCode),
    };
  });
}

/* What an invoice still owes. An amount that was not read is refused: it is not nothing owed. */
function owed(r: Row): Money {
  const amount = num(r.amountDue);
  if (amount === null) throw new Error(`cannot say what is owed: no amount was read for invoice ${text(r.number)}`);
  return { amount, currency: text(r.currency) };
}

const said = (ms: Money[]) => ms.map((m) => `${m.amount.toFixed(2)} ${m.currency ?? ""}`.trim()).join(" and ");

/**
 * One customer Lago bills, keyed by externalId, the business's id. Find one by it:
 * `MATCH (b:LagoBooks)-[:HAS_CUSTOMER]->(c:LagoCustomer) WHERE c.externalId = 'C-1042' RETURN c`,
 * or by name through `(:LagoCustomerSearch {term:'acme'})-[:FINDS]->(c)`.
 */
export class LagoCustomer extends LagoCustomerCommands {
  declare externalId: string;
  declare name: string;

  /**
   * Whether this customer is in good standing or in arrears, with the reasons, by this realm's
   * rules: unpaid is a finalized invoice whose paymentStatus is pending or failed; overdue is one
   * whose due day (dueOn) has passed as of today, due today not included; failed is "collection was
   * tried and did not work". In arrears is at least one overdue; since is the oldest such dueOn. Per currency:
   * arrears (overdue amountDue), outstanding (all amountDue), and the counts of failed collections
   * and lost disputes. Lago's clock: a migrated invoice's own dates are in its collection().
   */
  @Reads()
  async standing() {
    const rows = await read(this.gateway, "this customer's invoices",
      `${INVOICES} RETURN i.number AS number, i.paymentStatus AS paymentStatus, i.overdue AS overdue, i.currency AS currency,
              i.amountDue AS amountDue, i.dueOn AS dueOn, i.disputeLostOn AS disputeLostOn LIMIT ${CAP}`, { customer: customerKey(this.externalId) });
    const all = uncapped(rows, "this customer's invoices").map((r) => ({
      number: text(r.number),
      status: text(r.paymentStatus),
      overdue: r.overdue === true || r.overdue === "true",
      due: owed(r),
      dueOn: text(r.dueOn),
      disputeLost: text(r.disputeLostOn) !== null,
    }));
    const unpaid = all.filter((i) => i.status === "pending" || i.status === "failed");
    const overdue = unpaid.filter((i) => i.overdue).sort((a, b) => String(a.dueOn).localeCompare(String(b.dueOn)));
    const failed = unpaid.filter((i) => i.status === "failed");
    const disputes = all.filter((i) => i.disputeLost);
    const arrears = perCurrency(overdue.map((i) => i.due));
    const outstanding = perCurrency(unpaid.map((i) => i.due));
    const reasons: string[] = [];
    if (overdue.length) reasons.push(`${overdue.length} unpaid invoice${overdue.length === 1 ? " is" : "s are"} overdue, ${said(arrears)}, the oldest due ${overdue[0].dueOn}`);
    if (failed.length) reasons.push(`${failed.length} invoice${failed.length === 1 ? "" : "s"} failed collection`);
    if (disputes.length) reasons.push(`${disputes.length} payment dispute${disputes.length === 1 ? " was" : "s were"} lost`);
    if (!overdue.length && unpaid.length) reasons.push(`owes ${said(outstanding)}, none of it overdue`);
    if (!unpaid.length) reasons.push("nothing is unpaid");
    return {
      standing: overdue.length > 0 ? "in-arrears" : "good",
      since: overdue[0]?.dueOn ?? null,
      arrears,
      outstanding,
      unpaidInvoices: unpaid.length,
      overdueInvoices: overdue.map((i) => ({ number: i.number, dueOn: i.dueOn, paymentStatus: i.status, due: { amount: money(i.due.amount), currency: i.due.currency } })),
      failedCollections: failed.length,
      disputesLost: disputes.length,
      reasons,
    };
  }

  /**
   * What the business stands to lose if this customer leaves, by the vocabulary's rule: "the sum
   * of a customer's active subscriptions, annualized". Each active subscription's price per period
   * times its plan's periods per year (weekly 52, monthly 12, quarterly 4, semiannual 2, yearly 1),
   * as annualRecurring per currency, with the subscriptions behind it; and owed, what its unpaid
   * (pending or failed) invoices still owe now, per currency. Usage charges and taxes are not in it.
   */
  @Reads()
  async exposure() {
    const customer = customerKey(this.externalId);
    const subs = await activeSubscriptions(this.gateway, customer);
    const unpriced = subs.filter((s) => s.annualized === null);
    if (unpriced.length) throw new Error(`cannot annualize ${unpriced.map((s) => s.externalId).join(", ")}: no plan interval or price was read`);
    const rows = await read(this.gateway, "this customer's unpaid invoices",
      `${INVOICES} AND i.paymentStatus IN ['pending', 'failed'] RETURN i.number AS number, i.currency AS currency, i.amountDue AS amountDue LIMIT ${CAP}`, { customer });
    return {
      annualRecurring: perCurrency(subs.map((s) => s.annualized as Money)),
      activeSubscriptions: subs.map((s) => ({ externalId: s.externalId, product: s.product, planName: s.planName, interval: s.interval, price: s.price, annualized: s.annualized })),
      owed: perCurrency(uncapped(rows, "this customer's unpaid invoices").map(owed)),
    };
  }

  /**
   * When this customer's active subscriptions renew inside a window: every day one of them starts a
   * new billing period, which is the renewal (the end of a period is the day before it, not the
   * renewal). Periods start on the subscription's anchor every plan interval: its start day for
   * anniversary billing, a day the month lacks being the month's last (anchored on the 31st it
   * renews on the 30th of a 30-day month); the 1st for calendar billing. Counted from the anchor,
   * not from Lago's current period, so a window in the past or the future is answered alike;
   * stopping where it is set to end (endingOn), with the price per period of the plan it is on now.
   * A plan change already scheduled is NOT applied: nextPlanCode in `periods` names that plan, whose
   * price and interval hold from the change on, normally the first renewal after today. from and to are days
   * (YYYY-MM-DD); from is today's UTC day and to 90 days after it when left out; at most three
   * years. `periods` gives, per subscription, the period `from` falls in (periodStart, periodEnd)
   * and the first renewal after it (renewsOn, null where it ends first): for "when do they next
   * renew as of <day>", pass that day as from.
   */
  @Reads()
  async renewals(args?: { from?: string; to?: string }) {
    const { from, to } = window(args?.from, args?.to, 90);
    const subs = await activeSubscriptions(this.gateway, customerKey(this.externalId));
    const renewals: { renewsOn: string; subscription: string | null; product: string | null; planName: string | null; interval: string | null; price: Money | null }[] = [];
    const periods: { subscription: string | null; periodStart: string | null; periodEnd: string | null; renewsOn: string | null; nextPlanCode: string | null }[] = [];
    for (const s of subs) {
      const start = startDay(s.subscriptionAt, s.startedOn);
      // Left out, it would read as a subscription that does not renew.
      if (!start || !s.interval || !(s.interval in PERIODS_PER_YEAR)) throw new Error(`cannot say when ${s.externalId} renews: no start day or plan interval was read`);
      const ending = day(s.endingOn);
      const at = periodAt(start, s.interval, s.billingTime, from);
      periods.push({ subscription: s.externalId, ...at, renewsOn: ending !== null && at.renewsOn > ending ? null : at.renewsOn, nextPlanCode: s.nextPlanCode });
      for (const renewsOn of renewalsBetween(start, s.interval, s.billingTime, from, to, ending)) {
        renewals.push({ renewsOn, subscription: s.externalId, product: s.product, planName: s.planName, interval: s.interval, price: s.price });
      }
    }
    renewals.sort((a, b) => a.renewsOn.localeCompare(b.renewsOn) || String(a.subscription).localeCompare(String(b.subscription)));
    return { window: { from, to }, periods, renewals };
  }
}

/**
 * One finalized Lago invoice. Find a customer's with
 * `MATCH (b:LagoBooks)-[:HAS_INVOICE]->(i:LagoInvoice) WHERE i.customerExternalId = 'C-1042' AND i.invoiceStatus = 'finalized' RETURN i`.
 */
export class LagoInvoice extends LagoInvoiceCommands {
  declare id: string;
  declare number: string;
  declare customerExternalId: string;

  /**
   * What collection has tried on this invoice and how it ended. Lago's own paymentStatus (pending,
   * succeeded, failed) and whether it is overdue (past dueOn today and unpaid); and, from the invoice's metadata, which is where a
   * migrated book keeps what Lago cannot (LagoInvoiceMetadata), the business's own issue, due and
   * paid dates, daysLate (paid after due, business clock; null while unpaid), every payment attempt
   * in order with its status, method and failure code, the failed attempts, refunds and disputes.
   * An invoice Lago raised itself carries no metadata, so those parts are empty.
   */
  @Reads()
  async collection() {
    const id = text(this.id);
    if (!id) throw new Error("not a Lago invoice: the object has no id; find one with a query first");
    const rows = await read(this.gateway, "this invoice's metadata",
      `${INVOICES} AND i.id = $id
       OPTIONAL MATCH (i:LagoInvoice)-[:HAS_METADATA]->(m:LagoInvoiceMetadata)
       RETURN i.number AS number, i.paymentStatus AS paymentStatus, i.overdue AS overdue, m.key AS key, m.value AS value LIMIT ${CAP}`,
      { customer: customerKey(this.customerExternalId), id });
    if (rows.length === 0) throw new Error(`invoice ${text(this.number) ?? id} is not among ${this.customerExternalId}'s finalized invoices`);
    const h = history(uncapped(rows, "this invoice's metadata").filter((r) => text(r.key) !== null).map((r) => ({ key: String(r.key), value: String(r.value ?? "") })));
    return {
      invoice: text(rows[0].number),
      paymentStatus: text(rows[0].paymentStatus),
      overdue: rows[0].overdue === true || rows[0].overdue === "true",
      daysLate: h.paidOn && h.dueOn ? daysBetween(h.dueOn, h.paidOn) : null,
      ...h,
    };
  }
}

/**
 * One Lago subscription: a customer on a plan. Find a customer's with
 * `MATCH (b:LagoBooks)-[:HAS_SUBSCRIPTION]->(s:LagoSubscription) WHERE s.customerExternalId = 'C-1042' RETURN s`.
 */
export class LagoSubscription extends Entity {
  declare id: string;
  declare externalId: string;
  declare amount: number;
  declare currency: string;
  declare periodEndsOn: string;
  declare endingOn: string;
  declare billingTime: string;
  declare subscriptionAt: string;
  declare startedOn: string;
  declare nextPlanCode: string;

  /**
   * What this subscription is worth a year: its price per one period (amount, which "annualize
   * through the plan's interval, never by assuming monthly") times its plan's periods per year
   * (weekly 52, monthly 12, quarterly 4, semiannual 2, yearly 1), as money, with the plan it is on.
   * status says whether it bills: only an active one is recurring revenue.
   */
  @Reads()
  async annualValue() {
    const externalId = text(this.externalId);
    if (!externalId) throw new Error("not a Lago subscription: the object has no externalId; find one with a query first");
    const rows = await read(this.gateway, "this subscription's plan",
      `MATCH (books:LagoBooks {scope:'all'})-[:HAS_SUBSCRIPTION]->(s:LagoSubscription) WHERE s.externalId = $externalId
       MATCH (s:LagoSubscription)-[:ON_PLAN]->(p:LagoPlan)
       RETURN s.id AS id, s.status AS status, p.code AS code, p.name AS name, p.interval AS interval, s.amount AS amount, s.currency AS currency LIMIT ${CAP}`, { externalId });
    // Lago gives the subscription a plan change starts the external id of the one it ends, so the id decides.
    const id = text(this.id);
    const own = id === null ? rows : rows.filter((r) => text(r.id) === id);
    if (own.length === 0) throw new Error(`no plan was found for subscription ${externalId}`);
    if (own.length > 1) throw new Error(`${own.length} subscriptions have the externalId ${externalId}, and the object has no id to say which; find it with a query that returns the whole subscription`);
    const p = own[0];
    const interval = text(p.interval);
    const amount = num(p.amount);
    return {
      status: text(p.status),
      plan: { code: text(p.code), name: text(p.name), interval, periodsPerYear: interval ? PERIODS_PER_YEAR[interval] ?? null : null },
      price: amount === null ? null : { amount, currency: text(p.currency) },
      annualValue: annualize(amount, interval, text(p.currency)),
    };
  }

  /**
   * When this subscription renews inside a window: every day it starts a new billing period, on
   * its anchor every plan interval (its start day for anniversary billing, clamped to a shorter
   * month's last day; the 1st for calendar billing), counted from the anchor, stopping where it is
   * set to end (endingOn). Only an active subscription renews: any other has none. A plan change
   * already scheduled is NOT applied: nextPlanCode names that plan, whose interval holds from then on. from and to are
   * days (YYYY-MM-DD); from is today's UTC day and to 365 days after it when left out; at most three years.
   */
  @Reads()
  async renewals(args?: { from?: string; to?: string }) {
    const { from, to } = window(args?.from, args?.to, 365);
    const start = startDay(this.subscriptionAt, this.startedOn);
    if (!start) throw new Error(`cannot say when ${text(this.externalId) ?? "this subscription"} renews: the object has no start day; find it with a query that returns the whole subscription`);
    const { status, plan: { interval } } = await this.annualValue();
    if (!interval) throw new Error(`subscription ${this.externalId}'s plan has no interval`);
    if (status !== "active") return { window: { from, to }, interval, nextPlanCode: text(this.nextPlanCode), renewals: [] as string[] };
    return { window: { from, to }, interval, nextPlanCode: text(this.nextPlanCode), renewals: renewalsBetween(start, interval, this.billingTime, from, to, day(this.endingOn)) };
  }
}
