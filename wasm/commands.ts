/*
 * What billing can do to a Lago customer or invoice, carried over unchanged from src/api/
 * (customer.ts, invoice.ts and lago.ts), where the compiled bundle declares them. A realm.ts realm
 * builds its types from wasm/handlers.ts and not from that bundle, so the same commands live here
 * too, with the same names, arguments, doc comments and Lago calls; the types in handlers.ts extend
 * these classes. Each calls one of the realm's write operations in apis/lago.json.
 */
import { Entity } from "@embabel/realm-types";

export interface Subscription {
  /** The plan to bill on, by its code in Lago. */
  planCode: string;
  /**
   * The subscription's own id in the business's terms, such as the deal it came from. Subscribing
   * again with the same id returns the subscription already there, so a retry cannot double-bill.
   */
  subscriptionId: string;
  /** What the subscription is called on invoices. */
  name?: string;
  /** When billing starts, as an ISO date-time; now if omitted. */
  startsAt?: string;
}

/** What Lago answers a subscription with, the parts a caller acts on. */
export interface LagoSubscriptionRecord {
  lago_id: string;
  external_id: string;
  status: string;
  plan_code: string;
  started_at?: string;
}

interface Neighbor {
  id: string;
  label: string;
  name?: string;
  hops: number;
  relPath?: string[];
}

const lago = (gateway: unknown) => (gateway as { lago: Record<string, (args: unknown) => Promise<any>> }).lago;
const kg = (gateway: unknown) => (gateway as { kg: { neighbors(args: unknown): Promise<Neighbor[]> } }).kg;

/*
 * Graph navigation, as every compiled-tier type inherited it. neighbors() only reads, but it is not
 * declared `@Reads()`: the host's bundler removes that decorator from wasm/handlers.ts alone, so in
 * this file it would reach the guest as syntax it cannot run and fail the realm's build.
 */
class Navigable extends Entity {
  declare id: string;

  /**
   * Who/what this entity is connected to, related to, or works with in the knowledge graph. Inherited by every pack type, so a new type is graph- navigable for free. Walks outward `hops` (1–3, default 1); optionally filter relationship types (CSV) and cap with `limit`. Returns the connected nodes nearest-first; empty if this node isn't persisted yet.
   */
  async neighbors(args?: { hops?: number; relTypes?: string; limit?: number }): Promise<Neighbor[]> {
    return kg(this.gateway).neighbors({ id: this.id, ...(args ?? {}) });
  }
}

/** What billing can do for a customer once found. */
export class LagoCustomerCommands extends Navigable {
  declare externalId: string;

  /** Start billing this customer on a plan. A plan billed in advance is invoiced at once. */
  async subscribe(subscription: Subscription): Promise<LagoSubscriptionRecord> {
    if (!this.externalId) throw new Error("this customer has no externalId, which Lago subscribes by");
    if (!subscription.planCode || !subscription.subscriptionId) throw new Error("subscribe needs a planCode and a subscriptionId");
    const answer = await lago(this.gateway).lagoSubscriptionCreate({
      subscription: {
        external_customer_id: this.externalId,
        plan_code: subscription.planCode,
        external_id: subscription.subscriptionId,
        ...(subscription.name ? { name: subscription.name } : {}),
        ...(subscription.startsAt ? { subscription_at: subscription.startsAt } : {}),
      },
    });
    return answer.subscription;
  }
}

/** What billing can do to an invoice once found. */
export class LagoInvoiceCommands extends Navigable {
  declare number: string;
  declare paymentStatus: string;

  /**
   * Write off what is owed: Lago voids the invoice, and nothing more is expected on it. Final; a
   * void cannot be undone. Refused here for an invoice already paid, before anything is sent.
   */
  async writeOff(): Promise<string> {
    if (this.paymentStatus === "succeeded") throw new Error(`invoice ${this.number ?? this.id} is paid; there is nothing to write off`);
    const answer = await lago(this.gateway).lagoInvoiceVoid({ lago_id: this.id });
    return answer.invoice.status;
  }
}
