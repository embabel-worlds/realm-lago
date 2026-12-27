/*
 * How a method reads: one statement over this realm's own types, through `this.gateway.realm.query`,
 * and nothing returned from a read that did not complete.
 *
 * A producer that failed or answered for only some of its keys still lets the engine return rows,
 * with a warning saying so. A method that summed those rows would state a confident figure about
 * records it never saw, so any warning that is not known to be plain advice is thrown instead.
 */

export type Row = Record<string, unknown>;

interface QueryResult {
  rows?: Row[];
  warnings?: unknown[];
}

interface RealmGateway {
  realm: { query(args: { cypher: string; params?: Record<string, unknown> }): Promise<QueryResult> };
}

/*
 * The warnings an answer may stand beside: what a read cost, which edges it walked, a rule nobody could check, and
 * the reminder not to add two currencies, which no method does. In each the rows are whole. Every other warning
 * refuses the answer, one the engine starts giving after this was written included.
 */
const ADVICE = /^(?:(?:FILTERED_IN_GRAPH|EMPTY_NOT_KEPT|AGGREGATE_NOT_PUSHED|PUSHDOWN_VALUE_UNMATCHED|AUDIT_TRAIL|RULE_UNCHECKED):|These rows span \d+ different `currency` values )/;

/** Every statement a method sends ends in this, the most rows a realm's own read may return. */
export const CAP = 512;

/* Said when a step had no record to start from: a customer with no active subscription has no plan to look up.
   Beside no rows it is the answer. A 404 from Lago, where the engine says it, is NOT_FOUND without `(anchor)` and
   refused; where it says nothing, `ofCustomer` in handlers.ts asks whether Lago has the customer. */
const NOTHING_TO_LOOK_UP = /^PARTIAL_RESULT: NOT_FOUND — producer '[^']*' \(anchor\):/;

function complete(result: QueryResult, what: string): Row[] {
  if (!Array.isArray(result?.rows)) throw new Error(`${what} could not be read, so no answer is given`);
  const none = result.rows.length === 0;
  const problems = (result.warnings ?? []).map(String).filter((w) => !ADVICE.test(w) && !(none && NOTHING_TO_LOOK_UP.test(w)));
  if (problems.length > 0) throw new Error(`${what} could not be read in full, so no answer is given: ${problems.join(" | ")}`);
  return result.rows;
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
/** A yes or no as read, or null when it was not. */
export const flag = (v: unknown): boolean | null => (v === true || v === "true" ? true : v === false || v === "false" ? false : null);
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
