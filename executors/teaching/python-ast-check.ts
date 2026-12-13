import { tmpdir } from 'node:os';
import { cleanEnv, runBoundedProcess } from '@mangekyo/executor-code-sandbox';
import { isRecord } from '@mangekyo/kernel';
import { evaluateMathExpr } from '@mangekyo/presentation-runtime/math-expr';

export type PythonCheckVerifier = (expression: string, signal?: AbortSignal) => Promise<{
  readonly ran: boolean; readonly passed?: boolean; readonly detail?: string;
}>;

const PYTHON_TIMEOUT_MS = 3_000, PYTHON_MAX_BUFFER = 16 * 1024, PYTHON_MAX_EXPR_LENGTH = 2_000;
const PYTHON_RLIMITS = { cpuSec: 2, memoryMb: 512, nofile: 64, fileBytes: 0 } as const;

const PY_AST_RUNNER = `
import ast, decimal, fractions, json, math, statistics, sys

try:
    import resource
    try:
        resource.setrlimit(resource.RLIMIT_AS, (512 * 1024 * 1024, 512 * 1024 * 1024))
    except (ValueError, OSError):
        resource.setrlimit(resource.RLIMIT_DATA, (256 * 1024 * 1024, 256 * 1024 * 1024))
except Exception:
    pass

MAX_INT_BITS = 8192
MAX_SEQ_REPEAT = 1024
MAX_RANGE_LENGTH = 1024
MAX_POW_EXPONENT = 1000
MAX_SHIFT = 256
MAX_NODES = 256
MAX_DEPTH = 24

def _check_bits(value):
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        if value.bit_length() > MAX_INT_BITS:
            raise ValueError('Numeric result too large')
        return value
    if isinstance(value, fractions.Fraction):
        if value.numerator.bit_length() > MAX_INT_BITS or value.denominator.bit_length() > MAX_INT_BITS:
            raise ValueError('Numeric result too large')
    return value

def _safe_pow(base, exp, mod=None):
    if mod is None and isinstance(exp, int) and not isinstance(exp, bool) and abs(exp) > MAX_POW_EXPONENT:
        raise ValueError('Exponent too large')
    if (mod is None and isinstance(exp, int) and exp > 0 and isinstance(base, int)
            and not isinstance(base, bool) and abs(base) > 1):
        if exp * abs(base).bit_length() > MAX_INT_BITS * 2:
            raise ValueError('Power result too large')
    result = pow(base, exp) if mod is None else pow(base, exp, mod)
    return _check_bits(result)

def _safe_mult(left, right):
    if isinstance(left, (str, list, tuple)) or isinstance(right, (str, list, tuple)):
        if isinstance(right, (int, bool)) and isinstance(left, (str, list, tuple)):
            seq, count = left, int(right)
        elif isinstance(left, (int, bool)) and isinstance(right, (str, list, tuple)):
            seq, count = right, int(left)
        else:
            seq, count = None, 0
        if seq is not None and len(seq) * max(count, 0) > MAX_SEQ_REPEAT:
            raise ValueError('Sequence repetition too large')
    return _check_bits(left * right)

def _safe_lshift(value, count):
    if isinstance(count, int) and count > MAX_SHIFT:
        raise ValueError('Shift too large')
    if isinstance(value, int) and isinstance(count, int) and count >= 0:
        if value.bit_length() + count > MAX_INT_BITS * 2:
            raise ValueError('Shift result too large')
    return _check_bits(value << count)

def _safe_range(*args):
    span = range(*args)
    if len(span) > MAX_RANGE_LENGTH:
        raise ValueError('Range too long')
    return span

def _safe_factorial(n):
    if not isinstance(n, int) or isinstance(n, bool) or n < 0 or n > 4096:
        raise ValueError('factorial argument out of range')
    return _check_bits(math.factorial(n))

def _safe_comb(n, k):
    if not isinstance(n, int) or isinstance(n, bool) or n > 100_000:
        raise ValueError('comb argument out of range')
    return _check_bits(math.comb(n, k))

def _safe_perm(n, k=None):
    if not isinstance(n, int) or isinstance(n, bool) or n > 4096:
        raise ValueError('perm argument out of range')
    return _check_bits(math.perm(n) if k is None else math.perm(n, k))

def _safe_stat(fn, values):
    items = list(values)
    if len(items) > MAX_RANGE_LENGTH:
        raise ValueError('Sequence too long')
    return fn(items)

ALLOWED_NAMES = {
    'abs': abs, 'min': min, 'max': max, 'sum': sum, 'round': round, 'len': len,
    'range': _safe_range, 'all': all, 'any': any, 'sorted': sorted, 'pow': _safe_pow,
    'enumerate': enumerate, 'zip': zip, 'map': map, 'filter': filter,
    'int': int, 'float': float, 'str': str, 'bool': bool,
    'tuple': tuple, 'list': list, 'set': set, 'dict': dict,
    'True': True, 'False': False, 'None': None,
    'Fraction': fractions.Fraction, 'Decimal': decimal.Decimal,
    'sqrt': math.sqrt, 'sin': math.sin, 'cos': math.cos, 'tan': math.tan,
    'asin': math.asin, 'acos': math.acos, 'atan': math.atan, 'atan2': math.atan2,
    'log': math.log, 'log10': math.log10, 'log2': math.log2, 'exp': math.exp,
    'floor': math.floor, 'ceil': math.ceil, 'gcd': math.gcd, 'lcm': math.lcm,
    'comb': _safe_comb, 'perm': _safe_perm, 'factorial': _safe_factorial,
    'isclose': math.isclose, 'isfinite': math.isfinite,
    'mean': lambda v: _safe_stat(statistics.mean, v), 'median': lambda v: _safe_stat(statistics.median, v),
    'pi': math.pi, 'e': math.e, 'tau': math.tau, 'inf': math.inf,
}
SAFE_ATTRS = {
    'numerator', 'denominator', 'real', 'imag', 'conjugate',
    'limit_denominator', 'quantize', 'as_integer_ratio', 'is_finite', 'is_nan',
}
SAFE_OPS = (
    ast.Add, ast.Sub, ast.Mult, ast.Div, ast.FloorDiv, ast.Mod, ast.Pow,
    ast.LShift, ast.RShift, ast.BitOr, ast.BitXor, ast.BitAnd,
    ast.UAdd, ast.USub, ast.Not, ast.Invert, ast.And, ast.Or,
    ast.Eq, ast.NotEq, ast.Lt, ast.LtE, ast.Gt, ast.GtE, ast.Is, ast.IsNot, ast.In, ast.NotIn,
)

def bind_target(target, bound):
    if isinstance(target, ast.Name):
        if target.id.startswith('_') or target.id in ALLOWED_NAMES:
            raise ValueError(f'Forbidden target name: {target.id}')
        bound.add(target.id)
    elif isinstance(target, (ast.Tuple, ast.List)):
        for elt in target.elts:
            bind_target(elt, bound)
    else:
        raise ValueError(f'Forbidden comprehension target: {type(target).__name__}')

def validate(node, bound, depth):
    if depth > MAX_DEPTH:
        raise ValueError('Expression nesting too deep')
    if isinstance(node, ast.Expression):
        validate(node.body, bound, depth + 1)
    elif isinstance(node, ast.Constant):
        if not isinstance(node.value, (int, float, complex, str, bool, type(None))):
            raise ValueError(f'Forbidden constant type: {type(node.value).__name__}')
    elif isinstance(node, ast.Name):
        if not isinstance(node.ctx, ast.Load) or node.id.startswith('_'):
            raise ValueError(f'Forbidden name: {node.id}')
        if node.id not in ALLOWED_NAMES and node.id not in bound:
            raise ValueError(f'Unknown identifier: {node.id}')
    elif isinstance(node, ast.Attribute):
        if not isinstance(node.ctx, ast.Load) or node.attr.startswith('_') or node.attr not in SAFE_ATTRS:
            raise ValueError(f'Forbidden attribute: {node.attr}')
        validate(node.value, bound, depth + 1)
    elif isinstance(node, (ast.Tuple, ast.List, ast.Set)):
        if hasattr(node, 'ctx') and not isinstance(node.ctx, ast.Load):
            raise ValueError('Invalid container context')
        for elt in node.elts:
            validate(elt, bound, depth + 1)
    elif isinstance(node, ast.Dict):
        for k in node.keys:
            if k is None:
                raise ValueError('Dict unpacking forbidden')
            validate(k, bound, depth + 1)
        for v in node.values:
            validate(v, bound, depth + 1)
    elif isinstance(node, ast.Subscript):
        if not isinstance(node.ctx, ast.Load):
            raise ValueError('Invalid subscript context')
        validate(node.value, bound, depth + 1)
        validate(node.slice, bound, depth + 1)
    elif isinstance(node, ast.Slice):
        for part in (node.lower, node.upper, node.step):
            if part is not None:
                validate(part, bound, depth + 1)
    elif isinstance(node, ast.UnaryOp):
        if not isinstance(node.op, SAFE_OPS):
            raise ValueError(f'Forbidden op: {type(node.op).__name__}')
        validate(node.operand, bound, depth + 1)
    elif isinstance(node, ast.BinOp):
        if not isinstance(node.op, SAFE_OPS):
            raise ValueError(f'Forbidden op: {type(node.op).__name__}')
        validate(node.left, bound, depth + 1)
        validate(node.right, bound, depth + 1)
    elif isinstance(node, ast.BoolOp):
        if not isinstance(node.op, SAFE_OPS):
            raise ValueError(f'Forbidden op: {type(node.op).__name__}')
        for v in node.values:
            validate(v, bound, depth + 1)
    elif isinstance(node, ast.Compare):
        if not all(isinstance(op, SAFE_OPS) for op in node.ops):
            raise ValueError('Forbidden compare op')
        validate(node.left, bound, depth + 1)
        for c in node.comparators:
            validate(c, bound, depth + 1)
    elif isinstance(node, ast.IfExp):
        validate(node.test, bound, depth + 1)
        validate(node.body, bound, depth + 1)
        validate(node.orelse, bound, depth + 1)
    elif isinstance(node, ast.Call):
        validate(node.func, bound, depth + 1)
        for a in node.args:
            validate(a, bound, depth + 1)
        for kw in node.keywords:
            if kw.arg is None or kw.arg.startswith('_'):
                raise ValueError('Forbidden keyword argument')
            validate(kw.value, bound, depth + 1)
    elif isinstance(node, ast.Starred):
        if not isinstance(node.ctx, ast.Load):
            raise ValueError('Invalid starred context')
        validate(node.value, bound, depth + 1)
    elif isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
        inner = set(bound)
        for gen in node.generators:
            if gen.is_async:
                raise ValueError('Async comprehension forbidden')
            validate(gen.iter, inner, depth + 1)
            bind_target(gen.target, inner)
            for cond in gen.ifs:
                validate(cond, inner, depth + 1)
        if isinstance(node, ast.DictComp):
            validate(node.key, inner, depth + 1)
            validate(node.value, inner, depth + 1)
        else:
            validate(node.elt, inner, depth + 1)
    else:
        raise ValueError(f'Forbidden AST node: {type(node).__name__}')

class SafetyRewrite(ast.NodeTransformer):
    def visit_BinOp(self, node):
        self.generic_visit(node)
        helper = '_safe_pow' if isinstance(node.op, ast.Pow) else '_safe_mult' if isinstance(node.op, ast.Mult) else '_safe_lshift' if isinstance(node.op, ast.LShift) else None
        if helper is None:
            return node
        return ast.copy_location(ast.Call(func=ast.Name(id=helper, ctx=ast.Load()), args=[node.left, node.right], keywords=[]), node)

try:
    expr = sys.argv[1]
    tree = ast.parse(expr, mode='eval')
    validate(tree, set(), 0)
    if sum(1 for _ in ast.walk(tree)) > MAX_NODES:
        raise ValueError('Expression too complex')
    safe_env = {**ALLOWED_NAMES, '_safe_pow': _safe_pow, '_safe_mult': _safe_mult, '_safe_lshift': _safe_lshift}
    tree = ast.fix_missing_locations(SafetyRewrite().visit(tree))
    val = eval(compile(tree, '<check>', 'eval'), {'__builtins__': {}, **safe_env})
    print(json.dumps({'ran': True, 'passed': bool(val) if isinstance(val, bool) else False}))
except Exception as err:
    print(json.dumps({'ran': False, 'detail': f'{type(err).__name__}: {err}'[:240]}))
`.trim();

const numericFunctions = new Set([
  'abs', 'round', 'pow', 'Fraction', 'Decimal', 'sqrt', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2',
  'log', 'log10', 'log2', 'exp', 'floor', 'ceil', 'gcd', 'lcm', 'comb', 'perm', 'factorial', 'isclose', 'isfinite',
  'mean', 'median', 'solve', 'Eq',
]);

// 只筛掉出题时明显的占位式。语法、可用函数和资源限制仍由隔离的 AST 验算器检查。
export function hasPythonCalculation(expression: string): boolean {
  if (/^True\s+or\b/.test(expression)) return false;
  // 字符串、注释里的算式和科学计数法中的正负号都不算运算。
  const code = expression
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#.*$/gm, ' ')
    .replace(/(\d\.?)[eE][+-]?\d+/g, '$1')
    .replace(/\b(?:True|False|None|not|and|or|in|is)\b/g, ',');
  if (/[\w.)\]}]\s*(?:[+*/%&|^-]|<<|>>)/.test(code)) return true;
  if (/\b(?:pi|tau|e|inf|math\.\w+)\b/.test(code)) return true;
  for (const [name] of code.matchAll(/\b[a-zA-Z_]\w*(?=\s*\()/g)) {
    if (numericFunctions.has(name)) return true;
  }
  if (/\bint\s*\([^)]*,\s*[+-]?\d/.test(code)) return true;
  if (/\blen\s*\(/.test(code) && (/\d/.test(code) || /\blen\s*\([\s\S]*\blen\s*\(/.test(code))) return true;
  return /\d/.test(code) && /\b(?:sum|min|max|range|sorted|set|for)\b/.test(code);
}

/** Run an arithmetic/logic verification expression inside an isolated Python AST sandbox. */
export async function runIsolatedPythonCheck(
  expression: string,
  signal?: AbortSignal,
): Promise<{ readonly ran: boolean; readonly passed?: boolean; readonly detail?: string }> {
  const expr = expression.trim();
  if (!expr) return { ran: false, detail: '空的 Python 验算表达式。' };
  if (expr.length > PYTHON_MAX_EXPR_LENGTH) return { ran: false, detail: 'Python 验算表达式过长。' };
  if (signal?.aborted) return { ran: false, detail: 'Python 验算已取消。' };

  try {
    const outcome = await runBoundedProcess({
      command: 'python3', args: ['-I', '-B', '-S', '-X', 'utf8', '-c', PY_AST_RUNNER, expr],
      cwd: tmpdir(), env: cleanEnv(tmpdir()), timeoutMs: PYTHON_TIMEOUT_MS,
      maxStdoutBytes: PYTHON_MAX_BUFFER, maxStderrBytes: PYTHON_MAX_BUFFER,
      rlimits: PYTHON_RLIMITS, ...(signal ? { signal } : {}),
    });
    if (outcome.kind === 'aborted' || signal?.aborted) return { ran: false, detail: 'Python 验算已取消。' };
    if (outcome.kind === 'timeout') return { ran: false, detail: 'Python 验算超时。' };
    if (outcome.kind !== 'exit' || outcome.exitCode !== 0) {
      return { ran: false, detail: (outcome.stderr.trim() || 'Python 验算进程异常。').slice(0, 240) };
    }
    const parsed: unknown = JSON.parse(outcome.stdout.trim());
    if (!isRecord(parsed)) return { ran: false, detail: 'Python 验算输出格式无效。' };
    if (parsed.ran === true && typeof parsed.passed === 'boolean') return { ran: true, passed: parsed.passed };
    return { ran: false, detail: typeof parsed.detail === 'string' && parsed.detail.trim() ? parsed.detail.trim() : 'Python 验算未通过执行。' };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Python 验算进程异常。';
    return { ran: false, detail: message.slice(0, 240) };
  }
}

function stripOuterParens(value: string): string {
  let out = value.trim();
  while (out.startsWith('(') && out.endsWith(')')) {
    let depth = 0, wrapsAll = true;
    for (let i = 0; i < out.length; i++) {
      if (out[i] === '(') depth++;
      else if (out[i] === ')') depth--;
      if (depth === 0 && i < out.length - 1) { wrapsAll = false; break; }
    }
    if (!wrapsAll || depth !== 0) break;
    out = out.slice(1, -1).trim();
  }
  return out;
}

const SUPERSCRIPT_EXPONENTS: Readonly<Record<string, string>> = {
  '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
  '⁺': '+', '⁻': '-', '⁽': '(', '⁾': ')', 'ⁿ': 'n', 'ⁱ': 'i',
};

/** Preserve Unicode superscript powers before NFKC flattens them into adjacent digits or minus signs. */
export function preserveUnicodeExponents(raw: string): string {
  return raw.replace(/\^?([⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁽⁾ⁿⁱ]+)/gu, (_, run: string) => {
    const mapped = [...run].map(ch => SUPERSCRIPT_EXPONENTS[ch] ?? ch).join('');
    if (/^[+-]?\d+$|^[A-Za-z]$/u.test(mapped) || stripOuterParens(mapped) !== mapped) return `^${mapped}`;
    return `^(${mapped})`;
  });
}

function normalizeAnswer(raw: string): string {
  let text = preserveUnicodeExponents(raw).normalize('NFKC').trim().replace(/−/gu, '-')
    .replace(/\$\$|\\\[|\\\]|\\\(|\\\)|\$/gu, '').replace(/\\(?:left|right)(?:\.|(?![A-Za-z]))/gu, '');
  for (let i = 0; i < 5; i++) {
    const next = text
      .replace(/\\(?:text|mathrm)\{([^{}]*)\}/gu, '$1')
      .replace(/\\sqrt\{([^{}]+)\}/gu, 'sqrt($1)')
      .replace(/\\(?:d|t)?frac\{([^{}]+)\}\{([^{}]+)\}/gu, (_, num: string, den: string) => {
        const cn = num.trim(), cd = den.trim();
        const simple = (p: string) => /^[+-]?[A-Za-z0-9.]+$/u.test(p);
        return `(${simple(cn) ? cn : `(${cn})`}/${simple(cd) ? cd : `(${cd})`})`;
      });
    if (next === text) break;
    text = next;
  }
  return text.replace(/\s+/gu, ' ').trim().replace(/\s*([=,;:/()+\-])\s*/gu, '$1');
}

export function normalizeScientificNotation(raw: string): string {
  return raw.trim()
    .replace(/\s*(?:×|\*|·|\\times)\s*10\s*\^\s*(?:\{\s*([+-]?\d+)\s*\}|([+-]?\d+))$/u, (_, b: string | undefined, bare: string | undefined) => `e${b ?? bare}`)
    .replace(/^([+-]?)10\s*\^\s*(?:\{\s*([+-]?\d+)\s*\}|([+-]?\d+))$/u, (_, sign: string, b: string | undefined, bare: string | undefined) => `${sign}1e${b ?? bare}`);
}

function parseNumericAnswer(normalized: string): number | null {
  const candidate = normalizeScientificNotation(stripOuterParens(normalized));
  if (!candidate) return null;
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u.test(candidate)) {
    const num = Number(candidate);
    return Number.isFinite(num) ? num : null;
  }
  const frac = /^([+-]?(?:\d+\.?\d*|\.\d+))\/([+-]?(?:\d+\.?\d*|\.\d+))$/u.exec(candidate);
  if (!frac?.[1] || !frac[2]) return null;
  const n = Number(frac[1]), d = Number(frac[2]);
  const ratio = Number.isFinite(n) && Number.isFinite(d) && d !== 0 ? n / d : Number.NaN;
  return Number.isFinite(ratio) ? ratio : null;
}

const numbersEquivalent = (left: number, right: number) =>
  left === right || Math.abs(left - right) <= 1e-5 * Math.max(Math.abs(left), Math.abs(right));

type Exact = { readonly numerator: bigint; readonly denominator: bigint };
const decimalSpelling = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

function decimalExact(raw: string): Exact | null {
  const match = decimalSpelling.exec(raw.trim());
  if (!match) return null;
  const [, sign = '', integer = '', fraction, leading = '', exponent = ''] = match;
  const digits = integer + (fraction ?? leading);
  const shift = Number(exponent || 0) - (fraction ?? leading).length;
  if (!digits || !Number.isSafeInteger(shift) || Math.abs(shift) > 512 || digits.replace(/^0+/, '').length > 512) return null;
  const coefficient = BigInt((sign === '-' ? '-' : '') + digits);
  return shift >= 0 ? { numerator: coefficient * 10n ** BigInt(shift), denominator: 1n } : { numerator: coefficient, denominator: 10n ** BigInt(-shift) };
}

function exactRational(raw: string): Exact | null {
  const normalized = stripOuterParens(preserveUnicodeExponents(raw).normalize('NFKC').replace(/−/gu, '-'));
  const [left, right, extra] = normalizeScientificNotation(normalized).split('/');
  if (left === undefined || extra !== undefined) return null;
  const numerator = decimalExact(stripOuterParens(left.trim()));
  const denominator = right === undefined ? { numerator: 1n, denominator: 1n } : decimalExact(stripOuterParens(right.trim()));
  if (!numerator || !denominator || denominator.numerator === 0n) return null;
  const value = { numerator: numerator.numerator * denominator.denominator, denominator: numerator.denominator * denominator.numerator };
  return value.denominator < 0n ? { numerator: -value.numerator, denominator: -value.denominator } : value;
}

const sameExact = (left: Exact, right: Exact) => left.numerator * right.denominator === right.numerator * left.denominator;

function atomsEquivalent(left: string, right: string): boolean {
  const a = stripOuterParens(left), b = stripOuterParens(right);
  if (a === b) return true;
  const leftAssignment = /^([^=]+)=([^=]+)$/u.exec(a), rightAssignment = /^([^=]+)=([^=]+)$/u.exec(b);
  if (leftAssignment?.[1] && leftAssignment[1] === rightAssignment?.[1] && leftAssignment[2] && rightAssignment[2])
    return atomsEquivalent(leftAssignment[2], rightAssignment[2]);
  const x = exactRational(a), y = exactRational(b);
  return x !== null && y !== null && sameExact(x, y);
}

function setMembers(value: string): readonly string[] | null {
  if (/^(?:∅|\\(?:emptyset|varnothing))$/u.test(value)) return [];
  const trimmed = value.replace(/\\([{}])/gu, '$1').replace(/^set\s*(?=\{)/iu, '');
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  const contents = trimmed.slice(1, -1).trim().replace(/\^\{\s*([+-]?\d+)\s*\}/gu, '^$1');
  const members = contents ? contents.split(/[,;，、]/u).map(member => member.trim()) : [];
  if (members.length > 64 || members.some(member => !member || /[{}]/u.test(member))) return null;
  return members.filter((member, i) => !members.slice(0, i).some(prior => atomsEquivalent(member, prior)));
}

type Endpoint = Exact | 'negative-infinity' | 'positive-infinity';
type Interval = { readonly min: Endpoint; readonly max: Endpoint; readonly includeMin: boolean; readonly includeMax: boolean };

function endpoint(value: string): Endpoint | null {
  if (/^\+?(?:∞|\\infty|infinity|inf)$/iu.test(value)) return 'positive-infinity';
  if (/^[-−](?:∞|\\infty|infinity|inf)$/iu.test(value)) return 'negative-infinity';
  return exactRational(stripOuterParens(value));
}

function compareEndpoints(left: Endpoint, right: Endpoint): number {
  if (left === right) return 0;
  if (left === 'negative-infinity' || right === 'positive-infinity') return -1;
  if (left === 'positive-infinity' || right === 'negative-infinity') return 1;
  if (sameExact(left, right)) return 0;
  return left.numerator * right.denominator < right.numerator * left.denominator ? -1 : 1;
}

function intervals(value: string): readonly Interval[] | null {
  const pieces = value.replace(/^interval\s*(?=[[(])/iu, '').split(/\s*(?:∪|\\cup)\s*/u);
  if (pieces.length > 64) return null;
  const parsed: Interval[] = [];
  for (const piece of pieces) {
    const match = intervalPiece.exec(piece);
    if (!match) return null;
    const min = endpoint(match[2]?.trim() ?? ''), max = endpoint(match[3]?.trim() ?? '');
    const includeMin = match[1] === '[', includeMax = match[4] === ']';
    if (min === null || max === null) return null;
    const order = compareEndpoints(min, max);
    if (order > 0 || (order === 0 && (!includeMin || !includeMax)) ||
        (min === 'negative-infinity' && includeMin) || (max === 'positive-infinity' && includeMax)) return null;
    parsed.push({ min, max, includeMin, includeMax });
  }
  parsed.sort((a, b) => compareEndpoints(a.min, b.min) || Number(b.includeMin) - Number(a.includeMin));
  const merged: Interval[] = [];
  for (const next of parsed) {
    const prior = merged.at(-1);
    if (!prior) {
      merged.push(next);
      continue;
    }
    const meets = compareEndpoints(next.min, prior.max);
    const extendsTo = compareEndpoints(next.max, prior.max);
    if (meets > 0 || (meets === 0 && !prior.includeMax && !next.includeMin)) {
      merged.push(next);
    } else if (extendsTo > 0 || (extendsTo === 0 && next.includeMax)) {
      merged[merged.length - 1] = { ...prior, max: next.max, includeMax: next.includeMax };
    }
  }
  return merged;
}

const intervalPiece = /^(\[|\()\s*([^,]+),([^,]+?)\s*(\]|\))$/u;

function invalidNumericInterval(value: string, parsed: readonly Interval[] | null): boolean {
  if (parsed) return false;
  const hasIntervalPrefix = /^interval\s*(?=[[(])/iu.test(value);
  const pieces = value.replace(/^interval\s*(?=[[(])/iu, '').split(/\s*(?:∪|\\cup)\s*/u);
  let explicitInterval = hasIntervalPrefix || pieces.length > 1;
  for (const piece of pieces) {
    const match = intervalPiece.exec(piece);
    if (!match) return false;
    const min = endpoint(match[2]!.trim()), max = endpoint(match[3]!.trim());
    if (min === null || max === null) return false;
    if (match[1] === '[' || match[4] === ']' || typeof min === 'string' || typeof max === 'string') {
      explicitInterval = true;
    }
  }
  return explicitInterval;
}

const units = new Map<string, readonly [dimension: string, scale: number]>([
  ['m', ['length', 1]], ['米', ['length', 1]], ['cm', ['length', 0.01]], ['厘米', ['length', 0.01]],
  ['mm', ['length', 0.001]], ['km', ['length', 1000]], ['s', ['time', 1]], ['秒', ['time', 1]],
  ['ms', ['time', 0.001]], ['min', ['time', 60]], ['h', ['time', 3600]],
  ['m/s', ['speed', 1]], ['km/h', ['speed', 1 / 3.6]], ['m/s^2', ['acceleration', 1]],
  ['g', ['mass', 0.001]], ['kg', ['mass', 1]], ['mg', ['mass', 1e-6]],
  ['L', ['volume', 1]], ['mL', ['volume', 0.001]], ['m^3', ['volume', 1000]], ['cm^3', ['volume', 0.001]],
  ['mol', ['amount', 1]], ['mmol', ['amount', 0.001]], ['mol/L', ['concentration', 1]], ['mmol/L', ['concentration', 0.001]],
  ['N', ['force', 1]], ['Pa', ['pressure', 1]], ['kPa', ['pressure', 1000]],
  ['J', ['energy', 1]], ['kJ', ['energy', 1000]], ['W', ['power', 1]], ['kW', ['power', 1000]],
  ['V', ['voltage', 1]], ['mV', ['voltage', 0.001]], ['A', ['current', 1]], ['mA', ['current', 0.001]],
  ['Ω', ['resistance', 1]], ['C', ['charge', 1]], ['°C', ['celsius', 1]], ['K', ['temperature', 1]],
  ['%', ['', 0.01]],
]);

function hasUnaryBeforePower(arithmetic: string): boolean {
  const tokens = arithmetic.match(/(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|sqrt|pi|\S/gu) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token !== '+' && token !== '-') continue;
    const prev = tokens[i - 1];
    if (prev !== undefined && !['(', '+', '-', '*', '/', '^'].includes(prev)) continue;
    let j = i + 1;
    while (tokens[j] === '+' || tokens[j] === '-') j++;
    if (tokens[j] === 'sqrt') j++;
    if (tokens[j] === '(') {
      let depth = 0;
      while (j < tokens.length) {
        if (tokens[j] === '(') depth++;
        else if (tokens[j] === ')' && --depth === 0) { j++; break; }
        j++;
      }
    } else if (j < tokens.length) {
      j++;
    }
    if (tokens[j] === '^') return true;
  }
  return false;
}

function constantValue(expression: string): number | null {
  const parsed = parseNumericAnswer(expression);
  if (parsed !== null) return parsed;
  const arithmetic = expression.replace(/\\times|×|·/gu, '*').replace(/÷/gu, '/')
    .replace(/\^\{([+-]?\d+)\}/gu, '^$1').replace(/\\sqrt\{([^{}]+)\}/gu, 'sqrt($1)').replace(/π|\\pi/gu, 'pi')
    .replace(/([\d)])\s*(?=sqrt\(|pi)/gu, '$1*');
  if (!/^(?:[\d.eE+*/^()\s-]|sqrt|pi)+$/u.test(arithmetic)) return null;
  // The plot evaluator binds unary signs before powers. Leave mixed notation for semantic review.
  if (hasUnaryBeforePower(arithmetic)) return null;
  const value = evaluateMathExpr(arithmetic, {});
  return Number.isFinite(value) ? value : null;
}

const quantityAliases = new Map<string, string>([
  ['energy:W', 'work'], ['energy:功', 'work'], ['energy:做功', 'work'],
  ['energy:Ek', 'kinetic-energy'], ['energy:E_k', 'kinetic-energy'], ['energy:动能', 'kinetic-energy'],
  ['energy:Ep', 'potential-energy'], ['energy:E_p', 'potential-energy'], ['energy:势能', 'potential-energy'],
  ['pressure:p', 'pressure'], ['pressure:压强', 'pressure'],
  ['power:P', 'power'], ['power:功率', 'power'],
  ['mass:m', 'mass'], ['mass:质量', 'mass'],
  ['time:t', 'time'], ['time:时间', 'time'],
  ['speed:v', 'speed'], ['speed:速度', 'speed'],
  ['acceleration:a', 'acceleration'], ['acceleration:加速度', 'acceleration'],
  ['current:I', 'current'], ['current:电流', 'current'],
  ['voltage:U', 'voltage'], ['voltage:电压', 'voltage'],
  ['resistance:R', 'resistance'], ['resistance:电阻', 'resistance'],
  ['charge:Q', 'charge'], ['charge:q', 'charge'], ['charge:电荷量', 'charge'], ['charge:电量', 'charge'],
  ['volume:V', 'volume'], ['volume:体积', 'volume'],
  ['amount:n', 'amount'], ['amount:物质的量', 'amount'],
  ['concentration:c', 'concentration'], ['concentration:浓度', 'concentration'],
  ['temperature:T', 'temperature'], ['temperature:温度', 'temperature'],
  ['celsius:t', 'temperature'], ['celsius:温度', 'temperature'],
]);

function sameQuantityLabel(
  left: { readonly label: string; readonly dimension: string },
  right: { readonly label: string; readonly dimension: string },
): boolean {
  if (left.label === right.label) return true;
  if (!left.label || !right.label) return false;
  const leftCanon = quantityAliases.get(`${left.dimension}:${left.label}`);
  const rightCanon = quantityAliases.get(`${right.dimension}:${right.label}`);
  return leftCanon !== undefined && leftCanon === rightCanon;
}

function quantity(raw: string) {
  const result = raw.replace(/[。；;]+$/u, '').replace(/^(?:答|答案)\s*[:：]\s*/u, '');
  const assigned = /^([\p{L}\p{N}_]+)(?:约?为|等于|[=≈])\s*(.+)$/u.exec(result);
  const label = assigned?.[1]?.trim() ?? '';
  const field = assigned?.[2] ?? result;
  const value = constantValue(field);
  if (value !== null) return { value, dimension: '', knownUnit: true, label };
  const unit = /((?![eE][+-]?\d)(?:厘米|米|秒|[%°A-Za-zΩμ])[A-Za-zΩμ\d°%/^{}\s·-]*)$/u.exec(field);
  if (!unit?.[1] || !unit.index) return null;
  const symbol = unit[1].replace(/\s+/gu, '').replace(/\^\{(\d+)\}/gu, '^$1').replace(/([ms])([23])$/u, '$1^$2')
    .replace(/·s\^-1$/u, '/s').replace(/·s\^-2$/u, '/s^2').replace(/·L\^-1$/u, '/L');
  const magnitude = constantValue(field.slice(0, unit.index).trim());
  if (magnitude === null) return null;
  const known = units.get(symbol);
  const [dimension, scale] = known ?? [symbol, 1];
  const scaled = magnitude * scale;
  return Number.isFinite(scaled) ? { value: scaled, dimension, knownUnit: known !== undefined, label } : null;
}

/** Compare mathematically decidable answers. Null leaves open claims to the teaching verifier. */
export function compareMathematicalAnswers(left: string, right: string): boolean | null {
  const a = normalizeAnswer(left), b = normalizeAnswer(right);
  if (!a || !b) return null;
  const leftSet = setMembers(a), rightSet = setMembers(b);
  if (leftSet && rightSet)
    return leftSet.length === rightSet.length && leftSet.every(x => rightSet.some(y => atomsEquivalent(x, y)));
  const leftIntervals = intervals(a), rightIntervals = intervals(b);
  if (leftIntervals && rightIntervals)
    return leftIntervals.length === rightIntervals.length &&
      leftIntervals.every((x, i) => {
        const y = rightIntervals[i];
        return y !== undefined && x.includeMin === y.includeMin && x.includeMax === y.includeMax &&
           compareEndpoints(x.min, y.min) === 0 && compareEndpoints(x.max, y.max) === 0;
      });
  if (invalidNumericInterval(a, leftIntervals) || invalidNumericInterval(b, rightIntervals)) return false;
  const x = quantity(a), y = quantity(b);
  if (leftSet || rightSet || leftIntervals || rightIntervals) {
    return (leftSet || leftIntervals || x) && (rightSet || rightIntervals || y) ? false : null;
  }
  if (!x || !y) return null;
  if (!sameQuantityLabel(x, y)) return null;
  const isTempScale = (dimension: string) => dimension === 'celsius' || dimension === 'temperature';
  if (x.dimension !== y.dimension) {
    if (isTempScale(x.dimension) && isTempScale(y.dimension)) return null;
    return x.dimension && y.dimension && x.knownUnit && y.knownUnit ? false : null;
  }
  return numbersEquivalent(x.value, y.value);
}

export function answersEquivalent(left: string, right: string): boolean {
  return compareMathematicalAnswers(left, right) ??
    Boolean(left.trim() && stripOuterParens(normalizeAnswer(left)) === stripOuterParens(normalizeAnswer(right)));
}

/** Parse a plain authored answer into a finite number, or null when it is not numeric. */
export function numericAnswerValue(raw: string): number | null {
  const normalized = normalizeAnswer(raw);
  return normalized ? parseNumericAnswer(normalized) : null;
}
