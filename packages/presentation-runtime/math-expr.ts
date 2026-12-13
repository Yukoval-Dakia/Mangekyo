// PlotNodeV2 and mkx share a numeric language. Boolean results are 0 or 1.
const MAX_EXPR_LENGTH = 2048;
const MAX_PARSE_DEPTH = 64;
const MAX_STEPS = 256;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);

type Operation = (...args: number[]) => number;
const FUNCTIONS: Record<string, Operation> = Object.assign(Object.create(null), {
  sin: Math.sin, cos: Math.cos, tan: Math.tan,
  asin: Math.asin, acos: Math.acos, atan: Math.atan, atan2: Math.atan2,
  sqrt: Math.sqrt, abs: Math.abs, exp: Math.exp,
  ln: Math.log, log: Math.log10, log10: Math.log10, floor: Math.floor, ceil: Math.ceil,
  min: Math.min, max: Math.max, pow: Math.pow, hypot: Math.hypot, round: Math.round, sign: Math.sign,
  clamp: (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x)),
  lerp: (a: number, b: number, t: number) => a + (b - a) * t,
});

const PRECEDENCE = new Map([
  ['||', 1], ['&&', 2], ['==', 3], ['!=', 3],
  ['<', 4], ['<=', 4], ['>', 4], ['>=', 4],
  ['+', 5], ['-', 5], ['*', 6], ['/', 6], ['%', 6], ['^', 7],
]);

type Expr =
  | { kind: 'number'; value: number }
  | { kind: 'variable'; name: string }
  | { kind: 'call'; fn: Operation; args: Expr[] }
  | { kind: 'unary'; op: string; arg: Expr }
  | { kind: 'binary'; op: string; left: Expr; right: Expr }
  | { kind: 'conditional'; test: Expr; yes: Expr; no: Expr };

function invalid(): never {
  throw new SyntaxError('Invalid or out-of-bounds math expression');
}

export class MathExpressionBudgetExceeded extends SyntaxError {
  constructor() {
    super('Invalid or out-of-bounds math expression');
  }
}

function finite(value: number): number {
  return Number.isFinite(value) ? value : invalid();
}

function parse(expr: string): Expr {
  if (typeof expr !== 'string') invalid();
  if (expr.length > MAX_EXPR_LENGTH) throw new MathExpressionBudgetExceeded();
  const tokens = expr.match(/(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|[A-Za-z_]\w*|<=|>=|==|!=|&&|\|\||\S/g) ?? [];
  let pos = 0;
  function take(token: string): boolean {
    if (tokens[pos] !== token) return false;
    pos++;
    return true;
  }

  function primary(depth: number): Expr {
    const token = tokens[pos++];
    if (!token || RESERVED.has(token)) invalid();
    if (token === '(') {
      const inner = expression(depth + 1);
      if (!take(')')) invalid();
      return inner;
    }
    if (token === '+' || token === '-' || token === '!') {
      // Preserve PlotNodeV2's unary precedence, including (-x)^2 for -x^2.
      return { kind: 'unary', op: token, arg: expression(depth + 1, 8) };
    }
    if (/^[\d.]/.test(token)) return { kind: 'number', value: finite(Number(token)) };
    if (!/^[A-Za-z_]/.test(token)) invalid();
    if (take('(')) {
      const name = token.toLowerCase();
      const fn = FUNCTIONS[name];
      if (!fn) invalid();
      const args = [expression(depth + 1)];
      while (take(',')) args.push(expression(depth + 1));
      if (!take(')') || (!['min', 'max', 'hypot'].includes(name) && args.length !== fn.length)) invalid();
      return { kind: 'call', fn, args };
    }
    if (token === 'pi' || token === 'PI') return { kind: 'number', value: Math.PI };
    if (token === 'e' || token === 'E') return { kind: 'number', value: Math.E };
    return { kind: 'variable', name: token };
  }

  function expression(depth: number, min = 0): Expr {
    if (depth > MAX_PARSE_DEPTH) throw new MathExpressionBudgetExceeded();
    let left = primary(depth);
    while (pos < tokens.length) {
      const op = tokens[pos]!;
      const precedence = PRECEDENCE.get(op);
      if (precedence === undefined || precedence < min) break;
      pos++;
      const right = expression(depth + 1, op === '^' ? precedence : precedence + 1);
      left = { kind: 'binary', op, left, right };
    }
    if (min === 0 && take('?')) {
      const yes = expression(depth + 1);
      if (!take(':')) invalid();
      return { kind: 'conditional', test: left, yes, no: expression(depth + 1) };
    }
    return left;
  }

  const tree = expression(0);
  if (pos !== tokens.length) invalid();
  return tree;
}

function binary(op: string, a: number, b: number): number {
  switch (op) {
    case '+': return a + b;
    case '-': return a - b;
    case '*': return a * b;
    case '/': return a / b;
    case '%': return a % b;
    case '^': return a ** b;
    case '<': return Number(a < b);
    case '<=': return Number(a <= b);
    case '>': return Number(a > b);
    case '>=': return Number(a >= b);
    case '==': return Number(a === b);
    case '!=': return Number(a !== b);
    default: return invalid();
  }
}

/** Syntax only. Dynamic variables and the executed branch are resolved at evaluation time. */
export function isMathExpr(expr: string): boolean {
  try {
    parse(expr);
    return true;
  } catch {
    return false;
  }
}

function evaluateTree(tree: Expr, vars: Readonly<Record<string, number>>): number {
  const values: Record<string, number> = Object.create(null);
  let steps = 0;
  function visit(node: Expr): number {
    if (++steps > MAX_STEPS) invalid();
    switch (node.kind) {
      case 'number': return node.value;
      case 'variable': {
        // Copy only referenced own data properties. Never invoke accessors.
        const key = node.name;
        if (!Object.hasOwn(values, key)) values[key] = finite(Object.getOwnPropertyDescriptor(vars, key)?.value);
        return values[key]!;
      }
      case 'call': return finite(node.fn(...node.args.map(visit)));
      case 'conditional': return visit(node.test) ? visit(node.yes) : visit(node.no);
      case 'unary': {
        const value = visit(node.arg);
        return node.op === '!' ? Number(!value) : node.op === '-' ? -value : value;
      }
      case 'binary': {
        const left = visit(node.left);
        if (node.op === '&&') return Number(Boolean(left && visit(node.right)));
        if (node.op === '||') return Number(Boolean(left || visit(node.right)));
        return finite(binary(node.op, left, visit(node.right)));
      }
    }
  }

  try {
    return visit(tree);
  } catch {
    return Number.NaN;
  }
}

export function evaluateMathExpr(expr: string, vars: Readonly<Record<string, number>>): number {
  try {
    return evaluateTree(parse(expr), vars);
  } catch {
    return Number.NaN;
  }
}

/** Compile once and reject over-budget or undeclared branches before evaluation. */
export function compileAssessmentMathExpr(expr: string, variables: readonly string[]) {
  const tree = parse(expr);
  const names = new Set(variables);
  const pending = [tree];
  let steps = 0;
  const references = new Set<string>();
  while (pending.length) {
    const node = pending.pop()!;
    if (++steps > MAX_STEPS) throw new MathExpressionBudgetExceeded();
    if (node.kind === 'variable') references.add(node.name);
    switch (node.kind) {
      case 'call': pending.push(...node.args); break;
      case 'unary': pending.push(node.arg); break;
      case 'binary': pending.push(node.left, node.right); break;
      case 'conditional': pending.push(node.test, node.yes, node.no); break;
    }
  }
  if ([...references].some(name => !names.has(name))) invalid();
  const evaluate = (vars: Readonly<Record<string, number>>) => evaluateTree(tree, vars);
  return Object.assign(evaluate, { references: [...references] as readonly string[] });
}
