import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { ArtifactView } from '../presentation/ArtifactView';
import { openReferenceWorkslot } from '../shell/AppShell';
import { openDeskLens, togglePenScratchLayer } from '../shell/desk-lens-events';
import { Button, Chip, LoadingIndicator, SurfaceCard } from '../ui';
import { CodeSandboxCard, type CodeQuestionSpec } from './CodeSandboxCard';
import { ReadingWorkspace, type ReadingGroup } from './ReadingWorkspace';
import { TopologyAnswerEditor } from './TopologyAnswerEditor';
import type { TopologyInput } from './types';

const StudioCritiqueSurface = lazy(() =>
  import('../studio-critique/StudioCritiqueSurface').then(m => ({ default: m.StudioCritiqueSurface })),
);

export type MotherWorkbenchKind = 'stem_lab' | 'humanities_reading' | 'studio_expression';
export interface MotherWorkbenchMeta {
  readonly kind: MotherWorkbenchKind;
  readonly label: string;
  readonly shortLabel: string;
  readonly subtitle: string;
}

export const MOTHER_WORKBENCHES: Readonly<Record<MotherWorkbenchKind, MotherWorkbenchMeta>> = {
  stem_lab: {
    kind: 'stem_lab',
    label: '数理推导与仿真代码台',
    shortLabel: '数理仿真台',
    subtitle: '交互图解、Python 仿真沙箱与几何拓扑画板',
  },
  humanities_reading: {
    kind: 'humanities_reading',
    label: '人文精读与多源对读台',
    shortLabel: '人文对读台',
    subtitle: '原文精读定位、多源出处对照与批注拆解',
  },
  studio_expression: {
    kind: 'studio_expression',
    label: '开放表达与精评工作台',
    shortLabel: '表达精评台',
    subtitle: '多视角审稿透镜、作品打磨与独立演练',
  },
};

const WORKBENCH_LIST: readonly MotherWorkbenchMeta[] = [
  MOTHER_WORKBENCHES.stem_lab,
  MOTHER_WORKBENCHES.humanities_reading,
  MOTHER_WORKBENCHES.studio_expression,
];

const STEM_RE = new RegExp(
  '数学|微积分|线代|几何|代数|概率|统计|物理|力学|电磁|光学|热学|化学|生物|算法|计算机|编程|代码|电路|工程|公式|仿真|拓扑|'
  + 'math|calc|algebra|geometry|physics|chem|bio|code|python|javascript|typescript|stem|circuit|formula|topology|simulation',
  'i',
);
const EXPRESSION_RE = new RegExp(
  '写作|作文|论文|表达|演讲|辩论|设计|创作|艺术|音乐|精评|作品|叙事|修辞|'
  + 'critique|essay|writing|design|studio|speech|creative|expression|presentation|portfolio',
  'i',
);
const HUMANITIES_RE = new RegExp(
  '语文|文学|古文|文言|诗词|历史|史料|哲学|政治|地理|法律|法学|经济|社会|英语|英文|外语|阅读|精读|文献|对读|'
  + 'humanities|history|literature|philosophy|english|language|reading|passage|source',
  'i',
);

export function inferMotherWorkbench(subjectOrKind?: string): MotherWorkbenchKind {
  const text = (subjectOrKind ?? '').trim();
  if (!text) return 'stem_lab';
  if (EXPRESSION_RE.test(text)) return 'studio_expression';
  if (HUMANITIES_RE.test(text) && !STEM_RE.test(text)) return 'humanities_reading';
  if (STEM_RE.test(text)) return 'stem_lab';
  return 'humanities_reading';
}

const DEFAULT_CODE_SPEC: CodeQuestionSpec = {
  language: 'python', slotId: 'workbench_code', path: 'code', plainTextWire: true,
  starterCode: '# 在此验证公式、数值推导或边界反例\nprint("ready")\n',
};
const DEFAULT_TOPOLOGY_INPUT: TopologyInput = { slotId: 'workbench_topology', path: 'diagram', kind: 'diagram' };
const EMPTY_VERDICT = () => undefined;
const EMPTY_ANSWERED = new Set<string>();

function buildReadingGroup(title: string, excerpt: string, conceptId?: string): ReadingGroup {
  const lines = excerpt.split(/\n+/).map(s => s.trim()).filter(Boolean);
  const paragraphs = (lines.length ? lines : [`围绕「${title}」展开精读：逐段标记核心论点、隐含前提与反例出处。`]).map(
    (text, idx) => ({ number: idx + 1, text, anchor: `p-${idx + 1}` }),
  );
  return {
    key: `wb-read-${conceptId ?? title}`,
    anchorIds: new Map(),
    material: {
      kind: 'sharedMaterial', id: conceptId ?? 'workbench-material', title, paragraphs,
      source: conceptId ? { id: conceptId, rev: 1, type: 'textbookPage' } : null,
    },
    members: [{ order: 0, question: { id: 'wb-q1', kind: 'exact', selfCheck: true, prompt: `提炼「${title}」的关键论证线索` } }],
  };
}

export interface DisciplineWorkbenchHostProps {
  readonly subjectOrKind?: string | undefined;
  readonly initialMode?: MotherWorkbenchKind | undefined;
  readonly topicTitle?: string | undefined;
  readonly conceptId?: string | undefined;
  readonly excerpt?: string | undefined;
  readonly artifactView?: unknown;
  readonly compact?: boolean | undefined;
}

export function DisciplineWorkbenchHost({
  subjectOrKind, initialMode, topicTitle = '跨学科深究', conceptId, excerpt = '', artifactView, compact = false,
}: DisciplineWorkbenchHostProps) {
  const inferred = useMemo(
    () => initialMode ?? inferMotherWorkbench(subjectOrKind ?? topicTitle),
    [initialMode, subjectOrKind, topicTitle],
  );
  const [mode, setMode] = useState<MotherWorkbenchKind>(inferred);
  const [stemTool, setStemTool] = useState<'code' | 'topology' | 'artifact'>(artifactView ? 'artifact' : 'code');
  const [codeDraft, setCodeDraft] = useState(DEFAULT_CODE_SPEC.starterCode);
  const [topologyDraft, setTopologyDraft] = useState('');
  const [readingNotes, setReadingNotes] = useState('');
  useEffect(() => { setMode(inferred); }, [inferred]);

  const readingGroup = useMemo(() => buildReadingGroup(topicTitle, excerpt, conceptId), [topicTitle, excerpt, conceptId]);
  const activeMeta = MOTHER_WORKBENCHES[mode];

  return (
    <SurfaceCard as="section" tone="low" pad={compact ? 'compact' : 'comfortable'} className="dw-host" aria-label="跨学科母工作台">
      <div className="dw-bar">
        <div className="dw-modes" role="group" aria-label="切换母工作台">
          {WORKBENCH_LIST.map(wb => (
            <Chip key={wb.kind} selected={mode === wb.kind} tone={mode === wb.kind ? 'sage' : 'neutral'} onClick={() => setMode(wb.kind)}>
              {wb.shortLabel}
            </Chip>
          ))}
        </div>
        <div className="dw-actions">
          <Button variant="outlined" size="sm" onClick={() => togglePenScratchLayer()}>演草层</Button>
          <Button
            variant="text" size="sm"
            onClick={() => openDeskLens('reference', { title: topicTitle, conceptId, conceptTitle: topicTitle, summary: activeMeta.label })}
          >
            桌面透镜
          </Button>
        </div>
      </div>
      <p className="dw-subtitle"><strong>{activeMeta.label}</strong> · {activeMeta.subtitle}</p>

      {mode === 'stem_lab' && (
        <div className="dw-pane">
          <div className="dw-subbar" role="group" aria-label="数理工作台工具">
            <Chip selected={stemTool === 'code'} onClick={() => setStemTool('code')}>Python 仿真沙箱</Chip>
            <Chip selected={stemTool === 'topology'} onClick={() => setStemTool('topology')}>几何拓扑画板</Chip>
            {Boolean(artifactView) && (
              <Chip selected={stemTool === 'artifact'} onClick={() => setStemTool('artifact')}>交互图解</Chip>
            )}
          </div>
          {stemTool === 'artifact' && Boolean(artifactView) ? (
            <ArtifactView view={artifactView} mount={{ mountId: `dw-${conceptId ?? 'art'}`, stateRev: 1 }} onAction={() => undefined} />
          ) : stemTool === 'topology' ? (
            <TopologyAnswerEditor
              input={DEFAULT_TOPOLOGY_INPUT} label={`${topicTitle} · 拓扑与受力草图`} interaction={undefined}
              answer={topologyDraft} disabled={false} onChange={setTopologyDraft}
            />
          ) : (
            <CodeSandboxCard spec={DEFAULT_CODE_SPEC} rawAnswer={codeDraft} onRawAnswerChange={setCodeDraft} submitted={false} />
          )}
        </div>
      )}

      {mode === 'humanities_reading' && (
        <div className="dw-pane">
          <div className="dw-subbar">
            <Button
              variant="tonal" size="sm"
              onClick={() => openReferenceWorkslot({ title: `${topicTitle} · 多源对读`, ref: conceptId ? `concept:${conceptId}` : topicTitle })}
            >
              打开多源对读槽
            </Button>
          </div>
          <ReadingWorkspace
            group={readingGroup} focus={null} currentId="wb-q1" submitted={false}
            verdictOf={EMPTY_VERDICT} answered={EMPTY_ANSWERED} onJump={() => undefined}
          >
            <label className="dw-notes-field">
              <span>对读批注与论点比对</span>
              <textarea
                rows={4} value={readingNotes} onChange={e => setReadingNotes(e.target.value)}
                placeholder="记录跨文本论点异同、核心史料依据或反例质疑…"
              />
            </label>
          </ReadingWorkspace>
        </div>
      )}

      {mode === 'studio_expression' && (
        <div className="dw-pane">
          <Suspense fallback={<LoadingIndicator label="正在加载开放表达与精评工作台…" />}>
            <StudioCritiqueSurface />
          </Suspense>
        </div>
      )}
    </SurfaceCard>
  );
}
