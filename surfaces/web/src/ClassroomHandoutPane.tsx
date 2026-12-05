import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  distillHandoutBlock, patchClassroomHandout, saveHandoutBlockState, submitHandoutBlock,
  type Classroom, type HandoutBlock, type HandoutBlockStatus,
} from './classroom-contract';
import { Icon } from './icons';
import MathText from './math-text';
import { ArtifactView } from './presentation/ArtifactView';
import { Banner, Button, Chip, SurfaceCard } from './ui';
import { loadFaultPatterns, type FaultPatternWire } from './workbook-v2/api';
import { InhibitionAnchorCard } from './workbook-v2/InhibitionAnchorCard';
import { MasterCraftPanel } from './workbook-v2/MasterCraftPanel';

const STATUS_LABEL: Record<HandoutBlockStatus, string> = {
  unpresented: '待讲',
  presented: '已呈现 · 冻结',
  answered: '已作答 · 冻结',
  skipped: '已跳过',
};

const KIND_LABEL: Record<HandoutBlock['kind'], string> = {
  explanation: '讲解',
  question: '真题',
  artifact: '交互图解',
};

const VERDICT_LABEL: Record<string, { label: string; tone: 'sage' | 'amber' | 'neutral' }> = {
  correct: { label: '答对了', tone: 'sage' },
  incorrect: { label: '有偏差', tone: 'amber' },
  partial: { label: '部分正确', tone: 'neutral' },
  'self-check': { label: '已提交 · 对照解析', tone: 'neutral' },
};

export interface ClassroomHandoutPaneProps {
  readonly room: Classroom;
  readonly focusedBlockId: string | null;
  readonly onFocusBlock: (block: HandoutBlock, prefillPrompt?: string) => void;
  readonly onRoomUpdated: (next: Classroom) => void;
  readonly onArchive: () => Promise<boolean>;
  readonly archiving: boolean;
}

export function ClassroomHandoutPane({
  room,
  focusedBlockId,
  onFocusBlock,
  onRoomUpdated,
  onArchive,
  archiving,
}: ClassroomHandoutPaneProps) {
  const handout = room.handout!;
  const archived = room.status === 'archived' || Boolean(handout.archivedSnapshot);
  const [draftAnswers, setDraftAnswers] = useState<Record<string, string>>({});
  const [busyBlockId, setBusyBlockId] = useState<string | null>(null);
  const [distilledLinks, setDistilledLinks] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ tone: 'sage' | 'danger'; text: string } | null>(null);
  const [faultPatterns, setFaultPatterns] = useState<readonly FaultPatternWire[]>([]);
  const pendingBridgeRef = useRef<Map<string, Record<string, unknown>>>(new Map());
  const bridgeTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const [localBridgeStates, setLocalBridgeStates] = useState<Record<string, Record<string, unknown>>>({});

  const flushBridgeState = useCallback(async (blockId?: string) => {
    const ids = blockId ? [blockId] : [...pendingBridgeRef.current.keys()];
    for (const id of ids) {
      const timer = bridgeTimersRef.current.get(id);
      if (timer) {
        clearTimeout(timer);
        bridgeTimersRef.current.delete(id);
      }
      const patch = pendingBridgeRef.current.get(id);
      if (!patch) continue;
      pendingBridgeRef.current.delete(id);
      if (archived) continue;
      try {
        const updated = await saveHandoutBlockState(room.id, id, patch);
        onRoomUpdated(updated);
      } catch { /* non-blocking background sync */ }
    }
  }, [archived, onRoomUpdated, room.id]);

  useEffect(() => () => {
    void flushBridgeState();
  }, [flushBridgeState]);

  useEffect(() => {
    let active = true;
    void loadFaultPatterns()
      .then(res => { if (active) setFaultPatterns(res.patterns); })
      .catch(() => {});
    return () => { active = false; };
  }, [room.id]);

  const patternByConcept = useMemo(() => {
    const map = new Map<string, FaultPatternWire>();
    for (const p of faultPatterns) map.set(p.conceptId, p);
    return map;
  }, [faultPatterns]);

  const handleSubmitQuestion = useCallback(async (block: Extract<HandoutBlock, { kind: 'question' }>) => {
    const answer = (draftAnswers[block.id] ?? '').trim();
    if (!answer) {
      setNotice({ tone: 'danger', text: '请先写下或选择你的作答后再提交。' });
      return;
    }
    setBusyBlockId(block.id);
    setNotice(null);
    try {
      await flushBridgeState();
      const res = await submitHandoutBlock(room.id, block.id, answer);
      onRoomUpdated(res.classroom);
      setNotice({ tone: 'sage', text: `「${block.title}」已原位提交并记入正式学习记录。` });
    } catch (err) {
      setNotice({ tone: 'danger', text: err instanceof Error ? err.message : '提交作答失败，请重试。' });
    } finally {
      setBusyBlockId(null);
    }
  }, [draftAnswers, flushBridgeState, onRoomUpdated, room.id]);

  const handleBridgeState = useCallback((blockId: string, patch: Readonly<Record<string, unknown>>) => {
    if (archived) return;
    const merged = { ...(pendingBridgeRef.current.get(blockId) ?? {}), ...patch };
    pendingBridgeRef.current.set(blockId, merged);
    setLocalBridgeStates(prev => ({ ...prev, [blockId]: { ...(prev[blockId] ?? {}), ...patch } }));
    const existing = bridgeTimersRef.current.get(blockId);
    if (existing) clearTimeout(existing);
    bridgeTimersRef.current.set(blockId, setTimeout(() => { void flushBridgeState(blockId); }, 300));
  }, [archived, flushBridgeState]);

  const handleDistill = useCallback(async (block: HandoutBlock) => {
    setBusyBlockId(block.id);
    setNotice(null);
    try {
      const receipt = await distillHandoutBlock(room.id, block.id);
      if (receipt.classroom) onRoomUpdated(receipt.classroom);
      setDistilledLinks(prev => ({ ...prev, [block.id]: receipt.href }));
      setNotice({ tone: 'sage', text: `「${block.title}」已一键沉淀进你的个人活教材。` });
    } catch (err) {
      setNotice({ tone: 'danger', text: err instanceof Error ? err.message : '沉淀进教材失败，请重试。' });
    } finally {
      setBusyBlockId(null);
    }
  }, [onRoomUpdated, room.id]);

  const handleSkipUnpresented = useCallback(async (block: HandoutBlock) => {
    if (archived || block.status !== 'unpresented') return;
    setBusyBlockId(block.id);
    setNotice(null);
    try {
      const updated = await patchClassroomHandout(room.id, room.rev, [{ op: 'skip', targetBlockId: block.id }]);
      onRoomUpdated(updated);
    } catch (err) {
      setNotice({ tone: 'danger', text: err instanceof Error ? err.message : '无法跳过该讲义块。' });
    } finally {
      setBusyBlockId(null);
    }
  }, [archived, onRoomUpdated, room.id, room.rev]);

  const doneCount = handout.blocks.filter(b => b.status === 'presented' || b.status === 'answered').length;

  return (
    <section className="classroom-handout-pane" aria-label="活讲义主体">
      <nav className="classroom-outline-rail" aria-label="讲义大纲">
        <div className="classroom-outline-meta">
          <strong>活讲义 · 第 {handout.rev} 版</strong>
          <span>{doneCount}/{handout.blocks.length} 块已学{archived ? ' · 已归档冻结' : ''}</span>
        </div>
        <div className="classroom-outline-chips">
          {handout.blocks.map((blk, i) => (
            <button
              key={blk.id}
              type="button"
              className="classroom-outline-pill"
              data-status={blk.status}
              data-focused={focusedBlockId === blk.id || undefined}
              onClick={() => {
                onFocusBlock(blk);
                document.getElementById(`handout-block-${blk.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
              }}
            >
              <span>{i + 1}. {blk.title}</span>
              <small>{KIND_LABEL[blk.kind]}</small>
            </button>
          ))}
        </div>
      </nav>

      {notice && <Banner tone={notice.tone}>{notice.text}</Banner>}
      {archived && (
        <Banner tone="sage">
          本课已收课归档：讲义版本、题干快照、作答与交互状态均已严格冻结，后续题库或教材修订不会改动本课回放。
        </Banner>
      )}

      <ol className="classroom-handout-blocks">
        {handout.blocks.map((block, index) => {
          const isFrozen = archived || block.status === 'presented' || block.status === 'answered';
          const isAiUpdated = !archived && block.updatedByAiRev === handout.rev && block.status === 'unpresented';
          const distillHref = distilledLinks[block.id] ?? (
            block.kind !== 'question' && block.distilledToPageId
              ? `/textbooks/page#textbook=${encodeURIComponent(block.distilledToPageId)}`
              : undefined
          );
          const matchedPattern = block.kind === 'explanation'
            ? (block.conceptId ? patternByConcept.get(block.conceptId) : faultPatterns[0])
            : undefined;

          return (
            <li
              key={block.id}
              id={`handout-block-${block.id}`}
              className="classroom-handout-item"
              data-kind={block.kind}
              data-status={block.status}
              data-frozen={isFrozen || undefined}
              data-ai-updated={isAiUpdated || undefined}
              data-focused={focusedBlockId === block.id || undefined}
            >
              <SurfaceCard tone={block.status === 'skipped' ? 'low' : 'lowest'} pad="comfortable" className="classroom-block-card">
                <header className="classroom-block-head">
                  <div className="classroom-block-title-row">
                    <span className="classroom-block-index">{index + 1}</span>
                    <h3>{block.title}</h3>
                  </div>
                  <div className="classroom-block-badges">
                    <Chip tone="neutral">{KIND_LABEL[block.kind]}</Chip>
                    <Chip tone={block.status === 'answered' ? 'sage' : isAiUpdated ? 'amber' : 'neutral'}>
                      {isAiUpdated ? 'AI 刚刚更新' : STATUS_LABEL[block.status]}
                    </Chip>
                  </div>
                </header>

                {block.kind === 'explanation' && (
                  <div className="classroom-block-body">
                    <MathText text={block.markdown} />
                    {matchedPattern && index === 0 && (
                      <div className="classroom-block-anchor">
                        <InhibitionAnchorCard pattern={matchedPattern} compact />
                      </div>
                    )}
                  </div>
                )}

                {block.kind === 'question' && (
                  <div className="classroom-block-body classroom-question-block">
                    <div className="classroom-question-stem">
                      <MathText text={block.snapshot.prompt} />
                    </div>
                    {block.status !== 'answered' && !archived ? (
                      <div className="classroom-question-input">
                        {block.snapshot.choices?.length ? (
                          <div className="classroom-choice-group" role="radiogroup" aria-label="题目选项">
                            {block.snapshot.choices.map(choice => {
                              const selected = (draftAnswers[block.id] ?? '') === choice;
                              return (
                                <button
                                  key={choice}
                                  type="button"
                                  className="classroom-choice-btn"
                                  data-selected={selected || undefined}
                                  onClick={() => setDraftAnswers(prev => ({ ...prev, [block.id]: choice }))}
                                >
                                  <MathText text={choice} />
                                </button>
                              );
                            })}
                          </div>
                        ) : (
                          <textarea
                            rows={3}
                            maxLength={4000}
                            value={draftAnswers[block.id] ?? ''}
                            placeholder="在这里原位写下你的思路或答案，提交后写入正式学习记录…"
                            onChange={e => setDraftAnswers(prev => ({ ...prev, [block.id]: e.target.value }))}
                          />
                        )}
                        <div className="classroom-question-submit-row">
                          <Button
                            variant="filled"
                            size="sm"
                            loading={busyBlockId === block.id}
                            disabled={busyBlockId !== null}
                            onClick={() => void handleSubmitQuestion(block)}
                          >
                            原位提交作答
                          </Button>
                        </div>
                      </div>
                    ) : block.answerState ? (
                      <div className="classroom-question-review">
                        <div className="classroom-review-row">
                          <strong>你的作答：</strong>
                          <span>{block.answerState.answer}</span>
                          {VERDICT_LABEL[block.answerState.result] && (
                            <Chip tone={VERDICT_LABEL[block.answerState.result]!.tone}>
                              {VERDICT_LABEL[block.answerState.result]!.label}
                            </Chip>
                          )}
                        </div>
                        {block.answerState.expected && (
                          <div className="classroom-review-row">
                            <strong>参考答案：</strong>
                            <MathText text={block.answerState.expected} />
                          </div>
                        )}
                        <MasterCraftPanel
                          cleanSolution={block.answerState.explanation ?? null}
                          masterFirst30s={block.snapshot.masterFirst30s ?? null}
                          heading="解析与审题视角"
                        />
                      </div>
                    ) : (
                      <p className="classroom-inline-hint">已归档 · 本题未作答。</p>
                    )}
                  </div>
                )}

                {block.kind === 'artifact' && (
                  <div className="classroom-block-body classroom-artifact-block">
                    <ArtifactView
                      view={block.view}
                      mount={{ mountId: block.mountId ?? block.id, stateRev: block.updatedByAiRev ?? 1 }}
                      sessionId={room.sessionId}
                      bridgeState={localBridgeStates[block.id] ? { ...(block.bridgeState ?? {}), ...localBridgeStates[block.id] } : block.bridgeState}
                      readOnly={archived}
                      onAction={() => {}}
                      onBridgeStateChange={patch => handleBridgeState(block.id, patch)}
                      onPivotAction={act => {
                        const prompt = typeof act.payload.prompt === 'string' ? act.payload.prompt : act.label;
                        onFocusBlock(block, prompt);
                      }}
                    />
                  </div>
                )}

                <footer className="classroom-block-actions">
                  {!archived && (
                    <Button variant="text" size="sm" onClick={() => onFocusBlock(block)}>
                      {block.kind === 'question' ? '就此题追问' : block.kind === 'artifact' ? '就此交互追问' : '就此段追问'}
                    </Button>
                  )}
                  {distillHref ? (
                    <Button variant="tonal" size="sm" href={distillHref} icon={<Icon name="document" />}>
                      已沉淀 · 查看教材
                    </Button>
                  ) : (
                    <Button
                      variant="text"
                      size="sm"
                      loading={busyBlockId === block.id}
                      disabled={busyBlockId !== null}
                      onClick={() => void handleDistill(block)}
                    >
                      沉淀进我的教材
                    </Button>
                  )}
                  {!archived && block.status === 'unpresented' && (
                    <Button
                      variant="text"
                      size="sm"
                      disabled={busyBlockId !== null}
                      onClick={() => void handleSkipUnpresented(block)}
                    >
                      已掌握 · 跳过
                    </Button>
                  )}
                </footer>
              </SurfaceCard>
            </li>
          );
        })}
      </ol>

      {!archived && (
        <div className="classroom-archive-bar">
          <span className="classroom-inline-hint">达到理解目标即可随时收课，不强制塞入变式题或额外检查。</span>
          <Button variant="tonal" size="sm" loading={archiving} disabled={archiving} onClick={() => { void flushBridgeState().then(() => onArchive()); }}>
            收课归档
          </Button>
        </div>
      )}
    </section>
  );
}
