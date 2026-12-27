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
import { num, read, text } from "./read.ts";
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
  /** When billing starts, as an ISO date or date-time; when the owner approves if omitted. A day begins at midnight UTC, and one in the past is billed from then. */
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

/** What Lago has now under `key` of the answer. A failed read doesn't say whether the record is missing or Lago didn't answer. */
async function lagoNow<T>(what: string, key: string, asked: Promise<Row | null>): Promise<T> {
  let answer: Row | null;
  try {
    answer = await asked;
  } catch (e) {
    throw new Error(`${what} could not be read: Lago has none, or didn't answer. Nobody was asked and nothing was sent (${(e as Error)?.message ?? e})`);
  }
  if (!answer?.[key]) throw new Error(`${what} could not be read. Nobody was asked and nothing was sent`);
  return answer[key] as T;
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
  if (n === null || code === null) throw new Error(`${what} has no amount or no currency in Lago, so the owner could not see what they agree to. Nobody was asked and nothing was sent`);
  const decimals = DECIMALS[code] ?? 2;
  return `${(n / 10 ** decimals).toFixed(decimals)} ${code}`;
}

function priceInWords(plan: Row): string {
  const some = (v: unknown) => (Array.isArray(v) ? v.length > 0 : Boolean(v));
  const more = some(plan.charges) || some(plan.fixed_charges) ? ", plus charges" : "";
  return `${inWords(plan.amount_cents, plan.amount_currency, `plan ${plan.code}`)} ${text(plan.interval) ?? ""} in ${plan.pay_in_advance === true ? "advance" : "arrears"}${more}, before tax`;
}

/** What a plan bills whatever is used, and how long its price isn't billed, for the plans that have them. */
function termsInWords(plan: Row): Row {
  const minimum = plan.minimum_commitment as Row | null | undefined;
  const trial = num(plan.trial_period) ?? 0;
  return {
    ...(minimum ? { minimum: `${inWords(minimum.amount_cents, plan.amount_currency, `the minimum of plan ${plan.code}`)} ${text(plan.interval) ?? ""}` } : {}),
    ...(trial > 0 ? { trial: `${trial} days` } : {}),
  };
}

/** An id as the request has room for it: Worlds shows 60 characters of a value, and long ids often differ only at the end. */
function idInWords(id: string): string {
  const all = [...id];
  return all.length > 60 ? `${all.slice(0, 29).join("")}…${all.slice(-30).join("")}` : id;
}

/** Lago reads a day as its midnight, and a time without a zone, in UTC. */
const startInWords = (at: string): string => (at.length === 10 ? `${at} 00:00 UTC` : /(?:Z|[+-]\d{2}:\d{2})$/.test(at) ? at : `${at} UTC`);

/** A whole ISO day, with or without a time: Lago refuses anything else only after the owner has said yes. */
function isMoment(v: string): boolean {
  const day = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.exec(v)?.[1];
  const midnight = Date.parse(`${day}T00:00:00Z`);
  return !Number.isNaN(midnight) && new Date(midnight).toISOString().startsWith(day!) && !Number.isNaN(Date.parse(v));
}

/**
 * The subscription Lago would take `id` to mean: the active one, read from Lago now, or else this customer's that has
 * yet to start. Lago's listing leaves that one out unless asked in a form a method can't send, so it comes from the realm's own
 * read, which may be five minutes old.
 */
async function subscriptionWithId(gateway: unknown, id: string, customer: string): Promise<(LagoSubscriptionRecord & { customer: string }) | null> {
  const [active] = await lagoNow<Row[]>(`subscription ${id}`, "subscriptions", lago(gateway).lagoSubscriptionShow({ external_id: id }));
  if (active) return { ...asRecord(active), customer: String(active.external_customer_id) };
  const [scheduled] = await read(gateway, `the subscriptions with the id ${id}`,
    `MATCH (books:LagoBooks {scope:'all'})-[:HAS_SUBSCRIPTION]->(s:LagoSubscription)
     WHERE s.externalId = $id AND s.customerExternalId = $customer AND s.status = 'pending'
     RETURN s.id AS lago_id, s.externalId AS external_id, s.status AS status, s.planCode AS plan_code LIMIT 512`, { id, customer });
  return scheduled ? { ...asRecord(scheduled), customer } : null;
}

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

  /** Start billing this customer on a plan; a plan billed in advance is invoiced at once. The owner is asked every time: until they approve, nothing is sent and the answer is `sent: false`, `status: "pending"`. Calling again with the same words sends nothing and says where that request stands; once Lago has the subscription, the answer is `status: "already"` with it, whatever name or start day is given. For an id in use on another plan it is `status: "refused"`: this never changes a plan. */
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

    const there = await subscriptionWithId(this.gateway, id, customerId);
    if (there) {
      const { customer: whose, ...record } = there;
      if (whose !== customerId) return { ...refused(`The subscription id ${id} is in use for another customer`), subscription: null };
      if (record.plan_code !== plan) return { ...refused(`Subscription ${id} is on the plan ${record.plan_code} already, and Lago would change its plan to ${plan}. To bill ${plan} as well, give another subscriptionId`), subscription: record };
      return { ...already(`Lago has subscription ${id} on the plan ${plan} already (${record.status}), and its name and start stay as they are`), subscription: record };
    }

    // Read first, because Lago makes a customer it doesn't have.
    const customers = await lagoNow<Row[]>(`customer ${customerId}`, "customers", lago(this.gateway).lagoCustomerShow({ external_id: customerId }));
    const customer = customers.find((c) => c.external_id === customerId);
    if (!customer) throw new Error(`Lago has no customer ${customerId}. Nobody was asked and nothing was sent`);
    const zone = text(customer.applicable_timezone);
    const priced = await lagoNow<Row>(`plan ${plan}`, "plan", lago(this.gateway).lagoPlanShow({ code: plan }));
    const answer = await lago(this.gateway).lagoSubscriptionCreate({
      body: {
        customer: text(customer.name) ?? customerId,
        customer_id: idInWords(customerId),
        plan: text(priced.name) ?? plan,
        plan_code: idInWords(plan),
        price: priceInWords(priced),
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

/** What billing can do to an invoice once found. */
export class LagoInvoiceCommands extends Navigable {
  /**
   * Write off what is owed: Lago voids the invoice, and nothing more is expected on it. Final; a void cannot be undone. The owner is asked every time: until they approve, nothing is sent and the answer is `sent: false`, `status: "pending"`. Calling again sends nothing and says where that request stands; once Lago has it voided, the answer is `status: "already"`. For an invoice that is paid, not finalized or owes nothing, as Lago has it now, nobody is asked and it is `status: "refused"`, with the reason in `note`.
   */
  async writeOff(): Promise<Outcome> {
    const id = text(this.id);
    if (!id) throw new Error("not a Lago invoice: the object has no id; find one with a query first");
    const invoice = await lagoNow<Row>(`invoice ${id}`, "invoice", lago(this.gateway).lagoInvoiceShow({ lago_id: id }));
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
    if (!customerId) throw new Error(`${called} names no customer in Lago, so the owner could not see whose it is. Nobody was asked and nothing was sent`);
    return outcome(await lago(this.gateway).lagoInvoiceVoid({
      lago_id: id,
      body: {
        invoice_number: text(invoice.number) ?? id,
        customer: text(customer.name) ?? customerId,
        customer_id: idInWords(customerId),
        amount_owed: owes === whole ? owes : `${owes} of ${whole}`,
      },
    }));
  }
}
