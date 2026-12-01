/*
 * Stands in for @embabel/realm-types when the classes in wasm/ are run under plain Node: the host's
 * guest shim defines Entity itself, so all a test needs is a base class to extend, and a Reads that
 * does nothing. Node strips types but has no decorators, so `@Reads()` is blanked from the realm's
 * own sources before they run, as the host's bundler blanks it — same length, so line and column
 * numbers in a failure still point at the source.
 */
import { register } from "node:module";

register("data:text/javascript," + encodeURIComponent(`
export async function resolve(specifier, context, next) {
  if (specifier === "@embabel/realm-types") return { url: "data:text/javascript,export class Entity {} export function Reads() { return () => undefined; }", shortCircuit: true };
  return next(specifier, context);
}
export async function load(url, context, next) {
  const loaded = await next(url, context);
  if (!url.includes("/wasm/") || !url.endsWith(".ts")) return loaded;
  const source = String(loaded.source).replace(/@Reads\\s*\\(\\s*\\)/g, (d) => " ".repeat(d.length));
  return { ...loaded, source };
}`));
