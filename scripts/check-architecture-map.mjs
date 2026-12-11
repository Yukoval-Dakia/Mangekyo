#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SECTION_HEADING = /^##\s+5\.\s/;
const NEXT_HEADING = /^##\s+/;
const AUTHORITY_HEADER = '唯一权威入口';
const SEPARATOR_ROW = /^\s*:?-{3,}:?\s*$/;
const LINE_REFERENCE = /:\d+(?:,\d+)*$/;

// Expand `{a,b}` (including comma lists that contain slashes) into concrete paths.
export function expandBraceAlternatives(token) {
  const open = token.indexOf('{');
  if (open === -1) return [token];
  let depth = 0;
  let close = -1;
  for (let i = open; i < token.length; i++) {
    if (token[i] === '{') depth++;
    else if (token[i] === '}') {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return [token];

  const prefix = token.slice(0, open);
  const suffix = token.slice(close + 1);
  const body = token.slice(open + 1, close);
  const parts = [];
  let start = 0;
  depth = 0;
  for (let i = 0; i < body.length; i++) {
    const char = body[i];
    if (char === '{') depth++;
    else if (char === '}') depth--;
    else if (char === ',' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts.flatMap(part => expandBraceAlternatives(prefix + part + suffix));
}

function splitTableRow(line) {
  const cells = [];
  let current = '';
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '\\' && line[i + 1] === '|') {
      current += '|';
      i++;
    } else if (char === '|') {
      cells.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current);
  if (cells.length > 0 && cells[0].trim() === '') cells.shift();
  if (cells.length > 0 && cells[cells.length - 1].trim() === '') cells.pop();
  return cells;
}

// Scans only the "唯一权威入口" column: the other columns describe behaviour and
// contain tokens such as `/api/...` or `clean/ink/red/overlay` that are not paths.
export function extractAuthorityPaths(markdown) {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex(line => SECTION_HEADING.test(line));
  if (start === -1) throw new Error('docs/ARCHITECTURE.md: missing "## 5." platform capability map section');

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (NEXT_HEADING.test(lines[i])) {
      end = i;
      break;
    }
  }

  const tableLines = lines.slice(start + 1, end).filter(line => line.trimStart().startsWith('|'));
  let authorityColumn = -1;
  const paths = new Map();
  for (const line of tableLines) {
    const cells = splitTableRow(line);
    if (authorityColumn === -1) {
      authorityColumn = cells.findIndex(cell => cell.trim() === AUTHORITY_HEADER);
      continue;
    }
    if (cells.every(cell => SEPARATOR_ROW.test(cell))) continue;

    const cell = cells[authorityColumn] ?? '';
    for (const match of cell.matchAll(/`([^`]+)`/g)) {
      const token = match[1].trim();
      if (!token.includes('/')) continue;
      // Relative fragments (`./settings`), API routes (`/sandbox/...`), prose with
      // spaces, and line-number references describe other entries rather than paths.
      if (token.startsWith('./') || token.startsWith('../') || token.startsWith('/')) continue;
      if (/\s/u.test(token)) continue;
      const withoutLineReference = token.replace(LINE_REFERENCE, '');
      for (const candidate of expandBraceAlternatives(withoutLineReference)) {
        paths.set(candidate, true);
      }
    }
  }

  if (authorityColumn === -1) {
    throw new Error(`docs/ARCHITECTURE.md: §5 table is missing the "${AUTHORITY_HEADER}" column`);
  }
  if (paths.size === 0) {
    throw new Error('docs/ARCHITECTURE.md: §5 table has no repository paths to verify');
  }
  return [...paths.keys()];
}

function wildcardToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replaceAll('*', '.*').replaceAll('?', '.')}$`);
}

function pathExists(rootDir, relativePath) {
  if (!/[*?]/.test(relativePath)) return existsSync(path.join(rootDir, relativePath));

  const directory = path.dirname(relativePath);
  let names;
  try {
    names = readdirSync(path.join(rootDir, directory));
  } catch {
    return false;
  }
  const matcher = wildcardToRegExp(path.basename(relativePath));
  return names.some(name => matcher.test(name));
}

export function checkArchitectureMap(rootDir) {
  const markdown = readFileSync(path.join(rootDir, 'docs', 'ARCHITECTURE.md'), 'utf8');
  const paths = extractAuthorityPaths(markdown);
  const missing = paths.filter(relativePath => !pathExists(rootDir, relativePath));
  return { ok: missing.length === 0, checked: paths.length, missing };
}

function main() {
  const root = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = checkArchitectureMap(root);
  if (!result.ok) {
    console.error('check-architecture-map: FAIL');
    console.error(`  ${result.missing.length} of ${result.checked} authoritative paths are missing:`);
    for (const relativePath of result.missing) console.error(`  - ${relativePath}`);
    process.exit(1);
  }
  console.log(`check-architecture-map: OK (${result.checked} authoritative paths in docs/ARCHITECTURE.md §5)`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}
