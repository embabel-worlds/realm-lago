# Methods on the Lago types

Find a billing customer, an invoice or a subscription with Virtual Cypher, then ask it what finance
wants to know. Each method applies a rule this realm or the vocabulary declares, and says which.
Reads go by the customer's external id, which is sent to Lago, so a method costs one customer's
calls.

## Design: behaviour, not getters

**LagoCustomer**:

- `standing()` says whether the customer is in good standing or in arrears, and gives the reasons.
  The rules are the realm's own. Unpaid means a finalized invoice whose paymentStatus is pending or
  failed and that still owes. Failed means collection was tried and did not work. Overdue means its due day has passed,
  as of today, with it unpaid; due today is not overdue, and Lago's own flag, which lags, is not used.
  A lost dispute is recorded on the invoice. In arrears means at least one
  overdue invoice, and `since` is the oldest such due date. The method also
  reports, per currency, the arrears, the total still owed, the failed collections and the lost
  disputes. Dates are Lago's clock. A migrated invoice's own dates are in its `collection()`.
- `exposure()` says what the business stands to lose if this customer leaves, as the vocabulary
  puts it: "the sum of a customer's active subscriptions, annualized". Each subscription's price
  per period is multiplied by its plan's periods per year (weekly 52, monthly 12, quarterly 4,
  semiannual 2, yearly 1, as LagoRecurringRevenue counts them). The method adds what the customer
  owes now. Everything is per currency. It is today's price for a whole year: `endingOn` and
  `nextPlanCode` beside a subscription name an end or a plan change already set.
- `renewals({from, to})` gives when the conversations about money fall: every renewal of the
  customer's active subscriptions inside a window. A renewal is the day a new billing period
  STARTS; the end of a period (Lago's periodEndsOn) is the day before it. Periods start on the
  subscription's anchor every plan interval: its start day for anniversary billing, a day the
  month lacks being the month's last (anchored on the 31st it renews on the 30th of a 30-day
  month), the 1st for calendar billing. They are counted from the anchor, not from Lago's
  current period, so any window is answered. `periods` gives, per subscription, the period
  `from` falls in and the first renewal after it, the same as LagoCustomerSubscriptions as of
  that day. Prices are of the plan the subscription is on now. A plan change already scheduled is
  not applied; `nextPlanCode` names the plan it moves to, and `endingOn` the day it is set to end.

**LagoInvoice**:

- `collection()` says what collection has tried and how it ended. That covers every payment
  attempt in order, the failed attempts, refunds, disputes, and the business's own issue, due and
  paid dates, with how many days late it was paid. For a migrated book this lives only in the
  invoice's metadata, as delimited text. LagoInvoiceMetadata documents the format, and this method
  parses it. An empty part was not recorded, which is not that nothing was tried. Lago's own paymentStatus, and whether the invoice is overdue, are reported beside it.
  Overdue there goes by paymentStatus alone, even with nothing left owed, and is null when it can't be told.

What an invoice is still owed is its `amountDue`, so it has no method.

**LagoSubscription**:

- `annualValue()` gives the subscription's price annualized through its plan's interval, with the
  plan it is on and its `status`: only an active one is recurring revenue. After a plan change two
  subscriptions share an external id, so it goes by Lago's id. `endingOn` and `nextPlanCode` are
  beside the figure, and both methods read them from Lago, not from the object. Deleting a plan in Lago
  ends its subscriptions and leaves no interval to read, so theirs is null;
  for any other subscription a missing price or interval is refused.
- `renewals({from, to})` gives every period start (renewal) inside a window, by the same rule. A
  subscription that isn't active has none.

Every statement says which status it means: finalized invoices, and active subscriptions for a customer's
figures. Every method above is declared `@Reads()`: the host runs it with writes
refused, and a customer, invoice or subscription it is called on is not read again after it. Money is
`{ amount, currency }`, and amounts are never added across currencies. A window is `{ from, to }` in days and is at most three years. A method whose read did
not complete throws instead of answering from part of the data, and so does one that finds nothing for a customer Lago doesn't have. Only warnings known to be plain advice are
read past (`ADVICE` in `wasm/read.ts`); any other, a new one included, refuses the answer. So does an amount,
currency, due day, payment status or subscription status an answer needs that was missing or that this realm does not know.

## Commands

`wasm/commands.ts` holds what billing can do to a customer (`subscribe`) and to an invoice (`writeOff`),
and `neighbors()`, which both have. Each command calls one of the realm's write operations.
`neighbors()` only reads, and says so.

The two that write don't work yet: Worlds refuses them before anything is sent. Use the operations
`lagoSubscriptionCreate` and `lagoInvoiceVoid` instead; the README says why.
