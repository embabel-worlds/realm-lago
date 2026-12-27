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
  declare is never sent, so every filter a producer pushes is declared here. What the producers read with is
  the API `lago` (`apis.yml`, `lago.json`). The two operations that write are the API `lagobilling`
  (`lago-writes.json`, declared in `realm.ts`), because a method may only call an API that `realm.ts`
  declares and that isn't named after the realm. It also has four reads, with which the methods look up what
  Lago holds just before they ask. The two writes:
  - `lagoSubscriptionCreate` starts billing a customer on a plan. If that subscription id is already in use on
    another plan, Lago changes its plan instead.
  - `lagoInvoiceVoid` voids a finalized invoice, for good. Lago does this to a paid one too.

  Each declares `x-embabel-effect`: what it changes, whether it can be undone, and what identifies a repeat.
  Both say `approval: always`: the owner is asked before every one, whoever calls the method and whatever they
  may do otherwise.

  **Only the methods can call these operations.** Lago's own fields are ids, which don't tell the owner whose money it
  is. So the methods read the customer's name, the price or the amount owed from Lago and send them along, in words
  that the request shows and Lago ignores. Those words are right only when a method read them. Worlds keeps an API
  that names a `credential` and no `token-env` to the realm's own code, so `lagobilling` names one (`realm.ts`).
  Worlds may warn that `credentials.yml` in `realm.ts` isn't loaded. The methods do use the credential.

  **Updating from before 0.5.0:**
  - Set `LAGO_API_KEY` again under Settings → Keys, or install the realm again. An update connects no
    key to the new credential; until then `subscribe` and `writeOff` fail and nothing is sent. Reading goes on as
    before.
  - If you edited the server URL in `apis/lago.json`, put the same one in the new `apis/lago-writes.json`, which comes with the
    demo's. The methods write to the Lago it names.
  - `lago_lagoSubscriptionCreate` and `lago_lagoInvoiceVoid` are gone, and a routine that calls one fails: use
    `subscribe` and `writeOff`.
  - An agent's authority that names one of them says nothing about the methods, which are verbs of their own:
    `lagocustomer_LagoCustomer_subscribe` and `lagoinvoice_LagoInvoice_writeOff`. An agent that was never to call
    `lago_lagoInvoiceVoid` may ask the owner for a write-off if its default is `act` or `request`. Name the
    methods to stop it asking. Nothing is sent without the owner's yes, where before the owner's own call went out
    at once.
  - An agent whose `reach` lists `lago` needs `lagocustomer` and `lagoinvoice` for the methods.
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
- `realm.ts` — says that the classes in `wasm/` are this realm's types, declares the API they write with, and
  carries the realm's name, version and description, which must match `realm.yml`. Everything else stays in the folders above.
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
  one is left as it is — and this realm joins an invoice to its customer by external id, so a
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
| `LagoCustomer` | `subscribe({planCode, subscriptionId, name?, startsAt?})` | starts billing on a plan; asks the owner first. Once it is there, the same `subscriptionId` returns it |
| `LagoInvoice` | `collection()` | what collection tried and how it ended, with an imported invoice's own dates |
| `LagoInvoice` | `writeOff()` | voids an unpaid invoice, which is final; asks the owner first, and is refused for a paid one before they are asked |
| `LagoSubscription` | `annualValue()` | its price annualized through its plan's interval |
| `LagoSubscription` | `renewals({from?, to?})` | every renewal in a window |

Read with `gateway.cypher.query`, bind a row with `state.set`, and call the method on
`state.get(...)`. To change one: edit `wasm/`, run `npm run typecheck` and `npm test`, then refresh the
realm (`realm_refresh`), which builds it again. All but `subscribe` and `writeOff` only read, and are
declared `@Reads()`, so Worlds runs them with writes refused.

The two that write return what became of the command: `{ sent, status, request, note }`, and `subscribe`
returns `subscription` too, once Lago has it.

| When | `sent` | `status` | |
|---|---|---|---|
| the owner has been asked | false | `pending` | nothing was sent; `request` is the id in Approvals |
| they said yes, now or long ago | true | `approved` | it was sent at that moment, once, and not by this call |
| they said no | false | `rejected` | nothing was sent; `note` carries their reason |
| Lago gave no good answer after the yes | false | `unknown` | it may have been done: look in Lago |
| Lago has it so already | true | `already` | nobody was asked and nothing was sent; `note` says what Lago has |
| it can't be right | false | `refused` | nobody was asked and nothing was sent; `note` says why |

Before asking, each reads what Lago has now, not what the object says, and puts it in the request: the customer, with
the plan, its price, any minimum and trial, and the start, or with the invoice's number, what is owed, and the prepaid credits and coupons it used. A void
gives those back to the customer: Lago returns the credits to a wallet that is still open, and lets a coupon that is still offered be used again. It
gives back neither credit notes the invoice used nor money paid on it; the request says how much of the first. For a progressive billing invoice it says that
Lago will bill that usage again, unless its period is invoiced already. It refuses an invoice that is
paid, a draft, self-billed or owes nothing, and a subscription id in use on another plan or for another customer. A
call fails, and nobody is asked, when a customer, their subscriptions, a plan or an invoice can't be read, whether Lago has none or doesn't answer,
for a plan with no billing interval, and for a `startsAt` that isn't a day. Worlds gives the caller of a failed method no reason.

A call doesn't wait for the owner: it returns `pending`. To see what they answered, open the request, or make the
same call again: it asks nobody and sends nothing, and returns where that request stands, or `already` once Lago
has it. Only a request nobody answered in three days, or one that could not be sent, is asked afresh. If the
price, the amount owed or what the customer has on the plan has changed since, that is another request.

**Between the asking and the yes** Lago's records can change, and an approved call is sent as it was asked for:
- An invoice **paid** meanwhile is voided all the same, because Lago's API voids a paid invoice. The request says so.
  Look at the invoice before approving one that has waited.
- An invoice **voided** meanwhile stays as it is. Lago refuses the second void, and the request reads as unknown.
- A subscription made here is billed by the calendar, Lago's default: periods begin on the 1st (a weekly plan's on Monday), and the first is a part of one.
- A subscription given no `startsAt` starts when the owner approves.
  **One with a day in the past is not billed back.** Lago sends its next invoice on the plan's next billing day, for that one period, and none for the
  billing days already past when the owner approves. With a plan billed in advance, the price of the period running then isn't billed either,
  so a start of today that is approved tomorrow bills no price for that period: leave `startsAt` out to start on the day of the yes.
  Lago starts a day at midnight UTC, which is still the day before for a customer in New York: give a time with its zone,
  such as `2027-01-01T00:00:00-05:00`. The request shows the customer's time zone.

**What the request says only in short or leaves out**, because it is how Lago is set up or the same every time:
- Subscribing: tax is added to the price. Lago takes off the customer's coupons, credit notes and prepaid credits, and charges a customer who has a payment provider
  as soon as an invoice is final, which is when it is made unless they have a grace period. A fixed charge billed in advance is invoiced at the start, even on a plan
  billed in arrears or in its trial. The paid edition can also mail the invoice.
- Voiding: a subscription goes on, and but for a progressive billing invoice nothing is invoiced again. Lago doesn't mail the customer. In v1.53 it doesn't stop a payment under way,
  such as a bank debit, nor tell an accounting system it feeds.

**A repeat of `subscribe`** is decided by `subscriptionId`. Two approved requests with one id and one plan make one
subscription, and the second moves neither its start nor its name, though its request reads as approved. Two requests for one
id on two plans, both approved, make one too, and Lago then changes its plan to the one approved last. Once a subscription has ended, Lago starts a new one
under its id and counts any trial from the first one's start; the same call made again still answers for the old request, so use a new id.

**Two ids are two subscriptions**, both billed. That can be meant, so it isn't refused, but the request says when the
customer has the plan already under another id: `already on this plan “as deal-1 since 2026-01-31, and 2 more”`, or
`“could not be checked”` when they have more of them than Lago lists at once (100). Active ones are as Lago has them
now, scheduled ones as the realm last read them, up to five minutes ago. Two requests waiting at the same time don't
name each other.

Someone messaging the owner's assistant, or an agent that is to ask first, has the call itself held for the
owner first, and then sees that request (`requested`, `status`) instead. The owner is then asked twice: to make the
call, which names the method and not whose money it is, and to send it, which shows what Lago has. The first request then reads as unknown, because
the call it allowed ended with the second still waiting; the second says what happened.

**No payment reminders.** Lago's own reminder, the payment request, is a paid feature, and the open
source edition refuses it (`feature_unavailable`). Chasing an invoice goes through the CRM or the
support desk instead: a note and a follow-up on the customer, or a reply on their conversation.

`tests/verify-writes.sh` proves both methods, run in Node without the asking, against a disposable Lago it starts and removes,
never the one holding the book: a void cannot be undone, and a subscription's invoices outlive it.
`verify.sh` runs it with `VERIFY_WRITES=1`.

## Setup

1. **realm-business-vocabulary installed first.** It declares the billing types and the
   `CustomerAccount` spine. The realm `requires` it, so installing this realm brings it in.
2. **A host with realm-declared spines.** `hub: CustomerAccount` and the `BILLED_AS` join need
   one; on an older host the realm loads and the account join returns nothing.
3. **`LAGO_API_KEY`** in the appliance's environment: an organization API key (Lago:
   Developers → API keys). The demo stack writes one to its state volume as `LAGO_ORG_API_KEY`.
   `subscribe` and `writeOff` take it only from Settings → Keys, so set it there to use them. A key that is there when the
   realm is installed is connected by itself.
4. **The server URL** in `apis/lago.json` is where Lago's API is *as the appliance reaches it*
   (`http://host.docker.internal:3200/api/v1` for the demo stack). A real install edits it, there and in
   `apis/lago-writes.json`: change both, or the realm writes to another Lago than it reads.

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
