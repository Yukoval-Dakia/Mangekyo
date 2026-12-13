import { useEffect, useRef, useState } from 'react';
import { issueGraphQuickPaper } from '../api';
import { attemptVerdictLabel } from '../learning-labels';
import { navigateSpa } from '../shared/safe-navigation';
import { parseQuickPaperResponse } from '../shared/safe-values';
import { Button, useLiveResource } from '../ui';
import { recordCorrection } from './InlineCorrection';
import { fetchMemoryOverview } from './memory-overview-data';
import './mastery-evidence.css';

const beliefLabels = { observed: '有独立作答', prior_belief: '由相关题推估', unknown: '尚待实测' };

export function MasteryEvidence({ conceptId, basis, onChange, onNavigate }: {
  conceptId: string; basis?: string | undefined;
  onChange?: (() => void) | undefined; onNavigate?: ((href: string) => void) | undefined;
}) {
  const overview = useLiveResource({
    fetcher: signal => fetchMemoryOverview(undefined, signal),
    watchDeletionWatermark: true, keepStaleOnError: false,
  });
  const profile = overview.data?.conceptProfiles?.find(row => row.conceptId === conceptId);
  const thread = overview.data?.memoryNetwork?.threads.find(row => row.conceptId === conceptId);
  const last = thread?.attempts.at(-1);
  const belief = profile?.beliefState ?? overview.data?.beliefState?.[conceptId];
  const latest = last ? `最近一次作答，${attemptVerdictLabel(last.verdict)}`
    : belief === 'prior_belief' ? '参考了相关题目的表现' : basis ||
      (profile?.independentCount ? `独立作答过 ${profile.independentCount} 次` : '还没有可参考的作答');
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState('');
  const [recorded, setRecorded] = useState<'feel_shaky' | 'feel_solid_verify'>();
  const [verifyIssued, setVerifyIssued] = useState(false);
  const current = useRef(true);
  const undoneRef = useRef(false);
  useEffect(() => {
    current.current = true;
    undoneRef.current = false;
    setRecorded(undefined);
    setVerifyIssued(false);
    setHint('');
    return () => { current.current = false; };
  }, [conceptId]);

  function refresh() {
    if (current.current) overview.reload(true);
    onChange?.();
  }

  async function correct(kind: 'feel_shaky' | 'feel_solid_verify') {
    const verify = kind === 'feel_solid_verify';
    if (busy || (verify ? verifyIssued : recorded === kind)) return;
    setBusy(true);
    setHint('');
    if (!verify || recorded !== 'feel_solid_verify') {
      undoneRef.current = false;
      const result = await recordCorrection({ conceptId, kind },
        verify ? '记下了，等你独立做完再判断。' : '记下了，这里还不太稳。原来的得分不变。', () => {
          undoneRef.current = true;
          setRecorded(undefined);
          setVerifyIssued(false);
          setHint('');
          refresh();
        });
      if (!result.ok || !current.current) {
        setBusy(false);
        return;
      }
      setRecorded(kind);
    }
    if (!verify) {
      setBusy(false);
      refresh();
      return;
    }
    try {
      const response = await issueGraphQuickPaper(conceptId, { count: 1 });
      if (!current.current || undoneRef.current) return;
      const paper = parseQuickPaperResponse(response);
      if (paper.kind === 'paper' && response.kind === 'paper' && response.questionCount === 1) {
        setVerifyIssued(true);
        navigateSpa('/papers/' + encodeURIComponent(paper.paperId), onNavigate);
      } else setHint('暂时没有合适的独立题，等有题再试。掌握度没变。');
    } catch {
      if (!undoneRef.current) setHint('暂时没能出题，稍后再试。掌握度没变。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mastery-evidence" aria-label="这次判断的依据">
      <div>{overview.loading ? '正在查看最近的作答…' : overview.error ? basis || '暂时没能读到作答记录' : latest}</div>
      <div>判断依据 · {belief ? beliefLabels[belief] : overview.loading ? '正在读取…' : '暂时无法确认'}</div>
      <div className="mastery-evidence-actions">
        <Button variant="text" size="sm" disabled={busy || recorded === 'feel_shaky'}
          onClick={() => void correct('feel_shaky')}>其实还没真稳</Button>
        <Button variant="text" size="sm" disabled={busy || verifyIssued}
          onClick={() => void correct('feel_solid_verify')}>
          我最近已经会了，出一道独立题验一下
        </Button>
      </div>
      {hint && <small role="status">{hint}</small>}
    </section>
  );
}
