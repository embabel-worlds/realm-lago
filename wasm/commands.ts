/*
 * What billing can do to a Lago customer or invoice. The types in handlers.ts extend these classes.
 * Each command calls one of the two writes of apis/lago-writes.json, which realm.ts declares as the API
 * `lagobilling`. An operation's fields go under `body`; its path parameter doesn't.
 *
 * Both move money, and both ask the owner every time, because each says `approval: always`. The host then
 * answers the call at once with the request it made, not with Lago's record, so what a command returns
 * says which of the two it is.
 *
 * The owner reads the fields of the call, and Lago's own are ids. So each command first reads from Lago what
 * the ids stand for, and sends the names and the amount along; Lago ignores them. They are read uncached and
 * never taken from the object, which may be old or carry whatever its caller put there.
 */
import { Entity, Reads } from "@embabel/realm-types";
import { CAP, num, read, text, uncapped } from "./read.ts";
import type { Row } from "./read.ts";

export interface Subscription {
  /** The plan to bill on, by its code in Lago. */
  planCode: string;
  /**
   * The subscription's own id in the business's terms, such as the deal it came from. While it is active or
   * yet to start, subscribing again with the same id starts nothing, so a retry cannot double-bill. Another id
   * is another subscription, billed as well.
   */
  subscriptionId: string;
  /** What the subscription is called on invoices. */
  name?: string;
  /** When billing starts, as an ISO date or date-time; when the owner approves if omitted. A day begins at midnight UTC. Billing days that have passed when the owner approves are not made up for. */
  startsAt?: string;
}

/** What Lago has of a subscription, the parts a caller acts on. */
export interface LagoSubscriptionRecord {
  lago_id: string;
  external_id: string;
  status: string;
  plan_code: string;
  started_at?: string;
}

/** What became of a command. */
export interface Outcome {
  /** Whether it is done in Lago: false while it waits for the owner and after a no, and when that is `unknown`. */
  sent: boolean;
  /**
   * Where the owner's answer stands: `pending`, `approved` (it was sent when they approved it, and not
   * again now), `rejected`, or `unknown` (sent, and no good answer came back, so look in Lago).
   * `already`: Lago has it so, nobody was asked and nothing was sent now. `refused`: this realm won't ask for it,
   * and `note` says why. `sent`: it went out now, without a request.
   */
  status: string;
  /** The request in Approvals, when the owner was asked. */
  request: string | null;
  /** Where the request stands, in the host's words, or what Lago has already, or why it was refused. */
  note: string | null;
}

/** What became of a subscription. */
export interface SubscribeOutcome extends Outcome {
  /** The subscription as Lago has it, when it is there already; null while it waits, and when only the request says it was made. */
  subscription: LagoSubscriptionRecord | null;
}

interface Neighbor {
  id: string;
  label: string;
  name?: string;
  hops: number;
  relPath?: string[];
}

const lago = (gateway: unknown) => (gateway as { lagobilling: Record<string, (args: unknown) => Promise<Row | null>> }).lagobilling;
const kg = (gateway: unknown) => (gateway as { kg: { neighbors(args: unknown): Promise<Neighbor[]> } }).kg;

/** Lago's answer, or the host's when the call is held for the owner, which it marks `held: true`. */
function outcome(answer: Row | null): Outcome {
  if (answer?.held !== true) return { sent: true, status: "sent", request: null, note: null };
  const status = text(answer.status) ?? "unknown";
  return { sent: status === "approved", status, request: text(answer.request), note: text(answer.note) };
}

const already = (note: string): Outcome => ({ sent: true, status: "already", request: null, note: `${note}. Nobody was asked and nothing was sent now` });

/** Returned and not thrown, because the host doesn't pass a thrown message on to the caller, who has to know. */
const refused = (note: string): Outcome => ({ sent: false, status: "refused", request: null, note: `${note}. Nobody was asked and nothing was sent` });

/** Thrown where the owner could not be told what they would agree to. */
const notAsked = (why: string) => new Error(`${why}. Nobody was asked and nothing was sent`);

/** What Lago's reads answer, each its own part. */
interface Answers {
  customers: Row[];
  subscriptions: Row[];
  plan: Row;
  invoice: Row;
}

/** Lago's answer as it is now, which has `key`. A failed read doesn't say whether the record is missing or Lago didn't answer. */
async function lagoNow<K extends keyof Answers>(what: string, key: K, asked: Promise<Row | null>): Promise<Pick<Answers, K> & { meta?: Row }> {
  let answer: Row | null;
  try {
    answer = await asked;
  } catch (e) {
    throw notAsked(`${what} could not be read: Lago has none, or didn't answer (${(e as Error)?.message ?? e})`);
  }
  if (!answer?.[key]) throw notAsked(`${what} could not be read`);
  return answer as unknown as Pick<Answers, K> & { meta?: Row };
}

/* How many decimals Lago's integer amounts leave out, where it isn't two. The owner decides by this figure. */
const DECIMALS: Record<string, number> = {
  ...Object.fromEntries("BIF CLP DJF GNF HUF ISK JPY KMF KRW MGA PYG RWF UGX VND VUV XAF XOF XPF".split(" ").map((c) => [c, 0])),
  BHD: 3, JOD: 3, KWD: 3, CLF: 4,
};

/** Lago's integer amount as a person reads it: `1200.00 USD`. */
function inWords(cents: unknown, currency: unknown, what: string): string {
  const n = num(cents);
  const code = text(currency);
  if (n === null || code === null) throw notAsked(`${what} has no amount or no currency in Lago, so the owner could not see what they agree to`);
  const decimals = DECIMALS[code] ?? 2;
  return `${(n / 10 ** decimals).toFixed(decimals)} ${code}`;
}

/** A plan's price, what it bills whatever is used, and how long its price isn't billed, for the plans that have them. */
function termsInWords(plan: Row): Row {
  const interval = text(plan.interval);
  // Lago has plans priced by rate cards alone, which it doesn't list with the plan.
  if (!interval) throw notAsked(`plan ${plan.code} has no billing interval in Lago, so the owner could not see what it costs`);
  const some = (v: unknown) => Array.isArray(v) && v.length > 0;
  const more = some(plan.charges) || some(plan.fixed_charges) ? ", plus charges" : "";
  const minimum = plan.minimum_commitment as Row | null | undefined;
  const trial = num(plan.trial_period) ?? 0;
  return {
    price: `${inWords(plan.amount_cents, plan.amount_currency, `plan ${plan.code}`)} ${interval} in ${plan.pay_in_advance === true ? "advance" : "arrears"}${more}`,
    ...(minimum ? { minimum: `${inWords(minimum.amount_cents, plan.amount_currency, `the minimum of plan ${plan.code}`)} ${interval}` } : {}),
    // Lago counts them from the first subscription this customer had under the id, an ended one included.
    ...(trial > 0 ? { trial: `${trial} days from this id's first start` } : {}),
  };
}

/** How much of one value Worlds shows in a request. */
const SHOWN = 60;

/** An id as the request has room for it, by both its ends: long ids often differ only at the last. */
function idInWords(id: string, room = SHOWN): string {
  const all = [...id];
  const end = Math.floor(room / 2);
  return all.length > room ? `${all.slice(0, room - end - 1).join("")}…${all.slice(-end).join("")}` : id;
}

/** Lago reads a day as its midnight, and a time without a zone, in UTC. */
const startInWords = (at: string): string => (at.length === 10 ? `${at} 00:00 UTC` : /(?:Z|[+-]\d{2}:\d{2})$/.test(at) ? at : `${at} UTC`);

/** The first of `subscriptions`, since when, and how many more: `as deal-1 since 2026-01-31, and 2 more`. */
function alreadyInWords(subscriptions: Row[]): string {
  const [{ external_id, status, started_at, subscription_at }] = subscriptions;
  const starts = text(subscription_at)?.slice(0, 10) ?? "";
  // A change to this plan that waits for the period's end carries the day the subscription first started.
  const when = status === "active" ? ` since ${String(started_at).slice(0, 10)}` : starts >= new Date().toISOString().slice(0, 10) ? ` from ${starts}` : ", yet to start";
  const rest = when + (subscriptions.length > 1 ? `, and ${subscriptions.length - 1} more` : "");
  return `as ${idInWords(String(external_id), SHOWN - "as ".length - rest.length)}${rest}`;
}

/** A whole ISO day, with or without a time: Lago refuses anything else only after the owner has said yes. */
function isMoment(v: string): boolean {
  const day = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.exec(v)?.[1];
  const midnight = Date.parse(`${day}T00:00:00Z`);
  return !Number.isNaN(midnight) && new Date(midnight).toISOString().startsWith(day!) && !Number.isNaN(Date.parse(v));
}

/**
 * This customer's subscriptions that have yet to start. Lago's listing leaves them out unless asked in a form a method
 * can't send, so they come from the realm's own read, which may be five minutes old.
 */
const yetToStart = async (gateway: unknown, customer: string): Promise<Row[]> => {
  const what = `the subscriptions of customer ${customer} that have yet to start`;
  return uncapped(await read(gateway, what,
    `MATCH (books:LagoBooks {scope:'all'})-[:HAS_SUBSCRIPTION]->(s:LagoSubscription)
     WHERE s.customerExternalId = $customer AND s.status = 'pending'
     RETURN s.id AS lago_id, s.externalId AS external_id, s.customerExternalId AS external_customer_id, s.status AS status,
            s.planCode AS plan_code, s.subscriptionAt AS subscription_at LIMIT ${CAP}`, { customer }), what);
};

const asRecord = (s: Row): LagoSubscriptionRecord => ({
  lago_id: String(s.lago_id), external_id: String(s.external_id), status: String(s.status), plan_code: String(s.plan_code),
  ...(text(s.started_at) ? { started_at: String(s.started_at) } : {}),
});

/* Graph navigation, which customers and invoices share. */
class Navigable extends Entity {
  declare id: string;

  /**
   * Who/what this entity is connected to, related to, or works with in the knowledge graph. Inherited by every pack type, so a new type is graph- navigable for free. Walks outward `hops` (1–3, default 1); optionally filter relationship types (CSV) and cap with `limit`. Returns the connected nodes nearest-first; empty if this node isn't persisted, and Lago's records are not: empty here says nothing of what the record is connected to.
   */
  @Reads()
  async neighbors(args?: { hops?: number; relTypes?: string; limit?: number }): Promise<Neighbor[]> {
    return kg(this.gateway).neighbors({ id: this.id, ...(args ?? {}) });
  }
}

/** What billing can do for a customer once found. */
export class LagoCustomerCommands extends Navigable {
  declare externalId: string;

  /** Start billing this customer on a plan; a plan billed in advance is invoiced as soon as it starts. If they have the plan already under another id, the request says so, and a yes bills them for both. The owner is asked every time: until they approve, nothing is sent and the answer is `sent: false`, `status: "pending"`. Calling again with the same words sends nothing and says where that request stands; once Lago has the subscription, the answer is `status: "already"` with it, whatever name or start day is given. For an id in use on another plan it is `status: "refused"`: this never changes a plan. */
  async subscribe(subscription: Subscription): Promise<SubscribeOutcome> {
    const customerId = text(this.externalId);
    if (!customerId) throw new Error("this customer has no externalId, which Lago subscribes by");
    const plan = text(subscription?.planCode);
    const id = text(subscription?.subscriptionId);
    if (!plan || !id) throw new Error("subscribe needs a planCode and a subscriptionId");
    if (/[\p{Cc}\p{Cf}]/u.test(id)) throw new Error("the subscriptionId has characters that can't be seen, so it would read as another id");
    const name = text(subscription.name);
    const startsAt = text(subscription.startsAt);
    if (startsAt && !isMoment(startsAt)) throw new Error(`startsAt is not an ISO date or date-time: ${startsAt}`);

    // The one Lago would take the id to mean: the active one, whoever has it, or else this customer's that has yet to start.
    const { subscriptions: [active] } = await lagoNow(`subscription ${id}`, "subscriptions", lago(this.gateway).lagoSubscriptionShow({ external_id: id }));
    const scheduled = active ? [] : await yetToStart(this.gateway, customerId);
    const there = active ?? scheduled.find((s) => s.external_id === id);
    if (there) {
      if (there.external_customer_id !== customerId) return { ...refused(`The subscription id ${id} is in use for another customer`), subscription: null };
      const record = asRecord(there);
      if (record.plan_code !== plan) return { ...refused(`Subscription ${id} is on the plan ${record.plan_code} already, and Lago would change its plan to ${plan}. To bill ${plan} as well, give another subscriptionId`), subscription: record };
      return { ...already(`Lago has subscription ${id} on the plan ${plan} already (${record.status}), and its name and start stay as they are`), subscription: record };
    }

    // Read first, because Lago makes a customer it doesn't have.
    const { customers } = await lagoNow(`customer ${customerId}`, "customers", lago(this.gateway).lagoCustomerShow({ external_id: customerId }));
    const customer = customers.find((c) => c.external_id === customerId);
    if (!customer) throw notAsked(`Lago has no customer ${customerId}`);
    const zone = text(customer.applicable_timezone);
    const { plan: priced } = await lagoNow(`plan ${plan}`, "plan", lago(this.gateway).lagoPlanShow({ code: plan }));

    // Under another id it may be the same sale billed twice, or meant: the owner is told, and decides.
    const { subscriptions: billed, meta } = await lagoNow(`what customer ${customerId} has on plan ${plan}`, "subscriptions", lago(this.gateway).lagoSubscriptionShow({ external_customer_id: customerId, plan_code: plan }));
    const whole = meta?.total_count === billed.length;
    const others = [...billed, ...scheduled.filter((s) => s.plan_code === plan && !billed.some((b) => b.lago_id === s.lago_id))];
    const answer = await lago(this.gateway).lagoSubscriptionCreate({
      body: {
        customer: text(customer.name) ?? customerId,
        customer_id: idInWords(customerId),
        plan: text(priced.name) ?? plan,
        plan_code: idInWords(plan),
        ...(!whole ? { already_on_this_plan: "could not be checked" } : others.length > 0 ? { already_on_this_plan: alreadyInWords(others) } : {}),
        ...termsInWords(priced),
        starts: startsAt ? startInWords(startsAt) : "when approved",
        ...(startsAt && zone && zone !== "UTC" ? { customer_time_zone: zone } : {}),
        subscription_id: idInWords(id),
        ...(name ? { invoice_text: name } : {}),
        subscription: {
          external_customer_id: customerId,
          plan_code: plan,
          external_id: id,
          ...(name ? { name } : {}),
          ...(startsAt ? { subscription_at: startsAt } : {}),
        },
      },
    });
    return { ...outcome(answer), subscription: answer?.subscription ? asRecord(answer.subscription as Row) : null };
  }
}

/** What a void gives the customer back beside the debt: `900.00 USD prepaid credits, 50.00 USD coupons`, or null. */
function usableAgain(invoice: Row, called: string): string | null {
  const used = [["prepaid credits", invoice.prepaid_credit_amount_cents], ["coupons", invoice.coupons_amount_cents]] as const;
  return text(used.filter(([, cents]) => (num(cents) ?? 0) > 0).map(([what, cents]) => `${inWords(cents, invoice.currency, called)} ${what}`).join(", "));
}

/** What else a void does that depends on the invoice: it doesn't give back credit notes, and Lago bills again what a void progressive invoice had billed early. */
function otherwiseInWords(invoice: Row, called: string): Row {
  const lost = num(invoice.credit_notes_amount_cents) ?? 0;
  return {
    ...(lost > 0 ? { customer_loses: `${inWords(lost, invoice.currency, called)} of credit notes` } : {}),
    ...(invoice.invoice_type === "progressive_billing" ? { billed_again: "its usage, unless its period is invoiced already" } : {}),
  };
}

/** What billing can do to an invoice once found. */
export class LagoInvoiceCommands extends Navigable {
  /**
   * Write off what is owed: Lago voids the invoice, and nothing more is expected on it. The customer can use again the prepaid credits and coupons it took, but gets back no credit note and nothing they paid on it. Final; a void cannot be undone. The owner is asked every time: until they approve, nothing is sent and the answer is `sent: false`, `status: "pending"`. Calling again sends nothing and says where that request stands; once Lago has it voided, the answer is `status: "already"`. For an invoice that is paid, not finalized or owes nothing, as Lago has it now, nobody is asked and it is `status: "refused"`, with the reason in `note`.
   */
  async writeOff(): Promise<Outcome> {
    const id = text(this.id);
    if (!id) throw new Error("not a Lago invoice: the object has no id; find one with a query first");
    const { invoice } = await lagoNow(`invoice ${id}`, "invoice", lago(this.gateway).lagoInvoiceShow({ lago_id: id }));
    const called = `invoice ${text(invoice.number) ?? id}`;
    if (invoice.status === "voided") return already(`Lago has ${called} voided already`);
    if (invoice.status !== "finalized") return refused(`Lago voids only a finalized invoice, and ${called} is ${invoice.status}`);
    // Lago itself would void a paid one.
    if (invoice.payment_status === "succeeded") return refused(`There is nothing to write off: ${called} is paid`);
    if (invoice.payment_status !== "pending" && invoice.payment_status !== "failed") throw new Error(`cannot say whether ${called} is paid: the payment status read is ${invoice.payment_status}`);
    if (invoice.self_billed === true) return refused(`There is nothing to write off: ${called} is self-billed, so it is what we owe them, not what they owe us`);
    const owes = inWords(invoice.total_due_amount_cents, invoice.currency, called);
    if (num(invoice.total_due_amount_cents)! <= 0) return refused(`There is nothing to write off: nothing is owed on ${called}`);
    const whole = inWords(invoice.total_amount_cents, invoice.currency, called);
    const customer = (invoice.customer ?? {}) as Row;
    const customerId = text(customer.external_id);
    if (!customerId) throw notAsked(`${called} names no customer in Lago, so the owner could not see whose it is`);
    const again = usableAgain(invoice, called);
    return outcome(await lago(this.gateway).lagoInvoiceVoid({
      lago_id: id,
      body: {
        invoice_number: text(invoice.number) ?? id,
        customer: text(customer.name) ?? customerId,
        customer_id: idInWords(customerId),
        amount_owed: owes === whole ? owes : `${owes} of ${whole}`,
        ...(again ? { customer_can_use_again: again } : {}),
        ...otherwiseInWords(invoice, called),
      },
    }));
  }
}
