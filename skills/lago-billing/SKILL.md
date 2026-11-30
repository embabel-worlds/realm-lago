---
name: lago-billing
description: Answer billing questions about one customer — are they in good standing or in arrears, what do they owe, what would we lose if they left, when do they renew, what happened to an invoice — by finding the Lago customer, then calling methods on it. Use for "is X in arrears", "what does X owe", "X's ARR", "when does X renew", "what did collection try on invoice N".
---

# Lago billing — find the customer, then ask the customer

Every per-customer billing question is a method on a `LagoCustomer`. Do two things, in one `code_mode` script.

## 1. Find the customer, exactly

```js
const rows = (await gateway.kg.query({
  cypher: "MATCH (b:LagoBooks {scope:'all'})-[:HAS_CUSTOMER]->(c:LagoCustomer) WHERE toLower(c.name) CONTAINS toLower($n) RETURN c LIMIT 5",
  params: { n: "bluth" },
})).rows;
const c = rows[0].c;   // a LagoCustomer: c.externalId, c.name, and its methods
```

- More than one row: pick the exact name, or say which you mean. No rows: the customer is not in billing — that is the answer.
- By id: `WHERE c.externalId = 'cus_Bluth00000017'`.

## 2. Call its methods

| Question | Call | Answer |
|---|---|---|
| "Is X in good standing / in arrears? since when?" | `await c.standing()` | `standing` good or in-arrears, `since`, `arrears` and `outstanding` per currency, overdue invoices, failed collections, `reasons` |
| "What would we lose if X left? X's ARR? what do they owe?" | `await c.exposure()` | `annualRecurring` per currency, the active subscriptions behind it, `owed` per currency |
| "When does X renew?" | `await c.renewals({ from, to })` | every renewal date in the window (days `YYYY-MM-DD`; default today + 90 days) with the price |
| "What did collection try on invoice N?" | find `(b:LagoBooks {scope:'all'})-[:HAS_INVOICE]->(i:LagoInvoice) WHERE i.number = $n`, then `await i.collection()` | attempts, refunds, disputes, the business's own issue/due/paid dates |
| "What is invoice N still owed?" | `await i.outstanding()` | `outstanding`, `overdue`, `daysOverdue` |
| "What is subscription S worth a year?" | `await s.annualValue()` | annualized price with its plan |

Find and call in **one** script. Methods answer plain values; read the figures from them, do not recompute.

## Rules

- Money stays **per currency**; never add across currencies.
- Overdue is Lago's own flag; ARR annualizes through the plan's interval, never by assuming monthly.
- For questions across many customers (top debtors, totals for the whole book), use the realm's views (`view_run`); the methods are per customer.
