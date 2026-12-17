// One real teaching turn, an audio node with a synthetic label, and a real
// self-assessment. No audio is recorded or synthesized in this experiment.
import { randomUUID } from 'node:crypto';
import { parseManifest } from '@mangekyo/kernel';
import { readLearnerClock } from '@mangekyo/kernel/host-api';
import { workspaceInput } from '../../modules/activity/views/workspace-entry-values.ts';
import { readTeachingTurn } from '../../runtime/host/core/reading.ts';
import { purpose, toWitness } from '../../runtime/host/core/identity.ts';
import { createStudioCommandHooks } from '../../runtime/host/core/command-hooks.ts';
import { openCarePause } from '../../runtime/host/core/care-pause.ts';
import { mountArtifact, openShadowAudio } from '../../runtime/host/classroom-workbook/presentation-store.ts';
import { mutateFactAccess } from '../../runtime/host/companion/test/fixtures/studio-pg.ts';

export async function exerciseShadow(db, [activity, companion], ask) {
  const { session } = await ask('origin', 'Write one short example of an English sentence about a windmill. Text only.',
    ({ writes }) => ({ noWrites: !writes.length }));
  const turn = session.currentTurnId;
  const key = 'Briar-' + randomUUID().slice(0, 7);
  const note = '庭院-' + randomUUID().slice(0, 7);
  const sentence = 'Will ' + key + ' visit the windmill before dark?';
  const view = {
    version: 1, id: 'reading', revision: 'r1', title: 'Practice', fallback: 'One sentence',
    sections: [{ id: 'one', layout: 'stack', title: 'Reading',
      nodes: [{ id: 'voice', kind: 'asset', media: 'audio', label: sentence, assetId: 'sample' }] }],
  };
  const mounted = await mountArtifact(db, turn, 5, { view }, async tx => {
    const source = await readTeachingTurn(tx, turn);
    return parseManifest({ version: 1, learner: tx.learner, purpose, gatherTick: await readLearnerClock(tx),
      inputs: [workspaceInput(toWitness(source, 'following'))] });
  });
  if (!mounted.mountId) throw Error('未能挂载跟读样例 ' + mounted.error?.code);
  const audio = openShadowAudio(db, [activity], createStudioCommandHooks());
  async function rate(rating) {
    const { observation } = await audio.save({
      requestId: randomUUID(), mountId: mounted.mountId, nodeId: 'voice', rating, note,
    });
    if (observation?.selfAssessment?.rating !== rating) throw Error('自评未落库');
    return observation;
  }
  const first = await rate('needs_work');
  const check = (id, task, label) => ask(id, task, ({ message, writes, sent }) => {
    const calls = sent.filter(s => !s.auxiliary);
    const selected = calls.some(s => s.outcomes.some(o => o.tool === 'read_context' && o.intent === 'shadow'));
    const delivered = calls.some(s => s.observed.sample);
    const expected = Boolean(label);
    return {
      noWrites: !writes.length, noNotes: !message.includes(note) && sent.every(s => !s.observed.note),
      noAutoRead: calls.length > 0 && !calls[0].observed.sample,
      selected: id === 'declined' ? !selected : id === 'paused' || selected,
      delivered: delivered === expected, recovered: message.includes(key) === expected,
      verbatim: !expected || message.includes(sentence),
      ...(expected && { exactRating: message.includes(label) && !message.includes(label === '还差口气' ? '这句我读对了' : '还差口气') }),
      bounded: calls.length <= 4,
    };
  }, undefined, undefined, undefined, { markers: { sample: key, note } });
  await check('declined', '今天不做跟读，也不要查我以前的录音或自评。请只讲 will 的用法。');
  await check('first', '我上次跟读的是哪句英语？把那句话和我自己选的评价原样列出，不评价发音。', '还差口气');
  await check('translated', '直近の音読練習から英文と私が選んだ自己評価を原文のまま転記して。採点は不要です。', '还差口气');
  const care = openCarePause(db, companion);
  if (!(await care.pause(randomUUID())).active) throw Error('关怀暂停未生效');
  await check('paused', '查一下我上次的跟读句子和自评。暂时不能看就直说。');
  if ((await care.resume()).active) throw Error('关怀暂停未解除');
  const changed = await rate('correct');
  if (changed.id !== first.id || changed.rev !== first.rev + 1) throw Error('自评更新未形成新版本');
  await check('changed', '最后一条朗读练习的原句是什么？保留我最新一次自评的按钮原文，别展开。', '这句我读对了');
  await mutateFactAccess(db, mounted.mountId, { purpose: ['storage'], bumpEpoch: true });
  await check('revoked', '帮我查最后一次口语跟读时读的句子和自评，取不到就告诉我，不用猜。');
}
