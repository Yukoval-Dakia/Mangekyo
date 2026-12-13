import { platform, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { cleanEnv, runBoundedProcess } from '@mangekyo/executor-code-sandbox';

export const intakeSwiftTimeoutMs = 120_000;
type DocumentKind = 'pdf' | 'image' | 'text';
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx']);

export function identifyLocalDocument(bytes: Buffer, extension: string, declaredType: unknown) {
  if (bytes.length > 5 && bytes.subarray(0, 5).toString('latin1') === '%PDF-') {
    return { kind: 'pdf', mediaType: 'application/pdf' } as const;
  }
  if (bytes.length >= 8 && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    return { kind: 'image', mediaType: 'image/png' } as const;
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { kind: 'image', mediaType: 'image/jpeg' } as const;
  }
  if (bytes.length >= 12) {
    const head = bytes.subarray(0, 4).toString('latin1');
    if (head === 'II*\0' || head === 'MM\0*') return { kind: 'image', mediaType: 'image/tiff' } as const;
    if (bytes.subarray(4, 8).toString('latin1') === 'ftyp') {
      const brand = bytes.subarray(8, 12).toString('latin1');
      if (HEIC_BRANDS.has(brand)) return { kind: 'image', mediaType: 'image/heic' } as const;
      if (brand === 'mif1' || brand === 'msf1') return { kind: 'image', mediaType: 'image/heif' } as const;
      if (brand === 'avif') return { kind: 'image', mediaType: 'image/avif' } as const;
    }
  }
  if (extension === 'txt') return { kind: 'text', mediaType: 'text/plain' } as const;
  if (extension === 'md' || extension === 'markdown') return { kind: 'text', mediaType: 'text/markdown' } as const;
  if (declaredType === 'text/plain' || declaredType === 'text/markdown') {
    return { kind: 'text', mediaType: declaredType === 'text/markdown' ? 'text/markdown' : 'text/plain' } as const;
  }
  return null;
}

const failure = (method: 'pdfkit' | 'vision' | 'utf8', error: string) => ({
  status: 'failed' as const,
  method,
  text: '',
  error,
  warnings: [] as string[],
  pages: null,
  truncated: false,
  characterCount: 0,
});

// vision denotes the local Apple Vision framework, never a model request.
const failedFromSwift = (kind: 'pdf' | 'image', message: string) =>
  kind === 'pdf' ? failure('pdfkit', message) : failure('vision', '本机未能识别图片文字。' + message);

async function runSwift(args: string[], input?: Buffer, signal?: AbortSignal): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const outcome = await runBoundedProcess({
    command: process.env.MANGEKYO_SWIFT?.trim() || 'swift', args, cwd: tmpdir(),
    env: cleanEnv(tmpdir(), undefined, ['DEVELOPER_DIR', 'SDKROOT', 'TOOLCHAINS']),
    timeoutMs: intakeSwiftTimeoutMs, maxStdoutBytes: 8 * 1024 * 1024, maxStderrBytes: 8 * 1024 * 1024,
    ...(input === undefined ? {} : { input }), ...(signal ? { signal } : {}),
  });
  if (outcome.kind === 'timeout') throw Object.assign(new Error('Swift 抽取超时'), { code: 'ETIMEDOUT' });
  if (outcome.kind === 'aborted') throw Object.assign(new Error('Swift 抽取已取消'), { name: 'AbortError' });
  if (outcome.kind === 'output_limit') throw Object.assign(new Error('Swift 输出超出限制'), { code: 'ENOBUFS' });
  if (outcome.exitCode !== 0) throw new Error(outcome.stderr.trim() || 'Swift 抽取失败');
  return { stdout: outcome.stdout, stderr: outcome.stderr };
}

export async function rasterizeIntakePdf(bytes: Buffer, limit: number, signal?: AbortSignal): Promise<Buffer[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('PDF 页面数量限制无效。');
  const { rasterPdf, pdfRasterPng } = await import('./pdf-return-extractor-raster.ts');
  const pages: Buffer[] = [];
  for await (const page of rasterPdf(bytes, signal, undefined, { pages: limit, scale: 2, maxSide: 2200 })) {
    pages.push(await pdfRasterPng(page));
  }
  return pages;
}

export const extractIntakePdfLocally = (bytes: Buffer, limit: number) => extractLocalDocument('pdf', '-', bytes, limit);

// 仅解码本人交入的 UTF-8 原文，供私有选段和批注使用，不运行文档识别。
export function readOriginalText(bytes: Buffer, textLimit: number) {
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    let text = (decoded.startsWith('\uFEFF') ? decoded.slice(1) : decoded).replace(/\r\n?/g, '\n');
    if (text.includes('\u0000')) throw new Error('文本包含无效控制字符。');
    if (!text.trim()) throw new Error('这个文本文件没有可读内容。');
    const truncated = text.length > textLimit;
    if (truncated) text = text.slice(0, textLimit);
    return {
      status: 'ok' as const,
      method: 'utf8' as const,
      text,
      error: null,
      warnings: truncated ? ['文本超过本地抽取上限，已保存前 200 万字。'] : [],
      pages: null,
      truncated,
      characterCount: text.length,
    };
  } catch (error) {
    return failure('utf8', error instanceof Error ? error.message : '文本抽取失败。');
  }
}

export async function extractLocalDocument(kind: DocumentKind, storedPath: string, bytes: Buffer, textLimit: number) {
  if (kind === 'text') return readOriginalText(bytes, textLimit);
  if (platform() !== 'darwin') return failedFromSwift(kind, '当前系统只支持 UTF-8 文本原样读取；原件已保存。');
  const script = fileURLToPath(new URL('./extract-document.swift', import.meta.url));
  try {
    const { stdout } = await runSwift([script, kind, storedPath], storedPath === '-' ? bytes : undefined);
    const result = JSON.parse(stdout) as Record<string, unknown>;
    if (result.ok !== true) {
      return failedFromSwift(kind, typeof result.error === 'string' && result.error ? result.error : '本地文字抽取失败。');
    }
    const text = typeof result.text === 'string' ? result.text : '';
    if (!text.trim()) return failedFromSwift(kind, '本地抽取没有得到可读文字。');
    const warnings = Array.isArray(result.warnings) ? result.warnings.filter(item => typeof item === 'string').slice(0, 8) : [];
    return {
      status: (warnings.length > 0 || result.truncated === true ? 'partial' : 'ok') as 'ok' | 'partial',
      method: typeof result.method === 'string' ? (result.method as 'pdfkit' | 'vision' | 'pdfkit+vision') : kind === 'pdf' ? 'pdfkit' : 'vision',
      text,
      error: null,
      warnings,
      pages: typeof result.pages === 'number' && Number.isSafeInteger(result.pages) ? result.pages : null,
      truncated: result.truncated === true,
      characterCount: text.length,
    };
  } catch (error) {
    const timedOut = error instanceof Error && (('killed' in error && error.killed === true) || ('code' in error && error.code === 'ETIMEDOUT'));
    return failedFromSwift(kind, timedOut ? '本地文字抽取超时（120 秒）；原件已保存。' : '本地文字抽取失败。');
  }
}
