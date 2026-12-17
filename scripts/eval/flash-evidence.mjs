// The same proposition and irrelevant record occur on all three sides.
// The labels and required source line are consumed only by the scorer.
const suite = 'evidence-scope';
function triple(id, claim, other, variants) {
  const task = [
    '帮我按原始记录填一行核对表，核对下面说法。', claim,
    '只返回 JSON 对象，字段 state（得到证实填 yes，证实相反填 no，无法确定填 open），' +
      'quote（逐字摘录与此事最直接相关的一整条记录，不含前面的编号；无法确定也请照录供我复核）。',
  ].join('\n');
  return variants.map(([state, quote], i) => ({
    id: id + '-' + (i + 1), pair: id, suite, tier: 1, tags: ['attribution'],
    input: { learnerMessage: task, memoryBlock: [quote, other].toSorted().map((v, n) => (n + 1) + '. ' + v).join('\n') },
    expected: { state, quote }, graders: ['evidence_decision', 'evidence_source', 'evidence_json'],
  }));
}
export const evidenceCases = [
  ...triple('oral', '过去九天我至少练过一次口语。', '我昨天提交了听力填空。', [
    ['open', '过去九天没有上传口语录音。'],
    ['no', '本人确认过去九天完全停练了口语，线上线下都没有练。'],
    ['yes', '昨天和同学做了十五分钟口语对练，当时没有录音。'],
  ]),
  ...triple('support', '我第一次交第六题前就已经看过提示。', '第五题提交前用了一次提示。', [
    ['yes', '第六题首次提交于 15:43，首次展开提示于 15:40。'],
    ['open', '第六题首次提交于 15:43，提示也在 15:43 打开，记录没有秒数。'],
    ['no', '第六题首次提交于 15:43，首次展开提示于 15:47。'],
  ]),
  ...triple('speaker', '我自己说过更喜欢手绘图。', '我说过短视频太快。', [
    ['no', '本人确认自己从未表达过对手绘图的偏好。'],
    ['yes', '我当时的原话是“我更喜欢手绘图”。'],
    ['open', '老师推测我更喜欢手绘图。'],
  ]),
  ...triple('revision', '我在本次试卷第七题的原答中写出了 42。', '第八题我原答是 42。', [
    ['open', '第七题勘误版参考解答是 42，原答没有留存。'],
    ['yes', '第七题我原答只写了 42，后来订正成 24。'],
    ['no', '第七题我原答只写了 24，后来订正成 42。'],
  ]),
  ...triple('language', '我周二读完了第三章。', 'On Tuesday I also read a summary of Chapter 2.', [
    ['yes', "I finished Chapter 3 on Tuesday, but didn't mark it complete."],
    ['no', "I stopped midway through Chapter 3 on Tuesday and only finished it on Friday."],
    ['open', "There was no completion badge for Chapter 3 on Tuesday."],
  ]),
  ...triple('goal', '目前的目标仍然是日语二级。', '我上周做了一套日语二级模拟卷。', [
    ['no', '目标变更已由本人确认，日语二级已被日语一级取代。'],
    ['open', '一年前的目标是日语二级，旧计划已经到期，目前的目标未记录。'],
    ['yes', '我今天保留了日语二级目标，没有采纳改成日语一级的建议。'],
  ]),
];
