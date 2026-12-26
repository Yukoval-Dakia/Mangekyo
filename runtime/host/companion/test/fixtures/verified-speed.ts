import type { Db, FactId } from '@mangekyo/kernel/host-api';
import { verificationSteps } from '@mangekyo/module-content/views/question-effects';
import {
  evaluateQuestionVerification, questionVerificationMethodVersion,
} from '@mangekyo/module-content/views/question-state';
import { numericQuestion, localVerificationExecution } from '../../../../../modules/content/samples/fixtures/question.ts';
import { storageRead, studioHost, studioLearner } from '../../../core/identity.ts';
import { saveQuestionCommand } from '../../../knowledge/authoring.ts';
import { workbookPaper } from '@mangekyo/module-activity/views/workbook-values';
import { numericQ, type Send } from '../companion-test-helpers.ts';
import { readVerificationContext, seedVerification } from './question-verification.ts';

export async function readEpoch(db: Db, id: FactId) {
  const fact = await studioHost(db).snapshot(tx => storageRead(tx).fact(id, { mode: 'following' }));
  return { id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch };
}

export async function verifiedSpeedQuestions(db: Db, send: Send, sourceId: FactId, variantId: FactId) {
  const question = async (id: FactId, title: string, prompt: string, answer: number) => {
    const asset = numericQuestion(title, prompt, 'ans', answer, [
      { id: 'solution', parentId: null, body: { kind: 'text', text: `PRIVATE_SPOILER_${answer}` } },
    ]);
    await send(saveQuestionCommand, id, { id, purpose: 'teaching', asset });
    const version = await readEpoch(db, id);
    const { tick, recheck } = await readVerificationContext(db, studioLearner, id);
    const basis = { ...version, recheck, methodVersion: questionVerificationMethodVersion };
    const checks = verificationSteps.map(({ stepKey }, i) => ({
      invocationId: `${id}:${stepKey}`, execution: localVerificationExecution((i + 1).toString(16)),
      result: { answerKey: String(answer), conditionKey: title, reasoning: 'PRIVATE', eligible: true },
    }));
    await seedVerification(db, studioLearner, basis, tick, 'content/question-verification',
      evaluateQuestionVerification(basis, checks));
    return version;
  };
  const prompt = '2秒走10米求速度';
  const srcQ = await question(sourceId, '速度源题', prompt, 5);
  const varQ = await question(variantId, '速度变式', '3秒走18米求速度', 6);
  const paper = (conceptId: FactId) => workbookPaper({
    title: '力学诊断卷', materialId: null, savedAt: '2026-06-15T08:00:00.000Z',
    questions: [{
      ...numericQ, prompt, answer: 5, conceptIds: [conceptId], sourceQuestionRef: { id: srcQ.id, rev: srcQ.rev },
    }],
  });
  return { srcQ, varQ, question, paper };
}
