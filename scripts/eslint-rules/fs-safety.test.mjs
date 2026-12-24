import { describe, it } from "node:test";
import { RuleTester } from "eslint";

import fsSafety from "./fs-safety.mjs";

class NodeRuleTester extends RuleTester {
  static describe = describe;
  static it = it;
}

const tester = new NodeRuleTester();

tester.run("temporary-cleanup", fsSafety.rules["temporary-cleanup"], {
  valid: [
    `async function replace(temporary) {
      try {
        const handle = await open(temporary, "wx", 0o600);
        try { await write(handle); await handle.sync(); } finally { await handle.close(); }
        await rename(temporary, final);
      } finally { await rm(temporary, { force: true }); }
    }`,
    `async function publish(tmpPath) {
      const handle = await fs.open(tmpPath, "wx+");
      try { await writeSynced(handle); await link(tmpPath, final); }
      finally { await removeTemporary(tmpPath); }
    }`,
    'function lock(lockPath) { return open(lockPath, "wx"); }',
    'function read(scratch) { return open(scratch, "r"); }',
    'function create(stage, mode) { return open(stage, mode); }',
    'function create(paths) { return open(paths.temp, "wx"); }',
    'function save(tmp) { try { open(tmp, "wx"); } finally { retry(() => unlink(tmp)); } }',
    'function keep(pendingPath) { return open(pendingPath, "wx"); }',
    `async function save(tmp) {
      const handle = await open(tmp, "wx");
      let renamed = false, failure;
      try { renamed = await write(handle); } finally { if (!renamed) await rm(tmp); }
    }`,
    `async function save(tmp) {
      const handle = await open(tmp, "wx"), mode = 0o600;
      try { await write(handle, mode); } finally { await rm(tmp); }
    }`,
    `async function save(tmp) {
      try {
        const handle = await open(tmp, "wx"), bytes = encode(handle);
        await write(bytes);
      } finally { await rm(tmp); }
    }`,
  ],
  invalid: [
    {
      code: `async function publish(temporary, final) {
        const handle = await open(temporary, "wx", 0o600);
        try { await write(handle); await handle.sync(); } finally { await handle.close(); }
        await link(temporary, final);
        await unlink(temporary);
      }`,
      errors: [{ messageId: "cleanup", data: { path: "temporary" }, line: 2 }],
    },
    {
      code: `async function replace(stage) {
        try { await operations.open(stage, "wx+"); }
        finally { const stage = another; await unlink(stage); }
      }`,
      errors: [{ messageId: "cleanup", data: { path: "stage" } }],
    },
    {
      code: `function prepare(staged) {
        try { return () => fs.open(staged, "wx"); }
        finally { remove(staged); }
      }`,
      errors: [{ messageId: "cleanup", data: { path: "staged" } }],
    },
    {
      code: `async function save(tmp) {
        const handle = await open(tmp, "wx");
        const bytes = encode(handle);
        try { await write(bytes); } finally { await rm(tmp); }
      }`,
      errors: [{ messageId: "cleanup", data: { path: "tmp" } }],
    },
    {
      code: `async function save(tmp) {
        const handle = await open(tmp, "wx"), bytes = encode(handle);
        try { await write(bytes); } finally { await rm(tmp); }
      }`,
      errors: [{ messageId: "cleanup", data: { path: "tmp" } }],
    },
    {
      code: `function create(scratch) {
        const handle = open(scratch, "wx");
        write(handle);
        try { sync(handle); } finally { remove(scratch); }
      }`,
      errors: [{ messageId: "cleanup", data: { path: "scratch" } }],
    },
    {
      code: 'function create(tmp) { const fd = fs.openSync(tmp, "wx"); write(fd); }',
      errors: [{ messageId: "cleanup", data: { path: "tmp" } }],
    },
    {
      code: 'async function create(tmp) { switch (await open(tmp, "wx")) { default: } }',
      errors: [{ messageId: "cleanup", data: { path: "tmp" } }],
    },
    {
      code: 'function create(tmp) { try {} finally { open(tmp, "wx"); } }',
      errors: [{ messageId: "cleanup", data: { path: "tmp" } }],
    },
    {
      code: 'function save(outTMP) { try { open(outTMP, "wx"); } finally { unlink(paths.outTMP); } }',
      errors: [{ messageId: "cleanup", data: { path: "outTMP" } }],
    },
  ],
});

tester.run("check-then-use", fsSafety.rules["check-then-use"], {
  valid: [
    `async function read(file) {
      const handle = await open(file, "r");
      try { const info = await handle.stat(); if (!info.isFile()) throw Error(); }
      finally { await handle.close(); }
    }`,
    'function read(file) { fs.existsSync(file); file = other; fs.readFileSync(file); }',
    'function read(file) { stat(file); ({ file } = other); readFile(file); }',
    'function read(file) { access(file); return () => readFile(file); }',
    'function read(file) { run(() => stat(file)); open(file, "r"); }',
    'function read(file) { statSync(file); { const file = other; openSync(file); } }',
    'function clean(file) { accessSync(file); rm(file, { recursive: true, force: true }); }',
    'function clean(file) { lstatSync(file); fs.rm(file, { "force": true }); }',
    'function write(file) { if (ready) existsSync(file); else writeFileSync(file, data); }',
    'function read(file) { return ready ? existsSync(file) : readFileSync(file); }',
    'function read(file) { switch (readFileSync(file, "utf8")) { default: } }',
    'function clean(file) { existsSync(file); rmSync(file, { force: true }); }',
    'function move(file, dest) { stat(file); rename(dest, file); }',
    'function read(file) { stat(file); if (replace) { file = other; readFile(file); } }',
    'function read(file) { stat(file); if ((file = next())) readFile(file); }',
    'function read(file) { stat(file); try { file = next(); } finally { done(); } readFile(file); }',
    'function read(file) { stat(file); for (file of files) readFile(file); }',
    'function read(file) { stat(file); do { file = next(); } while (more()); readFile(file); }',
    'function read(file) { stat(file); switch (kind) { case 1: file = other; readFile(file); } }',
  ],
  invalid: [
    {
      // Code scanning alerts 82 and 83 on PR 602: the identity check does not hold until the unlink.
      code: `async function discardIncompletePending(handle, pendingPath) {
        const opened = await handle.stat({ bigint: true });
        const named = await lstat(pendingPath, { bigint: true });
        if (ownsPendingEntry(opened, named)) await unlink(pendingPath);
      }`,
      errors: [{ messageId: "race", line: 4 }],
    },
    {
      code: `async function read(file) {
        const info = await lstat(file);
        if (info.isSymbolicLink() || !info.isFile()) throw Error();
        const handle = await open(file, "r");
      }`,
      errors: [{ messageId: "race", line: 4 }],
    },
    {
      code: 'function read(file) { if (fs.existsSync(file)) fs.readFileSync(file); }',
      errors: [{ messageId: "race" }],
    },
    {
      code: 'async function clean(file) { await fsp.access(file); await fsp.rm(file, { force: false }); }',
      errors: [{ messageId: "race" }],
    },
    {
      code: 'function read(file) { stat(file); run(() => { file = other; }); copyFile(file, dest); }',
      errors: [{ messageId: "race" }],
    },
    {
      code: 'function write(file) { stat(file); file = next; lstatSync(file); writeFile(file, data); }',
      errors: [{ messageId: "race" }],
    },
    {
      code: 'function clean(file) { fs.statSync(file); fs.rm(file, { force: true, ...options }); }',
      errors: [{ messageId: "race" }],
    },
    ...[
      "stat(file); switch (readFileSync(file)) { default: }",
      "if (ready) { stat(file); readFile(file); }",
      "if (existsSync(file)) keep(); else writeFile(file, data);",
      "stat(file); unlink(file, { force: true });",
    ].map((body) => ({ code: `function change(file) { ${body} }`, errors: [{ messageId: "race" }] })),
    ...["rmSync", "unlinkSync", "chmodSync", "renameSync", "copyFileSync", "appendFileSync"].map((name) => ({
      code: `function change(file) { if (existsSync(file)) fs.${name}(file, value); }`,
      errors: [{ messageId: "race" }],
    })),
    // The assignment may not run, so the checked path can still reach the use.
    ...[
      "if (replace) file = other;",
      "if (replace) keep(); else file = other;",
      "replace && (file = other);",
      "replace ? (file = other) : keep();",
      "file ??= other;",
      "while (more()) file = other;",
      "for (; more(); file = other) keep();",
      "for (file of files) keep();",
      "switch (kind) { case 1: file = other; }",
      "try { file = next(); } catch { keep(); }",
      "try { keep(); } catch { file = other; }",
    ].map((step) => ({
      code: `function read(file) { stat(file); ${step} readFile(file); }`,
      errors: [{ messageId: "race" }],
    })),
    {
      code: 'function read(file) { stat(file); try { file = next(); } finally { readFile(file); } }',
      errors: [{ messageId: "race" }],
    },
    {
      code: 'function read(file) { stat(file); if (replace) file = other; else readFile(file); }',
      errors: [{ messageId: "race" }],
    },
  ],
});
