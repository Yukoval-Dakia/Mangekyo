import type { AssessmentRelease } from '../../../modules/activity/assessment-values';
import type { WorkbookSourceQuestionRef } from '../../../modules/activity/workbook-values';
import { isRecord } from '../../shared/presentation/schema';
import { artifactNodes, compileArtifact } from '../../shared/presentation';
import { ArtifactView } from './presentation/ArtifactView';
import { Message } from './message';

export type BankQuestion = {
  id: string;
  kind: 'bank';
  prompt: string;
  selfCheck: false;
  sourceQuestionRef: WorkbookSourceQuestionRef;
  responseSchema: AssessmentRelease['items'][number]['slots'];
  interaction?: unknown;
  sharedMaterials: readonly unknown[];
};

type Choice = {id: string; label: string};
type SelectionControl = Choice & {kind: 'selection'; items: Choice[]; tail: string};

function choice(value: unknown): value is Choice {
  return isRecord(value) && typeof value.id === 'string' && typeof value.label === 'string';
}
function selectionControls(interaction: unknown): SelectionControl[] {
  if (!isRecord(interaction) || !Array.isArray(interaction.controls)) return [];
  return interaction.controls.filter((node): node is SelectionControl =>
    isRecord(node) && node.kind === 'selection' && typeof node.id === 'string' && typeof node.label === 'string' &&
    typeof node.tail === 'string' && Array.isArray(node.items) && node.items.every(choice));
}

export function BankAttachment({question, paperId}: {question: Pick<BankQuestion, 'id' | 'sharedMaterials' | 'interaction'>; paperId?: string}) {
  const projected = isRecord(question.interaction) && Array.isArray(question.interaction.controls);
  const artifact = question.interaction && !projected ? compileArtifact(question.interaction) : undefined;
  return <>
    {artifact?.ok && paperId ? <>
      <ArtifactView view={artifact.view} mount={{mountId: paperId + '-' + question.id, stateRev: 0}}
        unavailable={Object.fromEntries(artifactNodes(artifact.view)
          .filter(node => node.kind === 'action').map(node => [node.id, '这份卷面尚未提供动作与正式作答位的绑定。']))}
        onAction={() => {}}/>
      <p className="field-help">可在上方试操作。交卷以作答栏中填写的内容为准。</p>
    </> : artifact?.ok ? <aside>
      <h3>{artifact.view.title}</h3><p>{artifact.view.fallback}</p>
      {artifactNodes(artifact.view).map(node => node.kind === 'selection' &&
        <div key={node.id}><strong>{node.label}</strong><ul>{node.items.map(item => <li key={item.id}>{item.label}</li>)}</ul></div>)}
    </aside> : null}
    {projected && !paperId && selectionControls(question.interaction).map(control =>
      <p key={control.id}><strong>{control.label}</strong>　{control.items.map(item => item.label).join('　')}{control.tail}</p>)}
    {question.interaction != null && !projected && !artifact?.ok && <p role="status">互动题面暂时无法读取。</p>}
    {question.sharedMaterials?.map((material, index) => <aside key={index}>
      {isRecord(material) && Array.isArray(material.pieces) ? material.pieces.map((piece, i) =>
        isRecord(piece) && typeof piece.text === 'string' && <Message key={i} text={piece.text}/>)
        : <p>引用材料暂缺可展示的授权正文。</p>}
    </aside>)}
  </>;
}
