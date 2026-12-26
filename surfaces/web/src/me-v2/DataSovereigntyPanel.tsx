import { useEffect, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { ApiError, downloadLearnerArchive, exportStudyFolio } from '../api';
import MathText from '../math-text';
import { readDismissedAnthologyIds } from '../memory-overview/memory-overview-data';
import { openHelpSheet } from '../shell/AppShell';
import { useCareAction } from '../shell/care-pause';
import { purposePresets, readStoredPurpose, rememberPurpose, type IntakePurpose } from '../intake-purpose';
import { Banner, Button, ConnectedGroup, Disclosure, SurfaceCard } from '../ui';
import { WorkspaceAccessPanel } from '../workspace-access';
import { ResearchSettings } from '../research';
import { OvernightDigestNote } from '../today-v2/OvernightDigestNote';
import { AboutUpdatesPanel } from './AboutUpdatesPanel';
import { CompanionPersonaCard } from './CompanionPersonaCard';
import { ModelBudgetPanel } from './ModelBudgetPanel';
import { SilentActionReceipts } from './SilentActionReceipts';
import type { DataSovereigntyPanelProps } from './types';

const PRIMARY_PURPOSES: readonly IntakePurpose[] = ['learning', 'save_only'];
const ENHANCED_PURPOSES: readonly IntakePurpose[] = ['turn_only', 'ephemeral_24h'];

function CareSafetyCard() {
  const { active, busy, message, toggle } = useCareAction();
  return (
    <SurfaceCard as="section" className="me-v2-card me-v2-care-top" aria-labelledby="me-v2-care-title">
      <div className="me-v2-card-head">
        <div>
          <h2 id="me-v2-care-title">安心暂停与支持</h2>
          <p className="me-v2-card-sub">暂停期间不会催你学习，后台教研也会休息，学习记录照常保留。</p>
          <Button variant="text" onClick={openHelpSheet}>需要帮助</Button>
        </div>
        <Button variant="tonal" disabled={busy} onClick={toggle}>
          {active ? '恢复学习节奏' : '安心暂停 24 小时'}
        </Button>
      </div>
      {message && <p role="status">{message}</p>}
    </SurfaceCard>
  );
}

function DataPurposeCard() {
  const [purpose, setPurpose] = useState<IntakePurpose>(readStoredPurpose);
  const [message, setMessage] = useState('');
  const isEnhanced = ENHANCED_PURPOSES.includes(purpose);

  useEffect(() => {
    const read = () => setPurpose(readStoredPurpose());
    window.addEventListener('storage', read);
    document.addEventListener('focusin', read);
    return () => {
      window.removeEventListener('storage', read);
      document.removeEventListener('focusin', read);
    };
  }, []);

  function selectPurpose(next: IntakePurpose) {
    rememberPurpose(next);
    const saved = readStoredPurpose();
    setPurpose(saved);
    setMessage(saved === next ? '' : '当前浏览器无法保存默认用途。');
  }

  return (
    <SurfaceCard as="article" className="me-v2-card" aria-labelledby="me-v2-purpose">
      <div className="me-v2-card-head">
        <div>
          <h2 id="me-v2-purpose">新材料默认怎么用</h2>
          <p className="me-v2-card-sub">当前默认 · {purposePresets[purpose].label}</p>
        </div>
      </div>
      <ConnectedGroup
        role="radiogroup" ariaLabel="默认材料用途"
        value={PRIMARY_PURPOSES.includes(purpose) ? purpose : ('' as IntakePurpose)} onChange={selectPurpose}
        options={PRIMARY_PURPOSES.map(choice => ({ value: choice, label: purposePresets[choice].label }))}
      />
      <p className="me-v2-foot" id="me-purpose-description">{purposePresets[purpose].privacy}</p>
      <Disclosure variant="inline" defaultOpen={isEnhanced} summary="仅本轮 / 临时保存">
        <div className="me-v2-enhanced-purpose">
          <ConnectedGroup
            role="radiogroup" size="sm" ariaLabel="仅本轮或临时保存"
            value={isEnhanced ? purpose : ('' as IntakePurpose)} onChange={selectPurpose}
            options={ENHANCED_PURPOSES.map(choice => ({ value: choice, label: purposePresets[choice].label }))}
          />
          <p className="me-v2-foot">仅本轮：仅在你主动附给同伴的那一轮可见；临时保存：处理完或 24 小时后自动清除原件。</p>
        </div>
      </Disclosure>
      {message && <Banner tone="danger">{message}</Banner>}
    </SurfaceCard>
  );
}

function DataExportCard() {
  const [busy, setBusy] = useState<'archive' | 'download' | 'print' | null>(null);
  const [includePersonalTakeaways, setIncludePersonalTakeaways] = useState(false);
  const [printText, setPrintText] = useState('');
  const [notice, setNotice] = useState<{ tone: 'sage' | 'danger'; text: string; printable?: boolean } | null>(null);

  async function handleExport(mode: 'archive' | 'download' | 'print') {
    if (busy) return;
    setBusy(mode);
    if (mode !== 'print') setNotice(null);
    try {
      if (mode === 'archive') {
        const res = await downloadLearnerArchive();
        const detail = `含 ${res.factCount} 条学习记录、${res.derivationCount} 条分析结论`;
        setNotice({ tone: 'sage', text: `已下载 ${res.filename}（${detail}）。` });
      } else {
        const folio = await exportStudyFolio(
          readDismissedAnthologyIds(), mode, { includePersonalTakeaways },
        );
        if (mode === 'print') {
          flushSync(() => setPrintText(folio.markdown));
          window.print();
        } else {
          setNotice({ tone: 'sage', text: `已下载 ${folio.filename}。`, printable: true });
        }
      }
    } catch (failure) {
      const text = failure instanceof ApiError ? failure.message : '导出失败，请检查本机服务后重试。';
      setNotice({ tone: 'danger', text });
    } finally {
      setPrintText('');
      setBusy(null);
    }
  }

  return (
    <SurfaceCard as="article" className="me-v2-card" aria-labelledby="me-v2-export">
      <div className="me-v2-card-head">
        <div>
          <h2 id="me-v2-export">导出我的全部学习数据</h2>
          <p className="me-v2-card-sub">
            归档保留记录、修改历史与分析结论。手账收录批注、有效做法、学习转折、本人确认的通用学习偏好和有效教研嘱托。
          </p>
        </div>
        <div className="me-v2-export-actions">
          <Button
            variant="tonal" disabled={!!busy} loading={busy === 'archive'}
            onClick={() => void handleExport('archive')}
          >
            下载个人归档
          </Button>
          <Button
            variant="text" disabled={!!busy} loading={busy === 'download'}
            onClick={() => void handleExport('download')}
          >
            导出可读学习手账（Markdown / 打印）
          </Button>
        </div>
      </div>
      <label className="me-v2-export-optin">
        <input
          type="checkbox"
          checked={includePersonalTakeaways}
          disabled={!!busy}
          onChange={event => {
            setIncludePersonalTakeaways(event.target.checked);
            setNotice(null);
          }}
        />
        <span>
          <strong>本次手账带入我置顶的自留口诀</strong>
          <small>仅限本次下载与打印，不扩大教学、后台整理或模型可见范围；未置顶手记仍不收录。</small>
        </span>
      </label>
      <p className="me-v2-foot">不含已永久删除的内容，也不含 24 小时临时不留存的原件。</p>
      {notice && <Banner tone={notice.tone}>
        {notice.text}
        {notice.printable && <Button
          variant="text" disabled={!!busy} loading={busy === 'print'}
          onClick={() => void handleExport('print')}
        >
          打印或存为 PDF
        </Button>}
      </Banner>}
      {printText && createPortal(
        <article className="study-folio-print">
          <MathText text={printText} />
        </article>,
        document.body,
      )}
    </SurfaceCard>
  );
}

export function DataSovereigntyPanel({ settings, onOpenSettings, renderErasure, onNavigate }: DataSovereigntyPanelProps) {
  const params = new URLSearchParams(location.search);
  const initial = params.get('section');
  const [open, setOpen] = useState({ data: initial === 'data', models: initial === 'models', about: initial === 'about' });

  useEffect(() => {
    const sync = () => {
      const next = new URLSearchParams(location.search).get('section');
      if (next === 'data' || next === 'models' || next === 'about') setOpen(prev => ({ ...prev, [next]: true }));
    };
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  return (
    <div className="me-v2-stack">
      <CareSafetyCard />
      <CompanionPersonaCard />
      <DataPurposeCard />
      <DataExportCard />
      <OvernightDigestNote onNavigate={onNavigate} />
      <SilentActionReceipts />
      <div className="me-v2-disclosures">
        <Disclosure open={open.models} onOpenChange={v => setOpen(p => ({ ...p, models: v }))} summary={<><strong>模型配置</strong><span>查看同伴模型与任务分流，或打开学习设置调整。</span></>}>
          <div className="me-v2-disclosure-body"><ModelBudgetPanel settings={settings} onOpenSettings={onOpenSettings} onNavigate={onNavigate} /></div>
        </Disclosure>
        <Disclosure open={open.data} onOpenChange={v => setOpen(p => ({ ...p, data: v }))} summary={<><strong>学习记录授权</strong><span>查看同伴能用哪些记录，或随时撤回教学授权。</span></>}>
          <div className="me-v2-disclosure-body"><WorkspaceAccessPanel onNavigate={onNavigate} /></div>
        </Disclosure>
        <Disclosure summary={<><strong>原件删除进度</strong><span>查看已发起的永久删除请求与清理状态。</span></>}>
          <div className="me-v2-disclosure-body">
            {renderErasure ? <div className="me-v2-slot">{renderErasure()}</div> : <p className="me-v2-empty-inline">暂时无法查看原件删除请求。</p>}
          </div>
        </Disclosure>
        <Disclosure summary={<><strong>后台整理</strong><span>自动备课与即时备课的开关，以及一键安心暂停。</span></>}>
          <div className="me-v2-disclosure-body"><ResearchSettings /></div>
        </Disclosure>
        <Disclosure open={open.about} onOpenChange={v => setOpen(p => ({ ...p, about: v }))} summary={<><strong>版本与安全更新</strong><span>查看当前版本、检查更新与安全回退。</span></>}>
          <div className="me-v2-disclosure-body"><AboutUpdatesPanel /></div>
        </Disclosure>
      </div>
    </div>
  );
}
