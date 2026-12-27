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
import { CAP, daysBetween, flag, money, num, perCurrency, read, text, uncapped } from "./read.ts";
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

/* One customer's records, all of them. None at all is "none" only for a customer Lago has: a list Lago answered 404,
   and an id it doesn't know, come back as no rows with no warning, and would read as nothing owed. */
async function ofCustomer(gateway: unknown, what: string, cypher: string, customer: string): Promise<Row[]> {
  const rows = uncapped(await read(gateway, what, cypher, { customer }), what);
  if (rows.length > 0) return rows;
  const found = await read(gateway, "this customer",
    `MATCH (books:LagoBooks {scope:'all'})-[:HAS_CUSTOMER]->(c:LagoCustomer) WHERE c.externalId = $customer RETURN c.externalId AS externalId LIMIT ${CAP}`, { customer });
  if (found.length === 0) throw new Error(`cannot say anything of ${what}: Lago has no customer ${customer}, or could not be read`);
  return rows;
}

/* A price per one period, annualized through the plan's interval, the way LagoRecurringRevenue counts it. */
function annualize(price: Money | null, interval: string | null): Money | null {
  const perYear = interval ? PERIODS_PER_YEAR[interval] : undefined;
  return price === null || perYear === undefined ? null : { amount: money(price.amount * perYear), currency: price.currency };
}

/* A customer's ACTIVE subscriptions with their plans. */
async function activeSubscriptions(gateway: unknown, customer: string): Promise<ActiveSubscription[]> {
  const rows = await ofCustomer(gateway, "this customer's active subscriptions",
    `MATCH (books:LagoBooks {scope:'all'})-[:HAS_SUBSCRIPTION]->(s:LagoSubscription) WHERE s.customerExternalId = $customer AND s.status = 'active'
     OPTIONAL MATCH (s:LagoSubscription)-[:ON_PLAN]->(p:LagoPlan)
     RETURN s.externalId AS externalId, s.product AS product, p.name AS planName, p.interval AS interval,
            s.amount AS amount, s.currency AS currency, s.endingOn AS endingOn,
            s.billingTime AS billingTime, s.subscriptionAt AS subscriptionAt, s.startedOn AS startedOn,
            s.nextPlanCode AS nextPlanCode
     LIMIT ${CAP}`, customer);
  return rows.map((r: Row) => {
    const price = priceOf(r);
    return {
      externalId: text(r.externalId),
      product: text(r.product),
      planName: text(r.planName),
      interval: text(r.interval),
      price,
      annualized: annualize(price, text(r.interval)),
      endingOn: day(r.endingOn),
      billingTime: text(r.billingTime),
      subscriptionAt: text(r.subscriptionAt),
      startedOn: text(r.startedOn),
      nextPlanCode: text(r.nextPlanCode),
    };
  });
}

/* A price in its currency, or null when either was not read: an amount of no currency would be added to any other. */
function priceOf(r: Row): Money | null {
  const amount = num(r.amount);
  const currency = text(r.currency);
  return amount === null || currency === null ? null : { amount, currency };
}

/* What an invoice still owes. An amount or a currency that was not read is refused: it is not nothing owed. */
function owed(r: Row): Money {
  const amount = num(r.amountDue);
  const currency = text(r.currency);
  if (amount === null || currency === null) throw new Error(`cannot say what is owed: no ${amount === null ? "amount" : "currency"} was read for invoice ${text(r.number)}`);
  if (amount < 0) throw new Error(`cannot say what is owed: invoice ${text(r.number)} reads ${amount}, less than nothing`);
  return { amount, currency };
}

/* Whether an invoice is unpaid: pending or failed, with something still owed. A status this realm does not know is
   refused, because left out of what is owed it would read as paid. */
function isUnpaid(r: Row): boolean {
  const status = text(r.paymentStatus);
  if (status === "succeeded") return false;
  if (status !== "pending" && status !== "failed") throw new Error(`cannot say what is owed: invoice ${text(r.number)} has the payment status ${status}`);
  if (num(r.amountDue) === 0) return false;
  return owed(r).amount > 0;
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
   * rules: unpaid is a finalized invoice whose paymentStatus is pending or failed and that still owes; overdue is one
   * whose due day (dueOn) has passed as of today, due today not included; failed is "collection was
   * tried and did not work". In arrears is at least one overdue; since is the oldest such dueOn. Per currency:
   * arrears (overdue amountDue), outstanding (all amountDue), and the counts of failed collections
   * and lost disputes. Lago's clock: a migrated invoice's own dates are in its collection().
   */
  @Reads()
  async standing() {
    const rows = await ofCustomer(this.gateway, "this customer's invoices",
      `${INVOICES} RETURN i.number AS number, i.paymentStatus AS paymentStatus, i.overdue AS overdue, i.currency AS currency,
              i.amountDue AS amountDue, i.dueOn AS dueOn, i.disputeLostOn AS disputeLostOn LIMIT ${CAP}`, customerKey(this.externalId));
    // Only an unpaid invoice's amount is asked for: a paid one owes nothing, whatever else it lacks.
    const unpaid = rows.filter(isUnpaid).map((r) => ({
      number: text(r.number),
      status: text(r.paymentStatus),
      overdue: flag(r.overdue),
      due: owed(r),
      dueOn: text(r.dueOn),
    }));
    const undated = unpaid.filter((i) => i.overdue === null || !i.dueOn);
    if (undated.length) throw new Error(`cannot say whether ${undated.map((i) => String(i.number)).join(", ")} is overdue: no due day was read`);
    const overdue = unpaid.filter((i) => i.overdue).sort((a, b) => String(a.dueOn).localeCompare(String(b.dueOn)));
    const failed = unpaid.filter((i) => i.status === "failed");
    const disputes = rows.filter((r) => text(r.disputeLostOn) !== null);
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
   * annualRecurring is today's prices for a whole year: a subscription with an endingOn is set to end that
   * day, and one with a nextPlanCode to move to that plan, so say so beside the figure.
   */
  @Reads()
  async exposure() {
    const customer = customerKey(this.externalId);
    const subs = await activeSubscriptions(this.gateway, customer);
    const unpriced = subs.filter((s) => s.annualized === null);
    if (unpriced.length) throw new Error(`cannot annualize ${unpriced.map((s) => s.externalId).join(", ")}: no plan interval or price was read`);
    const rows = await ofCustomer(this.gateway, "this customer's unpaid invoices",
      `${INVOICES} AND (i.paymentStatus <> 'succeeded' OR i.paymentStatus IS NULL) RETURN i.number AS number, i.paymentStatus AS paymentStatus, i.currency AS currency, i.amountDue AS amountDue LIMIT ${CAP}`, customer);
    return {
      annualRecurring: perCurrency(subs.map((s) => s.annualized as Money)),
      activeSubscriptions: subs.map((s) => ({ externalId: s.externalId, product: s.product, planName: s.planName, interval: s.interval, price: s.price, annualized: s.annualized, endingOn: s.endingOn, nextPlanCode: s.nextPlanCode })),
      owed: perCurrency(rows.filter(isUnpaid).map(owed)),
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
   * and the first renewal after it (renewsOn, null where it ends first, on endingOn): for "when do they next
   * renew as of <day>", pass that day as from.
   */
  @Reads()
  async renewals(args?: { from?: string; to?: string }) {
    const { from, to } = window(args?.from, args?.to, 90);
    const subs = await activeSubscriptions(this.gateway, customerKey(this.externalId));
    const renewals: { renewsOn: string; subscription: string | null; product: string | null; planName: string | null; interval: string | null; price: Money | null }[] = [];
    const periods: { subscription: string | null; periodStart: string | null; periodEnd: string | null; renewsOn: string | null; endingOn: string | null; nextPlanCode: string | null }[] = [];
    for (const s of subs) {
      const start = startDay(s.subscriptionAt, s.startedOn);
      // Left out, it would read as a subscription that does not renew.
      if (!start || !s.interval || !(s.interval in PERIODS_PER_YEAR)) throw new Error(`cannot say when ${s.externalId} renews: no start day or plan interval was read`);
      const at = periodAt(start, s.interval, s.billingTime, from);
      periods.push({ subscription: s.externalId, ...at, renewsOn: s.endingOn !== null && at.renewsOn > s.endingOn ? null : at.renewsOn, endingOn: s.endingOn, nextPlanCode: s.nextPlanCode });
      for (const renewsOn of renewalsBetween(start, s.interval, s.billingTime, from, to, s.endingOn)) {
        if (s.price === null) throw new Error(`cannot say what renews on ${renewsOn}: no price was read for ${s.externalId}`);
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
   * paid dates, daysLate (paid after due, business clock; negative when early; null while unpaid or when
   * either day is not recorded), the payment attempts recorded, in order, with status, method and failure
   * code, the failed ones counted, refunds and disputes. An invoice Lago raised itself carries no metadata,
   * and Lago keeps at most five entries on any invoice: a part that is empty was not recorded here, which
   * is not that nothing was tried, refunded or disputed. overdue goes by paymentStatus, even with nothing left
   * owed, and is null when no due day, or no payment status this realm knows, was read.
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
    const paymentStatus = text(rows[0].paymentStatus);
    return {
      invoice: text(rows[0].number),
      paymentStatus,
      overdue: ["pending", "succeeded", "failed"].includes(paymentStatus ?? "") ? flag(rows[0].overdue) : null,
      daysLate: h.paidOn && h.dueOn ? daysBetween(h.dueOn, h.paidOn) : null,
      ...h,
    };
  }
}

/*
 * A subscription and its plan as Lago has them now. Everything a figure or a date rests on is read here and not off
 * the object, which may be from before a plan change, or carry only some of its fields: an end or a change it does
 * not mention would read as none. The plan is optional: Lago ends a deleted plan's subscriptions and lists them still,
 * but no longer answers for the plan.
 */
async function subscriptionNow(gateway: unknown, self: { id?: unknown; externalId?: unknown }): Promise<Row> {
  const externalId = text(self.externalId);
  if (!externalId) throw new Error("not a Lago subscription: the object has no externalId; find one with a query first");
  const rows = await read(gateway, "this subscription",
    `MATCH (books:LagoBooks {scope:'all'})-[:HAS_SUBSCRIPTION]->(s:LagoSubscription) WHERE s.externalId = $externalId
     OPTIONAL MATCH (s:LagoSubscription)-[:ON_PLAN]->(p:LagoPlan)
     RETURN s.id AS id, s.status AS status, s.planCode AS code, p.name AS name, p.interval AS interval, s.amount AS amount, s.currency AS currency,
            s.endingOn AS endingOn, s.nextPlanCode AS nextPlanCode, s.billingTime AS billingTime, s.subscriptionAt AS subscriptionAt, s.startedOn AS startedOn
     LIMIT ${CAP}`, { externalId });
  // Lago gives the subscription a plan change starts the external id of the one it ends, so the id decides.
  const id = text(self.id);
  const own = id === null ? rows : rows.filter((r) => text(r.id) === id);
  if (own.length === 0) throw new Error(`Lago has no subscription ${externalId}${id === null ? "" : ` with the id ${id}`}, or it could not be read`);
  if (own.length > 1) throw new Error(`${own.length} subscriptions have the externalId ${externalId}, and the object has no id to say which; find it with a query that returns the whole subscription`);
  // Both answers rest on whether it bills: a status this realm does not know could be either.
  const status = text(own[0].status);
  if (!["active", "pending", "incomplete", "terminated", "canceled"].includes(status ?? "")) throw new Error(`cannot say whether ${externalId} bills: the status read is ${status}`);
  return own[0];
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
   * status says whether it bills: only an active one is recurring revenue. annualValue is today's price for
   * a whole year: endingOn is the day it is set to end and nextPlanCode the plan it is set to move to, each null when
   * there is none, so say so beside the figure. annualValue is null only for an ended (terminated or
   * canceled) subscription whose price or interval was not read, as when Lago has deleted its plan.
   */
  @Reads()
  async annualValue() {
    const p = await subscriptionNow(this.gateway, this);
    const interval = text(p.interval);
    const price = priceOf(p);
    const status = text(p.status);
    const annualValue = annualize(price, interval);
    if (annualValue === null && status !== "terminated" && status !== "canceled") throw new Error(`cannot annualize ${this.externalId}: no plan interval or price was read`);
    return {
      status,
      plan: { code: text(p.code), name: text(p.name), interval, periodsPerYear: interval ? PERIODS_PER_YEAR[interval] ?? null : null },
      price,
      annualValue,
      endingOn: day(p.endingOn),
      nextPlanCode: text(p.nextPlanCode),
    };
  }

  /**
   * When this subscription renews inside a window: every day it starts a new billing period, on
   * its anchor every plan interval (its start day for anniversary billing, clamped to a shorter
   * month's last day; the 1st for calendar billing), counted from the anchor, stopping where it is
   * set to end (endingOn). Only an active subscription renews: any other has none, and status says which it is. A plan change
   * already scheduled is NOT applied: nextPlanCode names that plan, whose interval holds from then on. from and to are
   * days (YYYY-MM-DD); from is today's UTC day and to 365 days after it when left out; at most three years.
   */
  @Reads()
  async renewals(args?: { from?: string; to?: string }) {
    const { from, to } = window(args?.from, args?.to, 365);
    const s = await subscriptionNow(this.gateway, this);
    const status = text(s.status);
    const interval = text(s.interval);
    const start = startDay(s.subscriptionAt, s.startedOn);
    const known = { window: { from, to }, status, interval, endingOn: day(s.endingOn), nextPlanCode: text(s.nextPlanCode) };
    if (status !== "active") return { ...known, renewals: [] as string[] };
    if (!start || !interval) throw new Error(`cannot say when ${this.externalId} renews: no start day or plan interval was read`);
    return { ...known, renewals: renewalsBetween(start, interval, s.billingTime, from, to, known.endingOn) };
  }
}
