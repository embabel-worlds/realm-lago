/*
 * Billing periods. A Lago plan bills every `interval`; a subscription's current period ends on
 * periodEndsOn, the next period starts the day after, and each later period ends one interval
 * after its own start, less a day. So a subscription's renewals in a window are every period end
 * inside it, not only the next one.
 */

export const PERIODS_PER_YEAR: Record<string, number> = { weekly: 52, monthly: 12, quarterly: 4, semiannual: 2, yearly: 1 };

const MONTHS: Record<string, number> = { monthly: 1, quarterly: 3, semiannual: 6, yearly: 12 };

/** The UTC day of a date or timestamp, YYYY-MM-DD, or null. */
export function day(value: unknown): string | null {
  if (value === null || value === undefined || value === false) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value).trim());
  return match ? match[1] : null;
}

function parse(d: string): Date {
  return new Date(`${d}T00:00:00Z`);
}

function format(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function addDays(d: string, n: number): string {
  const t = parse(d);
  t.setUTCDate(t.getUTCDate() + n);
  return format(t);
}

/* The day `months` after `d`'s month, on `anchor` or the month's last day when it is shorter. */
function anchoredMonth(d: string, months: number, anchor: number): string {
  const t = parse(d);
  const y = t.getUTCFullYear();
  const m = t.getUTCMonth() + months;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return format(new Date(Date.UTC(y, m, Math.min(anchor, last))));
}

/*
 * The k-th period end after `end`, for a plan billing every `interval`. Periods are anchored, as
 * Lago bills them: a subscription billed on the 31st runs 31 January to 27 February and then 28
 * February to 30 March, coming back to the 31st whenever the month has one. `anchor` is the day of
 * the month periods start on (the subscription's start day for anniversary billing, the 1st for
 * calendar billing); left out, it is the day after `end`.
 */
function periodEnd(end: string, interval: string, k: number, anchor?: number): string {
  if (k === 0) return end;
  const start = addDays(end, 1);
  if (interval === "weekly") return addDays(start, 7 * k - 1);
  const months = MONTHS[interval];
  if (!months) throw new Error(`a plan billing '${interval}' has no period length this realm knows (weekly, monthly, quarterly, semiannual, yearly)`);
  return addDays(anchoredMonth(start, months * k, anchor ?? parse(start).getUTCDate()), -1);
}

/** The day the period after one ending on `end` ends. */
export function nextPeriodEnd(end: string, interval: string, anchor?: number): string {
  return periodEnd(end, interval, 1, anchor);
}

/**
 * Every period end from `firstEnd` on that falls in [from, to], stopping at `endingOn` when the
 * subscription is set to end. At most 400, which a window of three years cannot exceed even weekly.
 */
export function periodEndsBetween(firstEnd: string, interval: string, from: string, to: string, endingOn: string | null, anchor?: number): string[] {
  const out: string[] = [];
  for (let k = 0; k < 400; k++) {
    const end = periodEnd(firstEnd, interval, k, anchor);
    if (end > to || (endingOn !== null && end > endingOn)) break;
    if (end >= from) out.push(end);
  }
  return out;
}

/** The day of the month a subscription's periods start on: the 1st for calendar billing, else its start day. */
export function anchorDay(billingTime: unknown, subscriptionAt: unknown, startedOn: unknown): number | undefined {
  if (String(billingTime ?? "").toLowerCase() === "calendar") return 1;
  const start = day(subscriptionAt) ?? day(startedOn);
  return start ? parse(start).getUTCDate() : undefined;
}

/** A window argument: from and to as days, from defaulting to today and to to `days` after from. */
export function window(fromArg: unknown, toArg: unknown, defaultDays: number): { from: string; to: string } {
  const today = new Date().toISOString().slice(0, 10);
  const from = fromArg === undefined || fromArg === null || fromArg === "" ? today : day(fromArg);
  if (!from) throw new Error(`from must be a day, YYYY-MM-DD, not ${JSON.stringify(fromArg)}`);
  const to = toArg === undefined || toArg === null || toArg === "" ? addDays(from, defaultDays) : day(toArg);
  if (!to) throw new Error(`to must be a day, YYYY-MM-DD, not ${JSON.stringify(toArg)}`);
  if (to < from) throw new Error(`to (${to}) is before from (${from})`);
  if (to > anchoredMonth(from, 36, parse(from).getUTCDate())) throw new Error(`a window is at most three years; ${from} to ${to} is longer`);
  return { from, to };
}
