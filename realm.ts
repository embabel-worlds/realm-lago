/*
 * Lago, with methods on its types.
 *
 * Everything this realm declares is still in realm.yml and its folders; this file adds only what
 * realm.yml cannot say: that the classes in wasm/handlers.ts are its types, so a billing customer,
 * an invoice or a subscription found by a query can be asked about itself, and the operations their
 * methods write with. The metadata below is realm.yml's, word for word, because beside a realm.ts the
 * host reads it from here and not from realm.yml. tests/realm.test.ts holds the two to each other.
 */
import { defineRealm } from "@embabel/realm-types";

export default defineRealm({
  name: "lago",
  description:
    "Lago, the open source billing system, through its OWN API — never the database; a customer is asked for by their whole name, and a similar name is a different customer. A customer is a BillingCustomer, a subscription a BillingSubscription and an invoice a BillingInvoice of the business vocabulary (realm-business-vocabulary, installed first), so a question asked about billing is answered here without naming Lago. A Lago customer also keys the CustomerAccount spine by its url, which is how an account the CRM knows reaches what billing knows about it. Every type is virtual: nothing is mirrored, and a change made in Lago's own UI is what the next query sees.",
  version: "0.5.0",
  requires: { "business-vocabulary": "0.1.5" },
  maturity: "experimental",
  author: "Rod Johnson",
  category: "finance",
  tags: ["integrations", "billing"],
  host: "wasm",
  /*
   * The operations the methods write with. A method may only call an API declared here, and not one with the
   * realm's own name; what the producers read stays in apis/apis.yml, which says why. Declared once, the two writes
   * serve whoever calls them directly as well, and what each says of itself (`x-embabel-effect`: what it changes,
   * that it asks the owner every time) holds for both. The reads beside them are what a method looks up, uncached,
   * before it asks.
   */
  apis: {
    lagobilling: {
      url: "apis/lago-writes.json",
      type: "openapi",
      auth: "bearer",
      tokenEnv: "LAGO_API_KEY",
      operationIds: ["lagoCustomerShow", "lagoPlanShow", "lagoSubscriptionShow", "lagoInvoiceShow"],
      writeOperationIds: ["lagoSubscriptionCreate", "lagoInvoiceVoid"],
    },
  },
});
