import { describe, it, expect, vi } from "vitest";
import * as handlers from "../wasm/handlers";
import { LagoCustomer, LagoInvoice } from "../wasm/handlers";
import { entityForTest } from "./realm-types";

describe("LagoCustomer.subscribe", () => {
  it("subscribes by the customer's external id, keyed by the subscription's own id", async () => {
    const lagoSubscriptionCreate = vi.fn(async () => ({ subscription: { lago_id: "s1", external_id: "deal-4054", status: "active", plan_code: "pro" } }));
    const c = entityForTest(LagoCustomer, { id: "l-1", externalId: "acme.example" }, { lago: { lagoSubscriptionCreate } });
    const s = await c.subscribe({ planCode: "pro", subscriptionId: "deal-4054", name: "Acme Pro" });
    expect(s.status).toBe("active");
    expect(lagoSubscriptionCreate).toHaveBeenCalledWith({
      subscription: { external_customer_id: "acme.example", plan_code: "pro", external_id: "deal-4054", name: "Acme Pro" },
    });
  });

  it("refuses without a plan or a subscription id, and without the customer's external id", async () => {
    const gw = { lago: { lagoSubscriptionCreate: vi.fn() } };
    await expect(entityForTest(LagoCustomer, { id: "l-1", externalId: "acme.example" }, gw).subscribe({ planCode: "", subscriptionId: "x" })).rejects.toThrow(/planCode and a subscriptionId/);
    await expect(entityForTest(LagoCustomer, { id: "l-1" }, gw).subscribe({ planCode: "pro", subscriptionId: "x" })).rejects.toThrow(/no externalId/);
  });
});

describe("LagoInvoice.writeOff", () => {
  it("voids the invoice by Lago's own id", async () => {
    const lagoInvoiceVoid = vi.fn(async () => ({ invoice: { lago_id: "inv-9", status: "voided" } }));
    const inv = entityForTest(LagoInvoice, { id: "inv-9", number: "ACM-0042", paymentStatus: "failed" }, { lago: { lagoInvoiceVoid } });
    expect(await inv.writeOff()).toBe("voided");
    expect(lagoInvoiceVoid).toHaveBeenCalledWith({ lago_id: "inv-9" });
  });

  it("refuses a paid invoice before anything is sent", async () => {
    const lagoInvoiceVoid = vi.fn();
    const paid = entityForTest(LagoInvoice, { id: "inv-1", number: "ACM-0001", paymentStatus: "succeeded" }, { lago: { lagoInvoiceVoid } });
    await expect(paid.writeOff()).rejects.toThrow(/is paid/);
    expect(lagoInvoiceVoid).not.toHaveBeenCalled();
  });
});

/*
 * A namespace two installed realms both contribute is withdrawn from both, every function in it,
 * so a name a CRM realm also uses ("customer") takes subscribe away whenever that realm is
 * installed beside this one. The namespace is the class's name in lower case.
 */
describe("the published namespaces", () => {
  it("are this realm's own", () => {
    expect(Object.keys(handlers).map((name) => name.toLowerCase()).sort()).toEqual(["lagocustomer", "lagoinvoice", "lagosubscription"]);
  });
});
