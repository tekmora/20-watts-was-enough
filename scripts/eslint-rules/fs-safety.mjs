const checks = new Set(["stat", "lstat", "statSync", "lstatSync", "existsSync", "access", "accessSync"]);
const uses = new Set([
  "open", "openSync", "readFile", "readFileSync", "writeFile", "writeFileSync",
  "createReadStream", "createWriteStream", "rm", "rmSync", "unlink", "unlinkSync", "chmod", "chmodSync",
  "rename", "renameSync", "copyFile", "copyFileSync", "appendFile", "appendFileSync",
]);

function callName({ callee }) {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && !callee.computed) return callee.property.name;
  return undefined;
}

// Scope references exclude property keys and distinguish shadowed bindings.
function resolvedVariable(sourceCode, identifier) {
  let reference;
  // The scope of a switch covers its condition, but the condition's references belong to the scope around it.
  for (let scope = sourceCode.getScope(identifier); scope && !reference; scope = scope.upper) {
    reference = scope.references.find((entry) => entry.identifier === identifier);
  }
  return reference?.resolved;
}

function pathReferences(sourceCode, path) {
  const variable = resolvedVariable(sourceCode, path);
  if (variable) return variable.references;
  // Undeclared globals have no Variable object. Match only other unresolved uses.
  return sourceCode.scopeManager.globalScope.through.filter((entry) => entry.identifier.name === path.name);
}

// A declarator without a value or with a literal one cannot throw.
function isInertDeclarator({ id, init }) {
  return id.type === "Identifier" && (!init || init.type === "Literal");
}

function isInert(statement) {
  return statement.type === "VariableDeclaration" && statement.declarations.every(isInertDeclarator);
}

function followingTry(call) {
  const initializer = call.parent.type === "AwaitExpression" ? call.parent : call;
  const declarator = initializer.parent;
  if (declarator.type !== "VariableDeclarator" || declarator.init !== initializer) return undefined;
  const declaration = declarator.parent;
  const later = declaration.declarations.slice(declaration.declarations.indexOf(declarator) + 1);
  // A destructuring pattern can throw after the open and before the try.
  if (declarator.id.type !== "Identifier" || !later.every(isInertDeclarator)) return undefined;
  const statements = declaration.parent.type === "SwitchCase" ? declaration.parent.consequent : declaration.parent.body;
  if (!Array.isArray(statements)) return undefined;
  const next = statements.slice(statements.indexOf(declaration) + 1).find((statement) => !isInert(statement));
  return next?.type === "TryStatement" ? next : undefined;
}

function hasCleanup(sourceCode, call, path) {
  const references = pathReferences(sourceCode, path);
  const owner = sourceCode.getScope(call).variableScope;
  function referencesPath({ finalizer }) {
    return finalizer && references.some(({ identifier }) =>
      finalizer.range[0] < identifier.range[0] && identifier.range[1] < finalizer.range[1]);
  }
  const next = followingTry(call);
  if (next && referencesPath(next)) return true;
  // An enclosing finally cannot protect an open inside that finally itself.
  return sourceCode.getAncestors(call).some((node) =>
    node.type === "TryStatement" && node.finalizer && call.range[0] < node.finalizer.range[0]
    && sourceCode.getScope(node).variableScope === owner && referencesPath(node));
}

// "pending" is left out: fixture 026 keeps its .pending records for manual recovery (PR 602).
const privateName = /temp|tmp|stag|scratch/i;
// Every spelling that Node maps to O_EXCL.
const exclusiveFlag = /^(?:[wa]x|x[wa])\+?$/;

const temporaryCleanup = {
  meta: {
    type: "problem",
    schema: [],
    messages: { cleanup: "The private file {{path}} must be removed in a finally block." },
  },
  create(context) {
    return {
      CallExpression(node) {
        const [path, mode] = node.arguments;
        if (!["open", "openSync"].includes(callName(node)) || path?.type !== "Identifier" || !privateName.test(path.name)) return;
        if (mode?.type !== "Literal" || !exclusiveFlag.test(mode.value)) return;
        if (!hasCleanup(context.sourceCode, node, path)) {
          context.report({ node, messageId: "cleanup", data: { path: path.name } });
        }
      },
    };
  },
};

function forcedCleanup(name, options) {
  if (!["rm", "rmSync"].includes(name) || options?.type !== "ObjectExpression") return false;
  const force = options.properties.findLast((property) =>
    property.type === "SpreadElement" || property.computed
    || property.key.name === "force" || property.key.value === "force");
  return force?.value?.type === "Literal" && force.value.value === true && !force.computed;
}

// Apply the events of one segment to the checks that reach it. Report each use that an earlier check reaches.
function applyEvents(events, reaching, report) {
  let live = reaching;
  for (const { kind, binding, node } of events) {
    if (kind === "use") {
      if (live.some((check) => check.binding === binding && check.node.range[1] < node.range[1])) report(node);
    } else {
      live = live.filter((check) => (kind === "value" ? check.binding !== binding : check.node !== node));
      if (kind === "check") live.push({ binding, node });
    }
  }
  return live;
}

// Follow the checks along the control flow until no segment gains one. Each round adds a check or is the last.
function racingUses(segments) {
  const racing = new Set();
  const after = new Map();
  let changed = true;
  while (changed) {
    changed = false;
    for (const [segment, events] of segments) {
      const reaching = new Map(segment.prevSegments.flatMap((previous) => after.get(previous) ?? []).map((check) => [check.node, check]));
      const live = applyEvents(events, [...reaching.values()], (node) => racing.add(node));
      changed ||= live.length > (after.get(segment)?.length ?? 0);
      after.set(segment, live);
    }
  }
  return racing;
}

const checkThenUse = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      race: "Check and use name the same path. Open once and check the descriptor (handle.stat / fstat) instead.",
      reassigned: "This path is checked and used but gets a value after its declaration. Give each path its own const, so check and use can be compared.",
    },
  },
  create(context) {
    const references = context.sourceCode.scopeManager.scopes.flatMap((scope) => scope.references);
    // An undeclared global has no Variable object, so its name stands for it.
    const bindings = new Map(references.map((entry) => [entry.identifier, entry.resolved ?? entry.identifier.name]));
    // Scope analysis decides this, not the order of execution: only a declaration may give the path its value.
    function isReassigned(binding) {
      return references.some((entry) => entry.isWrite() && !entry.init && bindings.get(entry.identifier) === binding);
    }
    const paths = [];
    function record(event) {
      const { current, segments } = paths.at(-1);
      for (const segment of current) segments.get(segment).push(event);
    }
    // A declaration starts a new path, for example in each round of a loop.
    function recordValue(value) {
      for (const { identifier, writeExpr } of references) {
        const binding = bindings.get(identifier);
        if (writeExpr === value && !isReassigned(binding)) record({ kind: "value", binding });
      }
    }
    return {
      onCodePathStart() { paths.push({ current: new Set(), segments: new Map() }); },
      onCodePathSegmentStart(segment) {
        paths.at(-1).current.add(segment);
        paths.at(-1).segments.set(segment, []);
      },
      onCodePathSegmentEnd(segment) { paths.at(-1).current.delete(segment); },
      onCodePathEnd() {
        for (const node of racingUses(paths.pop().segments)) {
          const messageId = isReassigned(bindings.get(node.arguments[0])) ? "reassigned" : "race";
          context.report({ node, messageId });
        }
      },
      // Any statement of the block can throw, so each check in it reaches the handler.
      CatchClause({ parent: { block } }) {
        const events = [...paths.at(-1).segments.values()].flat();
        events.filter(({ kind, node }) => kind === "check" && block.range[0] < node.range[0] && node.range[1] < block.range[1])
          .forEach(record);
      },
      "CallExpression:exit"(node) {
        const name = callName(node);
        const [path, options] = node.arguments;
        if (path?.type !== "Identifier") return;
        if (checks.has(name)) record({ kind: "check", binding: bindings.get(path), node });
        if (uses.has(name) && !forcedCleanup(name, options)) record({ kind: "use", binding: bindings.get(path), node });
      },
      "VariableDeclarator > .init:exit": recordValue,
      ":matches(ForInStatement, ForOfStatement) > .left:exit"({ parent }) { recordValue(parent.right); },
    };
  },
};

const symlinkNames = new Set(["symlink", "symlinkSync"]);
const symlinkTypes = new Set(["file", "dir", "junction"]);
const callbackModules = new Set(["fs", "node:fs"]);
const inlineCallbacks = new Set(["ArrowFunctionExpression", "FunctionExpression"]);

function isValidSymlinkType(type) {
  if (!type || inlineCallbacks.has(type.type) || type.operator === "void") return false;
  if (type.type === "Identifier") return type.name !== "undefined";
  if (type.type === "Literal") return symlinkTypes.has(type.value);
  if (type.type === "TemplateLiteral" && type.expressions.length === 0) {
    return symlinkTypes.has(type.quasis[0].value.cooked);
  }
  return true;
}

function initialDefinition(sourceCode, node) {
  if (node.type !== "Identifier") return undefined;
  const variable = resolvedVariable(sourceCode, node);
  if (variable?.defs.length !== 1) return undefined;
  return variable.references.some((entry) => entry.isWrite() && !entry.init) ? undefined : variable.defs[0];
}

function isGlobalRequire(sourceCode, callee) {
  return callee.type === "Identifier" && callee.name === "require" && !resolvedVariable(sourceCode, callee)?.defs.length;
}

function loadsCallbackModule(sourceCode, init) {
  if (init?.type === "AwaitExpression") return init.argument.type === "ImportExpression" && callbackModules.has(init.argument.source.value);
  return init?.type === "CallExpression" && init.arguments.length === 1
    && isGlobalRequire(sourceCode, init.callee) && callbackModules.has(init.arguments[0].value);
}

function isVariableCallbackApi(sourceCode, callee, { name, node: { id, init } }) {
  if (!loadsCallbackModule(sourceCode, init)) return false;
  if (id === name) return true;
  const property = callee.type === "Identifier" && id.type === "ObjectPattern"
    && id.properties.find((entry) => entry.type === "Property" && (entry.value.left ?? entry.value) === name);
  return Boolean(property) && (!property.computed && property.key.type === "Identifier" ? property.key.name : property.key.value) === "symlink";
}

function replacesSymlink({ identifier: { parent } }) {
  return parent.type === "MemberExpression" && (parent.computed ? parent.property.value : parent.property.name) === "symlink"
    && parent.parent.type === "AssignmentExpression" && parent.parent.left === parent;
}

// A call bound to fs or node:fs through an unchanged import, require, or awaited import uses the callback API, not promises.
function isCallbackApi(sourceCode, { callee }) {
  if (callee.object?.type === "Identifier" && resolvedVariable(sourceCode, callee.object)?.references.some(replacesSymlink)) return false;
  const definition = initialDefinition(sourceCode, callee.type === "Identifier" ? callee : callee.object);
  if (definition?.type === "Variable") return isVariableCallbackApi(sourceCode, callee, definition);
  return definition?.type === "ImportBinding" && callbackModules.has(definition.parent.source.value)
    && definition.node.imported?.name !== "promises";
}

function isFunctionBinding(sourceCode, argument) {
  const definition = initialDefinition(sourceCode, argument);
  return definition?.type === "FunctionName" || inlineCallbacks.has(definition?.node.init?.type);
}

// With three arguments, the last one is the callback and the type is missing.
function endsInCallback(sourceCode, node) {
  return callName(node) === "symlink" && node.arguments.length === 3
    && (isCallbackApi(sourceCode, node) || isFunctionBinding(sourceCode, node.arguments[2]));
}

const explicitSymlinkType = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      type: 'Pass "file", "dir", or "junction" as the symlink type; without it Windows guesses the kind of link from the target.',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (!symlinkNames.has(callName(node))) return;
        if (node.arguments.slice(0, 3).some((argument) => argument.type === "SpreadElement")) return;
        if (!isValidSymlinkType(node.arguments[2]) || endsInCallback(context.sourceCode, node)) {
          context.report({ node, messageId: "type" });
        }
      },
    };
  },
};

export default {
  meta: { name: "fs-safety" },
  rules: {
    "temporary-cleanup": temporaryCleanup,
    "check-then-use": checkThenUse,
    "explicit-symlink-type": explicitSymlinkType,
  },
};
