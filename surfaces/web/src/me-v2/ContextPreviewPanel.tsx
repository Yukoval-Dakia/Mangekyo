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
  { value: 'copilot', label: '同伴对话' }, { value: 'classroom', label: '交互课堂' },
  { value: 'textbook', label: '个人教材' }, { value: 'today', label: '今日计划' },
  { value: 'faculty_orchestrator', label: '后台教研' },
] as const;

const BLOCK_LABELS: Readonly<Record<string, string>> = {
  B0: '安全与拒绝边界', B1: '同伴语气与风格', B2: '明确偏好与长期嘱托', B3: '学习目标与考纲要求', B4: '当前页面与本轮材料',
  B5: '已验证的有效学法', B6: '掌握度与薄弱点判断', B7: '相关历史错因与记忆', B8: '外部参考与对照材料', B9: '已拦截与省略说明',
};

const OMISSION_CAUSE_LABELS: Readonly<Record<string, string>> = {
  held: '暂存未外发', memory_hold: '暂存未外发', turn_only: '仅本轮隔离', save_only: '仅本机保存',
  no_workspace_grant: '未授权外发', budget: '超出单次长度预算', purpose_denied: '未开启该用途',
  stale_fallback: '等待最新整理', surface_masked: '本界面不带入',
};

const labelBlock = (id: string) => BLOCK_LABELS[id] ?? BLOCK_LABELS[id.split('_')[0] ?? ''] ?? '学习上下文';
const labelCause = (cause: string) => OMISSION_CAUSE_LABELS[cause] ?? '已按规则拦截';
const formatApproxChars = (tokens: number) => (tokens <= 0 ? '约 0 字' : `约 ${Math.round(tokens * 1.5)} 字`);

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
            <option value="standard">标准教学（带入已允许的学习记忆）</option>
            <option value="turn_only">仅本轮隐私（不带入历史记忆）</option>
          </select>
        </label>
        <Button variant="text" size="sm" disabled={loading} onClick={() => void load(surface, privacyProfile)}>
          刷新预览
        </Button>
      </div>

      <Banner tone="sage">数据边界：完整学习档案、原始材料与暂存条目仅留存在本机；仅下方列出的已允许摘要会随本次提问发往所选模型。</Banner>
      {error && <Banner tone="danger">{error}</Banner>}
      {loading && !preview && <p className="me-v2-empty-inline" role="status">正在组装上下文预览…</p>}

      {preview && (
        <div className="me-v2-stack">
          <div className="me-v2-goal-title-row">
            <Chip tone="sage">发往所选模型：{preview.blocks.length} 类摘要</Chip>
            <Chip tone="neutral">体量 {formatApproxChars(preview.totalEstimatedTokens)}</Chip>
            <Chip tone={preview.omissions.length > 0 ? 'amber' : 'neutral'}>
              {preview.omissions.length > 0 ? `已本机拦截 ${preview.omissions.reduce((sum, o) => sum + o.count, 0)} 条` : '无额外拦截项'}
            </Chip>
          </div>
          {preview.blocks.length > 0 ? (
            <ul className="me-v2-erasure-list">
              {preview.blocks.map((block) => (
                <li key={block.id}>
                  <strong>{labelBlock(block.id)}</strong> · {formatApproxChars(block.estimatedTokens ?? 0)}
                  {block.renderedText ? ` · ${block.renderedText.slice(0, 90)}` : ''}
                </li>
              ))}
            </ul>
          ) : (
            <p className="me-v2-empty-inline">该界面当前无额外学习记忆带入。</p>
          )}
          {preview.omissions.length > 0 && (
            <p className="me-v2-foot">
              已留在本机、不发往模型：{preview.omissions.map((o) => `${labelBlock(o.blockId)}（${labelCause(o.cause)} ${o.count} 条）`).join('、')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
