# Methods on the Lago types

Find a billing customer, an invoice or a subscription with Virtual Cypher, then ask it. Every
method reads this realm's own types through its own producers, keyed by the customer's external
id, so a method costs one customer's calls and never reads the whole book.

## Why these methods

Billing questions about one customer are arithmetic over records the type only reaches through
edges, and the arithmetic is where answers go wrong: unpaid means pending OR failed; money is per
currency; a subscription's price is per ONE period of its plan's interval, so annualizing needs the
plan; a subscription renews every period, so its renewals in a window are every period end inside
it, not only the next one; and for a book migrated into Lago the real dates and payment attempts
live in invoice metadata as delimited text. A method does each of those once, correctly.

**LagoCustomer** — finance's questions about one customer:

- `owes()` — unpaid invoices (pending or failed) per currency, with how many failed collection and
  how many Lago counts overdue.
- `invoices()` — its finalized invoices, newest issued first, optionally by payment status.
- `subscriptions()` — every subscription in every status, with its plan's name and interval and the
  price annualized: what they had, what they have, when it ended.
- `recurringRevenue()` — annual recurring revenue per currency from active subscriptions, through
  each plan's interval: what we stand to lose if they leave.
- `renewals()` — every renewal of its active subscriptions inside a window: when the next
  conversations about money fall.

**LagoInvoice** — `history()`: the invoice as the business recorded it — the book's own number and
status, issue, due and paid dates, every payment attempt, refunds and disputes — read from the
invoice's metadata and parsed, so nobody splits delimited text by hand.

**LagoSubscription** — `plan()` (name, interval, periods per year, annualized price) and
`renewals()` (every period end inside a window).

Not offered: anything that writes.

## Units and limits

Money in major units of the record's currency, never added across currencies. Lago's dates are
Lago's clock; the business's own dates are what `history()` returns. A window is at most 3 years.
A method whose read did not complete throws rather than answer from a partial read.
