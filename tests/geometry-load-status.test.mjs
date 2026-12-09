import assert from "node:assert/strict";
import test from "node:test";
import { createGeometryLoadStatus } from "../map-layers/geometry-load-status.js";

function fixture() {
  let time = 0;
  const nodes = new Set();
  const createElement = () => ({
    dataset: {},
    children: [],
    setAttribute() {},
    appendChild(node) {
      this.children.push(node);
      node.parent = this;
      if (node.className === "geometry-load-notice") nodes.add(node);
    },
    remove() {
      nodes.delete(this);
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
  const document = {
    body,
    createElement,
    getElementById: (id) => find(body, id),
  };
  const status = createGeometryLoadStatus({ document, now: () => time });
  return {
    document,
    nodes,
    status,
    advance: (value) => {
      time = value;
    },
  };
}

test("delayed geometry slows polling without declaring success and clears on late readiness", () => {
  const f = fixture();
  assert.equal(f.status.update(), 100);
  assert.equal(f.document.body.dataset.geometryState, "loading");
  f.advance(15_000);
  assert.equal(f.status.update(), 1000);
  assert.equal(f.nodes.size, 1);
  assert.equal(f.document.body.dataset.geometryState, "delayed");
  f.status.update();
  assert.equal(f.nodes.size, 1);
  assert.match([...f.nodes][0].textContent, /keep exploring/);
  assert.equal(f.status.update({ ready: true }), 100);
  assert.equal(f.document.body.dataset.geometryState, "ready");
  assert.equal(f.nodes.size, 0);
});

test("known errors surface immediately and destruction removes owned notices", () => {
  const f = fixture();
  assert.equal(f.status.update({ failed: true }), 1000);
  assert.equal(f.nodes.size, 1);
  f.status.destroy();
  f.status.destroy();
  assert.equal(f.nodes.size, 0);
  f.status.update({ failed: true });
  assert.equal(f.nodes.size, 0);
});

test("geometry outside its zoom range is not reported as delayed", () => {
  const f = fixture();
  f.advance(20_000);
  assert.equal(f.status.update({ inView: false }), 1000);
  assert.equal(f.document.body.dataset.geometryState, "out-of-view");
  assert.equal(f.nodes.size, 0);
  f.status.update({ inView: true });
  assert.equal(f.document.body.dataset.geometryState, "delayed");
  assert.equal(f.nodes.size, 1);
});
