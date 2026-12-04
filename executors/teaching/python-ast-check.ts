import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export type PythonCheckVerifier = (expression: string, signal?: AbortSignal) => Promise<{
  readonly ran: boolean;
  readonly passed?: boolean;
  readonly detail?: string;
}>;

const runExecFile = promisify(execFile);
const PYTHON_TIMEOUT_MS = 3_000;
const PYTHON_MAX_BUFFER = 16 * 1024;
const PYTHON_MAX_EXPR_LENGTH = 2_000;

const PY_AST_RUNNER = `
import ast, decimal, fractions, json, math, statistics, sys

try:
    import resource
    try:
        resource.setrlimit(resource.RLIMIT_CPU, (2, 2))
    except (ValueError, OSError):
        pass
    try:
        resource.setrlimit(resource.RLIMIT_AS, (512 * 1024 * 1024, 512 * 1024 * 1024))
    except (ValueError, OSError):
        try:
            resource.setrlimit(resource.RLIMIT_DATA, (256 * 1024 * 1024, 256 * 1024 * 1024))
        except (ValueError, OSError):
            pass
except ImportError:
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

def _safe_mean(values):
    items = list(values)
    if len(items) > MAX_RANGE_LENGTH:
        raise ValueError('Sequence too long')
    return statistics.mean(items)

def _safe_median(values):
    items = list(values)
    if len(items) > MAX_RANGE_LENGTH:
        raise ValueError('Sequence too long')
    return statistics.median(items)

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
    'mean': _safe_mean, 'median': _safe_median,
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
    const { stdout } = await runExecFile('python3', ['-I', '-B', '-S', '-X', 'utf8', '-c', PY_AST_RUNNER, expr], {
      env: {}, timeout: PYTHON_TIMEOUT_MS, maxBuffer: PYTHON_MAX_BUFFER, killSignal: 'SIGKILL',
      ...(signal ? { signal } : {}),
    });
    const parsed: unknown = JSON.parse(stdout.trim());
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ran: false, detail: 'Python 验算输出格式无效。' };
    }
    const record = parsed as Record<string, unknown>;
    if (record.ran === true && typeof record.passed === 'boolean') return { ran: true, passed: record.passed };
    return { ran: false, detail: typeof record.detail === 'string' && record.detail.trim() ? record.detail.trim() : 'Python 验算未通过执行。' };
  } catch (error) {
    const err = error as { name?: string; killed?: boolean; code?: string | number; message?: string };
    if (err.name === 'AbortError' || signal?.aborted) return { ran: false, detail: 'Python 验算已取消。' };
    if (err.killed || err.code === 'ETIMEDOUT') return { ran: false, detail: 'Python 验算超时。' };
    return { ran: false, detail: (err.message || 'Python 验算进程异常。').slice(0, 240) };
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

function normalizeAnswer(raw: string): string {
  let text = raw.trim().replace(/\$\$|\\\[|\\\]|\\\(|\\\)|\$/gu, '').replace(/\\(?:left|right)(?:\.|(?![A-Za-z]))/gu, '');
  for (let i = 0; i < 5; i++) {
    const next = text
      .replace(/\\(?:text|mathrm)\{([^{}]*)\}/gu, '$1')
      .replace(/\\(?:d|t)?frac\{([^{}]+)\}\{([^{}]+)\}/gu, (_, num: string, den: string) => {
        const cn = num.trim(), cd = den.trim();
        const simple = (p: string) => /^[+-]?[A-Za-z0-9.]+$/u.test(p);
        return `${simple(cn) ? cn : `(${cn})`}/${simple(cd) ? cd : `(${cd})`}`;
      });
    if (next === text) break;
    text = next;
  }
  return text.replace(/\s+/gu, ' ').trim().replace(/\s*([=,;:/()+\-])\s*/gu, '$1');
}

function parseNumericAnswer(normalized: string): number | null {
  const candidate = stripOuterParens(normalized);
  if (!candidate) return null;
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u.test(candidate)) {
    const num = Number(candidate);
    return Number.isFinite(num) ? num : null;
  }
  const sciLatex = /^([+-]?\d+(?:\.\d+)?)\s*(?:\\times|\*|×)\s*10\^\{?([+-]?\d+)\}?$/u.exec(candidate);
  if (sciLatex?.[1] && sciLatex[2]) {
    const num = Number(`${sciLatex[1]}e${sciLatex[2]}`);
    return Number.isFinite(num) ? num : null;
  }
  const frac = /^([+-]?(?:\d+\.?\d*|\.\d+))\/([+-]?(?:\d+\.?\d*|\.\d+))$/u.exec(candidate);
  if (frac?.[1] && frac[2]) {
    const n = Number(frac[1]), d = Number(frac[2]);
    if (Number.isFinite(n) && Number.isFinite(d) && d !== 0) {
      const ratio = n / d;
      return Number.isFinite(ratio) ? ratio : null;
    }
  }
  return null;
}

/** Compare two authored or solved answers across LaTeX formatting and numeric tolerance. */
export function answersEquivalent(left: string, right: string): boolean {
  const leftNorm = normalizeAnswer(left), rightNorm = normalizeAnswer(right);
  if (!leftNorm || !rightNorm) return false;
  if (leftNorm === rightNorm || stripOuterParens(leftNorm) === stripOuterParens(rightNorm)) return true;
  const leftNum = parseNumericAnswer(leftNorm), rightNum = parseNumericAnswer(rightNorm);
  if (leftNum === null || rightNum === null) return false;
  return Math.abs(leftNum - rightNum) <= Math.max(1e-5 * Math.max(Math.abs(leftNum), Math.abs(rightNum)), 1e-30);
}

/** Parse a plain authored answer into a finite number, or null when it is not numeric. */
export function numericAnswerValue(raw: string): number | null {
  const normalized = normalizeAnswer(raw);
  return normalized ? parseNumericAnswer(normalized) : null;
}
