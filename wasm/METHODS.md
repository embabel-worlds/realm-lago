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

- Nothing else can call the two operations: `realm.ts` gives their API a `credential` and no `tokenEnv`, and Worlds then
  offers it to this realm's own code alone. So what the request says is what the method read.
- Both ask the owner every time, because both operations say `approval: always`. They return at once with
  `sent: false` and `status: "pending"`; nothing is sent until the owner approves. The same call made again says what
  became of it and never sends twice; if nobody answered in three days, it asks again.
- Both first read from Lago what the owner has to know, uncached, and send it along in words, which Lago ignores.
  What the object says of itself is not used: it may be old, or whatever the caller put there.
- `subscribe` starts a subscription and never changes one. Lago takes an id in use on another plan as a change of
  plan, so that is refused here. An active subscription is looked up in Lago; one that has yet to start comes from the
  realm's own read, which may be five minutes old, and the request warns of the plan change for that case. Lago makes a customer it
  doesn't have, so the call fails when Lago has none with that id.
- Another `subscriptionId` on a plan the customer has already is asked for, with that said in the request (`already_on_this_plan`), because it
  is the likeliest way to bill twice and is sometimes meant. When Lago's list isn't whole, the request says it could not be checked.
- A request shows 60 characters of a value. A longer id is shown by both its ends; the call sends it whole.
- A void gives back more than the debt: Lago returns the prepaid credits the invoice used to the customer's wallet and lets its
  coupons be used again. The request says how much (`customer_can_use_again`).
  Credit notes it used are not given back (`customer_loses`), and the usage on a progressive billing invoice is billed again with its period (`billed_again`).
- What a request says is what the owner would decide differently on and can't see otherwise, one short field for each matter. What is true
  of every call is in the operation's `sensitive` sentence, which the request ends with, or in the README.
- `writeOff` refuses an invoice that is paid, because Lago wouldn't. It can't see a payment made between the asking and
  the yes: Lago voids that invoice. Self-billed invoices are refused, being owed to the customer and not by them.
- Amounts are Lago's integers in the currency's own decimals (none for JPY, three for KWD).
- A refusal is returned as `status: "refused"` with its reason, not thrown: Worlds doesn't pass a thrown message on to
  the caller. What can't be read, or a wrong argument, still throws.

The README lists every `status` and what it means.
