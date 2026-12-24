import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

// Exercise the qs copy that Express actually loads, even if it is nested.
const expressRequire = createRequire(createRequire(import.meta.url).resolve("express"));
const qs = expressRequire("qs");

test("Express qs encodes keys of empty arrays when allowEmptyArrays is set", () => {
  // SNYK-JS-QS-21755395 / CVE-2026-110910: qs <6.16.2 left these keys unencoded,
  // letting a caller-controlled key inject extra query parameters.
  const query = qs.stringify({ q: "hi", "x&apiKey=evil&y": [] }, { allowEmptyArrays: true });
  assert.equal(qs.parse(query).apiKey, undefined, query);
  assert.deepEqual(qs.parse(query, { allowEmptyArrays: true }), { q: "hi", "x&apiKey=evil&y": [] });
});
