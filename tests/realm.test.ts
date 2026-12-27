/**
 * Holds the realm's declarations to each other: realm.ts to realm.yml, the methods to the types they
 * belong to, and the writes to what they say they change. The host reads each of these from a
 * different file, so a change made in one alone would only show in an installed realm.
 */
/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import realm from "../realm";
import * as handlers from "../wasm/handlers";
import reads from "../apis/lago.json";
import writes from "../apis/lago-writes.json";
import realmYaml from "../realm.yml?raw";
import apis from "../apis/apis.yml?raw";
import types from "../types/lago.yml?raw";
import producers from "../producers/lago.yml?raw";
import views from "../views/lago.yml?raw";
import handlersSource from "../wasm/handlers.ts?raw";
import commandsSource from "../wasm/commands.ts?raw";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const operationsOf = (spec: Json): Record<string, Json> => Object.fromEntries(
  Object.values(spec.paths as Record<string, Record<string, Json>>)
    .flatMap((path) => Object.entries(path).map(([verb, operation]) => ({ ...operation, verb })))
    .map((operation) => [operation.operationId, operation]),
);
const operations = operationsOf(writes);
const [[apiName, api]] = Object.entries(realm.apis);
const effectOf = (id: string) => operations[id]["x-embabel-effect"];
const declaringAnEffect = () => Object.keys(operations).filter(effectOf);
const bodyOf = (id: string) => operations[id].requestBody.content["application/json"].schema;
/** Every method in the source, and whether `@Reads()` stands before it. */
const methods = [...(commandsSource + handlersSource).matchAll(/^( {2}@Reads\(\)\n)? {2}async (\w+)\(/gm)].map(([, reads, name]) => [name, Boolean(reads)]);

describe("realm.ts", () => {
  // Beside a realm.ts the host reads none of this from realm.yml.
  it("says what realm.yml says, and beside it only the API and its credential", () => {
    const { apis: _, credentials: __, ...metadata } = realm;
    expect(metadata).toEqual(parse(realmYaml));
  });

  it("declares the writes under a name that is not the realm's own, which its methods could not call", () => {
    const [entry] = parse(apis);
    expect(realm.apis).toEqual({
      lagobilling: {
        url: "apis/lago-writes.json", type: entry.type, auth: entry.auth, credential: entry["token-env"],
        operationIds: ["lagoCustomerShow", "lagoPlanShow", "lagoSubscriptionShow", "lagoInvoiceShow"],
        writeOperationIds: ["lagoSubscriptionCreate", "lagoInvoiceVoid"],
      },
    });
    expect(Object.keys(realm.credentials)).toEqual([api.credential]);
    expect(apiName).not.toBe(realm.name);
    expect([...api.operationIds, ...api.writeOperationIds].sort()).toEqual(Object.keys(operations).sort());
    for (const id of api.operationIds) expect(operations[id].verb).toBe("get");
  });

  // With a tokenEnv Worlds offers the operations for direct calls too, and then no method fills in the words the owner reads.
  it("keeps the writes to the methods, by naming a credential and no tokenEnv", () => {
    expect(api).toHaveProperty("credential");
    expect(api).not.toHaveProperty("tokenEnv");
    expect(parse(apis).map((entry: Json) => entry.url)).toEqual(["lago.json"]);
  });

  it("puts each class on a type types/lago.yml declares", () => {
    const declared = parse(types).map((type: Json) => type.name);
    expect(Object.keys(handlers).sort()).toEqual(["LagoCustomer", "LagoInvoice", "LagoSubscription"]);
    expect(declared).toEqual(expect.arrayContaining(Object.keys(handlers)));
  });
});

describe("the methods", () => {
  it("are these, and the ones that only read are declared so", () => {
    expect(methods).toEqual([
      ["neighbors", true], ["subscribe", false], ["writeOff", false],
      ["standing", true], ["exposure", true], ["renewals", true], ["collection", true], ["annualValue", true], ["renewals", true],
    ]);
    const on = (type: Json, names: string[]) => names.forEach((name) => expect(typeof type.prototype[name]).toBe("function"));
    on(handlers.LagoCustomer, ["neighbors", "subscribe", "standing", "exposure", "renewals"]);
    on(handlers.LagoInvoice, ["neighbors", "writeOff", "collection"]);
    on(handlers.LagoSubscription, ["annualValue", "renewals"]);
  });

  it("call the operations realm.ts declares, each of them, under its name", () => {
    const called = [...commandsSource.matchAll(/\)\.(lago\w+)\(/g)].map(([, id]) => id);
    expect([...new Set(called)].sort()).toEqual(Object.keys(operations).sort());
    expect(commandsSource).toContain(`}).${apiName};`);
  });

  it("walk edges the types declare", () => {
    const declared = new Set(parse(types).flatMap((type: Json) => (type.virtualJoins ?? []).flatMap((join: Json) => [join.relationship, ...(join.brings ?? []).map((b: Json) => b.relationship)])));
    const walked = [...(handlersSource + views).matchAll(/-\[:(\w+)\]->/g)].map(([, relationship]) => relationship);
    expect(walked.length).toBeGreaterThan(0);
    for (const relationship of walked) expect(declared).toContain(relationship);
  });
});

describe("the two API documents", () => {
  // An operation in both would leave the host unable to tell which one a producer means, and it refuses the @Reads() methods.
  it("share no operation, and the producers call only those of apis/lago.json, which all read", () => {
    const read = operationsOf(reads);
    expect(Object.keys(read).filter((id) => id in operations)).toEqual([]);
    expect(Object.keys(read)).toEqual(expect.arrayContaining(parse(producers).map((producer: Json) => producer.operation)));
    // A producer over an operation that writes would be refused under @Reads().
    for (const operation of Object.values(read)) expect([operation.verb, operation["x-embabel-effect"]]).toEqual(["get", undefined]);
  });

  it("name the same Lago, and the same key", () => {
    expect(writes.servers).toEqual(reads.servers);
    expect([writes.security, writes.components]).toEqual([reads.security, reads.components]);
  });
});

describe("apis/lago-writes.json", () => {
  // The owner's decision (#31).
  it("asks the owner every time before each of the two writes", () => {
    expect(declaringAnEffect().filter((id) => effectOf(id).approval === "always")).toEqual(["lagoSubscriptionCreate", "lagoInvoiceVoid"]);
    expect(Object.keys(operations).filter((id) => operations[id].verb !== "get")).toEqual(declaringAnEffect());
  });

  // What the host refuses in a document its methods' operations come from; one refusal stops the reads too.
  it("is in the form the host lets a method call", () => {
    for (const id of api.writeOperationIds) expect(Object.keys(operations[id].requestBody)).toEqual(["content"]);
    for (const { parameters = [] } of Object.values(operations)) for (const { name, schema } of parameters) {
      expect(name).toMatch(/^[A-Za-z_][A-Za-z0-9_-]*$/);
      expect(schema.type).toBe("string");
    }
  });

  // Lago routes /customers/acme.example to the customer `acme`: a dot ends the id there. Its plans take one.
  it("looks a customer up by a query parameter, not in the path", () => {
    expect(writes.paths["/customers"].get.parameters).toMatchObject([{ name: "external_id", in: "query" }]);
    expect(Object.keys(writes.paths).filter((path) => path.startsWith("/customers"))).toEqual(["/customers"]);
  });

  // Lago's own fields are ids, which tell the owner nothing. It permits no field of these names, and does nothing with them.
  it("requires the words the owner is shown, and says that Lago ignores them", () => {
    const { subscription, ...said } = bodyOf("lagoSubscriptionCreate").properties;
    const sometimes = ["already_on_this_plan", "minimum", "trial", "customer_time_zone", "invoice_text"];
    expect(bodyOf("lagoSubscriptionCreate").required).toEqual([...Object.keys(said).filter((field) => !sometimes.includes(field)), "subscription"]);
    expect(subscription.required).toEqual(["external_customer_id", "plan_code", "external_id"]);
    expect(bodyOf("lagoInvoiceVoid").required).toEqual(["invoice_number", "customer", "customer_id", "amount_owed"]);
    expect(Object.keys(bodyOf("lagoInvoiceVoid").properties)).toEqual([...bodyOf("lagoInvoiceVoid").required, "customer_can_use_again", "customer_loses", "billed_again"]);
    for (const field of [...Object.values(said), ...Object.values(bodyOf("lagoInvoiceVoid").properties)] as Json[]) expect(field.description).toMatch(/Shown to the owner in the request; Lago ignores it\.$/);
  });

  it("says what each write changes, and that both move money", () => {
    expect(Object.fromEntries(declaringAnEffect().map((id) => [id, effectOf(id)]))).toEqual({
      lagoSubscriptionCreate: {
        approval: "always",
        system: "Lago",
        subject: { name: "customer", key: "customer" },
        writes: "start billing a customer on a plan",
        reversible: "partly: it can be terminated, but invoices it has already generated stay",
        idempotencyKey: ["subscription.external_id", "subscription.plan_code"],
        sensitive: "it bills the customer from its start on, with tax added, and charges them by itself where Lago collects payments. Billing days that have passed when you approve aren't made up for. If that subscription id is already in use on another plan, Lago changes its plan instead",
      },
      lagoInvoiceVoid: {
        approval: "always",
        system: "Lago",
        subject: { name: "invoice", key: "invoice_number" },
        writes: "void an invoice",
        reversible: "no: a void is final; the amount would have to be invoiced again",
        idempotencyKey: ["lago_id"],
        sensitive: "it cancels money the customer owes and can't be undone. Lago voids it even if it was paid after this was asked, and pays nothing back, so check that first",
      },
    });
  });
});
