import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";

import fsSafety from "./fs-safety.mjs";

class NodeRuleTester extends RuleTester {
  static describe = describe;
  static it = it;
}

const tester = new NodeRuleTester();
const tsTester = new NodeRuleTester({ languageOptions: { parser: tseslint.parser } });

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
    ...[
      'function create(tmp) { const fd = fs.openSync(tmp, "wx"); write(fd); }',
      'function save(tmp) { const [fd] = fs.openSync(tmp, "wx"); try { write(fd); } finally { fs.rmSync(tmp); } }',
      'async function create(tmp) { switch (await open(tmp, "wx")) { default: } }',
      'function create(tmp) { try {} finally { open(tmp, "wx"); } }',
      ...["wx+", "xw", "xw+", "ax", "ax+", "xa", "xa+"].map((flag) => `function create(tmp) { return openSync(tmp, "${flag}"); }`),
    ].map((code) => ({
      code,
      errors: [{ messageId: "cleanup", data: { path: "tmp" } }],
    })),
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
    'function read(file) { access(file); return () => readFile(file); }',
    'function read(file) { run(() => stat(file)); open(file, "r"); }',
    'function read(file) { statSync(file); { const file = other; openSync(file); } }',
    'function clean(file) { accessSync(file); rm(file, { recursive: true, force: true }); }',
    'function clean(file) { lstatSync(file); fs.rm(file, { "force": true }); }',
    'function write(file) { if (ready) existsSync(file); else writeFileSync(file, data); }',
    'function read(file, probe) { if (probe) return statSync(file); return readFileSync(file); }',
    'function read(file) { switch (kind) { case 1: stat(file); break; default: readFile(file); } }',
    'function write(file) { for (const part of parts) { appendFile(file, part); stat(file); } }',
    'function read(files) { for (const file of files) { if (ready) stat(file); else readFile(file); } }',
    'function read(file) { return ready ? existsSync(file) : readFileSync(file); }',
    'function read(file) { switch (readFileSync(file, "utf8")) { default: } }',
    'function clean(file) { existsSync(file); rmSync(file, { force: true }); }',
    'function move(file, dest) { stat(file); rename(dest, file); }',
    'function read(file) { stat(file); const next = other(file); readFile(next); }',
    'function read(file) { file = resolve(file); readFile(file); }',
    'function read() { while (more()) { const file = next(); if (ready) stat(file); else readFile(file); } }',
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
    ...[
      "if (fs.existsSync(file)) fs.readFileSync(file);",
      "await fsp.access(file); await fsp.rm(file, { force: false });",
      "fs.statSync(file); fs.rm(file, { force: true, ...options });",
      "stat(file); switch (readFileSync(file)) { default: }",
      "readFile(file, statSync(file).size);",
      "if (ready) { stat(file); readFile(file); }",
      "if (existsSync(file)) keep(); else writeFile(file, data);",
      "stat(file); unlink(file, { force: true });",
      "if (probe) { stat(file); if (done) return; } readFile(file);",
      "stat(file); for (const part of parts) appendFile(file, part);",
      "while (more()) { if (ready) stat(file); else readFile(file); }",
      "try { start(); stat(file); return finish(); } catch { unlink(file); }",
      // A quoted member name calls the same function.
      'fs["statSync"](file); fs["readFileSync"](file);',
    ].map((body) => ({ code: `async function change(file) { ${body} }`, errors: [{ messageId: "race" }] })),
    ...["rmSync", "unlinkSync", "chmodSync", "renameSync", "copyFileSync", "appendFileSync"].map((name) => ({
      code: `function change(file) { if (existsSync(file)) fs.${name}(file, value); }`,
      errors: [{ messageId: "race" }],
    })),
    // A default value belongs to the declaration.
    'function read(file = "a") { stat(file); readFile(file); }',
  ].map((entry) => (typeof entry === "string" ? { code: entry, errors: [{ messageId: "race" }] } : entry)).concat([
    // A value after the declaration: the rule asks for a const and does not guess which value is in place.
    "function read(file) { try { try { stat(file); } finally { file = other; } throw Error(); } catch { readFile(file); } }",
    'function read(file) { stat(file); readFile(file, (file = other, "utf8")); }',
    "function read(file) { stat(file, (file = other, undefined)); readFile(file); }",
    "function read(file) { stat(file); file = other; readFile(file); }",
    "function read(file) { stat(file); if (replace) file = other; readFile(file); }",
    "function read(file) { stat(file); if (replace) file = readFile(file); }",
    "function read(file) { stat(file); do { if (done) break; file = other; } while (more()); readFile(file); }",
    "function read(file) { stat(file); ({ file } = other); readFile(file); }",
    "function read(file) { stat(file); for (file of files) readFile(file); }",
    "function read(file) { stat(file); run(() => { file = other; }); readFile(file); }",
    "function read() { let file = first; stat(file); file ??= other; readFile(file); }",
    "function read() { stat(file); file = other; readFile(file); }",
    "function read() { let file; while (more()) { stat(file); readFile(file, (file = next())); } }",
    "function read(file) { stat(file); file++; readFile(file); }",
  ].map((code) => ({ code, errors: [{ messageId: "reassigned" }] }))),
});

tester.run("explicit-symlink-type", fsSafety.rules["explicit-symlink-type"], {
  valid: [
    'async function link(target, dest) { await symlink(target, dest, "file"); }',
    'async function link(target, dest) { await fs.symlink(target, dest, "dir"); }',
    'function link(target, dest) { symlinkSync(target, dest, "junction"); }',
    'function link(target, dest) { fs.symlinkSync(target, dest, "file"); }',
    "async function link(target, dest) { await symlink(target, dest, `file`); }",
    'function link(target, dest, done) { fs.symlink(target, dest, "junction", (error) => done(error)); }',
    'async function link(target, dest, type) { await symlink(target, dest, type); }',
    "async function link(target, dest, kind) { await symlink(target, dest, `${kind}`); }",
    'async function link(source, dest, entry) { await symlink(source, dest, entry.isDirectory() ? "junction" : "file"); }',
    "function link(target, dest, type) { symlinkSync(target, dest, type); }",
    "function link(target, dest, type, done) { fs.symlink(target, dest, type, done); }",
    'import { symlink } from "node:fs/promises"; const type = "file"; symlink(target, dest, type);',
    'import { promises as fs } from "node:fs"; function link(target, dest, type) { return fs.symlink(target, dest, type); }',
    'import fs from "node:fs"; function link(target, dest, type) { return fs.promises.symlink(target, dest, type); }',
    'import fs from "node:fs"; function link(target, dest, type, done) { fs.symlink(target, dest, type, done); }',
    'import fs from "node:fs"; function link(target, dest, type) { fs.symlinkSync(target, dest, type); }',
    "function link(...args) { return symlink(...args); }",
    "function link(target, ...rest) { return symlinkSync(target, ...rest); }",
    "function link(target, dest, ...rest) { return fs.symlink(target, dest, ...rest); }",
    "async function link(target, dest) { await createSymlink(target, dest); await fs.link(target, dest); }",
    "function link(api, method, target, dest) { return api[method](target, dest); }",
    'let type = () => {}; type = "file"; await fsp.symlink("a", "b", type);',
    'function link() { var type = () => {}; var type = "file"; return fsp.symlink("a", "b", type); }',
    'const { symlinkSync: symlink } = require("node:fs"); function link(type) { symlink("a", "b", type); }',
    ...["", "return "].flatMap((prefix) => [
      `function link() { let type = () => {}; type = "file"; ${prefix}fsp.symlink("a", "b", type); }`,
      `function link() { function type() {} type = "file"; ${prefix}fsp.symlink("a", "b", type); }`,
      `function link(require, type) { const fs = require("node:fs"); ${prefix}fs.symlink("a", "b", type); }`,
    ]),
    ...[
      ['const fs = require("node:fs").promises', 'fs.symlink("a", "b", type)'],
      ['const { symlink } = require("node:fs").promises', 'symlink("a", "b", type)'],
      ['const fs = (await import("node:fs")).promises', 'fs.symlink("a", "b", type)'],
      ['const fs = require("node:fs/promises")', 'fs.symlink("a", "b", type)'],
      ['const { symlink } = require("node:fs/promises")', 'symlink("a", "b", type)'],
      ['const fs = await import("node:fs/promises")', 'fs.symlink("a", "b", type)'],
      ['const { symlink } = await import("node:fs/promises")', 'symlink("a", "b", type)'],
      ['const { promises: fs } = require("node:fs")', 'fs.symlink("a", "b", type)'],
      ['const { promises: fs } = await import("node:fs")', 'fs.symlink("a", "b", type)'],
      ['const { promises: { symlink } } = require("node:fs")', 'symlink("a", "b", type)'],
      ['const { promises: { symlink } } = await import("node:fs")', 'symlink("a", "b", type)'],
      ['const require = load; const { symlink } = require("node:fs")', 'symlink("a", "b", type)'],
      ['let fs = require("node:fs"); fs = fsp', 'fs.symlink("a", "b", type)'],
      ['let { symlink } = await import("node:fs"); symlink = fsp.symlink', 'symlink("a", "b", type)'],
      ['const fs = require("node:fs")', 'fs.symlink("a", "b", type, done)'],
      ['const { symlink } = await import("node:fs")', 'symlink("a", "b", type, done)'],
    ].flatMap(([setup, call]) => ["", "return "].map((prefix) => `${setup}; function link(type, done) { ${prefix}${call}; }`)),
    // Planted review finding: a replaced symlink member is no longer the callback API.
    ...['const fs = require("node:fs")', 'import fs from "node:fs"'].flatMap((load) => [
      `${load}; fs.symlink = fsp.symlink; function link(type) { return fs.symlink("a", "b", type); }`,
      `${load}; fs["symlink"] = fsp.symlink; function link(type) { return fs.symlink("a", "b", type); }`,
      `${load}; fs.symlink &&= fsp.symlink; function link(type) { return fs.symlink("a", "b", type); }`,
      `${load}; [fs.symlink] = [fsp.symlink]; function link(type) { return fs.symlink("a", "b", type); }`,
      `${load}; [fs.symlink = fallback] = [fsp.symlink]; function link(type) { return fs.symlink("a", "b", type); }`,
      `${load}; [...fs.symlink] = [fsp.symlink]; function link(type) { return fs.symlink("a", "b", type); }`,
      `${load}; ({ a: fs.symlink } = { a: fsp.symlink }); function link(type) { return fs.symlink("a", "b", type); }`,
      `${load}; for (fs.symlink of [fsp.symlink]) {} function link(type) { return fs.symlink("a", "b", type); }`,
      `${load}; for (fs.symlink in handlers) {} function link(type) { return fs.symlink("a", "b", type); }`,
    ]),
    'const { default: fs } = await import("node:fs"); fs.symlink = fsp.symlink; function link(type) { return fs.symlink("a", "b", type); }',
    'const { default: fs } = await import("node:fs"); function link(type, done) { fs.symlink("a", "b", type, done); }',
    'const { default: fs } = await import("node:fs"); function link(type) { return fs.promises.symlink("a", "b", type); }',
    'const { default: { promises: fs } } = await import("node:fs"); function link(type) { return fs.symlink("a", "b", type); }',
    'import { "promises" as fs } from "node:fs"; fs.symlink("a", "b", "file");',
    'import { "promises" as fs } from "node:fs"; function link(type) { return fs.symlink("a", "b", type); }',
    'import { symlinkSync as symlink } from "node:fs"; function link(type) { symlink("a", "b", type); }',
    'import { link as symlink } from "node:fs"; symlink("a", "b");',
    'const { link: symlink } = require("node:fs"); symlink("a", "b");',
    'const { symlink: s = fallback } = require("node:fs"); function link(type, done) { s("a", "b", type, done); }',
    'const { promises: { symlink: s = fallback } } = require("node:fs"); function link(type) { return s("a", "b", type); }',
    'const [symlink] = require("node:fs"); function link(type) { symlink("a", "b", type); }',
    'const { readFile, ...fs } = require("node:fs"); function link(type) { fs.symlink("a", "b", type); }',
    'const { [key]: symlink } = require("node:fs"); function link(type) { symlink("a", "b", type); }',
    'function link(type) { return require("node:fs").promises.symlink("a", "b", type); }',
    'async function link(type) { return (await import("node:fs")).promises.symlink("a", "b", type); }',
    'async function link(type) { return (await import("node:fs")).default.promises.symlink("a", "b", type); }',
    'function link(type) { const a = b, b = a; return a.symlink("a", "b", type); }',
    'function link(type) { const symlink = symlink; return symlink("a", "b", type); }',
  ],
  invalid: [
    {
      // Planted review finding: a directory link without a type lets Windows guess the kind of link.
      code: `async function stage(repositoryRoot) {
        await mkdir(path.join(repositoryRoot, "app"));
        await symlink(path.join(repositoryRoot, "app"), path.join(repositoryRoot, "tmp"));
      }`,
      errors: [{ messageId: "type", line: 3 }],
    },
    ...[
      "await fs.symlink(target, dest);",
      "symlinkSync(target, dest);",
      "fs.symlinkSync(target, dest);",
      'await symlink(target, dest, "directory");',
      'symlinkSync(target, dest, "");',
      "fs.symlinkSync(target, dest, null);",
      "symlinkSync(target, dest, 1);",
      "await symlink(target, dest, `directory`);",
      "await symlink(target, dest, undefined);",
      "fs.symlinkSync(target, dest, undefined);",
      "fs.symlink(target, dest, (error) => { if (error) throw error; });",
      "symlink(target, dest, function (error) { return error; });",
      "symlinkSync(target, dest, void 0);",
    ].map((body) => ({ code: `async function link(target, dest) { ${body} }`, errors: [{ messageId: "type" }] })),
    // Planted review finding: the import decides whether a third argument is a callback, not the place of the call.
    ...[
      'import fs from "node:fs"; function link(target, dest, done) { fs.symlink(target, dest, done); }',
      'import fs from "node:fs"; function link(target, dest, done) { return fs.symlink(target, dest, done); }',
      'import * as fs from "fs"; const link = (target, dest, done) => fs.symlink(target, dest, done.bind(null));',
      'import { symlink } from "node:fs"; function link(target, dest) { return symlink(target, dest, this.done); }',
      "function link(target, dest) { function done() {} return fs.symlink(target, dest, done); }",
      "const done = () => {}; function link(target, dest) { return fs.symlink(target, dest, done); }",
      ...["", "return "].map((prefix) => `let done = () => {}; function link() { ${prefix}fsp.symlink("a", "b", done); }`),
      ...['require("node:fs")', 'require("fs")', 'await import("node:fs")', 'await import("fs")'].flatMap((load) => [
        [`const fs = ${load}`, "fs.symlink"],
        [`const { symlink } = ${load}`, "symlink"],
        [`const { symlink: symlink } = ${load}`, "symlink"],
        // Planted review finding: a default value does not change where symlink comes from.
        [`const { symlink = fallback } = ${load}`, "symlink"],
        [`const { symlink: s = fallback } = ${load}`, "s"],
        // Only a write to symlink of the same binding replaces it.
        [`const fs = ${load}; fs.link = other; other.symlink = fs.symlink; { const fs = {}; fs.symlink = other; }`, "fs.symlink"],
        [`const fs = ${load}; fs.symlink ??= fsp.symlink`, "fs.symlink"],
        [`const fs = ${load}; fs.symlink ||= fsp.symlink`, "fs.symlink"],
        [`const fs = ${load}; const list = [fs.symlink]; [other = fs.symlink] = list; ({ [fs.symlink]: other } = map); for (const fn of fs.symlink) {}`, "fs.symlink"],
      ]).flatMap(([load, callee]) => ["", "return "].map((prefix) => `${load}; function link(done) { ${prefix}${callee}("a", "b", done); }`)),
      'const { default: fs } = await import("node:fs"); function link(done) { fs.symlink("a", "b", done); }',
      'const { "default": fs } = await import("node:fs"); function link(done) { return fs.symlink("a", "b", done); }',
      'const { default: { symlink } } = await import("node:fs"); function link(done) { symlink("a", "b", done); }',
      'const { default: { symlink: s = fallback } = fallbackFs } = await import("node:fs"); function link(done) { s("a", "b", done); }',
      'import fs from "node:fs"; fs.symlink ??= fsp.symlink; function link(done) { fs.symlink("a", "b", done); }',
      'import fs from "node:fs"; fs.symlink ||= fsp.symlink; function link(done) { fs.symlink("a", "b", done); }',
      'import { "symlink" as link } from "node:fs"; function run(done) { link("a", "b", done); }',
      'import { "default" as fs } from "node:fs"; function run(done) { fs.symlink("a", "b", done); }',
      'import { "promises" as fs } from "node:fs"; fs.symlink("a", "b");',
      'import { symlinkSync as symlink } from "node:fs"; symlink("a", "b");',
      'import { symlink as symlinkSync } from "node:fs"; function link(done) { symlinkSync("a", "b", done); }',
      'function link(done) { require("node:fs").symlink("a", "b", done); }',
      'async function link(done) { (await import("node:fs")).default.symlink("a", "b", done); }',
      'async function link(done) { (await import("node:fs")).symlink("a", "b", done); }',
    ].map((code) => ({ code, errors: [{ messageId: "type" }] })),
  ],
});

tsTester.run("explicit-symlink-type (TypeScript)", fsSafety.rules["explicit-symlink-type"], {
  valid: [
    'import fs = require("node:fs"); function link(type: "file", done: () => void) { fs.symlink("a", "b", type, done); }',
    'import fs = require("node:fs"); function link(type: "file") { return fs.promises.symlink("a", "b", type); }',
    'import fsp = require("node:fs/promises"); function link(type: "file") { return fsp.symlink("a", "b", type); }',
    'import fs = Namespace.fs; function link(type: "file") { return fs.symlink("a", "b", type); }',
  ],
  invalid: [
    {
      code: 'import fs = require("node:fs"); function link(done: () => void) { fs.symlink("a", "b", done); }',
      errors: [{ messageId: "type" }],
    },
  ],
});
