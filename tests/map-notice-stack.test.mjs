import assert from "node:assert/strict";
import test from "node:test";
import { attachMapNotice } from "../activity-scenes/shared/map-notice-stack.js";

function fixture() {
  const values = new Map();
  let observers = 0;
  const createElement = () => ({
    children: [],
    dataset: {},
    setAttribute() {},
    appendChild(node) {
      this.children.push(node);
      node.parent = this;
    },
    remove() {
      if (this.parent)
        this.parent.children = this.parent.children.filter(
          (child) => child !== this,
        );
    },
    getBoundingClientRect: () => ({ height: 100 }),
  });
  const body = createElement();
  const find = (node, id) =>
    node.id === id
      ? node
      : node.children.map((child) => find(child, id)).find(Boolean);
  return {
    body,
    createElement,
    getElementById: (id) => find(body, id),
    documentElement: {
      style: { setProperty: (name, value) => values.set(name, value) },
    },
    defaultView: {
      getComputedStyle: () => ({ bottom: "76px" }),
      ResizeObserver: class {
        constructor() {
          observers += 1;
        }
        observe() {}
        disconnect() {
          observers -= 1;
        }
      },
    },
    inset: () => values.get("--map-notice-inset"),
    observers: () => observers,
  };
}

test("one notice owner tracks nested DOM, replaces stable identities, and releases hidden or destroyed space", () => {
  const document = fixture();
  const first = document.createElement();
  first.id = "context";
  const original = attachMapNotice(first, document);
  const snapshot = document.createElement();
  snapshot.id = "snapshot";
  const snapshotRegistration = attachMapNotice(snapshot, document);
  assert.equal(document.observers(), 1);
  const replacement = document.createElement();
  replacement.id = "context";
  const replaced = attachMapNotice(replacement, document);
  assert.equal(document.getElementById("context"), replacement);
  assert.equal(document.getElementById("map-notice-stack").children.length, 2);
  original.destroy();
  assert.equal(document.getElementById("context"), replacement);
  replacement.hidden = true;
  replaced.refresh();
  snapshot.hidden = true;
  snapshotRegistration.refresh();
  assert.equal(document.inset(), "0px");
  replacement.hidden = false;
  replaced.refresh();
  assert.equal(document.inset(), "184px");
  replaced.destroy();
  snapshotRegistration.destroy();
  assert.equal(document.getElementById("map-notice-stack"), undefined);
  assert.equal(document.observers(), 0);
  assert.equal(document.inset(), "0px");
  const later = attachMapNotice(document.createElement(), document);
  original.destroy();
  replaced.refresh();
  assert.equal(document.inset(), "184px");
  later.destroy();
});
