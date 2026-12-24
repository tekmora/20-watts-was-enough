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
function pathReferences(sourceCode, path) {
  let reference;
  // The scope of a switch covers its condition, but the condition's references belong to the scope around it.
  for (let scope = sourceCode.getScope(path); scope && !reference; scope = scope.upper) {
    reference = scope.references.find((entry) => entry.identifier === path);
  }
  if (reference?.resolved) return reference.resolved.references;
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
  if (!later.every(isInertDeclarator)) return undefined;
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
        if (mode?.type !== "Literal" || typeof mode.value !== "string" || !mode.value.startsWith("wx")) return;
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

// Children that run only on some paths through their parent.
const optionalChildren = {
  IfStatement: ["consequent", "alternate"],
  ConditionalExpression: ["consequent", "alternate"],
  LogicalExpression: ["right"],
  AssignmentPattern: ["right"],
  WhileStatement: ["body"],
  ForStatement: ["body", "update"],
  ForInStatement: ["body"],
  ForOfStatement: ["body"],
};

function mayBeSkipped(child, parent, containsUse) {
  if (parent.type === "TryStatement") {
    return child === parent.handler || (child === parent.block && (containsUse || parent.handler !== null));
  }
  if (parent.type === "AssignmentExpression") return ["||=", "&&=", "??="].includes(parent.operator);
  // A loop over an empty list assigns nothing, and only one switch case has to run.
  if (["ForInStatement", "ForOfStatement", "SwitchCase"].includes(parent.type) && !containsUse) return true;
  return (optionalChildren[parent.type] ?? []).some((key) => parent[key] === child);
}

// Whether every path to the use passes the write: no optional step up to their common ancestor.
function writesBefore(write, use) {
  for (let child = write; child.parent; child = child.parent) {
    const { parent } = child;
    const containsUse = parent.range[0] <= use.range[0] && use.range[1] <= parent.range[1];
    if (mayBeSkipped(child, parent, containsUse)) return false;
    if (containsUse) return true;
  }
  return true;
}

// The two branches of one condition never both run in one pass, so a check in the first does not lead to a use in the second.
function inOtherBranch(check, use) {
  let child = check;
  while (child.parent && child.parent.range[1] < use.range[1]) child = child.parent;
  const { parent } = child;
  return ["IfStatement", "ConditionalExpression"].includes(parent?.type) && parent.consequent === child;
}

function checkedBefore(sourceCode, path) {
  const owner = sourceCode.getScope(path).variableScope;
  let lastCheck = -1;
  let lastWrite = -1;
  for (const reference of pathReferences(sourceCode, path)) {
    const { identifier } = reference;
    const offset = identifier.range[0];
    if (offset >= path.range[0] || reference.from.variableScope !== owner) continue;
    if (reference.isWrite() && writesBefore(identifier, path)) lastWrite = Math.max(lastWrite, offset);
    const call = identifier.parent;
    if (call.type === "CallExpression" && call.arguments[0] === identifier && checks.has(callName(call))
      && !inOtherBranch(call, path)) {
      lastCheck = Math.max(lastCheck, offset);
    }
  }
  return lastCheck > lastWrite;
}

const checkThenUse = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      race: "Check and use name the same path. Open once and check the descriptor (handle.stat / fstat) instead.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const name = callName(node);
        const [path, options] = node.arguments;
        if (!uses.has(name) || path?.type !== "Identifier" || forcedCleanup(name, options)) return;
        if (checkedBefore(context.sourceCode, path)) context.report({ node, messageId: "race" });
      },
    };
  },
};

export default {
  meta: { name: "fs-safety" },
  rules: { "temporary-cleanup": temporaryCleanup, "check-then-use": checkThenUse },
};
