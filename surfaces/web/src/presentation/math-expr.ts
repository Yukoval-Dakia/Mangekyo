// Safe recursive-descent math expression evaluator for PlotNodeV2.
// Zero eval() / new Function(). Supports arithmetic, ^, trig, exp/log, and named params.

type Token =
  | { readonly kind: 'num'; readonly value: number }
  | { readonly kind: 'id'; readonly value: string }
  | { readonly kind: 'op'; readonly value: string };

const MAX_EXPR_LENGTH = 2048;
const MAX_PARSE_DEPTH = 64;

const FUNCTIONS: Record<string, (...args: number[]) => number> = Object.assign(Object.create(null), {
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  sqrt: Math.sqrt,
  abs: Math.abs,
  exp: Math.exp,
  ln: Math.log,
  log: Math.log10,
  floor: Math.floor,
  ceil: Math.ceil,
  min: Math.min,
  max: Math.max,
  pow: Math.pow,
});

function tokenize(expr: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let end = i;
      while (end < expr.length && /[0-9.]/.test(expr[end]!)) end++;
      const value = Number(expr.slice(i, end));
      if (!Number.isFinite(value)) return null;
      tokens.push({ kind: 'num', value });
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i;
      while (end < expr.length && /[A-Za-z0-9_]/.test(expr[end]!)) end++;
      tokens.push({ kind: 'id', value: expr.slice(i, end) });
      i = end;
      continue;
    }
    if ('+-*/^(),'.includes(ch)) {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }
    return null;
  }
  return tokens;
}

export function evaluateMathExpr(expr: string, vars: Readonly<Record<string, number>>): number {
  if (typeof expr !== 'string' || expr.length === 0 || expr.length > MAX_EXPR_LENGTH) return Number.NaN;
  const tokens = tokenize(expr);
  if (!tokens || tokens.length === 0) return Number.NaN;
  let pos = 0;
  let depth = 0;
  let overflow = false;

  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function withDepth(fn: () => number): number {
    if (overflow || depth >= MAX_PARSE_DEPTH) {
      overflow = true;
      return Number.NaN;
    }
    depth++;
    const result = fn();
    depth--;
    return result;
  }

  function parseAdd(): number {
    return withDepth(() => {
      let left = parseMul();
      while (!overflow && peek()?.kind === 'op' && (peek()!.value === '+' || peek()!.value === '-')) {
        const op = consume()!.value;
        const right = parseMul();
        left = op === '+' ? left + right : left - right;
      }
      return left;
    });
  }

  function parseMul(): number {
    let left = parsePow();
    while (!overflow && peek()?.kind === 'op' && (peek()!.value === '*' || peek()!.value === '/')) {
      const op = consume()!.value;
      const right = parsePow();
      left = op === '*' ? left * right : right === 0 ? Number.NaN : left / right;
    }
    return left;
  }

  function parsePow(): number {
    const base = parseUnary();
    if (!overflow && peek()?.kind === 'op' && peek()!.value === '^') {
      consume();
      return Math.pow(base, withDepth(parsePow));
    }
    return base;
  }

  function parseUnary(): number {
    if (peek()?.kind === 'op' && (peek()!.value === '+' || peek()!.value === '-')) {
      const op = consume()!.value;
      const val = withDepth(parseUnary);
      return op === '-' ? -val : val;
    }
    return parsePrimary();
  }

  function parsePrimary(): number {
    if (overflow) return Number.NaN;
    const tok = peek();
    if (!tok) return Number.NaN;
    if (tok.kind === 'num') {
      consume();
      return tok.value;
    }
    if (tok.kind === 'id') {
      consume();
      const name = tok.value;
      if (peek()?.kind === 'op' && peek()!.value === '(') {
        consume();
        const args: number[] = [];
        if (!(peek()?.kind === 'op' && peek()!.value === ')')) {
          args.push(parseAdd());
          while (!overflow && peek()?.kind === 'op' && peek()!.value === ',') {
            consume();
            args.push(parseAdd());
          }
        }
        if (peek()?.kind === 'op' && peek()!.value === ')') consume();
        const key = name.toLowerCase();
        const fn = Object.hasOwn(FUNCTIONS, key) ? FUNCTIONS[key] : undefined;
        return fn ? fn(...args) : Number.NaN;
      }
      if (name === 'pi' || name === 'PI') return Math.PI;
      if (name === 'e' || name === 'E') return Math.E;
      return Object.hasOwn(vars, name) ? vars[name]! : Number.NaN;
    }
    if (tok.kind === 'op' && tok.value === '(') {
      consume();
      const val = parseAdd();
      if (peek()?.kind === 'op' && peek()!.value === ')') consume();
      return val;
    }
    return Number.NaN;
  }

  const out = parseAdd();
  return !overflow && pos === tokens.length && Number.isFinite(out) ? out : Number.NaN;
}
