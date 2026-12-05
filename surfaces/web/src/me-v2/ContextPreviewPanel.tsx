import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Banner, Button, Chip } from '../ui';

type ContextPreviewBlock = {
  readonly id: string;
  readonly cache?: string;
  readonly provenance?: string;
  readonly estimatedTokens?: number;
  readonly renderedText?: string;
};

type ContextPreviewOmission = {
  readonly cause: string;
  readonly blockId: string;
  readonly count: number;
  readonly reason?: string;
};

type ContextPreviewResponse = {
  readonly version: number;
  readonly surface: string;
  readonly privacyProfile: string;
  readonly blocks: readonly ContextPreviewBlock[];
  readonly omissions: readonly ContextPreviewOmission[];
  readonly digest: string;
  readonly totalEstimatedTokens: number;
  readonly staleFallbackUsed?: boolean;
};

const SURFACE_OPTIONS = [
  { value: 'copilot', label: '同伴对话（Copilot）' },
  { value: 'classroom', label: '交互课堂（Classroom）' },
  { value: 'textbook', label: '个人教材（Textbook）' },
  { value: 'today', label: '今日计划（Today）' },
  { value: 'faculty_orchestrator', label: '后台教研（Faculty）' },
] as const;

export function ContextPreviewPanel() {
  const [surface, setSurface] = useState<string>('copilot');
  const [privacyProfile, setPrivacyProfile] = useState<'standard' | 'turn_only'>('standard');
  const [preview, setPreview] = useState<ContextPreviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async (nextSurface: string, nextProfile: 'standard' | 'turn_only', signal?: AbortSignal) => {
    setLoading(true);
    setError('');
    try {
      const qs = new URLSearchParams({ surface: nextSurface, privacyProfile: nextProfile }).toString();
      const result = await api<ContextPreviewResponse>(
        `/me/context-preview?${qs}`,
        signal ? { signal, cache: 'no-store' } : { cache: 'no-store' },
      );
      if (!signal?.aborted) setPreview(result);
    } catch (failure) {
      if (!signal?.aborted) {
        setError(failure instanceof ApiError ? failure.message : '暂时无法读取当前界面上下文预览。');
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(surface, privacyProfile, controller.signal);
    return () => controller.abort();
  }, [load, privacyProfile, surface]);

  return (
    <div className="me-v2-stack" aria-label="学习上下文组装预览">
      <div className="me-v2-context-controls">
        <label className="field">
          <span>目标界面</span>
          <select value={surface} disabled={loading} onChange={(e) => setSurface(e.currentTarget.value)}>
            {SURFACE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>隐私模式</span>
          <select
            value={privacyProfile}
            disabled={loading}
            onChange={(e) => setPrivacyProfile(e.currentTarget.value === 'turn_only' ? 'turn_only' : 'standard')}
          >
            <option value="standard">标准教学（standard）</option>
            <option value="turn_only">仅本轮隔离（turn_only）</option>
          </select>
        </label>
        <Button variant="text" size="sm" disabled={loading} onClick={() => void load(surface, privacyProfile)}>
          刷新预览
        </Button>
      </div>

      {error && <Banner tone="danger">{error}</Banner>}
      {loading && !preview && <p className="me-v2-empty-inline" role="status">正在组装上下文预览…</p>}

      {preview && (
        <div className="me-v2-stack">
          <div className="me-v2-goal-title-row">
            <Chip tone="sage">{preview.blocks.length} 个带入区块</Chip>
            <Chip tone="neutral">约 {preview.totalEstimatedTokens} tokens</Chip>
            <Chip tone="neutral">摘要 {preview.digest.slice(0, 10)}</Chip>
            {preview.omissions.length > 0 && (
              <Chip tone="amber">{preview.omissions.length} 项省略/拦截</Chip>
            )}
          </div>
          {preview.blocks.length > 0 ? (
            <ul className="me-v2-erasure-list">
              {preview.blocks.map((block) => (
                <li key={block.id}>
                  <strong>{block.id}</strong> · {block.estimatedTokens ?? 0} tokens
                  {block.renderedText ? ` · ${block.renderedText.slice(0, 90)}` : ''}
                </li>
              ))}
            </ul>
          ) : (
            <p className="me-v2-empty-inline">该界面当前无额外学习记忆带入。</p>
          )}
          {preview.omissions.length > 0 && (
            <p className="me-v2-foot">
              省略原因：{preview.omissions.map((o) => `${o.blockId}(${o.cause}:${o.count})`).join('、')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
