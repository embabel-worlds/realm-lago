/*
 * An invoice's business record, read from its metadata. Lago keeps no payment attempts, refunds or
 * the business's own dates for an invoice migrated from another system, so the book carries them
 * as metadata pairs, each value delimited text (the README and LagoInvoiceMetadata say how):
 *
 *   source     book id|book number|book status
 *   dates      issued=YYYY-MM-DD;due=YYYY-MM-DD;paid=YYYY-MM-DD   (paid empty while unpaid)
 *   attempt_N  payment id;date;status;method;failure code          (empty parts left out)
 *   refund     id;date;amount CUR;reason
 *   dispute    id;opened date;status;reason
 *
 * A value is at most ~100 characters, so a long reason can arrive cut; `raw` is always the text.
 */

import { day } from "./periods.ts";

export interface Attempt {
  n: number;
  id: string | null;
  date: string | null;
  status: string | null;
  method: string | null;
  failureCode: string | null;
  raw: string;
}

export interface History {
  bookId: string | null;
  bookNumber: string | null;
  bookStatus: string | null;
  issuedOn: string | null;
  dueOn: string | null;
  paidOn: string | null;
  attempts: Attempt[];
  failedAttempts: number;
  refunds: { id: string | null; date: string | null; amount: number | null; currency: string | null; reason: string | null; raw: string }[];
  disputes: { id: string | null; openedOn: string | null; status: string | null; reason: string | null; raw: string }[];
  other: { key: string; value: string }[];
}

const part = (parts: string[], i: number): string | null => (parts[i] === undefined || parts[i].trim() === "" ? null : parts[i].trim());

export function history(pairs: { key: string; value: string }[]): History {
  const h: History = {
    bookId: null, bookNumber: null, bookStatus: null, issuedOn: null, dueOn: null, paidOn: null,
    attempts: [], failedAttempts: 0, refunds: [], disputes: [], other: [],
  };
  for (const { key, value } of pairs) {
    const v = value ?? "";
    if (key === "source") {
      const p = v.split("|");
      h.bookId = part(p, 0);
      h.bookNumber = part(p, 1);
      h.bookStatus = part(p, 2);
    } else if (key === "dates") {
      for (const field of v.split(";")) {
        const eq = field.indexOf("=");
        if (eq < 0) continue;
        const name = field.slice(0, eq).trim();
        // A part that is not a whole day reads as absent, as the invoice's business days do.
        const when = day(field.slice(eq + 1));
        if (name === "issued") h.issuedOn = when;
        else if (name === "due") h.dueOn = when;
        else if (name === "paid") h.paidOn = when;
      }
    } else if (/^attempt_\d+$/.test(key)) {
      const p = v.split(";");
      h.attempts.push({
        n: Number(key.slice("attempt_".length)),
        id: part(p, 0), date: part(p, 1), status: part(p, 2), method: part(p, 3), failureCode: part(p, 4), raw: v,
      });
    } else if (key === "refund") {
      const p = v.split(";");
      const money = /^\s*(-?[\d.]+)\s+([A-Za-z]{3})\s*$/.exec(p[2] ?? "");
      h.refunds.push({ id: part(p, 0), date: part(p, 1), amount: money ? Number(money[1]) : null, currency: money ? money[2].toUpperCase() : null, reason: part(p, 3), raw: v });
    } else if (key === "dispute") {
      const p = v.split(";");
      h.disputes.push({ id: part(p, 0), openedOn: part(p, 1), status: part(p, 2), reason: part(p, 3), raw: v });
    } else {
      h.other.push({ key, value: v });
    }
  }
  h.attempts.sort((a, b) => a.n - b.n);
  h.failedAttempts = h.attempts.filter((a) => a.status === "failed").length;
  return h;
}
