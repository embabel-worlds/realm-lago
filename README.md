# realm-lago

Lago, spoken to through its own API, as an Embabel realm — and as the **billing** slot of the
business vocabulary. A customer here *is* a `BillingCustomer`, a subscription a
`BillingSubscription`, an invoice a `BillingInvoice`. The node carries both labels:

```cypher
MATCH (a:CustomerAccount)-[:BILLED_AS]->(c:BillingCustomer)-[:HAS_INVOICE]->(i:BillingInvoice)
WHERE i.paymentStatus <> 'succeeded'
RETURN a.name, i.number, i.amountDueCents / 100.0 AS owed, i.paymentStatus
```

Nothing in that query names Lago, and nothing in this realm names a CRM. Nothing is mirrored:
every traversal reads Lago at query time, so an invoice marked paid in Lago's own UI is gone
from the unpaid list on the next ask. People keep working in Lago; this realm is how the rest
of the business finds out what it knows.

## How an account reaches its billing

Lago has no "company domain". It has a customer `url`, in whatever shape someone typed it.
This realm sends that on **untouched**, twice:

- `LagoCustomer.url` carries `hub: CustomerAccount`, so a Lago customer keys the vocabulary's
  account spine. That includes a customer the CRM has never heard of — which is a finding,
  not an error: somebody is being invoiced that sales does not know about.
- The `BILLED_AS` join asks Lago for an account's domain using its search, which is a
  **substring** match (`stark.com` would also return `notstark.com`). So the join does not
  echo the asked key onto what comes back; it matches each record's own `url` *through the
  spine*. The customer whose url is that account is linked. A stray is not.

Nothing here lowercases, strips `www.` or parses a URL. The spine's `normalize` is the one
definition of "the same account", and a realm that kept a copy of it would drift.

## What's inside

- `apis/` — the Lago operations this realm uses, vendored and curated against Lago v1.53, each
  parameter described by what it was seen to do when called. A query parameter the spec does not
  declare is never sent, so every filter a producer pushes is declared here.
- `types/` — `LagoBooks` (the door, one scope, default `all`), `LagoCustomerSearch` (a search
  by a term, so a customer named in a question costs one call), `LagoInvoiceSearch` (invoices by
  a term, so a named customer's invoices are one call), `LagoCustomer`
  (`parents: [BillingCustomer]`, `url` → `hub: CustomerAccount`), `LagoSubscription`, `LagoPlan`,
  `LagoInvoice`, and `LagoInvoiceMetadata` (an invoice's key/values, brought with it).
- `producers/` — the listings as doors, searches of customers and of invoices, customers by
  domain, and subscriptions / invoices by customer. Each says which of Lago's filters it sends and which it does not, and why.
- `views/` — `LagoFindCustomer` (is there a customer of this name, and their ids), `LagoCustomerInvoices`
  and `LagoCustomerSubscriptions` (one customer, from their name or external id), `LagoUnpaidInvoices`,
  `LagoInvoicesIssued` (a window of issue dates), `LagoReceivablesByCustomer`, `LagoRecurringRevenue`
  (annualized through each plan's interval), `LagoSubscriptionsByStatus`, `LagoPaymentStatusCounts`,
  `LagoCustomers`, `LagoPlanMix`. All prefixed: view names resolve globally across realms. Views return
  money in **major units**, per currency.
- `realm.ts` — says that the classes in `wasm/` are this realm's types, and carries the realm's name,
  version and description, which must match `realm.yml`. Everything else stays in the folders above.
- `wasm/` — the methods on a customer, an invoice and a subscription, in TypeScript. Worlds builds them to
  WebAssembly when the realm is installed, so no built file is kept here. `wasm/METHODS.md` says what each
  answers and why.
- `skills/lago-billing/` — tells an agent how to find one customer exactly, and which method answers which
  question.
- `tests/*.test.ts`, `tests/methods/` — unit tests of the methods and of the declarations around them:
  `npm test`. They need no Lago.
- `tests/accuracy.py` — every view against Lago's whole listings: exactly the right rows, and that a caller
  is told what was left out. `tests/stub_lago.py` serves the same book with drafts, voided invoices, ended
  subscriptions and crowded searches added, which a live book may not have and a filter is only proven by.
  `tests/accuracy-questions.py` writes questions in plain words with their answers computed from Lago.
- `tests/verify.sh` — ground truth from Lago itself; then what a narrow question costs (one
  customer, one day, one plan: each must reach Lago as a narrow request, read from the appliance's
  call count and, with `LAGO_CONTAINER` set, from Lago's own request log); then the traversal by
  the vocabulary's labels, then the views, then the account join: non-zero, and every link the
  same company.
- `stack/` — a disposable Lago in Docker with its first boot automated.
- `seed/load_book.py` — loads the billing part of a product-neutral book. `--remove` deletes the
  customers and voids their unpaid invoices, but Lago never deletes a finalized invoice and a PAID
  one cannot be voided — and this realm joins an invoice to its customer by external id, so a
  leftover would rejoin the customer a reload re-creates. Reseeding from nothing is a fresh Lago:
  recreate its volumes, then load.

## What an answer says about itself

**Nothing is left out of sight.** No request carries a fixed filter. `HAS_SUBSCRIPTION` and `HAS_INVOICE`
reach every status, and a query says which it means: `s.status = 'active'` for what bills now,
`i.invoiceStatus = 'finalized'` for real bills. Both are sent to Lago, so the cost is what it was. The
search behind `BILLED_AS` is walked to its end; it used to stop at 200 customers.

**What is owed** on an invoice that is not finalized is 0 (`amountDue`), but `amount - amountPaid` is not:
a query in the vocabulary's terms adds `i.invoiceStatus = 'finalized'` or counts drafts and voided ones.

**Overdue** is computed: past `dueOn`, as of a day, and unpaid. Lago's own flag is `overdueInLago`. A daily
job sets it, and it was false on 1,194 of 1,208 past-due unpaid invoices when this was checked.

**A name** is asked for whole. Capitals, spaces and punctuation are typing and do not matter; any other
word does, a legal suffix included: 'Acme AB' is not 'Acme'.

| Asked for | The customer views answer |
|---|---|
| a name one customer has | that customer alone, with the name asked (`askedFor`) and their own (`customer`) on every row |
| a customer with nothing that matches | one row, count 0, and a note saying so and how many invoices the filters left out |
| a name nobody has | one row, count 0: `NO CUSTOMER NAMED "<name>" in billing …` (`NO INVOICE is made out to "<name>" …` for invoices). It says how to look for similar names, not whether there are any |
| `LagoFindCustomer` with `similar: true` | that row, then similar names in their own column, `similarCustomer`, with no id |

A row with count 0 carries null columns: read the count, not the number of rows. Every view that lists up to
`limit` rows says how many there are altogether, a ranking says how many tie with its last row, and a view
whose answer depends on the day returns that day as `asOf`.

## What is sent to Lago, and what a question costs

A filter on a fetched node is sent to Lago as a query parameter when Lago applies it **exactly**;
anything else is applied by the graph after the read. Pages are 200 records, the largest page
every Lago release accepts.

| Question | Sent to Lago | Calls |
|---|---|---|
| one customer by external id | `customers?external_id=` | 1 |
| one customer by its identity alone (`MATCH (c:LagoCustomer {externalId: …})`, how a tracked customer is read again) | `customers/{external_id}` | 1 |
| one customer's invoices by name (`LagoInvoiceSearch`, `LagoCustomerInvoices`) | `invoices?search_term=` | 1 |
| one customer by name (`LagoCustomerSearch`), then their subscriptions | `customers?search_term=`, then `subscriptions?external_customer_id=` | 2 |
| one customer's invoices, subscriptions | `external_customer_id=` | 1 each |
| the subscription an invoice bills (`BILLED_FOR`) | `invoices/{lago_id}`, which alone carries `subscriptions` | 1 per invoice |
| invoices by status, payment status, currency, type, Lago's overdue flag, lost dispute, amount range | `status=`, `payment_status=`, `currency=`, `invoice_type=`, `payment_overdue=`, `payment_dispute_lost=true`, `amount_from=`/`amount_to=` | one page per 200 matching |
| invoices issued in a window (bare `YYYY-MM-DD` bounds, `>=`, `<=`, `=`) | `issuing_date_from=`/`issuing_date_to=` | one page per 200 in the window |
| the latest invoices (`ORDER BY issuedOn DESC LIMIT n`) | Lago's own order, newest issued first | the pages holding n |
| subscriptions by plan, currency, external id; by status | `plan_code=`, `currency=`, `external_id=`, `status[]=` | one page per 200 |
| how many customers / subscriptions (filtered as above) | Lago's `meta.total_count` | 1 |

Not sent, on purpose: a customer's **name** (Lago's only text filter is a substring search over
several fields, a superset — so a name goes through `LagoCustomerSearch`, whose edge says it is a
search); `paymentStatus IN [...]` / `<> 'succeeded'` and every invoice **count** (Lago caches an
invoice list's total for up to 30 minutes under a key that leaves array filters out, so the total
can be another question's); `disputeLost = false` (Lago reads the text `false` as true). Each
producer lists the rest.

Cache windows follow how records change: invoices two minutes (a payment status changes the moment
someone marks it paid), subscriptions five, customers ten, plans an hour. A window is per read, not
per record, so it is set by the most volatile thing the read holds.

## Working on what billing finds

The types carry methods, written in TypeScript in `wasm/`, so a record found by a query is worked on where
it is found:

| Type | Method | Does |
|---|---|---|
| `LagoCustomer` | `standing()` | says whether the customer is in good standing or in arrears, since when and why, with what they owe per currency |
| `LagoCustomer` | `exposure()` | their active subscriptions annualized, and what they owe now, per currency |
| `LagoCustomer` | `renewals({from?, to?})` | every renewal in a window, and the period `from` falls in |
| `LagoCustomer` | `subscribe({planCode, subscriptionId, name?, startsAt?})` | starts billing on a plan; the same `subscriptionId` again returns the subscription already there |
| `LagoInvoice` | `collection()` | what collection tried and how it ended, with an imported invoice's own dates |
| `LagoInvoice` | `writeOff()` | voids an unpaid invoice; final, and refused for a paid one before Lago is asked |
| `LagoSubscription` | `annualValue()` | its price annualized through its plan's interval |
| `LagoSubscription` | `renewals({from?, to?})` | every renewal in a window |

Read with `gateway.cypher.query`, bind a row with `state.set`, and call the method on
`state.get(...)`. To change one: edit `wasm/`, run `npm run typecheck` and `npm test`, then refresh the
realm (`realm_refresh`), which builds it again. All but `subscribe` and `writeOff` only read, and are
declared `@Reads()`, so Worlds runs them with writes refused.

**`subscribe` and `writeOff` don't work yet.** Worlds refuses them before anything is sent, because this
realm doesn't declare Lago's API in the form Worlds needs before a method may call it. Until it does, call
the write operations themselves, `lagoSubscriptionCreate` and `lagoInvoiceVoid`. Each declares
`x-embabel-effect`: what it changes, whether it can be undone, and what identifies a repeat. Both are
`sensitive`, because both move money, so an agent asks a person before either even when its authority
lets it act.

**No payment reminders.** Lago's own reminder, the payment request, is a paid feature, and the open
source edition refuses it (`feature_unavailable`). Chasing an invoice goes through the CRM or the
support desk instead: a note and a follow-up on the customer, or a reply on their conversation.

`tests/verify-writes.sh` proves both methods, run in Node, against a disposable Lago it starts and removes,
never the one holding the book: a void cannot be undone, and a subscription's invoices outlive it.
`verify.sh` runs it with `VERIFY_WRITES=1`.

## Setup

1. **realm-business-vocabulary installed first.** It declares the billing types and the
   `CustomerAccount` spine. The realm `requires` it, so installing this realm brings it in.
2. **A host with realm-declared spines.** `hub: CustomerAccount` and the `BILLED_AS` join need
   one; on an older host the realm loads and the account join returns nothing.
3. **`LAGO_API_KEY`** in the appliance's environment: an organization API key (Lago:
   Developers → API keys). The demo stack writes one to its state volume as `LAGO_ORG_API_KEY`.
4. **The server URL** in `apis/lago.json` is where Lago's API is *as the appliance reaches it*
   (`http://host.docker.internal:3200/api/v1` for the demo stack). A real install edits it.

## What the vocabulary asks for and this realm cannot yet give

A producer can rename a source field or compute from the fields of one record. These are absent,
not faked:

| Vocabulary | Here | Why |
|---|---|---|
| `accountKey` on a billing record | — | It would be the domain out of `url`. Reach the account by `BILLED_AS` instead. |
| `BillingInvoice.paidOn` | `businessPaidOn`, for a migrated invoice | Open-source Lago records no payment, so it has no paid date. A migrated book's own paid date is in the invoice's `dates` metadata, which `businessPaidOn` reads; it is not offered as `paidOn`, which would read empty on every paid invoice Lago raised itself. |
| `BillingSubscription.interval` | `ON_PLAN` → `LagoPlan.interval` | The period is on the plan, which Lago's subscription listing does not inline. `LagoRecurringRevenue` annualizes through it. |
| `PaymentAttempt` | `LagoInvoiceMetadata` | Lago records attempts only when connected to a payment processor, and exposes them on its paid tier. A business that keeps its own record does so in invoice metadata. Reason from `paymentStatus`. |

Money is in both units: Lago's integer cents (`amountCents`, `amountDueCents`, …) and the
vocabulary's major units (`amount`, `amountDue`, …), computed per record. A subscription of
any status is reached by `HAS_SUBSCRIPTION`, and a bare `MATCH (s:BillingSubscription)` is all of them.

## Two clocks: Lago's dates and the business's

Every date Lago holds is Lago's: `issuedOn`, `dueOn`, `customerSince` and `createdAt`
say when something happened **in Lago**. Lago stamps an invoice created through its API with
today's date, so an invoice migrated from another system was "issued" the day it was loaded, falls
due `netPaymentTerm` days later, and is not `overdue` before that however late the book says it is. The book's own issue, due and paid dates travel in each invoice's metadata (`dates`:
`issued=…;due=…;paid=…`), which is the honest place for a fact Lago was not allowed to hold, and a
subscription keeps the business's start as `subscriptionAt`. An invoice Lago generated itself, from
a subscription's billing period, has real dates and no metadata.

Every invoice window is on Lago's own days, `issuedOn` and `dueOn`, which Lago filters
(`issuing_date_from` / `issuing_date_to`), so a window reads only its own pages; an imported
invoice reads as issued on the day it was imported, and that is accepted. The views' `issuedOn` and
`dueOn` columns are Lago's. `businessIssuedOn`, `businessDueOn` and `businessPaidOn` stay on the
invoice as information: the dates an imported invoice's own book recorded in its `dates` metadata,
falling back to Lago's. A filter on them is applied after reading the whole book, so no view
windows on them.
