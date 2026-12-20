import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { contentConflict, fields, record, sourceUseOf } from '../views/parse.ts';
import {
  knowledgeEdgeEvidenceType, knowledgeUseKey, motifCheckText, openKnowledgeWalkEdge, parseEdgeEvidence, parseEdgeWrite, verifyKnowledgeEdge,
} from '../views/knowledge-edge.ts';
import { edgePurposes } from './knowledge-edge/purposes.ts';

export default defineCommand({
  type: 'content.recordKnowledgeEdgeEvidence',
  destructive: true,
  schema: {
    parse(input: unknown) {
      const value = record(input);
      fields(value, 'id', 'purpose', 'edge', 'method', 'motifNote');
      const { id, purpose, edge } = parseEdgeWrite(value);
      return { id, purpose, evidence: parseEdgeEvidence({ method: value.method, edge, motifNote: value.motifNote }) };
    },
  },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const sources = [...await verifyKnowledgeEdge(ctx, input.evidence.edge)];
    const note = input.evidence.motifNote;
    if (note) {
      const target = await openKnowledgeWalkEdge(ctx, note.edgeRef.id, { mode: 'following' });
      if (!target) throw contentConflict('共享母题已不可用。', 'evidence_changed');
      const turn = await ctx.read.fact(note.turnRef.id, { mode: 'following', requirePurpose: 'teaching' });
      const { verification: _proof, ...claim } = target.original;
      const { caseId, answer, turnOnly } = record(turn.value);
      if (input.purpose !== 'teaching' || knowledgeUseKey(sourceUseOf(target.fact)) !== knowledgeUseKey(note.edgeRef) ||
          JSON.stringify(claim) !== JSON.stringify(input.evidence.edge) || turn.type !== 'activity.studyTurn' ||
          knowledgeUseKey(sourceUseOf(turn)) !== knowledgeUseKey(note.turnRef) || caseId !== 'companion' || turnOnly ||
          typeof answer !== 'string' || !answer.slice(note.offset).trim()) {
        throw contentConflict('边界笔记的原边或作答已变化。', 'evidence_changed');
      }
      if (note.checkRef) {
        const check = await ctx.read.fact(note.checkRef.id, { mode: 'following', requirePurpose: 'teaching' });
        if (note.offset || knowledgeUseKey(sourceUseOf(check)) !== knowledgeUseKey(note.checkRef)
            || !motifCheckText(check, turn.ref.id)) {
          throw contentConflict('反例作答已变化。', 'evidence_changed');
        }
        sources.push(check);
      }
      sources.push(target.fact, turn);
    }
    return [{
      kind: 'create', id: input.id, factType: knowledgeEdgeEvidenceType,
      data: input.evidence, purpose: edgePurposes(input.purpose, sources),
    }];
  },
});
