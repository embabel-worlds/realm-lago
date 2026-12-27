/*
 * How a method reads: one statement over this realm's own types, through `this.gateway.realm.query`,
 * and nothing returned from a read that did not complete.
 *
 * A producer that failed or answered for only some of its keys still lets the engine return rows,
 * with a warning saying so. A method that summed those rows would state a confident figure about
 * records it never saw, so a warning of that kind is thrown, naming the failure, instead.
 */

export type Row = Record<string, unknown>;

interface QueryResult {
  rows?: Row[];
  warnings?: unknown[];
}

interface RealmGateway {
  realm: { query(args: { cypher: string; params?: Record<string, unknown> }): Promise<QueryResult> };
}

/* The engine's words for an answer that is missing records, or a value on one, as opposed to advice about a query. */
const INCOMPLETE =
  /^(PRODUCER_ERROR|PARTIAL_RESULT|INCOMPLETE_\w+|TOO_EXPENSIVE|MATERIALIZATION_FAILED|FILTER_STARVED|NEEDS_FILTER|LOOKUP_FAULT|UNMET_DEMAND|UNAVAILABLE|SOURCE_UNREADABLE|SOURCE_UNANSWERED|FILTER_REJECTED|COMPUTE_FAILED|UNLINKED_CHILDREN|FAILED):/;

/** Every statement a method sends ends in this, the most rows a realm's own read may return. */
export const CAP = 512;

/* Said when the source holds no such record. Beside no rows it is the answer: a customer with no
   active subscription, say. Beside rows, something they lead to is missing, and that is a gap. */
const NOT_FOUND = /^PARTIAL_RESULT: NOT_FOUND\b/;

function complete(result: QueryResult, what: string): Row[] {
  const none = (result?.rows ?? []).length === 0;
  const problems = (result?.warnings ?? []).map(String).filter((w) => INCOMPLETE.test(w) && !(none && NOT_FOUND.test(w)));
  if (problems.length > 0) throw new Error(`${what} could not be read in full, so no answer is given: ${problems.join(" | ")}`);
  return result?.rows ?? [];
}

/** The rows of one read of this realm's own types; `what` names it in the error a failed read raises. */
export async function read(gateway: unknown, what: string, cypher: string, params: Record<string, unknown>): Promise<Row[]> {
  return complete(await (gateway as RealmGateway).realm.query({ cypher, params }), what);
}

/** Refuses an answer that may have been cut at the cap, rather than present the first 512 as all. */
export function uncapped(rows: Row[], what: string): Row[] {
  if (rows.length >= CAP) throw new Error(`${what} has more than ${CAP - 1} records, more than one method call answers; ask a narrower question with a query`);
  return rows;
}

export const text = (v: unknown): string | null => (v === null || v === undefined || v === false || String(v).trim() === "" ? null : String(v).trim());
export const num = (v: unknown): number | null => (v === null || v === undefined || v === false || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
export const money = (v: number): number => Math.round(v * 100) / 100;

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to.slice(0, 10)}T00:00:00Z`) - Date.parse(`${from.slice(0, 10)}T00:00:00Z`)) / 86_400_000);
}

/** An amount of one currency, major units. Two of different currencies never add. */
export interface Money {
  amount: number;
  currency: string | null;
}

/** One amount per currency, the only way money is added here, largest first. */
export function perCurrency(items: { amount: number | null; currency: string | null }[]): Money[] {
  const totals = new Map<string, Money>();
  for (const { amount, currency } of items) {
    const m = totals.get(currency ?? "") ?? { amount: 0, currency };
    m.amount = money(m.amount + (amount ?? 0));
    totals.set(currency ?? "", m);
  }
  return [...totals.values()].sort((a, b) => b.amount - a.amount);
}
