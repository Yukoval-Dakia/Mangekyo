import { openSealedPractice } from '../views/sealed-practice.ts';
import { openFactOrNull } from '../views/validation.ts';
import { defineCommand, isFactNotFound, type CommandContext } from '@mangekyo/kernel';
import {
  helpAppliesTo, helpExposure, helpExposureInput, helpExposureType, recordHelpExposureCommand, sameHelpRef, sameHelpTarget,
  type HelpExposureEvent, type HelpPresentation, type HelpRef,
} from '../views/help-exposure-values.ts';
import { reopenControlledHelpBasis } from '../views/help-exposure-basis.ts';
import { storagePurpose } from '../views/library-values.ts';
import { posttestIssuance, posttestIssuanceType, retentionTeachingPurpose } from '../views/retention-posttest.ts';

const readPinned = (ctx: CommandContext, ref: HelpRef) => ctx.read.fact(ref.id, { mode: 'pinned', rev: ref.rev });

async function readHelp(ctx: CommandContext, ref: HelpRef) {
  const fact = await readPinned(ctx, ref);
  if (fact.type !== helpExposureType) throw new Error('帮助事件引用无效。');
  return helpExposure(fact.value);
}

async function verifyPresentation(ctx: CommandContext, presentation: HelpPresentation): Promise<void> {
  const { mount, content, step } = presentation;
  await readPinned(ctx, content);
  const release = await openFactOrNull(ctx.read, mount.issuance.id, { mode: 'pinned', rev: mount.issuance.rev }, isFactNotFound);
  if (!release) {
    // 封闭练习交卷才生成卷面。此前只允许以已封存的题源和预留卷面核验本人请求的一级提示。
    const sealed = await openSealedPractice(ctx.read, mount.activityId);
    if (!sealed || !sameHelpRef(sealed.custody.value.paper, mount.issuance) || !sameHelpRef(sealed.custody.value.question, content) ||
      !sealed.paper.questions.some(item => item.id === mount.item.itemId) || presentation.alsoAppliesTo.length ||
      presentation.controlledBasis || !presentation.learnerRequested || step.kind !== 'hint_l1') {
      throw new Error('提示与本次封闭练习不符。');
    }
    return;
  }
  if (presentation.controlledBasis && (
    release.type !== posttestIssuanceType || !release.purpose.includes(retentionTeachingPurpose) ||
    presentation.mount.activityId !== release.ref.id || posttestIssuance(release.value).itemId !== presentation.mount.item.itemId ||
    presentation.alsoAppliesTo.length || !presentation.controlledBasis.some(w => sameHelpRef(w, presentation.content)) ||
    !await reopenControlledHelpBasis(ctx.read, ctx.learner, presentation.controlledBasis, retentionTeachingPurpose)
  )) throw new Error('受控帮助与本次教学发放不符。');
}

async function readDisplay(ctx: CommandContext, ref: HelpRef) {
  const event = await readHelp(ctx, ref);
  if (event.kind !== 'displayed') throw new Error('需要实际展示的帮助记录。');
  await verifyPresentation(ctx, event);
  return event;
}

async function verifyActionOrSubmission(ctx: CommandContext, ref: HelpRef): Promise<void> {
  if ((await readPinned(ctx, ref)).type === helpExposureType) throw new Error('需要独立的实际操作或作答记录。');
}

async function verifyReferences(ctx: CommandContext, data: HelpExposureEvent): Promise<void> {
  if (data.kind === 'prepared' || data.kind === 'offered' || data.kind === 'opened' || data.kind === 'displayed') {
    await verifyPresentation(ctx, data);
  } else if (data.kind === 'used') {
    if (!helpAppliesTo(await readDisplay(ctx, data.display), data.target)) throw new Error('使用的帮助不覆盖此作答。');
    await verifyActionOrSubmission(ctx, data.operation);
  } else if (data.kind === 'assisted-completion') {
    const use = await readHelp(ctx, data.use);
    if (use.kind !== 'used' || !sameHelpTarget(use.target, data.answer.target)) throw new Error('需要与此作答对应的实际使用记录。');
    await readDisplay(ctx, use.display);
    await verifyActionOrSubmission(ctx, use.operation);
    await verifyActionOrSubmission(ctx, data.answer.submission);
  } else if (data.kind === 'follow-up') {
    await readDisplay(ctx, data.display);
    await verifyActionOrSubmission(ctx, data.answer.submission);
  }
}

export default defineCommand({
  type: recordHelpExposureCommand, destructive: false, schema: { parse: helpExposureInput },
  write: async (ctx, { id, data }) => {
    await verifyReferences(ctx, data);
    const purpose = 'controlledBasis' in data && data.controlledBasis ? [storagePurpose, retentionTeachingPurpose] : [storagePurpose];
    return [{ kind: 'create', id, factType: helpExposureType, data, purpose }];
  },
});
