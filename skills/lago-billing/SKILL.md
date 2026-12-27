---
name: lago-billing
description: Answer billing questions about one customer — are they in good standing or in arrears, what do they owe, what would we lose if they left, when do they renew, what happened to an invoice — by finding the Lago customer, then calling methods on it. Use for "is X in arrears", "what does X owe", "X's ARR", "when does X renew", "what did collection try on invoice N". Also to subscribe a customer to a plan or write off an invoice.
---

# Lago billing — find the customer, then ask the customer

Every per-customer billing question is a method on a `LagoCustomer`. Do two things, in one `code_mode` script.

## 1. Find the customer, exactly

```js
const rows = (await gateway.kg.query({
  cypher: "MATCH (s:LagoCustomerSearch {term: $n})-[:FINDS]->(c:LagoCustomer) WHERE c.name = $n OR c.externalId = $n RETURN c",
  params: { n: "Bluth Company" },
})).rows;
const c = rows[0].c;   // a LagoCustomer: c.externalId, c.name, and its methods
```

- The name is matched **exactly**. A name that differs by a legal suffix, a prefix or a code ("Bluth", "Bluth Company Ltd") is a **different customer**: never call its methods, or report its figures, as the one asked about.
- No rows: capitals, spaces or punctuation may be typed differently ("bluth company"), and this query compares them. Run `view_run` `LagoFindCustomer` with `{ name }`, which does not. A row with `exactName` true is the customer: find it again by its `customerExternalId`. `NO CUSTOMER NAMED` is the answer: say so.
- Only part of the name known: `view_run` `LagoFindCustomer` with `{ name, similar: true }`. Its first row says whether a customer has exactly that name (`exactName`); similar names follow in `similarCustomer`, with no id and no figures. Ask the person which they meant, then use that name. When an exact record exists, answer for it alone.
- More than one row: customers can share a name; say which (by `externalId`) you mean.
- By id: `WHERE c.externalId = 'cus_Bluth00000017'`.

## 2. Call its methods

| Question | Call | Answer |
|---|---|---|
| "Is X in good standing / in arrears? since when?" | `await c.standing()` | `standing` good or in-arrears, `since`, `arrears` and `outstanding` per currency, overdue invoices, failed collections, `reasons` |
| "What would we lose if X left? X's ARR? what do they owe?" | `await c.exposure()` | `annualRecurring` per currency, the active subscriptions behind it, `owed` per currency. It is today's price for a whole year: where a subscription has an `endingOn` or a `nextPlanCode`, say it is set to end or to change plan |
| "When does X renew (as of a day)?" | `await c.renewals({ from, to })` | every renewal in the window — the day a new period STARTS (days `YYYY-MM-DD`; default today + 90 days) — with the price; `periods` gives the period `from` falls in and the next renewal after it, so pass the question's own "today" as `from`. Prices are today's plan's: a `nextPlanCode` there means a scheduled change these renewals leave out, so say so |
| "What did collection try on invoice N?" | find `(b:LagoBooks {scope:'all'})-[:HAS_INVOICE]->(i:LagoInvoice) WHERE i.invoiceStatus = 'finalized' AND i.number = $n`, then `await i.collection()` | attempts, refunds, disputes, the business's own issue/due/paid dates. An empty part was not recorded in Lago: say that, not that nothing was tried |
| "What is invoice N still owed?" | read `i.amountDue`, `i.currency`, `i.overdue` and `i.dueOn` | no method: they are on the invoice |
| "What is subscription S worth a year?" | `await s.annualValue()` | annualized price with its plan; `status` says whether it still bills; `endingOn` and `nextPlanCode` as for `exposure()` |

Find and call in **one** script. Methods answer plain values; read the figures from them, do not recompute. A method that fails could not read enough to answer: say so, never that nothing is owed or due.

## 3. Start a subscription, or write off an invoice

| To | Call | Asks the owner? |
|---|---|---|
| bill the customer on a plan | `await c.subscribe({ planCode, subscriptionId })`, with `name` (printed on invoices) and `startsAt` (`YYYY-MM-DD`) if wanted | every time |
| void an unpaid invoice, which can't be undone and gives the customer back the prepaid credits and coupons it used | `await i.writeOff()` | every time |

`subscriptionId` is the business's own id for it, such as the deal's. Never make up another one to retry: two ids are two
subscriptions, and both are billed. If the customer may be on the plan already, say so before you call: the request tells the owner, and the answer doesn't tell you. Without `startsAt` it starts when the owner approves. A `startsAt` in the past isn't billed back.

Read `status` in the answer. `pending` means the owner has been asked and **nothing has gone out**: say it is waiting for
their approval, never that it was done. The same call again is safe. It says `approved` (sent once, when they approved
it, which may be long ago), `rejected` (not sent; `note` says why), `unknown` (look in Lago) or `already` (Lago has
it so; nobody was asked). `refused` means nobody was asked, and `note` says why, such as an invoice that is paid. An answer with `requested` instead of `sent` means the call itself is held for the owner, and nothing was sent.
When a call fails, nobody was asked: Lago has no such record or plan, didn't answer, or `startsAt` isn't a day; or `LAGO_API_KEY` isn't set under Settings → Keys.

## Rules

- Money stays **per currency**; never add across currencies.
- Overdue is past the due day (`dueOn`) as of today and unpaid, not Lago's own flag, which lags; ARR annualizes through the plan's interval, never by assuming monthly.
- For questions across many customers (top debtors, totals for the whole book), use the realm's views (`view_run`); the methods are per customer.
- What a customer is subscribed to (plan names, statuses, renewals): the `LagoCustomerSubscriptions` view, with `asOf` set to the question's own "today" when it names one. A subscription's `product` is what its invoices print, not the plan.
- A renewal is the next period's START (`renewsOn`), never a period end: Lago's `periodEndsOn` is the last second before it, at Lago's clock.
- `HAS_INVOICE` and `HAS_SUBSCRIPTION` reach every status. In a query of your own say `invoiceStatus = 'finalized'` for bills and `status = 'active'` for what bills now; the methods do.
- "Issued in" a period is Lago's day, `issuedOn`. `businessIssuedOn` is what an imported invoice's own book recorded, for information.
