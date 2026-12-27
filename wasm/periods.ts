/*
 * Billing periods. A Lago plan bills every `interval`, and a subscription RENEWS when its next
 * period STARTS; the end of a period (Lago's periodEndsOn, 23:59:59 the day before) is not the
 * renewal. Periods start on the subscription's anchor every interval: for anniversary billing the
 * day it started, a day the month lacks being the month's last, so one anchored on the 31st renews
 * on 28 February, 31 March and 30 April; for calendar billing the 1st (a Monday, weekly). Every
 * start is counted from the anchor itself, never from the period before it, which is what brings a
 * 31st back after a short month. Lago reports only its current period, at its own clock, so the
 * periods are computed here for whatever days are asked about.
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

/** A subscription's billing anchor: its start day for anniversary billing, else the calendar's. */
export function anchorOf(start: string, interval: string, billingTime: unknown): string {
  const billing = String(billingTime ?? "").toLowerCase();
  if (billing === "anniversary") return start;
  if (billing !== "calendar") throw new Error(`cannot say when it renews: the billing time read is '${billing}', not anniversary or calendar`);
  return interval === "weekly" ? "1970-01-05" : `${start.slice(0, 4)}-01-01`;
}

/* The n-th period start after the anchor, counted from the anchor itself. */
function nthStart(anchor: string, interval: string, n: number): string {
  if (interval === "weekly") return addDays(anchor, 7 * n);
  const months = MONTHS[interval];
  if (!months) throw new Error(`a plan billing '${interval}' has no period length this realm knows (weekly, monthly, quarterly, semiannual, yearly)`);
  return anchoredMonth(anchor, months * n, parse(anchor).getUTCDate());
}

/* How many whole intervals before `d` to start counting, so a window far from the anchor is not walked to. */
function firstIndex(anchor: string, interval: string, d: string): number {
  const a = parse(anchor), t = parse(d);
  const k = interval === "weekly"
    ? Math.floor((t.getTime() - a.getTime()) / (7 * 86400000))
    : Math.floor(((t.getUTCFullYear() - a.getUTCFullYear()) * 12 + t.getUTCMonth() - a.getUTCMonth()) / (MONTHS[interval] ?? 1));
  return Math.max(0, k - 1);
}

/**
 * Every renewal in [from, to]: each period start after the subscription's own start, stopping where
 * it is set to end (a period starting after endingOn never begins). At most 400, which a window of
 * three years cannot exceed even weekly.
 */
export function renewalsBetween(start: string, interval: string, billingTime: unknown, from: string, to: string, endingOn: string | null): string[] {
  const anchor = anchorOf(start, interval, billingTime);
  const out: string[] = [];
  for (let n = firstIndex(anchor, interval, from), i = 0; i < 400; n++, i++) {
    const d = nthStart(anchor, interval, n);
    if (d > to || (endingOn !== null && d > endingOn)) break;
    if (d >= from && d > start) out.push(d);
  }
  return out;
}

/** The billing period `asOf` falls in, and the renewal after it: its first day, last day, and the next period's start. */
export function periodAt(start: string, interval: string, billingTime: unknown, asOf: string): { periodStart: string | null; periodEnd: string | null; renewsOn: string } {
  const anchor = anchorOf(start, interval, billingTime);
  let begun: string | null = asOf >= start ? start : null;
  for (let n = firstIndex(anchor, interval, asOf), i = 0; i < 400; n++, i++) {
    const d = nthStart(anchor, interval, n);
    if (d > asOf && d > start) return { periodStart: begun, periodEnd: begun === null ? null : addDays(d, -1), renewsOn: d };
    if (d >= start && d <= asOf) begun = d;
  }
  throw new Error(`no period start within 400 intervals of ${asOf}`);
}

/** The subscription's start day: subscriptionAt, else when it began billing. */
export function startDay(subscriptionAt: unknown, startedOn: unknown): string | null {
  return day(subscriptionAt) ?? day(startedOn);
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
