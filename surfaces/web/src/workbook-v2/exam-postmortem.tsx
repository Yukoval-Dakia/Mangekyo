export type Postmortem = {
  readonly complete: boolean;
  readonly layers: readonly { readonly kind: string; readonly label: string; readonly points: number;
    readonly entries: readonly { readonly question: number; readonly points: number }[] }[];
  readonly tailItems: readonly number[];
  readonly tailReason: 'no_time' | 'calculation' | null;
  readonly contracts: readonly { readonly id: string; readonly text: string }[];
  readonly reconciled: readonly { readonly id: string; readonly text: string;
    readonly state: 'recurs' | 'no_matching_record' }[];
};

export function ExamPostmortem({ report, busy, onTailReason }: {
  readonly report: Postmortem;
  readonly busy: boolean;
  readonly onTailReason: (reason: NonNullable<Postmortem['tailReason']>) => void;
}) {
  return <div className="paper-process-review">
    <h3>实考四层失分战报</h3>
    {!report.complete && <p>待其余页读完后生成下次考试动作。</p>}
    <dl>{report.layers.map(layer => <div key={layer.kind}>
      <dt>{layer.label}</dt>
      <dd>{layer.entries.length ? `${layer.points} 分 · 第 ${layer.entries.map(item => item.question).join('、')} 题` : '暂无实证记录'}</dd>
    </div>)}</dl>
    {report.tailItems.length > 0 && <div>
      <p>卷尾连续空白 · 第 {report.tailItems.join('、')} 题</p>
      <div className="study-actions">
        <button type="button" className="tonal-button" aria-pressed={report.tailReason === 'no_time'} disabled={busy}
          onClick={() => onTailReason('no_time')}>没时间做</button>
        <button type="button" className="tonal-button" aria-pressed={report.tailReason === 'calculation'} disabled={busy}
          onClick={() => onTailReason('calculation')}>考场算错</button>
      </div>
    </div>}
    {report.contracts.length > 0 && <><h3>下次考试动作</h3>
      <ol>{report.contracts.map(action => <li key={action.id}>{action.text}</li>)}</ol></>}
    {report.reconciled.length > 0 && <><h3>上次动作对账</h3>
      <ul>{report.reconciled.map(action => <li key={action.id}>{action.text} · {action.state === 'recurs' ? '本次仍有对应记录' : '本次暂无对应记录'}</li>)}</ul></>}
  </div>;
}
