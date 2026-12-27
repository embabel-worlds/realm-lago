/*
 * A stub of the gateway a type method is given: `realm.query` and `views.<Name>` answered from
 * canned rows chosen by what the statement contains, every statement kept so a test can check it.
 */
export function stubGateway(answers, views = {}) {
  const sent = [];
  return {
    sent,
    realm: {
      async query({ cypher, params }) {
        sent.push({ cypher, params });
        for (const [needle, answer] of answers) if (cypher.includes(needle)) return typeof answer === "function" ? answer(params) : answer;
        throw new Error(`no canned answer for: ${cypher}`);
      },
    },
    /* Any other namespace is a realm API or a fixed host operation: recorded, answered from `apis`. */
    ...Object.fromEntries(Object.entries(views.__apis ?? {}).map(([ns, ops]) => [ns, Object.fromEntries(Object.entries(ops).map(([op, answer]) => [op, async (args) => { sent.push({ api: `${ns}.${op}`, args }); return answer; }]))])),
    views: new Proxy({}, { get: (_t, name) => async (args) => { sent.push({ view: name, args }); return views[name]; } }),
  };
}

/* An instance as the host's shim makes one: the fields of `self`, and a gateway that cannot be replaced. */
export function instance(Cls, self, gateway) {
  const o = Object.assign(new Cls(), self);
  Object.defineProperty(o, "gateway", { value: gateway, writable: false, enumerable: false });
  return o;
}

/* Every label a statement names, and whether it ends in the literal LIMIT a realm's own read must. */
export function shape(cypher) {
  return {
    labels: [...cypher.matchAll(/\(\s*\w*\s*:\s*(\w+)/g)].map((m) => m[1]),
    /* The owned-scope rewriter refuses a node with no name, and one with no label, even a variable bound earlier. */
    anonymous: [...cypher.matchAll(/\(\s*:(\w+)/g)].map((m) => m[1]),
    unlabelled: [...cypher.matchAll(/(?<![\w])\(\s*(\w+)\s*\)/g)].map((m) => m[1]),
    limit: /LIMIT\s+(\d+)\s*$/.exec(cypher.trim())?.[1],
  };
}
