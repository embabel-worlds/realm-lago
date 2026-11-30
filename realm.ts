/*
 * Lago, with methods on its types.
 *
 * Everything this realm declares is still in realm.yml and its folders; this file adds only what
 * realm.yml cannot say: that the classes in wasm/handlers.ts are its types, so a billing customer,
 * an invoice or a subscription found by a query can be asked about itself. The metadata below is
 * realm.yml's, word for word, because a realm.ts is what the host reads it from.
 */
import { defineRealm } from "@embabel/realm-types";

export default defineRealm({
  name: "lago",
  description:
    "Lago, the open source billing system, through its OWN API — never the database. A customer is a BillingCustomer, a subscription a BillingSubscription and an invoice a BillingInvoice of the business vocabulary (realm-business-vocabulary, installed first), so a question asked about billing is answered here without naming Lago. A Lago customer also keys the CustomerAccount spine by its url, which is how an account the CRM knows reaches what billing knows about it. Every type is virtual: nothing is mirrored, and a change made in Lago's own UI is what the next query sees.",
  version: "0.2.1",
  maturity: "experimental",
  author: "Rod Johnson",
  category: "finance",
  tags: ["integrations", "billing"],
  host: "wasm",
});
