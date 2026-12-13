import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import {
  bucketByComplexity,
  changeCoupling,
  collectFunctionComplexity,
  crossConfirm,
  gitLogArgs,
  hotspots,
  ownCyclomaticComplexity,
  ownershipSummary,
} from './hotspot-report.mjs';

const isFunctionWithBody = node =>
  (ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessor(node) ||
    ts.isSetAccessor(node)) &&
  Boolean(node.body);

function firstFunctionComplexity(source) {
  const sourceFile = ts.createSourceFile('t.ts', source, ts.ScriptTarget.Latest, true);
  let found;
  const visit = node => {
    if (!found && isFunctionWithBody(node)) found = node;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return ownCyclomaticComplexity(found);
}

// Independent oracle: iterative child-getter traversal that skips nested function bodies.
function oracleComplexity(fn) {
  let complexity = 1;
  const stack = [...fn.body.getChildren()];
  while (stack.length > 0) {
    const node = stack.pop();
    if (isFunctionWithBody(node) && node !== fn) continue;
    if (
      ts.isIfStatement(node) ||
      ts.isForStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isCatchClause(node) ||
      ts.isConditionalExpression(node) ||
      ts.isCaseClause(node)
    ) {
      complexity += 1;
    }
    if (
      ts.isBinaryExpression(node) &&
      [
        ts.SyntaxKind.AmpersandAmpersandToken,
        ts.SyntaxKind.QuestionQuestionToken,
        ts.SyntaxKind.BarBarToken,
      ].includes(node.operatorToken.kind)
    ) {
      complexity += 1;
    }
    for (const child of node.getChildren()) stack.push(child);
  }
  return complexity;
}

// Independent oracle for coupling: degree = shared / min(revisions), ranked by shared revisions.
function oracleCoupling(commits) {
  const revisions = new Map();
  const shared = new Map();
  for (const files of commits) {
    for (const file of files) revisions.set(file, (revisions.get(file) ?? 0) + 1);
    const sorted = [...files].sort();
    for (let i = 0; i < sorted.length; i += 1) {
      for (let j = i + 1; j < sorted.length; j += 1) {
        const key = `${sorted[i]}|${sorted[j]}`;
        shared.set(key, (shared.get(key) ?? 0) + 1);
      }
    }
  }
  return [...shared.entries()]
    .filter(([, count]) => count >= 4)
    .map(([key, count]) => {
      const [left, right] = key.split('|');
      return {
        left,
        right,
        revisionsTogether: count,
        leftRevisions: revisions.get(left),
        rightRevisions: revisions.get(right),
        couplingPercent: Math.round((count / Math.min(revisions.get(left), revisions.get(right))) * 100),
      };
    })
    .sort((a, b) => b.revisionsTogether - a.revisionsTogether || b.couplingPercent - a.couplingPercent);
}

// Deterministic LCG so a failure reproduces.
function seededRandom(seed) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

describe('ownCyclomaticComplexity', () => {
  it.each([
    ['straight-line body is 1', 'function f(){ return 1; }', 1],
    ['one if is 2', 'function f(){ if(a) return 1; return 2; }', 2],
    ['if / else-if / else is 3', 'function f(){ if(a)return 1; else if(b)return 2; else return 3; }', 3],
    ['nested ifs each count', 'function f(){ if(a){ if(b){ if(c){} } } }', 4],
    ['nested arrow owns its own branch', 'function f(){ const g=()=>{ if(a){} }; if(b){} }', 2],
    [
      'nested callback branches are not charged to the parent',
      'function f(){ [1,2,3].map(x=>{if(x){} if(x){} if(x){}}); return 1; }',
      1,
    ],
    ['&& ?? || each add one', 'function f(){ return a && b || c ?? d; }', 4],
    ['for-of + while + catch is 4', 'function f(){ for(const x of y){} while(a){} try{}catch(e){} }', 4],
    ['three switch cases is 4', 'function f(){ switch(a){ case 1: break; case 2: break; case 3: break; } }', 4],
    ['a loop condition counts once', 'function f(){ for(let i=0;i<10;i++){ if(i){} } }', 3],
  ])('%s', (_name, source, expected) => {
    expect(firstFunctionComplexity(source)).toBe(expected);
  });

  it('agrees with an independent traversal on randomly nested sources', () => {
    const random = seededRandom(777);
    const pick = items => items[Math.floor(random() * items.length)];
    const statement = depth => {
      if (depth <= 0) return pick(['x();', 'return x;', 'let y = a && b;', 'let z = a ?? c;']);
      return statement.next[depth % statement.next.length].replace('%S', statement(depth - 1));
    };
    statement.next = [
      'if(a){%S}',
      'for(const q of p){%S}',
      'while(a){%S}',
      'try{%S}catch(e){}',
      'switch(a){case 1:%Sbreak;}',
      '(()=>{%S})()',
      'const cb=x=>{%S};',
      '[1,2].map(()=>{%S})',
      'return a?%S:0;',
    ];
    for (let iteration = 0; iteration < 400; iteration += 1) {
      const body = Array.from({ length: 1 + Math.floor(random() * 4) }, () => statement(1 + Math.floor(random() * 3)));
      const source = `function outer(){\n${body.join('\n')}\n}`;
      const sourceFile = ts.createSourceFile('t.ts', source, ts.ScriptTarget.Latest, true);
      let outer;
      const visit = node => {
        if (!outer && isFunctionWithBody(node)) outer = node;
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
      expect(ownCyclomaticComplexity(outer), source).toBe(oracleComplexity(outer));
    }
  });
});

describe('collectFunctionComplexity', () => {
  it('reports name and own complexity per function', () => {
    const functions = collectFunctionComplexity('export const g = () => { if (a) {} };\nfunction h(){ return 1; }', 'src/a.ts');
    expect(functions.map(fn => [fn.line, fn.name, fn.complexity])).toEqual([
      [1, 'g', 2],
      [2, 'h', 1],
    ]);
  });
});

describe('ownershipSummary', () => {
  it('counts private files and nested callbacks even when logic moves out of a view', () => {
    const files = new Map([
      ['runtime/host/core/read.ts', 3],
      ['modules/a/views/result.ts', 2],
      ['modules/a/commands/quiz/save.ts', 4],
      ['modules/a/facts/item.ts', 1],
      ['modules/a/views/spec.test.ts', 10],
      ['modules/a/views/fixtures/value.ts', 10],
      ['executors/demo/index.ts', 10],
    ]);
    const functions = [
      { file: 'runtime/host/core/read.ts', complexity: 3 },
      { file: 'modules/a/views/result.ts', complexity: 2 },
      { file: 'modules/a/commands/quiz/save.ts', complexity: 30 },
      { file: 'modules/a/commands/quiz/save.ts', complexity: 2 },
      { file: 'modules/a/views/spec.test.ts', complexity: 100 },
      { file: 'executors/demo/index.ts', complexity: 100 },
    ];
    expect(ownershipSummary(files, functions)).toEqual({
      host: { files: 1, lines: 3, functions: 1, branches: 2, maximum: 3, atLeast30: 0 },
      views: { files: 1, lines: 2, functions: 1, branches: 1, maximum: 2, atLeast30: 0 },
      otherModuleCode: { files: 2, lines: 5, functions: 2, branches: 30, maximum: 30, atLeast30: 1 },
    });
  });
});

describe('bucketByComplexity', () => {
  it('uses left-open bins', () => {
    const buckets = bucketByComplexity([1, 5, 6, 11, 20, 30].map(complexity => ({ complexity })));
    expect(buckets).toEqual({ '<=5': 2, '6-10': 1, '11-19': 1, '20-29': 1, '30+': 1 });
  });
});

describe('changeCoupling', () => {
  it('reads 100% whenever one side never changes alone', () => {
    const coupling = changeCoupling([
      ['a.ts', 'b.ts'],
      ['a.ts', 'b.ts'],
      ['a.ts', 'b.ts'],
      ['a.ts', 'b.ts'],
      ['a.ts'],
      ['a.ts'],
    ]);
    expect(coupling.map(pair => [pair.revisionsTogether, pair.leftRevisions, pair.rightRevisions, pair.couplingPercent])).toEqual([
      [4, 6, 4, 100],
    ]);
  });

  it('drops pairs under the shared-revision threshold', () => {
    expect(changeCoupling([['a.ts', 'b.ts'], ['a.ts', 'b.ts'], ['a.ts', 'b.ts']])).toEqual([]);
    expect(changeCoupling([])).toEqual([]);
  });

  it('ranks by shared revisions, so a saturated 100% does not outrank a stronger pair', () => {
    const ranked = changeCoupling([
      ['w1.ts', 'w2.ts'],
      ['w1.ts', 'w2.ts'],
      ['w1.ts', 'w2.ts'],
      ['w1.ts', 'w2.ts'],
      ['w1.ts'],
      ['w1.ts'],
      ['s1.ts', 's2.ts'],
      ['s1.ts', 's2.ts'],
      ['s1.ts', 's2.ts'],
      ['s1.ts', 's2.ts'],
      ['s1.ts', 's2.ts'],
      ['s1.ts', 's2.ts'],
      ['s1.ts'],
      ['s2.ts'],
    ]);
    // w2.ts is never alone, so w reads 100% though it is the weaker pair. s1/s2 each have 7
    // revisions (6 shared + 1 alone), so s reads 6/7 = 86% and ranks first on shared revisions.
    expect(ranked.map(pair => [pair.left, pair.revisionsTogether, pair.couplingPercent])).toEqual([
      ['s1.ts', 6, 86],
      ['w1.ts', 4, 100],
    ]);
    expect(ranked.map(pair => [pair.leftRevisions, pair.rightRevisions])).toEqual([
      [7, 7],
      [6, 4],
    ]);
  });

  it('agrees with an independent oracle on random commit sets', () => {
    const random = seededRandom(12345);
    const files = Array.from({ length: 9 }, (_, index) => `f${index}.ts`);
    let nonSaturated = 0;
    for (let iteration = 0; iteration < 1500; iteration += 1) {
      const commits = [];
      const count = 1 + Math.floor(random() * 14);
      for (let i = 0; i < count; i += 1) {
        const touched = files.filter(() => random() < 0.3);
        if (touched.length > 0) commits.push(touched);
      }
      const actual = changeCoupling(commits);
      for (const pair of actual) if (pair.couplingPercent !== 100) nonSaturated += 1;
      expect(actual, JSON.stringify(commits)).toEqual(oracleCoupling(commits));
    }
    // Guards the test itself: the random inputs must reach beyond the saturated 100% case.
    expect(nonSaturated).toBeGreaterThan(100);
  });
});

// The full report parses ~1,120 files / ~22,400 functions and takes ~20s, far past vitest's
// default timeout, so it is exercised as a command rather than here. Only the log-window
// wiring is unit-tested: which git args each mode builds, and that the label says so.
describe('git log window args', () => {
  it('--since builds a ref range and does not add a date filter', () => {
    expect(gitLogArgs({ since: 'v0.17.5' })).toEqual([
      'log',
      'v0.17.5..HEAD',
      '--format=@@@%H@@@',
      '--name-only',
    ]);
  });

  it('--days builds a rolling date window on HEAD', () => {
    expect(gitLogArgs({ days: 7 })).toEqual([
      'log',
      '--since=7 days ago',
      'HEAD',
      '--format=@@@%H@@@',
      '--name-only',
    ]);
  });
});

describe('hotspots and crossConfirm', () => {
  it('ranks by changes x lines and drops files with no tracked lines', () => {
    const changes = new Map([
      ['big.ts', 2],
      ['churned.ts', 9],
      ['untracked.ts', 50],
    ]);
    const lines = new Map([
      ['big.ts', 500],
      ['churned.ts', 100],
    ]);
    expect(hotspots(changes, lines, 2).map(entry => entry.file)).toEqual(['big.ts', 'churned.ts']);
  });

  it('keeps only functions whose file is also a hotspot', () => {
    const functions = [
      { file: 'a.ts', line: 1, name: 'fa', complexity: 9 },
      { file: 'b.ts', line: 2, name: 'fb', complexity: 9 },
    ];
    expect(crossConfirm(functions, ['a.ts']).map(fn => fn.name)).toEqual(['fa']);
  });
});
