type MathFunction = (...args: number[]) => number;
type BinaryOperator = '+' | '-' | '*' | '/' | '^' | '<' | '<=' | '>' | '>=' | '==' | '!=';
type Token = { readonly kind: 'number' | 'identifier' | 'operator'; readonly text: string };
type Expr =
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'variable'; readonly name: string }
  | { readonly kind: 'unary'; readonly op: '+' | '-'; readonly operand: Expr }
  | { readonly kind: 'binary'; readonly op: BinaryOperator; readonly left: Expr; readonly right: Expr }
  | { readonly kind: 'conditional'; readonly test: Expr; readonly consequent: Expr; readonly alternate: Expr }
  | { readonly kind: 'call'; readonly fn: MathFunction; readonly args: readonly Expr[] };

const MAX_EXPR_LENGTH = 2048;
const MAX_PARSE_DEPTH = 64;
const MAX_EVAL_STEPS = 256;
const INVALID_EXPRESSION = Symbol('invalid expression');
const EVALUATION_LIMIT = Symbol('evaluation limit');
const FORBIDDEN_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const FUNCTIONS: Readonly<Record<string, MathFunction>> = {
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
  clamp: (x, min, max) => Math.min(Math.max(x, min), max),
  lerp: (a, b, t) => a + (b - a) * t,
  hypot: Math.hypot,
  round: Math.round,
  sign: Math.sign,
};
const PRECEDENCE: Readonly<Record<BinaryOperator, number>> = {
  '==': 1,
  '!=': 1,
  '<': 2,
  '<=': 2,
  '>': 2,
  '>=': 2,
  '+': 3,
  '-': 3,
  '*': 4,
  '/': 4,
  '^': 5,
};

function tokenize(expr: string): Token[] | null {
  const pattern = /\s+|((?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)|([A-Za-z_]\w*)|(<=|>=|==|!=|[+*/^(),?:<>-])/y;
  const tokens: Token[] = [];
  while (pattern.lastIndex < expr.length) {
    const match = pattern.exec(expr);
    if (!match) return null;
    if (match[1]) tokens.push({ kind: 'number', text: match[1] });
    if (match[2]) tokens.push({ kind: 'identifier', text: match[2] });
    if (match[3]) tokens.push({ kind: 'operator', text: match[3] });
  }
  return tokens;
}

function parseMathExpr(source: string): Expr | null {
  if (typeof source !== 'string' || source.length === 0 || source.length > MAX_EXPR_LENGTH) return null;
  const parsed = tokenize(source);
  if (!parsed?.length) return null;
  const tokens = parsed;
  let position = 0;

  function match(op: string): boolean {
    if (tokens[position]?.text !== op) return false;
    position++;
    return true;
  }

  function requireOp(op: string): void {
    if (!match(op)) throw INVALID_EXPRESSION;
  }

  function parsePrimary(depth: number): Expr {
    const token = tokens[position++];
    if (!token) throw INVALID_EXPRESSION;
    if (token.kind === 'number') {
      const value = Number(token.text);
      if (!Number.isFinite(value)) throw INVALID_EXPRESSION;
      return { kind: 'number', value };
    }
    const name = token.text;
    if (token.kind === 'identifier') {
      const key = name.toLowerCase();
      if (FORBIDDEN_NAMES.has(key)) throw INVALID_EXPRESSION;
      if (match('(')) {
        const fn = Object.hasOwn(FUNCTIONS, key) ? FUNCTIONS[key] : undefined;
        if (!fn) throw INVALID_EXPRESSION;
        const args: Expr[] = [];
        if (!match(')')) {
          do {
            args.push(parse(0, depth + 1));
          } while (match(','));
          requireOp(')');
        }
        return { kind: 'call', fn, args };
      }
      if (name === 'pi' || name === 'PI') return { kind: 'number', value: Math.PI };
      if (name === 'e' || name === 'E') return { kind: 'number', value: Math.E };
      return { kind: 'variable', name };
    }
    if (name === '(') {
      const result = parse(0, depth + 1);
      requireOp(')');
      return result;
    }
    if (name === '+' || name === '-') {
      // PlotNodeV2 binds unary signs more tightly than exponentiation.
      return { kind: 'unary', op: name, operand: parse(PRECEDENCE['^'] + 1, depth + 1) };
    }
    throw INVALID_EXPRESSION;
  }

  function parse(minPrecedence: number, depth: number): Expr {
    if (depth > MAX_PARSE_DEPTH) throw INVALID_EXPRESSION;
    let left = parsePrimary(depth);
    while (true) {
      const operator = tokens[position]?.text;
      if (!operator || !Object.hasOwn(PRECEDENCE, operator)) break;
      const op = operator as BinaryOperator;
      const precedence = PRECEDENCE[op];
      if (precedence < minPrecedence) break;
      position++;
      const right = parse(op === '^' ? precedence : precedence + 1, depth + 1);
      left = { kind: 'binary', op, left, right };
    }
    if (minPrecedence === 0 && match('?')) {
      const consequent = parse(0, depth + 1);
      requireOp(':');
      const alternate = parse(0, depth + 1);
      return { kind: 'conditional', test: left, consequent, alternate };
    }
    return left;
  }

  try {
    const result = parse(0, 1);
    return position === tokens.length ? result : null;
  } catch (error) {
    if (error === INVALID_EXPRESSION) return null;
    throw error;
  }
}

/** Check the grammar and parse limits without consulting variable values. */
export function isValidMathExpr(expr: string): boolean {
  return parseMathExpr(expr) !== null;
}

function evaluateBinary(op: BinaryOperator, left: number, right: number): number {
  if (Number.isNaN(left) || Number.isNaN(right)) return Number.NaN;
  switch (op) {
    case '+': return left + right;
    case '-': return left - right;
    case '*': return left * right;
    case '/': return right === 0 ? Number.NaN : left / right;
    case '^': return Math.pow(left, right);
    case '<': return Number(left < right);
    case '<=': return Number(left <= right);
    case '>': return Number(left > right);
    case '>=': return Number(left >= right);
    case '==': return Number(left === right);
    case '!=': return Number(left !== right);
  }
}

/** Evaluate one expression. Comparisons return 0 or 1. Invalid expressions return NaN. */
export function evaluateMathExpr(expr: string, vars: Readonly<Record<string, number>>): number {
  const ast = parseMathExpr(expr);
  if (!ast) return Number.NaN;
  const variables: Record<string, number> = Object.create(null);
  let steps = 0;

  function readVariable(name: string): number {
    if (!Object.hasOwn(variables, name)) {
      // Only identifiers accepted by the parser can enter this table. Ignore accessors and inherited values.
      const value: unknown = Object.getOwnPropertyDescriptor(vars, name)?.value;
      variables[name] = typeof value === 'number' ? value : Number.NaN;
    }
    return variables[name]!;
  }

  function evaluate(node: Expr): number {
    if (steps === MAX_EVAL_STEPS) throw EVALUATION_LIMIT;
    steps++;
    switch (node.kind) {
      case 'number': return node.value;
      case 'variable': return readVariable(node.name);
      case 'unary': {
        const value = evaluate(node.operand);
        return node.op === '-' ? -value : value;
      }
      case 'binary': return evaluateBinary(node.op, evaluate(node.left), evaluate(node.right));
      case 'conditional': {
        const test = evaluate(node.test);
        if (Number.isNaN(test)) return Number.NaN;
        return evaluate(test ? node.consequent : node.alternate);
      }
      case 'call': return node.fn(...node.args.map(evaluate));
    }
  }

  try {
    const result = evaluate(ast);
    return Number.isFinite(result) ? result : Number.NaN;
  } catch (error) {
    if (error === EVALUATION_LIMIT) return Number.NaN;
    throw error;
  }
}
