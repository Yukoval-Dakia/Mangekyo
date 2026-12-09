import type { AssessmentRelease } from '../../../modules/activity/views/assessment-values';
import type { WorkbookSourceQuestionRef } from '../../../modules/activity/views/workbook-values';
import { artifactNodes, compileArtifact } from '../../shared/presentation';
import { isRecord } from '@mangekyo/contracts/presentation';
import { Message } from './message';
import { ArtifactView } from './presentation/ArtifactView';

export type BankQuestion = {
  id: string; kind: 'bank'; prompt: string; selfCheck: false;
  sourceQuestionRef: WorkbookSourceQuestionRef;
  responseSchema: AssessmentRelease['items'][number]['slots'];
  interaction?: unknown;
  sharedMaterials: readonly unknown[];
};

type Choice = { id: string; label: string };
type SelectionControl = Choice & { kind: 'selection'; items: Choice[]; tail: string };

const isChoice = (v: unknown): v is Choice => isRecord(v) && typeof v.id === 'string' && typeof v.label === 'string';
function selectionControls(interaction: unknown): SelectionControl[] {
  if (!isRecord(interaction) || !Array.isArray(interaction.controls)) return [];
  return interaction.controls.filter((n): n is SelectionControl =>
    isRecord(n) && n.kind === 'selection' && typeof n.id === 'string' && typeof n.label === 'string' &&
    typeof n.tail === 'string' && Array.isArray(n.items) && n.items.every(isChoice));
}

export function BankAttachment({ question, paperId }: { question: Pick<BankQuestion, 'id' | 'sharedMaterials' | 'interaction'>; paperId?: string }) {
  const projected = isRecord(question.interaction) && Array.isArray(question.interaction.controls);
  const artifact = question.interaction && !projected ? compileArtifact(question.interaction) : undefined;
  return (
    <>
      {artifact?.ok && paperId ? (
        <>
          <ArtifactView view={artifact.view} mount={{ mountId: `${paperId}-${question.id}`, stateRev: 0 }}
            unavailable={Object.fromEntries(artifactNodes(artifact.view).filter(n => n.kind === 'action').map(n => [n.id, '这份卷面尚未提供动作与正式作答位的绑定。']))}
            onAction={() => {}} />
          <p className="field-help">可在上方试操作。交卷以作答栏中填写的内容为准。</p>
        </>
      ) : artifact?.ok ? (
        <aside>
          <h3>{artifact.view.title}</h3><p>{artifact.view.fallback}</p>
          {artifactNodes(artifact.view).map(node => node.kind === 'selection' && (
            <div key={node.id}><strong>{node.label}</strong><ul>{node.items.map(item => <li key={item.id}>{item.label}</li>)}</ul></div>
          ))}
        </aside>
      ) : null}
      {projected && !paperId && selectionControls(question.interaction).map(control => (
        <p key={control.id}><strong>{control.label}</strong>　{control.items.map(item => item.label).join('　')}{control.tail}</p>
      ))}
      {question.interaction != null && !projected && !artifact?.ok && <p role="status">互动题面暂时无法读取。</p>}
      {question.sharedMaterials?.map((material, index) => (
        <aside key={index}>
          {isRecord(material) && Array.isArray(material.pieces)
            ? material.pieces.map((piece, i) => isRecord(piece) && typeof piece.text === 'string' && <Message key={i} text={piece.text} />)
            : <p>引用材料暂缺可展示的授权正文。</p>}
        </aside>
      ))}
    </>
  );
}
