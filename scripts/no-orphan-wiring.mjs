import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']);
const TEST_OR_GEN_PATTERN =
  /(?:^|\/)(?:tests?|__tests__|fixtures)(?:\/|$)|\.(?:test|spec|contract)\.[cm]?[jt]sx?$|\.d\.ts$|(?:^|\/)(?:dist|build|out|coverage|node_modules)(?:\/|$)|\.min\.[cm]?[jt]sx?$/i;

// Documented external, operational, webhook, OAuth, SSE, and public download routes
// that are intentionally invoked by external clients, browsers directly, or ops probes rather than SPA fetch().
const SERVER_ONLY_ROUTE_PREFIXES = [
  '/api/health',
  '/api/ready',
  '/api/metrics',
  '/api/status',
  '/api/version',
  '/api/events',
  '/api/notifications',
  '/api/webhooks/',
  '/api/oauth/',
  '/api/connectors/',
  '/api/notion/oauth',
  '/api/notion/callback',
  '/api/auth/',
  '/api/export',
  '/api/archive',
  '/api/backup',
  '/api/downloads/',
  '/api/assets/',
  '/api/files/',
  '/api/blobs/',
  '/api/originals/',
];

// Audited legacy pre-MAN-22 baseline entries slated for future waves (MAN-8 / MAN-10 / capture-v2).
// SHRINK-ONLY: NEVER add newly created commands, derivers, tools, or routes here — wire or delete them.
const LEGACY_ORPHAN_COMMANDS = new Set([
  'activity.recordEvidence',
  'capture.applyExtraction',
  'capture.clarifyExtraction',
  'capture.clarifyPaperAnswer',
  'capture.correctExtraction',
  'capture.correctPaperAnswer',
  'capture.proposeExtraction',
  'content.mergeTextbookPages',
  'content.recordKnowledgeEdgeEvidence',
  'content.splitTextbookPage',
  'learner.proposePlaybook',
]);
const LEGACY_ORPHAN_DERIVERS = new Set();
const LEGACY_ORPHAN_ROUTES = new Set([
  '/api/cases',
  '/api/plan/exam-forecast',
  '/api/retention/comparisons',
  '/api/retention/comparisons/:ulid',
  // SHRINK-ONLY: pre-existing uncalled routes exposed when route audit expanded from runtime/*/routes.ts to runtime/**/*.ts
  '/api/memorize/queue',
  '/api/study-method-templates/undo',
  '/api/system/embeddings/backfill',
]);

function isProdSource(relPath) {
  const norm = relPath.split(path.sep).join('/');
  return SOURCE_EXTENSIONS.has(path.extname(norm).toLowerCase()) && !TEST_OR_GEN_PATTERN.test(norm);
}

async function listFiles(dir, baseDir = dir) {
  const results = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return results;
    throw err;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
      results.push(...(await listFiles(full, baseDir)));
    } else if (entry.isFile() && isProdSource(path.relative(baseDir, full))) {
      results.push(full);
    }
  }
  return results;
}

function scriptKindFor(filePath) {
  if (/\.tsx$/i.test(filePath)) return ts.ScriptKind.TSX;
  if (/\.[cm]?jsx$/i.test(filePath)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function stringLiteralText(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function collectLocalStringConsts(sf) {
  const map = new Map();
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      let init = node.initializer;
      if (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) init = init.expression;
      const val = stringLiteralText(init);
      if (val !== null) map.set(node.name.text, val);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return map;
}

function collectImports(sf) {
  const imports = new Map(); // localName -> { specifier, exportedName }
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause?.namedBindings) continue;
    const spec = stringLiteralText(stmt.moduleSpecifier);
    if (!spec || !ts.isNamedImports(stmt.importClause.namedBindings)) continue;
    for (const el of stmt.importClause.namedBindings.elements) {
      imports.set(el.name.text, {
        specifier: spec,
        exportedName: el.propertyName ? el.propertyName.text : el.name.text,
      });
    }
  }
  return imports;
}

// Compare binding identities: a shadowing parameter, property name or type
// reference cannot prove that the imported value is being used.
function valueReferences(file, checker) {
  const refs = new Set();
  const visit = node => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
    if (ts.isShorthandPropertyAssignment(node)) refs.add(checker.getShorthandAssignmentValueSymbol(node));
    else if (ts.isIdentifier(node)) refs.add(checker.getSymbolAtLocation(node));
    ts.forEachChild(node, visit);
  };
  visit(file);
  refs.delete(undefined);
  return name => refs.has(checker.getSymbolAtLocation(name));
}

function usesImport(statement, referenced) {
  if (!ts.isImportDeclaration(statement)) return false;
  const clause = statement.importClause;
  if (!clause || clause.isTypeOnly) return false;
  if (clause.name && referenced(clause.name)) return true;
  const bindings = clause.namedBindings;
  if (!bindings) return false;
  return ts.isNamespaceImport(bindings) ? referenced(bindings.name)
    : bindings.elements.some(binding => !binding.isTypeOnly && referenced(binding.name));
}

// Deriver wiring accepts re-exports and dynamic imports. Optional blocks
// additionally need a static path with a value use at every hop.
function collectLocalImportTargets(filePath, sf, prodFiles, rootDir, checker = undefined) {
  const targets = new Set();
  const record = spec => {
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const base = path.resolve(path.dirname(filePath), spec);
      for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.cts`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
        if (prodFiles.has(cand)) {
          targets.add(cand);
          return;
        }
      }
      return;
    }
    const subpath = /^@mangekyo\/module-([a-z0-9-]+)\/(derivers|views|facts|slots|blocks)\/([a-z0-9-]+)$/.exec(spec);
    if (!subpath || (!checker && subpath[2] !== 'derivers')) return;
    const target = path.join(rootDir, 'modules', subpath[1], subpath[2], `${subpath[3]}.ts`);
    if (prodFiles.has(target)) targets.add(target);
  };
  const references = checker ? valueReferences(sf, checker) : null;
  for (const stmt of sf.statements) {
    if (references && !usesImport(stmt, references)) continue;
    if (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) {
      const spec = stringLiteralText(stmt.moduleSpecifier);
      if (spec) record(spec);
    }
  }
  const visit = node => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const spec = stringLiteralText(node.arguments[0]);
      if (spec) record(spec);
    }
    ts.forEachChild(node, visit);
  };
  if (!checker) visit(sf);
  return targets;
}

async function resolveImportedStringConst(filePath, imports, localName, cache) {
  const imp = imports.get(localName);
  if (!imp || !imp.specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(filePath), imp.specifier);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, base.replace(/\.js$/, '.ts')];
  for (const cand of candidates) {
    if (!cache.has(cand)) {
      try {
        const text = await fs.readFile(cand, 'utf8');
        const sf = ts.createSourceFile(cand, text, ts.ScriptTarget.Latest, false, scriptKindFor(cand));
        cache.set(cand, collectLocalStringConsts(sf));
      } catch {
        cache.set(cand, null);
      }
    }
    const consts = cache.get(cand);
    if (consts && consts.has(imp.exportedName)) return consts.get(imp.exportedName);
  }
  return null;
}

function extractObjectProp(obj, propName) {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = ts.isIdentifier(prop.name) ? prop.name.text : stringLiteralText(prop.name);
      if (name === propName) return prop.initializer;
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === propName) {
      return prop.name;
    }
  }
  return null;
}

async function resolveIdentifierOrLiteral(filePath, expr, localConsts, imports, cache) {
  if (!expr) return { literal: null, ident: null };
  let target = expr;
  if (ts.isAsExpression(target) || ts.isSatisfiesExpression(target)) target = target.expression;
  const lit = stringLiteralText(target);
  if (lit !== null) return { literal: lit, ident: null };
  if (ts.isIdentifier(target)) {
    const ident = target.text;
    const literal = localConsts.get(ident) ?? (await resolveImportedStringConst(filePath, imports, ident, cache));
    return { literal, ident };
  }
  return { literal: null, ident: null };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasWordRef(corpus, token) {
  if (!token) return false;
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(token)}(?![A-Za-z0-9_$])`);
  return re.test(corpus);
}

function hasLiteralRef(corpus, lit) {
  if (!lit) return false;
  return corpus.includes(`'${lit}'`) || corpus.includes(`"${lit}"`) || corpus.includes(`\`${lit}\``) || corpus.includes(lit);
}

function resolveRouteStringExpr(node, localConsts) {
  if (!node) return null;
  let target = node;
  if (ts.isAsExpression(target) || ts.isSatisfiesExpression(target) || ts.isParenthesizedExpression(target)) {
    target = target.expression;
  }
  const lit = stringLiteralText(target);
  if (lit !== null) return lit;
  if (ts.isIdentifier(target)) {
    return localConsts.get(target.text) ?? null;
  }
  if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolveRouteStringExpr(target.left, localConsts);
    const right = resolveRouteStringExpr(target.right, localConsts);
    if (left !== null && right !== null) return left + right;
    return null;
  }
  if (ts.isTemplateExpression(target)) {
    let out = target.head.text;
    for (const span of target.templateSpans) {
      const part = resolveRouteStringExpr(span.expression, localConsts);
      if (part === null) return null;
      out += part + span.literal.text;
    }
    return out;
  }
  return null;
}

function extractRouteCalls(sf) {
  const routes = [];
  const localConsts = collectLocalStringConsts(sf);
  const routeMethods = new Set([
    'get', 'post', 'put', 'del', 'delete', 'patch', 'offline', 'getOne', 'putOne', 'postOne', 'abortablePost', 'sse',
  ]);
  function visit(node) {
    if (ts.isCallExpression(node)) {
      let fnName = null;
      if (ts.isIdentifier(node.expression)) fnName = node.expression.text;
      else if (ts.isPropertyAccessExpression(node.expression)) fnName = node.expression.name.text;
      if ((fnName === 'raw' || fnName === 'json') && node.arguments.length >= 2) {
        const method = stringLiteralText(node.arguments[0]) ?? fnName.toUpperCase();
        const routePath = resolveRouteStringExpr(node.arguments[1], localConsts);
        if (routePath && routePath.startsWith('/api/')) routes.push({ method, path: routePath });
      } else if (fnName && routeMethods.has(fnName) && node.arguments.length >= 1) {
        const routePath = resolveRouteStringExpr(node.arguments[0], localConsts);
        if (routePath && routePath.startsWith('/api/')) routes.push({ method: fnName.toUpperCase(), path: routePath });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return routes;
}

function routePathCandidates(routePath) {
  // Strip optional regex groups and convert `/api/foo/:ulid/bar` into searchable static path fragments.
  const withoutApi = routePath.replace(/^\/api/, '');
  const expanded = [];
  // Handle simple alternation groups like /(adjust|advance|skip) or /(open|display|undo)
  const altMatch = withoutApi.match(/\(\?:([^)]+)\)|\(([^)?][^)]*)\)/);
  if (altMatch) {
    const alts = (altMatch[1] ?? altMatch[2] ?? '').split('|').filter(Boolean);
    for (const alt of alts) {
      expanded.push(withoutApi.replace(altMatch[0], alt));
    }
    // Also add base prefix before optional group
    if (withoutApi.includes('(?:/')) {
      expanded.push(withoutApi.split('(?:/')[0]);
    }
  } else {
    expanded.push(withoutApi);
  }
  const tokens = new Set();
  for (const variant of expanded) {
    const cleaned = variant.replace(/\?/g, '').replace(/:[a-zA-Z0-9_]+/g, '*').replace(/\/+/g, '/');
    const staticSegments = cleaned
      .split('/')
      .filter(seg => seg && seg !== '*' && !seg.includes('(') && !seg.includes(')'));
    // Add full static path if no params
    if (!cleaned.includes('*')) {
      tokens.add(cleaned);
      tokens.add('/api' + cleaned);
    }
    // Add meaningful multi-segment suffix/prefix anchors
    const prefix = cleaned.split('*')[0].replace(/\/$/, '');
    if (prefix && prefix.length > 1) {
      tokens.add(prefix);
      tokens.add('/api' + prefix);
    }
    if (staticSegments.length >= 2) {
      tokens.add('/' + staticSegments.slice(-2).join('/'));
      tokens.add('/' + staticSegments.slice(0, 2).join('/'));
    }
    const lastSeg = staticSegments.at(-1);
    if (lastSeg && lastSeg.length >= 5) {
      tokens.add('/' + lastSeg);
    }
  }
  return [...tokens].filter(Boolean);
}

function isServerOnlyRoute(routePath) {
  if (LEGACY_ORPHAN_ROUTES.has(routePath)) return true;
  return SERVER_ONLY_ROUTE_PREFIXES.some(prefix => routePath === prefix || routePath.startsWith(prefix));
}

function extractToolListLiterals(sf) {
  const lists = new Map();
  const targetNames = new Set(['hostedReads', 'hostedWrites', 'onDemandTools']);
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && targetNames.has(node.name.text) && node.initializer) {
      let init = node.initializer;
      if (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) init = init.expression;
      if (ts.isArrayLiteralExpression(init)) {
        const items = [];
        for (const el of init.elements) {
          const text = stringLiteralText(el);
          if (text) items.push(text);
        }
        lists.set(node.name.text, items);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return lists;
}

function extractExportedRoutePackNames(sf) {
  const names = [];
  for (const stmt of sf.statements) {
    const isExported = stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!isExported) continue;
    if (ts.isFunctionDeclaration(stmt) && stmt.name && /RoutePack$/.test(stmt.name.text)) {
      names.push(stmt.name.text);
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && /RoutePack$/.test(decl.name.text)) {
          names.push(decl.name.text);
        }
      }
    }
  }
  return names;
}

/**
 * Static No-Orphan Wiring Audit (MAN-22 Item 12).
 * Verifies production reachability of:
 *   1. Module commands (`modules/<mod>/commands/*.ts`)
 *   2. Module derivers (`modules/<mod>/derivers/*.ts`)
 *   3. Agent learning tools (`executors/teaching/learning-tools.ts`)
 *   4. Runtime HTTP routes & route packs (all production files under `runtime/`)
 */
export async function checkNoOrphanWiring(rootDir) {
  const violations = [];
  const stats = { commands: 0, derivers: 0, tools: 0, routes: 0, blocks: 0 };

  const [moduleFiles, executorFiles, opsFiles, runtimeFiles, webFiles, sharedFiles] = await Promise.all([
    listFiles(path.join(rootDir, 'modules')),
    listFiles(path.join(rootDir, 'executors')),
    listFiles(path.join(rootDir, 'ops')),
    listFiles(path.join(rootDir, 'runtime')),
    listFiles(path.join(rootDir, 'surfaces', 'web', 'src')),
    listFiles(path.join(rootDir, 'surfaces', 'shared')),
  ]);

  const allProdFiles = [...moduleFiles, ...executorFiles, ...opsFiles, ...runtimeFiles, ...webFiles, ...sharedFiles];
  if (allProdFiles.length === 0) return { violations, stats };
  const prodFileSet = new Set(allProdFiles);

  const contentByFile = new Map();
  await Promise.all(
    allProdFiles.map(async file => {
      contentByFile.set(file, await fs.readFile(file, 'utf8'));
    }),
  );

  const constCache = new Map();

  // Optional blocks must be consumed by production code. A barrel, a test, or a
  // cycle of unused helpers does not establish a path from a module or host entry.
  const rel = file => path.relative(rootDir, file).split(path.sep).join('/');
  const blocks = moduleFiles.filter(file => /^modules\/[^/]+\/blocks\//.test(rel(file)));
  stats.blocks = blocks.length;
  if (blocks.length) {
    const roots = /^(?:modules\/[^/]+\/module\.ts|runtime\/host\/server\.ts|surfaces\/web\/src\/main\.tsx)$/;
    const program = ts.createProgram(allProdFiles, { noResolve: true, noLib: true, types: [], allowJs: true, noEmit: true });
    const checker = program.getTypeChecker();
    const reachable = new Set(allProdFiles.filter(file => roots.test(rel(file))));
    for (const file of reachable) {
      const sf = program.getSourceFile(file);
      if (!sf) continue;
      for (const target of collectLocalImportTargets(file, sf, prodFileSet, rootDir, checker)) reachable.add(target);
    }
    for (const file of blocks) {
      if (!reachable.has(file)) violations.push(`no-orphan-wiring [block]: ${rel(file)} has no reachable production consumer`);
    }
  }

  // 1. Audit module commands (modules/*/commands/*.ts)
  const commandFiles = moduleFiles.filter(f => {
    const rel = path.relative(rootDir, f).split(path.sep).join('/');
    return /^modules\/[^/]+\/commands\/[^/]+\.ts$/.test(rel);
  });
  if (commandFiles.length > 0) {
    const nonCommandProdFiles = allProdFiles.filter(f => !commandFiles.includes(f));
    const nonCommandCorpus = nonCommandProdFiles.map(f => contentByFile.get(f) ?? '').join('\n');
    for (const file of commandFiles) {
      const rel = path.relative(rootDir, file).split(path.sep).join('/');
      const src = contentByFile.get(file) ?? '';
      const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, false, scriptKindFor(file));
      const localConsts = collectLocalStringConsts(sf);
      const imports = collectImports(sf);
      const defined = [];
      function visit(node) {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'defineCommand') {
          const arg = node.arguments[0];
          if (arg && ts.isObjectLiteralExpression(arg)) {
            defined.push(extractObjectProp(arg, 'type'));
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(sf);
      for (const typeExpr of defined) {
        const { literal, ident } = await resolveIdentifierOrLiteral(file, typeExpr, localConsts, imports, constCache);
        const key = literal ?? ident ?? rel;
        stats.commands += 1;
        if (LEGACY_ORPHAN_COMMANDS.has(key)) continue;
        // Also search other command files in case one command dispatches/references another
        const otherCommandsCorpus = commandFiles
          .filter(other => other !== file)
          .map(other => contentByFile.get(other) ?? '')
          .join('\n');
        const fullSearch = nonCommandCorpus + '\n' + otherCommandsCorpus;
        const referenced =
          (literal && hasLiteralRef(fullSearch, literal)) ||
          (ident && hasWordRef(fullSearch, ident));
        if (!referenced) {
          violations.push(`no-orphan-wiring [command]: ${rel} defines command "${key}" with 0 non-test production callers`);
        }
      }
    }
  }

  // 2. Audit module derivers (modules/*/derivers/*.ts)
  const deriverFiles = moduleFiles.filter(f => {
    const rel = path.relative(rootDir, f).split(path.sep).join('/');
    return /^modules\/[^/]+\/derivers\/[^/]+\.ts$/.test(rel);
  });
  if (deriverFiles.length > 0) {
    const callerFiles = allProdFiles.filter(f => {
      const rel = path.relative(rootDir, f).split(path.sep).join('/');
      return !/^modules\/[^/]+\/(?:derivers|slots)\//.test(rel);
    });
    const callerCorpus = callerFiles.map(f => contentByFile.get(f) ?? '').join('\n');
    const callerImportTargets = new Set();
    for (const callerFile of callerFiles) {
      const callerSf = ts.createSourceFile(callerFile, contentByFile.get(callerFile) ?? '', ts.ScriptTarget.Latest, false, scriptKindFor(callerFile));
      for (const target of collectLocalImportTargets(callerFile, callerSf, prodFileSet, rootDir)) callerImportTargets.add(target);
    }
    for (const file of deriverFiles) {
      const rel = path.relative(rootDir, file).split(path.sep).join('/');
      const src = contentByFile.get(file) ?? '';
      const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, false, scriptKindFor(file));
      const localConsts = collectLocalStringConsts(sf);
      const imports = collectImports(sf);
      const defined = [];
      function visit(node) {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'defineDeriver') {
          const arg = node.arguments[0];
          if (arg && ts.isObjectLiteralExpression(arg)) {
            defined.push({
              nameExpr: extractObjectProp(arg, 'name'),
              slotExpr: extractObjectProp(arg, 'slot') ?? extractObjectProp(arg, 'slotType'),
            });
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(sf);
      for (const item of defined) {
        const nameRes = await resolveIdentifierOrLiteral(file, item.nameExpr, localConsts, imports, constCache);
        const slotRes = await resolveIdentifierOrLiteral(file, item.slotExpr, localConsts, imports, constCache);
        const key = nameRes.literal ?? slotRes.literal ?? nameRes.ident ?? rel;
        stats.derivers += 1;
        if (LEGACY_ORPHAN_DERIVERS.has(key)) continue;
        const referenced =
          (nameRes.literal && hasLiteralRef(callerCorpus, nameRes.literal)) ||
          (nameRes.ident && hasWordRef(callerCorpus, nameRes.ident)) ||
          (slotRes.literal && hasLiteralRef(callerCorpus, slotRes.literal)) ||
          (slotRes.ident && hasWordRef(callerCorpus, slotRes.ident)) ||
          // Default-imported derivers are wired by module reference rather than by
          // name/slot literal; an import that resolves to this exact file is a caller.
          callerImportTargets.has(file);
        if (!referenced) {
          violations.push(`no-orphan-wiring [deriver]: ${rel} defines deriver "${key}" (slot "${slotRes.literal ?? slotRes.ident ?? '?'}") with 0 non-test production callers`);
        }
      }
    }
  }

  // 3. Audit agent learning tools (executors/teaching/learning-tools.ts)
  const learningToolsFile = path.join(rootDir, 'executors', 'teaching', 'learning-tools.ts');
  if (contentByFile.has(learningToolsFile)) {
    const src = contentByFile.get(learningToolsFile);
    const sf = ts.createSourceFile(learningToolsFile, src, ts.ScriptTarget.Latest, false, scriptKindFor(learningToolsFile));
    const toolLists = extractToolListLiterals(sf);
    const handlerFiles = [
      path.join(rootDir, 'runtime', 'host', 'companion', 'learning-tools.ts'),
      path.join(rootDir, 'executors', 'teaching', 'companion-tools.ts'),
      path.join(rootDir, 'executors', 'teaching', 'workspace-tools.ts'),
      path.join(rootDir, 'executors', 'teaching', 'skills', 'companion-skill.ts'),
    ];
    // Strip the 3 declaration lines from learning-tools.ts itself when checking handler references
    const strippedSelf = src
      .split('\n')
      .filter(line => !/export const (?:hostedReads|hostedWrites|onDemandTools)\s*=/.test(line))
      .join('\n');
    const handlerCorpus = [strippedSelf, ...handlerFiles.map(f => contentByFile.get(f) ?? '')].join('\n');
    for (const [listName, tools] of toolLists) {
      for (const toolName of tools) {
        stats.tools += 1;
        if (!hasLiteralRef(handlerCorpus, toolName)) {
          violations.push(`no-orphan-wiring [tool]: executors/teaching/learning-tools.ts declares "${toolName}" in ${listName} with 0 handler references`);
        }
      }
    }
  }

  // 4. Audit HTTP routes & route packs across ALL runtime/**/*.ts files
  if (runtimeFiles.length > 0) {
    const parsedRuntime = runtimeFiles.map(file => {
      const rel = path.relative(rootDir, file).split(path.sep).join('/');
      const src = contentByFile.get(file) ?? '';
      const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, false, scriptKindFor(file));
      const packNames = extractExportedRoutePackNames(sf);
      const routes = extractRouteCalls(sf);
      return { file, rel, packNames, routes };
    });

    const routeFileSet = new Set(parsedRuntime.filter(item => item.routes.length > 0).map(item => item.file));
    const webAndExecCorpus = [...webFiles, ...executorFiles, ...opsFiles, ...sharedFiles].map(f => contentByFile.get(f) ?? '').join('\n');
    const nonRouteRuntimeCorpus = runtimeFiles
      .filter(f => !routeFileSet.has(f))
      .map(f => contentByFile.get(f) ?? '')
      .join('\n');
    const callerCorpus = webAndExecCorpus + '\n' + nonRouteRuntimeCorpus;

    for (const { file, rel, packNames, routes } of parsedRuntime) {
      // 4a. Every exported *RoutePack must be referenced outside its own file
      if (packNames.length > 0) {
        const otherRuntimeCorpus = runtimeFiles
          .filter(other => other !== file)
          .map(other => contentByFile.get(other) ?? '')
          .join('\n');
        for (const packName of packNames) {
          if (!hasWordRef(otherRuntimeCorpus, packName)) {
            violations.push(`no-orphan-wiring [route-pack]: ${rel} exports "${packName}" which is never mounted in runtime/`);
          }
        }
      }

      // 4b. Every registered /api/* route must be reachable from production web/executor/runtime callers (or server-only)
      for (const route of routes) {
        stats.routes += 1;
        if (isServerOnlyRoute(route.path)) continue;
        const candidates = routePathCandidates(route.path);
        const matched = candidates.some(token => callerCorpus.includes(token));
        if (!matched) {
          violations.push(`no-orphan-wiring [route]: ${rel} registers ${route.method} "${route.path}" with 0 production callers`);
        }
      }
    }
  }

  return { violations, stats };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  checkNoOrphanWiring(root)
    .then(({ violations, stats }) => {
      if (violations.length === 0) {
        console.log(
          `no-orphan-wiring: OK (${stats.commands} cmds, ${stats.derivers} derivers, ${stats.tools} tools, ${stats.routes} routes)`,
        );
        process.exit(0);
      }
      console.error(`no-orphan-wiring: FAIL (${violations.length} violation(s))`);
      for (const v of violations) console.error(`  ${v}`);
      process.exit(1);
    })
    .catch(error => {
      console.error(error);
      process.exit(2);
    });
}
