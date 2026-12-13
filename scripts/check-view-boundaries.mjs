import ts from 'typescript';

// ADR-0039. check-structure also resolves targets, checks production files and
// follows private imports. Here the package key must name the exact public file.
export function checkExplicitExports(name, field, violations) {
  if (field === undefined) return; // A package can be entirely internal.
  const path = `modules/${name}/package.json`;
  if (!field || typeof field !== 'object' || Array.isArray(field)) {
    violations.push(`${path}: expected an explicit exports map`);
    return;
  }
  for (const [key, target] of Object.entries(field)) {
    // Type-only roots have no loader entry point (MAN-206).
    const valid = key === '.' ? target === './module.ts' || target === './types.d.ts'
      : /^\.\/(facts|slots|views|blocks)\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) && target === key + '.ts';
    if (!valid) violations.push(`${path}: expected an explicit public construct export for "${key}"`);
  }
}

const capabilities = new Set([
  'CommandContext', 'CommandDefinition', 'CommandRequest', 'CommandHandler', 'CommandHooks', 'FactWrite', 'DbTransaction',
  'GatherContext', 'createCommandHandler', 'createPropagationHooks', 'storeSettledValue', 'runEffect',
  'enqueueWork', 'submitCandidate', 'sealCandidate', 'gatherSnapshot', 'defineCommand', 'defineDeriver',
  'IncomingMessage', 'ServerResponse', 'Request', 'Response', 'FormData', 'RequestError', 'Headers',
]);
const writeOps = new Set(['create', 'correct', 'revise', 'restore', 'set_purpose', 'retract']);
const writeCallback = /^(?:write|record|save|execute|dispatch|persist|commit)(?:[A-Z]|$)/;

function key(node) {
  if (!node) return;
  if (ts.isComputedPropertyName(node)) return key(node.expression);
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
}

function literal(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression;
  if (node && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = literal(node.left);
    const right = literal(node.right);
    if (typeof left === 'string' && typeof right === 'string') return left + right;
  }
  if (node && ts.isStringLiteralLike(node)) return node.text;
  if (node && ts.isNumericLiteral(node)) return Number(node.text);
}

export function localTypeDeclarations(sourceFile) {
  const declarations = new Map();
  for (const statement of sourceFile.statements) {
    if (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) {
      declarations.set(statement.name.text, statement);
    }
  }
  return declarations;
}

export function callbackSignature(type, declarations, seen = new Set()) {
  if (!type || seen.has(type)) return;
  seen.add(type);
  if (ts.isFunctionTypeNode(type)) return type;
  if (ts.isTypeLiteralNode(type) || ts.isInterfaceDeclaration(type)) return type.members.find(ts.isCallSignatureDeclaration);
  if (ts.isParenthesizedTypeNode(type)) return callbackSignature(type.type, declarations, seen);
  if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) {
    for (const part of type.types) {
      const signature = callbackSignature(part, declarations, seen);
      if (signature) return signature;
    }
  }
  if (ts.isTypeReferenceNode(type)) {
    return callbackSignature(declarations.get(type.typeName.text), declarations, seen);
  }
  if (ts.isTypeAliasDeclaration(type)) return callbackSignature(type.type, declarations, seen);
}

function values(prop) {
  if (!prop) return [];
  const type = prop.type;
  if (type && ts.isUnionTypeNode(type)) return type.types.map(t => literal(t.literal));
  return [literal(prop.initializer ?? type?.literal)];
}

function checkShape(node, report) {
  const members = ts.isObjectLiteralExpression(node) ? node.properties : node.members;
  const props = new Map(members.map(p => [key(p.name), p]));
  const kinds = values(props.get('kind'));
  if (kinds.some(k => writeOps.has(k)) && props.has('id') && (props.has('factType') || props.has('expectedRev'))) report(node, 'fact write');
  if (kinds.includes('input') && props.has('effects') && props.has('data')) report(node, 'derivation plan');
  for (const name of ['status', 'statusCode']) {
    const prop = props.get(name);
    if (values(prop).some(v => typeof v === 'number' && v >= 100 && v <= 599)) report(prop, 'HTTP status');
  }
}

// Check syntax at the capability boundary, including the original name in
// "import { X as Y }", qualified type names and indexed namespace access.
// Receipt inspection and building URLSearchParams for links remain read-only.
export function checkViewBoundaries(sourceFile, path, violations) {
  const declarations = localTypeDeclarations(sourceFile);
  const report = (node, capability) => {
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    violations.push(`${path}:${line}: read-only view cannot use ${capability}`);
  };
  function visit(node) {
    if (ts.isIdentifier(node) && capabilities.has(node.text)) report(node, node.text);
    if ((ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) && node.propertyName &&
        ts.isStringLiteralLike(node.propertyName) && capabilities.has(node.propertyName.text)) {
      report(node, node.propertyName.text);
    }
    if (ts.isElementAccessExpression(node) || ts.isIndexedAccessTypeNode(node)) {
      const member = ts.isElementAccessExpression(node) ? literal(node.argumentExpression) : literal(node.indexType.literal);
      if (capabilities.has(member)) report(node, member);
    }
    if (ts.isTypeReferenceNode(node) && node.typeName.getText(sourceFile).split('.').at(-1) === 'URLSearchParams') {
      report(node, 'query parameters');
    }
    if (ts.isObjectLiteralExpression(node) || ts.isTypeLiteralNode(node) ||
        ts.isInterfaceDeclaration(node) || ts.isClassLike(node)) checkShape(node, report);
    if (ts.isParameter(node) || ts.isPropertySignature(node) || ts.isMethodSignature(node)) {
      const name = key(node.name);
      if (writeCallback.test(name) && (ts.isMethodSignature(node) || callbackSignature(node.type, declarations))) {
        report(node, 'write callback ' + name);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
}
