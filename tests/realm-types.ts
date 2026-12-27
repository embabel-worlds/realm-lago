/**
 * Stands in for `@embabel/realm-types`, which the host provides when it builds and runs realm.ts and
 * `wasm/handlers.ts`. The type check and the tests resolve that import here (tsconfig.json and
 * vitest.config.ts), so neither needs the host.
 */

/** The base of a realm's types: the object's id and its gateway. */
export abstract class Entity {
  protected declare readonly gateway: unknown;
}

/** Marks a method that only reads. It does nothing at run time: the host reads it off the source. */
export function Reads(): (target: unknown, context?: unknown) => void {
  return () => undefined;
}

/** The definition as it was written. */
export const defineRealm = <T>(definition: T): T => definition;

/** An instance with its fields set and `gateway` injected, as the host builds one before a call. */
export function entityForTest<T extends object>(type: new () => T, fields: object, gateway: object): T {
  const entity = Object.assign(new type(), fields);
  Object.defineProperty(entity, "gateway", { value: gateway });
  return entity;
}
