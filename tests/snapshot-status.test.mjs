import assert from "node:assert/strict";
import test from "node:test";
import { createSnapshotStatus } from "../activity-scenes/snapshot-status.js";

function mount(t) {
  const previous = globalThis.document;
  const createElement = () => ({
    children: [],
    dataset: {},
    textContent: "",
    appendChild(child) {
      this.children.push(child);
      child.parent = this;
    },
    setAttribute() {},
    remove() {
      if (this.parent)
        this.parent.children = this.parent.children.filter(
          (node) => node !== this,
        );
    },
  });
  const body = createElement();
  const find = (node, id) =>
    node.id === id
      ? node
      : node.children.map((child) => find(child, id)).find(Boolean);
  globalThis.document = {
    body,
    createElement,
    getElementById: (id) => find(body, id),
  };
  t.after(() => {
    globalThis.document = previous;
  });
  return createSnapshotStatus();
}

test("stale snapshots display a Singapore-time last-update warning and recover in place", (t) => {
  const status = mount(t);
  status.update({ state: "stale", fetchedAt: "2026-11-13T18:00:00.000Z" });
  assert.equal(status.root.hidden, false);
  assert.equal(status.root.dataset.state, "stale");
  assert.match(status.root.children[0].textContent, /may be outdated/);
  assert.match(status.root.children[0].textContent, /14 Nov 2026/);
  assert.match(status.root.children[0].textContent, /Singapore time/);
  assert.equal(createSnapshotStatus(), status);
  status.update({ state: "fresh" });
  assert.equal(status.root.hidden, true);
  assert.equal(status.root.children[0].textContent, "");
});

test("missing or invalid snapshot dates never fabricate an update time", (t) => {
  const status = mount(t);
  for (const fetchedAt of [undefined, null, "not-a-date"]) {
    status.update({ state: "stale", fetchedAt });
    assert.equal(
      status.root.children[0].textContent,
      "Event information may be outdated.",
    );
  }
  status.update({ state: "unavailable" });
  assert.equal(status.root.hidden, false);
  assert.match(status.root.children[0].textContent, /unavailable/);
});
