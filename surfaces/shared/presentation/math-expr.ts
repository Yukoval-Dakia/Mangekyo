// Safe recursive-descent math expression evaluator for PlotNodeV2.
// Zero eval() / new Function(). Supports arithmetic, ^, trig, exp/log, and named params.

type Token =
  | { readonly kind: 'num'; readonly value: number }
  | { readonly kind: 'id'; readonly value: string }
  | { readonly kind: 'op'; readonly value: string };

const MAX_EXPR_LENGTH = 2048;
const MAX_PARSE_DEPTH = 64;

const FUNCTIONS: Record<string, (...args: number[]) => number> = Object.assign(Object.create(null), {
  sin: Math.sin, cos: Math.cos, tan: Math.tan,
  asin: Math.asin, acos: Math.acos, atan: Math.atan,
  sqrt: Math.sqrt, abs: Math.abs, exp: Math.exp,
  ln: Math.log, log: Math.log10, floor: Math.floor, ceil: Math.ceil,
  min: Math.min, max: Math.max, pow: Math.pow,
});

function tokenize(expr: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i++;
    } else if (/[0-9.]/.test(ch)) {
      let end = i;
      while (end < expr.length && /[0-9.]/.test(expr[end]!)) end++;
      const value = Number(expr.slice(i, end));
      if (!Number.isFinite(value)) return null;
      tokens.push({ kind: 'num', value });
      i = end;
    } else if (/[A-Za-z_]/.test(ch)) {
      let end = i;
      while (end < expr.length && /[A-Za-z0-9_]/.test(expr[end]!)) end++;
      tokens.push({ kind: 'id', value: expr.slice(i, end) });
      i = end;
    } else if ('+-*/^(),'.includes(ch)) {
      tokens.push({ kind: 'op', value: ch });
      i++;
    } else {
      return null;
    }
  }
  return tokens;
}

export function evaluateMathExpr(expr: string, vars: Readonly<Record<string, number>>): number {
  if (typeof expr !== 'string' || !expr.length || expr.length > MAX_EXPR_LENGTH) return Number.NaN;
  const tokens = tokenize(expr);
  if (!tokens?.length) return Number.NaN;
  let pos = 0;
  let depth = 0;
  let overflow = false;

  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];
  const matchOp = (...ops: string[]) => {
    const tok = peek();
    if (tok?.kind === 'op' && ops.includes(tok.value)) return consume()!.value;
    return undefined;
  };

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
      for (let op = matchOp('+', '-'); !overflow && op; op = matchOp('+', '-')) {
        const right = parseMul();
        left = op === '+' ? left + right : left - right;
      }
      return left;
    });
  }

  function parseMul(): number {
    let left = parsePow();
    for (let op = matchOp('*', '/'); !overflow && op; op = matchOp('*', '/')) {
      const right = parsePow();
      left = op === '*' ? left * right : right === 0 ? Number.NaN : left / right;
    }
    return left;
  }

  function parsePow(): number {
    const base = parseUnary();
    return !overflow && matchOp('^') ? Math.pow(base, withDepth(parsePow)) : base;
  }

  function parseUnary(): number {
    const op = matchOp('+', '-');
    if (!op) return parsePrimary();
    const val = withDepth(parseUnary);
    return op === '-' ? -val : val;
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
      if (matchOp('(')) {
        const args: number[] = [];
        if (!matchOp(')')) {
          args.push(parseAdd());
          while (!overflow && matchOp(',')) args.push(parseAdd());
          matchOp(')');
        }
        const key = name.toLowerCase();
        const fn = Object.hasOwn(FUNCTIONS, key) ? FUNCTIONS[key] : undefined;
        return fn ? fn(...args) : Number.NaN;
      }
      if (name === 'pi' || name === 'PI') return Math.PI;
      if (name === 'e' || name === 'E') return Math.E;
      return Object.hasOwn(vars, name) ? vars[name]! : Number.NaN;
    }
    if (matchOp('(')) {
      const val = parseAdd();
      matchOp(')');
      return val;
    }
    return Number.NaN;
  }

  const out = parseAdd();
  return !overflow && pos === tokens.length && Number.isFinite(out) ? out : Number.NaN;
}
