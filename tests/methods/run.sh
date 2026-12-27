#!/bin/sh
# Unit tests of the type methods in wasm/: each class built as the host builds it, with a stub
# gateway in place of the realm's. Needs Node 23 or later, which runs TypeScript by stripping types.
cd "$(dirname "$0")/../.." && exec node --no-warnings --import ./tests/methods/realm-types.mjs --test tests/methods/*.test.mjs
