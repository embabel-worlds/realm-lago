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
import spec from "../apis/lago.json";
import realmYaml from "../realm.yml?raw";
import types from "../types/lago.yml?raw";
import producers from "../producers/lago.yml?raw";
import views from "../views/lago.yml?raw";
import handlersSource from "../wasm/handlers.ts?raw";
import commandsSource from "../wasm/commands.ts?raw";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const operations: Record<string, Json> = Object.fromEntries(
  Object.values(spec.paths as Record<string, Record<string, Json>>)
    .flatMap((path) => Object.entries(path).map(([verb, operation]) => ({ ...operation, verb })))
    .map((operation) => [operation.operationId, operation]),
);
/** Every method in the source, and whether `@Reads()` stands before it. */
const methods = [...(commandsSource + handlersSource).matchAll(/^( {2}@Reads\(\)\n)? {2}async (\w+)\(/gm)].map(([, reads, name]) => [name, Boolean(reads)]);

describe("realm.ts", () => {
  // Beside a realm.ts the host reads none of this from realm.yml.
  it("says what realm.yml says", () => {
    expect(realm).toEqual(parse(realmYaml));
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

  it("call operations apis/lago.json defines, as do the producers", () => {
    const called = [...commandsSource.matchAll(/\)\.(lago\w+)\(/g)].map(([, id]) => id);
    const read = parse(producers).map((producer: Json) => producer.operation);
    expect(called.sort()).toEqual(["lagoInvoiceVoid", "lagoSubscriptionCreate"]);
    expect(Object.keys(operations)).toEqual(expect.arrayContaining([...called, ...read]));
    // A producer over an operation that writes would be refused under @Reads().
    for (const id of read) expect(operations[id].verb).toBe("get");
  });

  it("walk edges the types declare", () => {
    const declared = new Set(parse(types).flatMap((type: Json) => (type.virtualJoins ?? []).flatMap((join: Json) => [join.relationship, ...(join.brings ?? []).map((b: Json) => b.relationship)])));
    const walked = [...(handlersSource + views).matchAll(/-\[:(\w+)\]->/g)].map(([, relationship]) => relationship);
    expect(walked.length).toBeGreaterThan(0);
    for (const relationship of walked) expect(declared).toContain(relationship);
  });
});

describe("apis/lago.json", () => {
  it("says what each write changes, and that both move money", () => {
    const writes = Object.values(operations).filter((o) => o.verb !== "get");
    expect(Object.fromEntries(writes.map((o) => [o.operationId, o["x-embabel-effect"]]))).toEqual({
      lagoSubscriptionCreate: {
        writes: "a subscription, and the invoices it generates from then on",
        reversible: "partly: it can be terminated, but invoices it has already generated stay",
        idempotencyKey: ["subscription.external_id"],
        sensitive: "it bills the customer from then on",
      },
      lagoInvoiceVoid: {
        writes: "an invoice's status, to voided",
        reversible: "no: a void is final; the amount would have to be invoiced again",
        idempotencyKey: ["lago_id"],
        sensitive: "it cancels money the customer owes",
      },
    });
  });
});
