import assert from "node:assert/strict";
import test from "node:test";
import { SEARCH_EXAMPLES } from "../activity-scenes/search-examples.js";
import { classifyEventQuery } from "../activity-scenes/events/event-query-classifier.js";
import { createFilterOptionCatalog } from "../activity-scenes/events/event-filter-options.js";

test("all ten search examples resolve to supported filters across all four dimensions", () => {
  const catalog = createFilterOptionCatalog({
    categories: [
      "Exhibitions",
      "Performances",
      "Workshops & Classes",
      "Tours & Experiences",
    ],
  });
  assert.equal(SEARCH_EXAMPLES.length, 10);
  assert.equal(new Set(SEARCH_EXAMPLES).size, 10);
  const dimensions = new Set();
  for (const example of SEARCH_EXAMPLES) {
    const result = classifyEventQuery(example, catalog);
    assert.ok(result.matches.length, `Unsupported example: ${example}`);
    assert.equal(result.residualQuery, "", example);
    assert.deepEqual(result.ambiguous, [], example);
    for (const match of result.matches) dimensions.add(match.dimension);
  }
  assert.deepEqual([...dimensions].sort(), ["price", "what", "when", "where"]);
});
