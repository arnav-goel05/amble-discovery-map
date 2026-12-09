import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  copyGeometryFile,
  publishDisposableGeometryFile,
} from "../scripts/lib/geometry-file-copy.mjs";

test("geometry copies preserve exact bytes while subsequent writes remain independent in both directions", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "geometry-copy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source.b3dm"),
    destination = path.join(root, "staged.b3dm");
  const bytes = Buffer.alloc(256 * 1024, 71);
  bytes.write("b3dm");
  fs.writeFileSync(source, bytes);
  copyGeometryFile(source, destination);
  assert.deepEqual(fs.readFileSync(destination), bytes);
  assert.notEqual(fs.statSync(source).ino, fs.statSync(destination).ino);
  fs.writeFileSync(destination, "changed staged geometry");
  assert.deepEqual(fs.readFileSync(source), bytes);
  fs.writeFileSync(source, "changed pristine fixture");
  assert.equal(fs.readFileSync(destination, "utf8"), "changed staged geometry");
  copyGeometryFile(source, destination);
  assert.equal(
    fs.readFileSync(destination, "utf8"),
    "changed pristine fixture",
  );
});

test("verified disposable work outputs move atomically and preserve the old destination/source on publication failure", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "geometry-move-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "verified-work.b3dm"),
    destination = path.join(root, "stage.b3dm");
  fs.writeFileSync(source, "verified new bytes");
  fs.writeFileSync(destination, "old bytes");
  const inode = fs.statSync(source).ino;
  publishDisposableGeometryFile(source, destination);
  assert.equal(fs.existsSync(source), false);
  assert.equal(fs.readFileSync(destination, "utf8"), "verified new bytes");
  assert.equal(fs.statSync(destination).ino, inode);
  fs.writeFileSync(source, "second verified bytes");
  assert.throws(
    () =>
      publishDisposableGeometryFile(source, destination, {
        rename: (from, to) => {
          if (to === destination) throw Error("injected final atomic failure");
          fs.renameSync(from, to);
        },
      }),
    /injected/,
  );
  assert.equal(fs.readFileSync(source, "utf8"), "second verified bytes");
  assert.equal(fs.readFileSync(destination, "utf8"), "verified new bytes");
});

test("cross-volume fallback unlinks disposable work only after the destination commits", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "geometry-exdev-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "work"),
    destination = path.join(root, "stage");
  fs.writeFileSync(source, "verified bytes");
  let committed = false;
  publishDisposableGeometryFile(source, destination, {
    rename: (from, to) => {
      if (from === source)
        throw Object.assign(Error("different filesystem"), { code: "EXDEV" });
      assert.equal(fs.existsSync(source), true);
      fs.renameSync(from, to);
      committed = true;
    },
    unlink: (file) => {
      assert.equal(committed, true);
      assert.equal(fs.readFileSync(destination, "utf8"), "verified bytes");
      fs.unlinkSync(file);
    },
  });
  assert.equal(fs.existsSync(source), false);
  assert.equal(fs.readFileSync(destination, "utf8"), "verified bytes");
});
