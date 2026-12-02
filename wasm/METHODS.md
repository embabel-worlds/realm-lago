# Methods on the Lago types

Find a billing customer, an invoice or a subscription with Virtual Cypher, then ask it what finance
wants to know. Each method applies a rule this realm or the vocabulary declares, and says which.
Reads go by the customer's external id, which is sent to Lago, so a method costs one customer's
calls.

## Design: behaviour, not getters

**LagoCustomer**:

- `standing()` says whether the customer is in good standing or in arrears, and gives the reasons.
  The rules are the realm's own. Unpaid means paymentStatus is pending or failed. Failed means
  collection was tried and did not work. Lago's `overdue` flag means the due date has passed with
  the invoice unpaid. A lost dispute is recorded on the invoice. In arrears means at least one
  unpaid invoice that Lago flags overdue, and `since` is the oldest such due date. The method also
  reports, per currency, the arrears, the total still owed, the failed collections and the lost
  disputes. Dates are Lago's clock. A migrated invoice's own dates are in its `collection()`.
- `exposure()` says what the business stands to lose if this customer leaves, as the vocabulary
  puts it: "the sum of a customer's active subscriptions, annualized". Each subscription's price
  per period is multiplied by its plan's periods per year (weekly 52, monthly 12, quarterly 4,
  semiannual 2, yearly 1, as LagoRecurringRevenue counts them). The method adds what the customer
  owes now. Everything is per currency.
- `renewals({from, to})` gives when the conversations about money fall: every renewal of the
  customer's active subscriptions inside a window. A renewal is the day a new billing period
  STARTS; the end of a period (Lago's periodEndsOn) is the day before it. Periods start on the
  subscription's anchor every plan interval: its start day for anniversary billing, a day the
  month lacks being the month's last (anchored on the 31st it renews on the 30th of a 30-day
  month), the 1st for calendar billing. They are counted from the anchor, not from Lago's
  current period, so any window is answered. `periods` gives, per subscription, the period
  `from` falls in and the first renewal after it, the same as LagoCustomerSubscriptions as of
  that day.

**LagoInvoice**:

- `collection()` says what collection has tried and how it ended. That covers every payment
  attempt in order, the failed attempts, refunds, disputes, and the business's own issue, due and
  paid dates, with how many days late it was paid. For a migrated book this lives only in the
  invoice's metadata, as delimited text. LagoInvoiceMetadata documents the format, and this method
  parses it. Lago's own paymentStatus and overdue flag are reported beside it.
- `outstanding()` comes from the vocabulary.

**LagoSubscription**:

- `annualValue()` gives the subscription's price annualized through its plan's interval, with the
  plan it is on.
- `renewals({from, to})` gives every period start (renewal) inside a window, by the same rule.

Writes are left out, and every method above is declared `@Reads()`: the host runs it with writes
refused, and a customer, invoice or subscription it is called on is not read again after it. Money is `{ amount, currency }`, and amounts are never added across
currencies. A window is `{ from, to }` in days and is at most three years. A method whose read did
not complete throws instead of answering from part of the data.

## Carried over unchanged

The realm's compiled bundle (src/api/, dist/) already gives its types commands, and `neighbors()` on
every type. A realm.ts realm builds its types from wasm/handlers.ts instead of that bundle, so
`wasm/commands.ts` carries the same commands over: same names, arguments and doc comments, calling
the same write operations. With it, these types keep every method they had and gain the ones above.
None of these commands is called while the methods are verified.
