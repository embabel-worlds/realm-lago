/*
 * Stands in for @embabel/realm-types when the classes in wasm/ are run under plain Node: the host's
 * guest shim defines Entity itself, so all a test needs is a base class to extend.
 */
import { register } from "node:module";

register("data:text/javascript," + encodeURIComponent(`
export async function resolve(specifier, context, next) {
  if (specifier === "@embabel/realm-types") return { url: "data:text/javascript,export class Entity {}", shortCircuit: true };
  return next(specifier, context);
}`));
