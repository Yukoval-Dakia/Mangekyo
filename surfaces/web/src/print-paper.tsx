import { Fragment } from 'react';
import { BankAttachment, type BankQuestion } from './bank-question';
import { foldTexEscapes } from './math-blocks';
import MathText from './math-text';
import { groupPrintQuestions } from './print-materials';
import { ObjectiveChoiceList, stripChoiceOptionsSuffix, validQuestionChoice, type QuestionChoice } from './workbook-choices';
import { useWorkbookPresentation } from './workbook-presentation';
import { ReadState, useResource } from './workspace';
import './print-paper.css';

type Sheet = {
  revision?: number;
  title: string;
  questions: {
    id: string; prompt: string; unit?: string | null; kind: string;
    choice?: QuestionChoice | null;
    sharedMaterials?: BankQuestion['sharedMaterials']; interaction?: unknown; responseSchema?: BankQuestion['responseSchema'];
  }[];
};

export default function PrintPaper({ id }: { id: string }) {
  const sheet = useResource<Sheet>('/papers/' + id + '/print');
  const paper = sheet.error ? undefined : sheet.data;
  const display = useWorkbookPresentation(id, paper?.revision, paper?.questions.map(q => q.id) ?? []);
  return (
    <main className="print-paper clean-workbook" data-paper-id={id}>
      <div className="study-actions print-controls">
        <a href={'/papers/' + id}>返回原卷</a>
        <button className="primary-button" disabled={!paper || !display.allowed} onClick={async () => { await document.fonts.ready; window.print(); }}>
          打印或存为 PDF
        </button>
      </div>
      <ReadState resource={sheet} />
      {paper && !display.allowed && !display.error && <p role="status">正在确认打印卷展示许可…</p>}
      {display.error && <p role="alert">{display.error} <button onClick={display.retry}>重试</button></p>}
      {paper && display.allowed && (
        <>
          <h1>{paper.title}</h1>
          <p className="print-meta">姓名 __________________　日期 __________________</p>
          {groupPrintQuestions(paper.questions).map(group => (
            <Fragment key={group.start}>
              {group.materials.length > 0 && (
                <section className="print-shared-material">
                  <h2>{group.questions.length === 1 ? '共用材料' : `阅读下面的共用材料，完成第 ${group.start + 1}–${group.start + group.questions.length} 题`}</h2>
                  {group.materials.map((material, index) => (
                    <div className="formatted-reply" key={index}>
                      {material.title && material.title !== '共用材料' && <h3>{material.title}</h3>}
                      {material.text.map((text, piece) => <MathText key={piece} text={text} />)}
                    </div>
                  ))}
                </section>
              )}
              {group.questions.map((question, index) => {
                const choice = validQuestionChoice(question.choice);
                const stem = stripChoiceOptionsSuffix(question.prompt, choice);
                return (
                  <section key={question.id} id={question.id} data-question-id={question.id} data-question-kind={question.kind}>
                    <h2>
                      第 {group.start + index + 1} 题
                      {choice && <small className="print-question-type">{choice.multiple ? '多选题' : '单选题'}</small>}
                    </h2>
                    <div className="formatted-reply"><MathText text={foldTexEscapes(stem)} /></div>
                    {choice && <ObjectiveChoiceList options={choice.options} multiple={choice.multiple} readOnlyPrint />}
                    {question.kind === 'bank' && (
                      <>
                        <BankAttachment question={{ id: question.id, sharedMaterials: [], interaction: question.interaction }} />
                        {question.responseSchema?.flatMap(slot => slot.fields.map(field => (
                          <p key={JSON.stringify([slot.slotId, field.path])}>{slot.slotId}{field.path}　__________________</p>
                        )))}
                      </>
                    )}
                    {question.unit && <p className="print-question-unit"><small>单位　{question.unit}</small></p>}
                    {!choice && (
                      <div className={question.kind === 'rubric' ? 'answer-lines answer-lines--essay' : 'answer-lines'} aria-hidden="true" />
                    )}
                  </section>
                );
              })}
            </Fragment>
          ))}
        </>
      )}
    </main>
  );
}
