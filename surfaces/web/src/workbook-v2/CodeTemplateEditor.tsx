import { isRecord, parseStructuredBankAnswerRows } from '../shared/safe-values.ts';

export type CodeTemplate = {
  readonly slotId: string;
  readonly path: string;
  readonly templateCode: string;
  readonly slotIds: readonly string[];
};

export function CodeTemplateEditor({ template, answer, disabled, onChange }: {
  readonly template: CodeTemplate;
  readonly answer: string;
  readonly disabled?: boolean | undefined;
  readonly onChange?: (answer: string) => void;
}) {
  const { slotId, path, templateCode, slotIds } = template;
  const rows = parseStructuredBankAnswerRows(answer) ?? [];
  const value = rows.find(row => row.slotId === slotId && row.path === path)?.value;
  const saved = value?.kind === 'structured' && isRecord(value.value) && isRecord(value.value.slotAnswers)
    ? value.value.slotAnswers : {};
  const slotAnswers = Object.fromEntries(slotIds.flatMap(id => {
    const expression = Object.hasOwn(saved, id) ? saved[id] : undefined;
    return typeof expression === 'string' ? [[id, expression]] : [];
  }));

  function update(id: string, expression: string) {
    const next = { ...slotAnswers, [id]: expression };
    const kept = rows.filter(row => row.slotId !== slotId || row.path !== path);
    if (Object.values(next).some(value => value.trim())) {
      kept.push({ slotId, path, value: { kind: 'structured', value: { slotAnswers: next } } });
    }
    onChange?.(kept.length ? JSON.stringify(kept) : '');
  }

  return (
    <div className="wbv2-code-editor-wrap">
      <span className="wbv2-feedback-label">Python 代码模板</span>
      <pre className="wbv2-code-pre"><code>{templateCode}</code></pre>
      <div className="wbv2-bank-slots" role="group" aria-label={onChange ? '填入 Python 表达式' : '提交的 Python 表达式'}>
        {slotIds.map(id => (
          <label key={id} className="wbv2-bank-slot-label">
            <span>槽位 <code>{id}</code></span>
            <input type="text" value={Object.hasOwn(slotAnswers, id) ? slotAnswers[id] ?? '' : ''}
              aria-label={`槽位 ${id}`} placeholder="填写 Python 表达式" maxLength={2_000} spellCheck={false}
              autoCapitalize="off" autoComplete="off" disabled={disabled} readOnly={!onChange}
              onChange={event => update(id, event.currentTarget.value)} />
          </label>
        ))}
      </div>
    </div>
  );
}
