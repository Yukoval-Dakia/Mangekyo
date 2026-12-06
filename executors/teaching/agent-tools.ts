import { callStatelessMcpTool, McpTransportError } from '@mangekyo/executor-connectors';
import { HttpValidationError, readBoundedText } from '@mangekyo/executor-connectors/http';
import { isRecord } from '@mangekyo/kernel';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { PythonRead } from './python-sdk.ts';
import { learningToolError, type ToolError, type ToolErrorCode } from './tool-error.ts';

const MAX_CODE_CHARS = 20_000, MAX_PYTHON_INPUT_BYTES = 256 * 1024;
const MAX_FILENAME_CHARS = 120, MAX_FILES = 32, MAX_FILE_BYTES = 16 * 1024, MAX_WORKSPACE_BYTES = 64 * 1024;
const MAX_PYTHON_STDOUT_BYTES = 256 * 1024, MAX_PYTHON_STDERR_BYTES = 32 * 1024, MAX_PYTHON_RESULT_CHARS = 24_000;
const PYTHON_TIMEOUT_MS = 8_000, SEARCH_TIMEOUT_MS = 8_000;
const calculationImage = 'mangekyo-calculation:1', legacyPythonImage = 'python:3.12-alpine';
const MAX_QUERY_CHARS = 500, MAX_SEARCH_RESPONSE_BYTES = 64 * 1024, MAX_SEARCH_RESULT_CHARS = 12_000;
const EXA_ENDPOINT = 'https://api.exa.ai/search';
const baseNames = ['python', 'read_file', 'write_file'] as const;
const INVALID_FILENAME_MSG = '请输入一个不含路径或控制字符的文件名（可含中文、字母、数字、空格和常见符号，120 字以内）。';
const unsafeFilenameCharacter = /[\\/\u0000-\u001f\u007f-\u009f\ufffd-\uffff]/u;
const unsafeFilenameEdge = /^[\s.]+|[\s.]+$/u;

function validFilename(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && value.length > 0 && value.length <= MAX_FILENAME_CHARS
    && Buffer.byteLength(value) <= 255 && !unsafeFilenameCharacter.test(value)
    && !unsafeFilenameEdge.test(value) && value !== '.' && value !== '..';
}

export { pythonAttemptsLimit } from './python-attempt-selection.ts';
export type PythonAttemptRow = {
  id: string; paper_id?: string; activity_kind?: 'controlled_posttest'; submitted_at: string;
  effective_duration_ms?: number; formal_score?: { earned: number; maximum: number };
  results: { question_id: string; result: 'correct' | 'incorrect' | 'partial' | 'pending' | 'unanswered' | 'self-check' }[];
};
type PythonAttemptIssue = { index: number; code: 'not_found' | 'access_revoked' | 'basis_stale' | 'unknown' };
export type PythonAttemptsRead =
  | { ok: false; code: string; field: string; message: string; issues?: PythonAttemptIssue[] }
  | { ok: true; rows: PythonAttemptRow[]; issues: PythonAttemptIssue[] };

const pythonWrapper = String.raw`
import base64, contextlib, io, json, os, sys, traceback, types

INPUT_LIMIT = 262144
FILE_LIMIT = 16384
TOTAL_LIMIT = 65536
MAX_FILES = 32
MARKER = "__MANGEKYO_RESULT__"

class Cap(io.TextIOBase):
    def __init__(self, limit):
        self.limit = limit
        self.size = 0
        self.parts = []
        self.cut = False

    def write(self, value):
        if not isinstance(value, str):
            value = str(value)
        if self.size >= self.limit:
            self.cut = True
            return 0
        take = value[: self.limit - self.size]
        self.parts.append(take)
        self.size += len(take)
        if len(take) < len(value):
            self.cut = True
        return len(value)

    def flush(self):
        return None

    def getvalue(self):
        text = "".join(self.parts)
        if self.cut:
            text += "\n[output truncated]"
        return text

def emit(payload):
    try:
        sys.__stdout__.write("\n" + MARKER + json.dumps(payload, ensure_ascii=False) + "\n")
        sys.__stdout__.flush()
    except Exception:
        pass

raw = sys.stdin.buffer.read(INPUT_LIMIT + 1)
if len(raw) > INPUT_LIMIT:
    emit({"status": "fatal", "detail": "input too large"})
    raise SystemExit(0)

try:
    payload = json.loads(raw.decode("utf-8"))
    code = payload["code"]
    files = payload.get("files") or {}
    inputs = payload.get("inputs") or {}
    if not isinstance(code, str) or not isinstance(files, dict) or not isinstance(inputs, dict):
        raise ValueError("bad input")
except Exception:
    emit({"status": "fatal", "detail": "invalid input"})
    raise SystemExit(0)

if "attempts" in payload:
    attempt_snapshot = json.dumps(payload["attempts"])
    def attempts():
        """Return a fresh copy of the submitted results selected for this call."""
        return json.loads(attempt_snapshot)
    sdk = types.ModuleType("mangekyo")
    sdk.attempts = attempts
    sys.modules["mangekyo"] = sdk

if "sdk" in payload:
    signatures = {
        "attempts": ("since", "subject", "paper_ids"),
        "forgetting_risks": ("horizon_hours",),
        "kg_prereqs": ("kc_id", "depth"),
        "questions": ("kc_ids", "answer_exposed", "limit"),
        "evidence_slice": ("exam_pacing", "since", "paper_ids", "exam_pacing_items"),
    }
    sdk = types.ModuleType("mangekyo")
    def reader(method, fields):
        snapshots = [(entry["args"], json.dumps(entry["value"])) for entry in payload["sdk"] if entry["method"] == method]
        def read(*args, **kwargs):
            positional = dict(zip(fields, args))
            if len(args) <= len(fields) and not positional.keys() & kwargs.keys():
                supplied = dict(positional, **kwargs)
                for selection, snapshot in snapshots:
                    if supplied == selection:
                        return json.loads(snapshot)
            raise ValueError("Declare this mangekyo read with the same arguments in reads")
        return read
    for method, fields in signatures.items():
        setattr(sdk, method, reader(method, fields))
    sys.modules["mangekyo"] = sdk

work = "/tmp/workspace"
try:
    os.makedirs(work, exist_ok=True)
    for name, content in files.items():
        if not isinstance(name, str) or not isinstance(content, str):
            continue
        if os.path.basename(name) != name or name in ("", ".", ".."):
            continue
        with open(os.path.join(work, name), "w", encoding="utf-8", newline="") as handle:
            handle.write(content)
    os.chdir(work)
except Exception:
    emit({"status": "fatal", "detail": "container workspace unavailable"})
    raise SystemExit(0)

out = Cap(16000)
err = Cap(16000)
status = "ok"
try:
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        if "sdk" in payload:
            for key, artifact in inputs.items():
                if isinstance(artifact, dict) and artifact.get("mediaType") == "image/png":
                    inputs[key] = base64.b64decode(artifact["value"])
        exec(compile(code, "<study>", "exec"), {"__name__": "__main__", "inputs": inputs})
except SystemExit as error:
    if error.code not in (None, 0):
        status = "error"
        traceback.print_exc(file=err)
except BaseException:
    status = "error"
    traceback.print_exc(file=err)

collected = {}
images = {}
total = 0
try:
    for name in sorted(os.listdir(work)):
        if not isinstance(name, str) or os.path.basename(name) != name or name.startswith("."):
            continue
        path = os.path.join(work, name)
        if os.path.islink(path) or not os.path.isfile(path):
            continue
        try:
            size = os.path.getsize(path)
            is_image = "sdk" in payload and name.endswith(".png")
            limit = TOTAL_LIMIT if is_image else FILE_LIMIT
            if size > limit or total + size > TOTAL_LIMIT or len(collected) + len(images) >= MAX_FILES:
                continue
            with open(path, "rb") as handle:
                data = handle.read(limit + 1)
            if len(data) > limit:
                continue
            if is_image and data.startswith(b"\x89PNG\r\n\x1a\n"):
                images[name] = base64.b64encode(data).decode("ascii")
                total += len(data)
                continue
            text = data.decode("utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        collected[name] = text
        total += len(data)
except OSError:
    pass

emit({"status": status, "stdout": out.getvalue(), "stderr": err.getvalue(), "files": collected, "images": images})
`;

export type StudyTools = {
  names: readonly string[];
  snapshotFiles: () => Record<string, string>;
  restoreFiles: (files: Record<string, string>) => void;
  execute: (name: string, args: unknown, inputs?: Record<string, string>, attempts?: PythonAttemptRow[],
    dispatch?: import('./index.ts').TeachingDispatch) => Promise<string | ToolError>;
};

export type CalculationArtifact = { name: string; value: string; mediaType?: 'image/png' };
export type CalculationInput = string | { value: string; mediaType: 'image/png' };
type PythonEnvelope = { status: 'ok' | 'error' | 'fatal'; stdout: string; stderr: string; files: Record<string, string>; images: Record<string, string> };
type PythonOutcome = { kind: 'closed'; code: number | null; stdout: Buffer; stderr: Buffer } | { kind: 'timeout' } | { kind: 'overflow' } | { kind: 'unavailable' };
const clip = (text: string, limit: number) => text.length <= limit ? text : text.slice(0, limit) + '…';
const fail = (code: ToolErrorCode, message: string, field?: string) => learningToolError(code, field, message);
const validText = (value: unknown): value is string => typeof value === 'string' && value.isWellFormed() && !value.includes('\0');

export function pythonCodeError(code: unknown): ToolError | undefined {
  if (!validText(code) || !code.trim()) return fail('invalid_args', '请输入 Python 代码。', 'code');
  if (code.length > MAX_CODE_CHARS) return fail('budget_or_limit', `代码超过 ${MAX_CODE_CHARS} 字符，请拆成几次计算。`, 'code');
  return undefined;
}

function dockerFailure(stderr: string, code: number | null, image: string): string {
  if (/Cannot connect to the Docker daemon|permission denied while trying to connect/i.test(stderr)) return 'python unavailable: docker daemon inaccessible';
  if (/Unable to find image|pull access denied|No such image/i.test(stderr)) return `python unavailable: ${image} is not present`;
  return code === null ? 'python unavailable' : `python unavailable (docker exit ${code})`;
}

function removeContainer(name: string): Promise<void> {
  return new Promise(resolve => {
    const child = spawn('docker', ['rm', '-f', name], { stdio: 'ignore' });
    const done = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3_000);
    timer.unref();
    child.once('error', done);
    child.once('close', done);
  });
}

function runPythonContainer(name: string, input: string, image: string): Promise<PythonOutcome> {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn('docker', [
        'run', '--interactive', '--rm', '--pull=never', '--name', name,
        '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt', 'no-new-privileges', '--user=65534',
        '--memory=128m', '--memory-swap=128m', '--cpus=0.5', '--pids-limit=64', '--ulimit', 'nofile=64:64',
        '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=16m', '--workdir', '/tmp',
        image, 'python', '-I', '-B', '-c', pythonWrapper,
      ], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      resolve({ kind: 'unavailable' });
      return;
    }
    let settled = false, timedOut = false, overflow = false, cleanup: Promise<void> | undefined;
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    const finish = (outcome: PythonOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const clean = () => cleanup ??= removeContainer(name);
    const stop = (outcome: PythonOutcome) => {
      if (settled) return;
      child.kill('SIGKILL');
      void clean().then(() => finish(outcome));
    };
    const attach = (stream: NodeJS.ReadableStream, limit: number, chunks: Buffer[]) => {
      let bytes = 0;
      stream.on('data', (chunk: Buffer) => {
        if (timedOut || overflow) return;
        bytes += chunk.length;
        if (bytes > limit) {
          overflow = true;
          stop({ kind: 'overflow' });
          return;
        }
        chunks.push(chunk);
      });
    };
    const timer = setTimeout(() => { timedOut = true; stop({ kind: 'timeout' }); }, PYTHON_TIMEOUT_MS);
    attach(child.stdout, MAX_PYTHON_STDOUT_BYTES, stdout);
    attach(child.stderr, MAX_PYTHON_STDERR_BYTES, stderr);
    child.once('error', () => { if (!timedOut && !overflow) finish({ kind: 'unavailable' }); });
    child.once('close', (code: number | null) => {
      const outcome: PythonOutcome = timedOut ? { kind: 'timeout' }
        : overflow ? { kind: 'overflow' }
          : { kind: 'closed', code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
      if (!timedOut && !overflow && code === 0) finish(outcome);
      else void clean().then(() => finish(outcome));
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

export function readPythonEnvelope(text: string): PythonEnvelope | undefined {
  const marker = '__MANGEKYO_RESULT__', lineIndex = text.lastIndexOf('\n' + marker);
  const start = lineIndex >= 0 ? lineIndex + 1 + marker.length : text.startsWith(marker) ? marker.length : -1;
  if (start < 0) return;
  let value: unknown;
  try { value = JSON.parse(text.slice(start).trim()); } catch { return; }
  if (!isRecord(value)) return;
  const status = value.status;
  if (status !== 'ok' && status !== 'error' && status !== 'fatal') return;
  const stdout = typeof value.stdout === 'string' ? clip(value.stdout, 16_000) : '';
  const stderr = typeof value.stderr === 'string' ? clip(value.stderr, 16_000) : '';
  const files: Record<string, string> = {};
  if (status !== 'fatal' && isRecord(value.files)) {
    for (const [name, content] of Object.entries(value.files)) {
      if (validFilename(name) && validText(content) && Buffer.byteLength(content) <= MAX_FILE_BYTES) files[name] = content;
    }
  }
  const images: Record<string, string> = {};
  let imageBytes = 0;
  if (status === 'ok' && isRecord(value.images)) {
    for (const [name, content] of Object.entries(value.images)) {
      if (!validFilename(name) || !name.endsWith('.png') || typeof content !== 'string') continue;
      const bytes = Buffer.from(content, 'base64');
      if (bytes.length + imageBytes > MAX_WORKSPACE_BYTES || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || Object.keys(images).length >= MAX_FILES) continue;
      images[name] = bytes.toString('base64');
      imageBytes += bytes.length;
    }
  }
  return { status, stdout, stderr, files, images };
}

async function executePython(payload: string, image: string): Promise<PythonEnvelope | ToolError> {
  if (Buffer.byteLength(payload) > MAX_PYTHON_INPUT_BYTES) return fail('budget_or_limit', 'Python 输入超过限制，请减少作答或结果句柄。', 'inputs');
  const outcome = await runPythonContainer(`mangekyo-study-${randomUUID()}`, payload, image);
  if (outcome.kind === 'timeout') return fail('budget_or_limit', `Python 超过 ${PYTHON_TIMEOUT_MS} 毫秒，请缩小计算范围。`, 'code');
  if (outcome.kind === 'overflow') return fail('budget_or_limit', 'Python 输出超过限制，请只输出结果摘要。', 'code');
  if (outcome.kind === 'unavailable') return fail('tool_unavailable', '当前无法启动 Python 沙箱。');
  const envelope = readPythonEnvelope(outcome.stdout.toString('utf8'));
  if (!envelope) return fail('tool_unavailable', dockerFailure(outcome.stderr.toString('utf8'), outcome.code, image));
  if (envelope.status === 'fatal') return fail('execution_failed', 'Python 沙箱未能准备输入。请缩小输入或改用其他工具。', 'inputs');
  if (envelope.status === 'error') {
    const detail = envelope.stderr.trim().split('\n').filter(Boolean).slice(-4).join('\n').slice(-320);
    return fail('execution_failed', detail || 'Python 程序退出。请检查代码。', 'code');
  }
  return envelope;
}

export async function runCalculation(
  code: string, inputs: Record<string, CalculationInput>, sdk: readonly (PythonRead & { value: unknown })[],
): Promise<ToolError | { ok: true; text: string; artifacts: CalculationArtifact[] }> {
  const error = pythonCodeError(code);
  if (error) return error;
  const envelope = await executePython(JSON.stringify({ code, inputs, sdk }), calculationImage);
  if ('ok' in envelope) return envelope;
  return {
    ok: true,
    text: [envelope.stdout.trimEnd(), envelope.stderr.trimEnd()].filter(Boolean).join('\n') || '(no output)',
    artifacts: [
      ...Object.entries(envelope.files).map(([name, value]) => ({ name, value })),
      ...Object.entries(envelope.images).map(([name, value]) => ({ name, value, mediaType: 'image/png' as const })),
    ],
  };
}

function renderSearch(value: unknown): string {
  if (!isRecord(value) || !Array.isArray(value.results)) return 'no results';
  const lines: string[] = [];
  for (const item of value.results.slice(0, 3)) {
    if (!isRecord(item)) continue;
    const url = typeof item.url === 'string' ? clip(item.url.trim(), 1_000) : '';
    if (!url) continue;
    const title = typeof item.title === 'string' ? clip(item.title.trim(), 300) : '';
    const highlights = Array.isArray(item.highlights)
      ? item.highlights.filter(validText).slice(0, 3).map(t => clip(t.trim(), 1_500)) : [];
    lines.push([`${lines.length + 1}. ${title || '(untitled)'}`, url, highlights.join(' … ')].filter(Boolean).join('\n'));
  }
  return lines.length ? clip(lines.join('\n\n'), MAX_SEARCH_RESULT_CHARS) : 'no results';
}

export function createStudyTools(options: { exaApiKey?: string; allowSearch?: boolean; pythonOnly?: boolean } = {}): StudyTools {
  const workspace = new Map<string, string>();
  const rawKey = typeof options?.exaApiKey === 'string' ? options.exaApiKey.trim() : '';
  const exaApiKey = rawKey.length > 0 && rawKey.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(rawKey) && rawKey.isWellFormed()
    ? rawKey : undefined;
  const searchEnabled = options?.allowSearch === true;
  const names = Object.freeze(options.pythonOnly
    ? searchEnabled ? ['python', 'exa_search'] as const : ['python'] as const
    : searchEnabled ? [...baseNames, 'exa_search'] : [...baseNames]);

  async function readFile(args: unknown): Promise<string | ToolError> {
    if (!isRecord(args) || !validFilename(args.name)) return fail('invalid_args', INVALID_FILENAME_MSG, 'name');
    const content = workspace.get(args.name);
    return content === undefined ? fail('not_found', `未找到文件 ${args.name}。`, 'name') : content;
  }

  async function writeFile(args: unknown): Promise<string | ToolError> {
    if (!isRecord(args) || !validFilename(args.name)) return fail('invalid_args', INVALID_FILENAME_MSG, 'name');
    if (!validText(args.content)) return fail('invalid_args', '文件内容须为文本。', 'content');
    const bytes = Buffer.byteLength(args.content);
    if (bytes > MAX_FILE_BYTES) return fail('budget_or_limit', `单个文件限 ${MAX_FILE_BYTES} 字节，请缩短文本。`, 'content');
    const previous = workspace.get(args.name);
    const total = [...workspace.entries()].reduce((sum, [n, t]) => sum + (n === args.name ? 0 : Buffer.byteLength(t)), 0);
    if (total + bytes > MAX_WORKSPACE_BYTES) return fail('budget_or_limit', `文件总量限 ${MAX_WORKSPACE_BYTES} 字节，请缩短现有文件。`, 'content');
    if (!workspace.has(args.name) && workspace.size >= MAX_FILES) return fail('budget_or_limit', `文件数量限 ${MAX_FILES}，请复用现有文件。`, 'name');
    workspace.set(args.name, args.content);
    return `wrote ${args.name} (${bytes} bytes${previous === undefined ? '' : ', replaced'})`;
  }

  async function runPython(args: unknown, inputs?: Record<string, string>, attempts?: PythonAttemptRow[]): Promise<string | ToolError> {
    const code = isRecord(args) ? args.code : undefined;
    const error = pythonCodeError(code);
    if (error) return error;
    const envelope = await executePython(JSON.stringify({ code, files: Object.fromEntries(workspace), inputs, attempts }), legacyPythonImage);
    if ('ok' in envelope) return envelope;
    const collected: Record<string, string> = {};
    let total = 0;
    for (const [file, content] of Object.entries(envelope.files)) {
      const bytes = Buffer.byteLength(content);
      if (Object.keys(collected).length >= MAX_FILES || total + bytes > MAX_WORKSPACE_BYTES) continue;
      collected[file] = content;
      total += bytes;
    }
    workspace.clear();
    for (const [file, content] of Object.entries(collected)) workspace.set(file, content);
    const parts = [envelope.stdout.trim() ? envelope.stdout.trimEnd() : '', envelope.stderr.trim() ? envelope.stderr.trimEnd() : ''].filter(Boolean);
    if (!parts.length) parts.push('(no output)');
    const changed = Object.keys(collected).sort();
    if (changed.length) parts.push(`files: ${changed.join(', ')}`);
    return clip(parts.join('\n'), MAX_PYTHON_RESULT_CHARS);
  }

  async function search(args: unknown, dispatch?: import('./index.ts').TeachingDispatch): Promise<string | ToolError> {
    if (!searchEnabled) return fail('tool_unavailable', '在线检索当前不可用。');
    if (!isRecord(args) || !validText(args.query) || !args.query.trim()) return fail('invalid_args', '请输入检索主题。', 'query');
    const query = args.query.trim();
    if (query.length > MAX_QUERY_CHARS) return fail('invalid_args', `检索主题最多 ${MAX_QUERY_CHARS} 字符。`, 'query');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
    const send = (url: string, init: RequestInit) => dispatch ? dispatch(() => fetch(url, init)) : fetch(url, init);
    try {
      if (!exaApiKey) {
        let result: { isError?: boolean; content?: unknown } | undefined;
        try {
          const raw = await callStatelessMcpTool('https://mcp.exa.ai/mcp?tools=web_search_exa', 'web_search_exa', { query, numResults: 2 }, {
            timeoutMs: SEARCH_TIMEOUT_MS, maxResponseBytes: MAX_SEARCH_RESPONSE_BYTES,
            signal: controller.signal, ...(dispatch ? { dispatch } : {}),
          });
          result = isRecord(raw) ? raw as { isError?: boolean; content?: unknown } : undefined;
        } catch (error) {
          if (error instanceof McpTransportError && error.code === 'http_error') {
            return fail(error.status === 429 ? 'budget_or_limit' : 'execution_failed', `检索服务返回 HTTP ${error.status}。`);
          }
          if (error instanceof McpTransportError && error.message.includes('byte limit')) {
            return fail('budget_or_limit', '结果超过限制，请缩小检索范围。', 'query');
          }
          throw error;
        }
        if (!result || result.isError || !Array.isArray(result.content)) return fail('execution_failed', '检索服务未能完成查询。');
        return clip(result.content.filter((part: { type?: string; text?: unknown }) => part.type === 'text' && validText(part.text))
          .map((part: { text: string }) => part.text).join('\n'), MAX_SEARCH_RESULT_CHARS) || 'no results';
      }
      const response = await send(EXA_ENDPOINT, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-api-key': exaApiKey },
        body: JSON.stringify({ query, type: 'auto', numResults: 3, contents: { highlights: true } }),
        signal: controller.signal,
      });
      if (!response.ok) { await response.body?.cancel(); return fail(response.status === 429 ? 'budget_or_limit' : 'execution_failed', `检索服务返回 HTTP ${response.status}。`); }
      let body: string;
      try {
        body = await readBoundedText(response, MAX_SEARCH_RESPONSE_BYTES);
      } catch (error) {
        if (error instanceof HttpValidationError && error.code === 'response_too_large') {
          return fail('budget_or_limit', '结果超过限制，请缩小检索范围。', 'query');
        }
        throw error;
      }
      try { return renderSearch(JSON.parse(body)); } catch { return fail('execution_failed', '检索服务返回了无法读取的结果。'); }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return fail('budget_or_limit', '检索超时，请缩小检索范围。', 'query');
      return fail('execution_failed', '检索服务未能完成查询。');
    } finally { clearTimeout(timer); }
  }

  async function execute(name: string, args: unknown, inputs?: Record<string, string>, attempts?: PythonAttemptRow[], dispatch?: import('./index.ts').TeachingDispatch): Promise<string | ToolError> {
    try {
      if (name === 'python') return await runPython(args, inputs, attempts);
      if (name === 'read_file') return await readFile(args);
      if (name === 'write_file') return await writeFile(args);
      if (name === 'exa_search') return await search(args, dispatch);
      return fail('tool_unavailable', '请使用本轮已开放的工具。', 'name');
    } catch { return fail('execution_failed', '工具未能完成。可调整输入或换用其他工具。'); }
  }

  return {
    names, execute,
    snapshotFiles: () => Object.fromEntries(workspace),
    restoreFiles(files) {
      const entries = Object.entries(files);
      if (entries.length > MAX_FILES || entries.some(([name, text]) => !validFilename(name) || !validText(text) || Buffer.byteLength(text) > MAX_FILE_BYTES)
          || entries.reduce((bytes, [, text]) => bytes + Buffer.byteLength(text), 0) > MAX_WORKSPACE_BYTES) throw new Error('Invalid saved workspace');
      workspace.clear();
      for (const [name, text] of entries) workspace.set(name, text);
    },
  };
}
