import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { resolveBaseCommit } from './check-baseline-direction.mjs';

const MAX_CODE_LINE_LENGTH = 220;
export const TEST_CODE_LINE_LENGTH = 120;

// Comment ranges are trivia, not AST nodes. Collect them from every token's leading and
// trailing trivia so a line that merely starts with `/*` is not treated as comment-only.
function collectCommentRanges(sourceFile) {
  const source = sourceFile.text;
  const ranges = [];
  const seen = new Set();
  const add = commentRanges => {
    for (const range of commentRanges ?? []) {
      const key = `${range.pos}:${range.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      ranges.push([range.pos, range.end]);
    }
  };
  const visit = node => {
    add(ts.getLeadingCommentRanges(source, node.getFullStart()));
    add(ts.getTrailingCommentRanges(source, node.getFullStart()));
    add(ts.getLeadingCommentRanges(source, node.getStart(sourceFile)));
    add(ts.getTrailingCommentRanges(source, node.getStart(sourceFile)));
    add(ts.getTrailingCommentRanges(source, node.end));
    for (const child of node.getChildren(sourceFile)) visit(child);
  };
  visit(sourceFile);
  return ranges;
}

// AST-aware anti-compression check: a line is overlong only when its code (everything that is
// not comment trivia or a single literal token) exceeds the ceiling. This keeps long prompt
// strings/comments legal without letting either material hide compressed executable code.
export function wideLines(sourceFile, limit) {
  const source = sourceFile.text;
  const lines = source.split(/\r?\n/);
  const candidateLines = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].length > limit) candidateLines.add(i);
  }
  if (candidateLines.size === 0) return [];

  const exemptRanges = collectCommentRanges(sourceFile);
  const visit = node => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isRegularExpressionLiteral(node) ||
      ts.isJsxText(node)
    ) {
      exemptRanges.push([node.getStart(sourceFile), node.getEnd()]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  const intervalsByLine = new Map();
  for (const [start, end] of exemptRanges) {
    if (end <= start) continue;
    const startLoc = sourceFile.getLineAndCharacterOfPosition(start);
    const endLoc = sourceFile.getLineAndCharacterOfPosition(end);
    for (let ln = startLoc.line; ln <= endLoc.line; ln += 1) {
      if (!candidateLines.has(ln)) continue;
      const startCol = ln === startLoc.line ? startLoc.character : 0;
      const endCol = ln === endLoc.line ? endLoc.character : lines[ln].length;
      if (endCol <= startCol) continue;
      const intervals = intervalsByLine.get(ln) ?? [];
      intervals.push([startCol, endCol]);
      intervalsByLine.set(ln, intervals);
    }
  }

  const hits = [];
  for (const ln of candidateLines) {
    const intervals = (intervalsByLine.get(ln) ?? []).sort((a, b) => a[0] - b[0]);
    let covered = 0;
    let currentStart = -1;
    let currentEnd = -1;
    for (const [start, end] of intervals) {
      if (start > currentEnd) {
        if (currentEnd > currentStart) covered += currentEnd - currentStart;
        currentStart = start;
        currentEnd = end;
      } else if (end > currentEnd) {
        currentEnd = end;
      }
    }
    if (currentEnd > currentStart) covered += currentEnd - currentStart;
    const codeLength = Math.max(0, lines[ln].length - covered);
    if (codeLength > limit) {
      hits.push({ line: ln + 1, codeLength, text: lines[ln] });
    }
  }
  return hits;
}

// Keep the unconditional ceiling even in source archives. When a base exists,
// each inherited line in the same file can cover one identical occurrence only.
export async function createWidthCheck(root, options = {}) {
  let resolved = { ok: false };
  if (options.checkout) {
    resolved = resolveBaseCommit(root, options);
    if (!resolved.ok && resolved.explicit) throw new Error(resolved.reason);
    if (!resolved.ok) resolved = resolveBaseCommit(root, { baseRef: 'HEAD' });
  } else if (options.baseRef) {
    throw new Error('an explicit width base requires a git checkout');
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  let baseFiles, changed, width;
  if (resolved.ok) {
    const config = JSON.parse(await readFile(path.join(root, 'biome.json'), 'utf8'));
    width = config.formatter?.lineWidth;
    if (!Number.isInteger(width) || width <= 0 || width > 140) throw new Error('expected Biome lineWidth between 1 and 140');
    baseFiles = new Set(git('ls-tree', '-r', '-z', '--name-only', resolved.commit).split('\0'));
    changed = new Set(git('diff', '-z', '--no-ext-diff', '--no-renames', '--name-only', resolved.commit, '--').split('\0'));
  }

  return (name, file, { test = false, pythonHits } = {}) => {
    const existing = baseFiles?.has(name);
    if (test) {
      if (!resolved.ok) return [];
      if (existing && !changed.has(name)) return [];
      const hits = pythonHits ?? wideLines(file, TEST_CODE_LINE_LENGTH);
      if (!hits.length) return [];
      const added = new Set();
      if (existing) {
        const patch = git('diff', '-U0', '--inter-hunk-context=0', '--no-ext-diff', '--no-textconv', '--no-renames',
          '--text', resolved.commit, '--', `:(literal)${name}`);
        for (const [, start, count = '1'] of patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
          for (let i = 0; i < Number(count); i++) added.add(Number(start) + i);
        }
      }
      return hits.filter(hit => !existing || added.has(hit.line)).map(({ line, codeLength }) =>
        `${name}:${line}: ${codeLength} chars exceeds ${TEST_CODE_LINE_LENGTH}-char test code line ceiling`);
    }
    const limit = resolved.ok && (!existing || changed.has(name)) ? width : MAX_CODE_LINE_LENGTH;
    const hits = wideLines(file, limit);
    const inherited = new Map();
    if (hits.length && existing && changed.has(name)) {
      const previous = git('show', `${resolved.commit}:${name}`);
      const base = ts.createSourceFile(name, previous, ts.ScriptTarget.Latest, true, file.scriptKind);
      for (const { text } of wideLines(base, limit)) inherited.set(text, (inherited.get(text) ?? 0) + 1);
    }
    const violations = [];
    for (const { text, line, codeLength } of hits) {
      const count = inherited.get(text) ?? 0;
      if (count && codeLength <= MAX_CODE_LINE_LENGTH) {
        inherited.set(text, count - 1);
        continue;
      }
      violations.push(`${name}:${line}: ${codeLength} chars exceeds ${limit}-char code line ceiling`);
    }
    return violations;
  };
}
