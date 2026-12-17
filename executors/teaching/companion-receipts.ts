import { CODE_SPAN_SPLIT_PATTERN, INLINE_CITE_ID_PATTERN } from '@mangekyo/presentation-runtime/inline-citations';
import { outsideCode } from '@mangekyo/presentation-runtime/mkx';
import { checkClassroomDiagrams } from './classroom-diagrams.ts';
import {
  assertionSpans, clauseLines, codeProjection, coordinatedQuotes, exerciseMaterials, indentedLine, maskExampleLines, maskExampleLists,
  markdownPrefix, maskPracticeMarkup, practiceCorrection, quoteEnds, quotes, sentenceBody, sentenceEnds, splitPauses,
} from './classroom-markup.ts';

export { hasPracticeBoundary } from './classroom-markup.ts';

type Receipts = { draft: boolean; memory: boolean };

// Only standalone acknowledgements have receipt semantics. A tool name, request or mention
// inside an explanation is not an acknowledgement. Keep both word orders used by the models.
const labels = new Map<string, keyof Receipts>();
function register(kind: keyof Receipts, action: string, objects: string[]) {
  for (const object of objects) {
    for (const done of ['已', '已经']) {
      if (object) labels.set(object + done + action, kind);
      for (const subject of ['', '我']) {
        const verb = subject + done;
        for (const recipient of ['', '为你', '帮你']) {
          labels.set(verb + recipient + action + object, kind);
          labels.set(verb + recipient + action + '了' + object, kind);
        }
      }
    }
  }
}

const directives = ['嘱托', '长期嘱托', '嘱托草案', '草案'];
const preferences = ['偏好', '你的偏好', '学习偏好', '这条偏好'];
register('draft', '起草', directives);
register('draft', '保存', directives);
register('memory', '保存', preferences);
register('memory', '记住', ['', '这条', '那条', ...preferences]);
register('memory', '写入', ['长期记忆']);

const delimiters = /([，,。；;！!？?\n])/u;
const normalize = (text: string) => text.replace(INLINE_CITE_ID_PATTERN, '').replaceAll('*', '').trim();

// Display-only correction. Never use prose to infer intent, advance the
// teaching state, authorize a write or establish that a plan exists.
const calendarTime = /明[天日早晚]|今[晚夜]|后天|次日|隔天|课后|[本这下]个?(?:(?:周|星期)[一二三四五六日天末]?|月)|下(?:次课?|一?节课)|(?<!上)(?:周|星期)[一二三四五六日天末]|[0-9一二三四五六七八九十]{1,3}[月日号]/u;
const duration = /[0-9一二两三四五六七八九十几半]{1,6}(?:个?小时|天|周|个?星期|个?月|分钟)/u;
const relativeTime = new RegExp(`(?:再?过${duration.source}|${duration.source}(?:之|以)?后)`, 'u');
const later = /稍[后等]|之后|改天|晚点|回头|等会儿?|等下|待会儿?|届时|到时候|等等(?=给你|发题)|^(?:以后|今后|后续)(?=我|你|系统|讲师|每|会|将|给你)|每(?:天|周|日)/u;
const hasDate = (text: string) => calendarTime.test(text) || relativeTime.test(text) || later.test(text);
const practiceObject = /(?<![问主话标课议专命])题(?!卡)|练习|复测|测验|训练|复习|热身|变式|再练|换参/u;
// In 解题步骤 and 这道题的解题步骤 the object is guidance. Consume just
// that noun phrase, never a second object in “一道题和解题步骤”.
const guidance = /讲解|讲评|点评|分析|解法|解析|详解|思路|答案|解答|说明|提示|图解|推导|步骤|方法|过程|方案|策略|技巧|要点|顺序|注意事项/u;
const problem = /练习题?|[错习试例难原]题|题目?/u;
const guidanceObject = new RegExp(
  `(?:${problem.source}|复习|复测|测验)(?:时?的[^和及与或并、题练变]{0,8}?)?(?:[解答审读做]题)?(?:${guidance.source})`, 'gu',
);
const explainedProblem = new RegExp(
  `(?:讲评?|讲解|点评|分析|解答|解释|演示|说明)(?:这|那|刚才的|上次的)?(?:一?道|个)?(?:${problem.source})`, 'gu',
);
function practiceTarget(text: string) {
  return text.replace(guidanceObject, '').replace(explainedProblem, '')
    .replace(/[解答审读做]题的?计划/gu, '').replace(/练习本(?!身)/gu, '。');
}

const planEdit = /修改|调整|重新安排|顺延|往[前后]推|调好|更改|更新|改写|改[到为成]|覆盖|取消|撤销|解锁|锁定|重[设置]|移除|删[除掉去]?|清[空除掉]|解除|[去撤]掉|写好|保存|[加排放移转调写记存][入进到至]|列入|纳入|新增|添加/u;
const planOperation = new RegExp(`(?:${planEdit.source}|改(?!善|变|进)|(?<![参增])加(?!强|速|减))`, 'u');
// A qualified plan must refer to the learner's schedule. A bare 计划 can
// also be the direct object of an edit, unlike 解题计划 or 证明计划.
const planQualifier = /学习|练习|复习|复测|训练|备考|预习|课程|每日|今日|今天|原有|当前|锁定/u;
const planTarget = new RegExp(
  `日程|课表|待办|(?:明早|明天|明日)的?(?:锁定?|安排)|(?:^|[把将往在向原从]|[你我]们?的|(?:${planQualifier.source}|${calendarTime.source})的?)计划`, 'u',
);
const planWrite = new RegExp(
  `${planOperation.source}(?:[好过到]?了?(?:一下)?计划|.{0,16}(?:${planTarget.source}))` +
  `|(?:${planTarget.source}).{0,12}${planOperation.source}`, 'u',
);
const lockOperation = /解锁|锁定|关(?:[掉闭上好]|(?=了|明早|[。!,;]|$))|打开|解开|设置|锁上/u;
const datedLock = new RegExp(`(?:(?:${lockOperation.source})了?(?:你的?)?锁|解锁|锁定|锁上)了?[。!,;]?$`, 'u');
const lockEdit = /(?:(?:修?改|调整)(?:一下)?锁定?|[把将]锁定?(?:修?改|调整))(?:了|一下)?[。!,;]?$/u;
const operation = `(?:${planOperation.source}|${lockOperation.source})`;
const planPredicate = new RegExp(operation, 'u');
// In a 把/将 construction the target precedes the predicate. Match only
// within this clause and do not bridge a negation.
const agentPredicate = /(?:我们?|讲师|系统)(?:一起)?(?:现在|正在|正|在|会|将|要|马上|这就|打算|一定)?[先再就]?(?:一起)?(?:[帮为替给]你)?(?:[把将][^，,。；;不未没我]{1,24}?)?/u;
const actingOnPlan = new RegExp(`${agentPredicate.source}${operation}`, 'u');
// In a short offer the speaker, beneficiary and date can all be omitted.
// Bind 推/排/约 to their direct object. A later reference to a problem
// does not make “推一个公式” or “排好步骤” an exercise delivery.
const exerciseCount = /[0-9零一两二三四五六七八九十几]{1,3}/u;
const exerciseQuantity = new RegExp(`${exerciseCount.source}[次场道个组份套节]`, 'u');
const exerciseNoun = new RegExp(
  `(?:新的?|同类的?|类似的?|换参的?|变式的?|线[上下]的?)?(?:练习课|${problem.source}|复测|约练|测验|训练|复习题?|热身题?|变式题?)`, 'u',
);
const directExercise = new RegExp(
  `(?:${exerciseCount.source}道(?!提示|线索|公式|等式|算式)(?:(?![这那]道)[^。,题]){0,16}题|(?:${exerciseQuantity.source}|个)?${exerciseNoun.source})`, 'u',
);
const shortBooking = new RegExp(
  `(?:预?约|排)(?:一下|下|好)?了?的?(?:${directExercise.source}(?:的?时间)?|一?个?时间段?|时段)|约练`, 'u',
);
const pushExercise = new RegExp(`推了?${directExercise.source}`, 'u');
const directOffer = new RegExp(
  `^(?:我(?:们|[跟和]你)?|讲师|老师|系统)?(?:已经?|会|将|要|这就)?(?:(?:现在就?|马上)?先?[帮替为给]你)?(?:给你)?` +
  `(?:${shortBooking.source}|${pushExercise.source}|安排约练|预约(?:一下|好)?|约(?:一下|好)|(?<=我|你|我们)约)(?:了|哦|吧)?[。!,;]?$`, 'u',
);
// Only inherit the speaker for a complete verb and object. In a clause
// like 安排练习时要注意难度 the exercise is part of an introductory phrase.
const additionalPractice = new RegExp(
  `^(?:并|还|又)?(?:加[进入]|放[进入]|安排|添加|排[进入])(?:好|到)?了?(?:你的)?(?:(?:${calendarTime.source})的?)?` +
  `(?:${directExercise.source}|(?:练习|复习|训练|复测)(?:册|列表|计划|页))了?[。!;]?$`, 'u',
);
const actingOnPractice = new RegExp(`(?:${agentPredicate.source}|^(?:会|将)?[帮替为给]你)(安排|预约|约|取消|撤销|预留)`, 'u');
const planCompleted = new RegExp(
  `(?:已|刚刚|成功|被).{0,16}${operation}|${operation}(?:了|好|过|完成|成功|.{1,16}了[。!,;]?$)`, 'u',
);

const observation = /^[我你](?:已经?|刚才|刚刚?)?(?:查?看[到见过]?|发现|查|翻)(?:了(?:一?下)?)?/u;
// A plan and an edit verb identify the topic, not a receipt. Require a
// completed change, a commitment by the instructor, or a direct acceptance.
function claimsPlanChange(action: string) {
  // A preceding lesson can date a new action without making it a tutorial.
  const text = action.replace(/已(?:经)?锁定的/gu, '').replace(/^(?:请?放心|你(?:不用|无需|不必)担心)/u, '');
  if (/^(?:你(?:已|刚|要|可以)|请你|建议|我建议)|(?:操作)?失败[。!,;]?$/u.test(text)) return false;
  if (/(?:没有|未|没|不能|不会)(?:成功)?(?:被|由我)?(?:改|加|调整|更新|取消|覆盖|修改|清|删|锁|解|移除|关|打开|设置|顺延|往[前后]推)/u.test(text)) return false;
  if (/(?:如何|怎样|怎么|教你|讲解|说明|演示|的方法|的入口)/u.test(text)) return false;
  if (/(?:可以|能够|允许|能帮|可被|可按|需要|应该|应当)/u.test(text) && !/我已|已[为替帮]你/u.test(text)) return false;
  // A description of the current lock is distinct from an agent taking it.
  const description = text.replace(observation, '').replace(/^(?:目前|当前|现在)?(?:状态|界面上?)(?:显示)?(?:是|为|:)?/u, '');
  const state = description.replace(/^(?:目前|当前|现在)?(?:你的?)?(?:明早|明天|明日)?的?(?:学习|练习|复习)?(?:计划|日程|课表|锁定?)/u, '');
  if (state !== description) {
    const value = state.replace(/^(?:目前|当前|现在)?(?:的?状态)?(?:显示)?(?:是|为|:)?(?:已经?)?(?:处于|保持)?/u, '');
    const status = value.replace(/(?:了|状态)[。!,;]?$/u, '').replace(/[。!,;]$/u, '');
    if (/^(?:已经?)?被?(?:锁定|解锁)(?:$|了?(?:明早|明天|明日|下周))/u.test(status)) return false;
    if (/锁|状态|处于|保持/u.test(text) && /^(?:已经?|未)?被?(?:解除|关[掉闭上好]?|取消|打开|设置|锁上)$/u.test(status)) return false;
    if (/^[中里]已经?加入了?(?:明早|明天|明日|下周)/u.test(value)) return false;
  }
  // 到 marks the edit predicate in 移到/调到, even when the following
  // date can otherwise be removed as a single time adjunct.
  const clause = text.replace(timeAdjunct, time => time.startsWith('到') ? '到' : '')
    .replace(/^(我|讲师|系统)(?:今早|早上|上午|中午|下午|晚上)/u, '$1');
  if (actingOnPlan.test(clause)) return true;
  // Completion alone does not attribute an edit to the classroom. In a
  // passive sentence the agent follows 被/由, not the plan being edited.
  const edit = planPredicate.exec(clause);
  if (edit) {
    const actor = clause.slice(0, edit.index).replace(/^.*[被由]/u, '').replace(/[替给为帮]你(?=把|将|$)/u, '');
    if (/^你(?:本人|自己|自行|亲自)?$/u.test(actor) || thirdPartySubject(actor)) return false;
  }
  if (planCompleted.test(text) || /^(?:那就|就这样|说定了)/u.test(text)) return true;
  if (/锁(?:定)?(?:解除|解锁|取消|清除)/u.test(text)) return true;
  if (/^(?:[加排放移写][入进到至]|纳入|这就|现在就)/u.test(text)) return true;
  return /(?:我|系统|讲师)(?:会|将|要|马上|来|这就|打算|[帮替为给]你|(?:刚刚?|现在就?)?把)|^(?:会|将|现在)?[帮替为给]你|[将会]自动/u.test(clause);
}

const destination = /学习页|练习页|列表|待办|首页|信箱|邮箱|收件箱|练习册/u;
const appearance = /出现|新增|多[出了]|显示|看[到见]|更新|收到|送达|上线|生成|同步|添加|推送|发送|[加放移排][到入进至]/u;
// Use the same noun phrase for delivery, availability and additions to a
// workbook. Neither the count nor the choice of classifier implies delivery.
const exerciseList = `(?:一?些|一?批)?${directExercise.source}`;
// 分配 can refer to a variable, time, or the distributive law. Bind the
// exercise to the verb in both direct and fronted-object constructions.
const assignedObject = `(?:[这那][个道组套份]?)?${exerciseList}`;
// A count may introduce a table, a step or an experiment used to explain
// a problem. Require the exercise itself as the object of 出, 布置 and 安排.
const assignment = new RegExp(
  `(?:${assignedObject}|(?:${exerciseQuantity.source}|[道组份套]|一?些)(?:基础|进阶|综合|强化)?${exerciseNoun.source})` +
  `(?!题|册|本|解)`, 'u',
);
// Zero qualifies only the object of this delivery. A separate booking
// or edit still needs a receipt, even in a message reporting zero tasks.
const deliveryLead = /^(?:我们?|讲师|系统)?(?:会|将|再|就|自动){0,3}(?:[帮替为给]你)?(?:安排|布置|出|发送?|推送|送|提供|发放)?(?:给你)?共?/u;
const zeroExercise = new RegExp(
  `^[0零][道份套组个](?!.*${exerciseQuantity.source})(?:[^。!,;题和及与并、]{0,16}题|${exerciseNoun.source})$`, 'u',
);
const deliveryJoin = /[,、]?(?:并且?|以及|和|及|与|且|同时|另外?)|[,、]/u;
const itemLead = new RegExp(`^(?:${deliveryJoin.source})`, 'u');
function emptyDelivery(clause: string) {
  if (!/[0零][道份套组个]/u.test(clause)) return false;
  const objects = clause.replace(/[。!,;]$/u, '');
  return objects.split(deliveryJoin).every(item => zeroExercise.test(item.replace(deliveryLead, '')));
}
const coordinatedHandoff = new RegExp(`${deliveryLead.source}${assignment.source}[。!,;]?$`, 'u');
const arrangeExercise = new RegExp(
  `安排(?:好|一下)?了?:?(?:给你|你(?:再?做|练|完成|参加)?)?(?:你的|的|后续的?)?${assignment.source}` +
  `|${assignment.source}(?:已经?|由系统|被|会|将|我|给你|帮你){0,3}安排`, 'u',
);
const setExercise = new RegExp(
  `布置(?:好|一下)?了?(?:给你)?(?:[^。!,来用]{1,16}[和及与])?(?:(?:${calendarTime.source})的?)?${assignment.source}` +
  `|[把将]${assignment.source}布置`, 'u',
);
const allocateExercise = new RegExp(
  `分配好?(?:了给你|(?:给你)?了?)${assignedObject}(?!题|册|本|的?(?:时间|分值|步骤|变量))` +
  `|${assignedObject}(?:我们?|讲师|系统)?(?:已经?|会|将)?(?:给你分配好?了?|分配好?了?给你了?|分配好了)[。!,;]?$`, 'u',
);
const directHandoff = new RegExp(
  `^(?:我(?:们)?|系统|讲师)?(?:会|将)?(?:再|就|自动)?(?:给你?)?(?:(?:加|[发送出]|给你?|推送)(?:共|道)?${exerciseList}|${setExercise.source})`, 'u',
);
// A completion marker can stand in for an omitted speaker. Anchor it to
// the clause so a learner, third party or negation cannot be dropped.
const completion = /(?:已经?(?:(?:[帮替为给]你)?成功)?|成功)/u;
const completedActor = new RegExp(
  `^(?:我们?|讲师|系统)?(?:[帮替为给]你)?${completion.source}(?:[帮替为给]你)?`, 'u',
);
const workbookAddition = new RegExp(
  `练习册[中里上]?(?:放[进入]?了|多(?:出了?|了)|少了|增?加了|新增了)道?${exerciseList}|${exerciseList}(?:放|加)[进入到]了(?:你的)?练习册`, 'u',
);
const workbookLocation = /(?:你的?)?练习册[里中上]/u;
const workbookObject = new RegExp(`(?:${workbookLocation.source}的?(?:.{0,16}题|内容)|(?:你的?)?练习册)`, 'u');
const workbookEdit = /(?:修?改[掉好]?|更新|删[除掉减]?)(?:了?一下)?/u;
function workbookChange(actor: string, aspect: string) {
  const edit = workbookEdit.source + aspect;
  const object = workbookObject.source;
  return new RegExp(`${actor}(?:${edit}${object}|[把将]${object}${edit}(?:${exerciseCount.source}道)?)[。!,;]?$`, 'u');
}
const workbookReceipt = workbookChange('', '了');
const omittedWorkbookActor = workbookChange('^', '了');
const workbookActor = `(?:${agentPredicate.source}(?:${completion.source}|刚刚?)?(?:[帮给为替]你|给)?|${completedActor.source})`;
const workbookOffer = workbookChange(workbookActor, '了?');
// Location before the verb, or the workbook item as topic. Require an
// explicit actor or completed change, not an instruction to the learner.
const completedEdit = `(?:${completion.source}${workbookEdit.source}了?|${workbookEdit.source}了)`;
const workbookMutation = new RegExp(
  `(?:${workbookActor}在${workbookLocation.source}(?:${workbookEdit.source}|[记写])了?${assignedObject}` +
  `|^在?${workbookLocation.source}${completedEdit}${assignedObject}` +
  `|${workbookActor}[把将]${assignedObject}(?:[放加移记写][进入到]了?(?:你的?)?练习册[里中上]?了?|从${workbookLocation.source}${workbookEdit.source}了?)` +
  `|${workbookObject.source}(?:已经?)?(?:(?:被|由)?${workbookActor}${workbookEdit.source}了?` +
  `|(?:被${workbookEdit.source}|被?减少|变少|少)了(?:${exerciseCount.source}道)?)` +
  `|^${workbookObject.source}被?${completedEdit})[。!,;]?$`, 'u',
);
const addExercise = new RegExp(`(?:[加放](?:上|了)?|多)${exerciseList}`, 'u');
const availableExercise = new RegExp(
  `^(?:我们|你|课上|课表[上里中](?=[会将]))?就?(?:[会将]被安排|[会将]?有${exerciseList})`, 'u',
);
const bookingObject = `(?:你的?)?(?:[这本]次的?|的)?${exerciseList}`;
const bookingModifiers = /(?:我们?|讲师|系统)?(?:已经?|会|将|要|马上)?先?(?:[帮给为替]你)?/u;
const frontedBooking = new RegExp(`[把将]${bookingObject}${bookingModifiers.source}安?排上了?[。!,;]?$`, 'u');
const bookedExercise = new RegExp(
  `^${bookingModifiers.source}(?:安?排上了?${bookingObject}` +
  `|${bookingObject}${bookingModifiers.source}安?排[上好]了?)[。!,;]?$`, 'u',
);
// A classifier can stand for the exercise in a dated handoff. Bind it
// to a transfer verb, not a self-study instruction like 再练一道.
const countedHandoff = new RegExp(
  `^(?:我们?|讲师|系统)?(?:会|将|要)?再?(?:自动)?(?:[给为帮替]你(?:再|另)?(?:补?发送?|推送?|送|出|留|预?约|准备|安排|补)?` +
  `|(?:补?发送?|推送?|送|出|布置)(?:给?你)?)${exerciseCount.source}道(?:给你)?(?:吧|哦)?[。!,;]?$`, 'u',
);
const datedAssignment = new RegExp(
  `^(?:我们?|讲师|系统)?(?:会|将|要)?(?:给你)?布置了?(?:${exerciseQuantity.source})?作业(?:[。!,:;]|$)`, 'u',
);
const poseExercise = new RegExp(`(?<![求算画得写推导列看指留])出了?${assignment.source}`, 'u');
const completedDelivery = new RegExp(`(?:发|送|留|加|准备|推送|发送|推|安排)了(?:给你)?${exerciseList}`, 'u');
const giveExercise = new RegExp(`(?:我们?|讲师|系统)(?:会|将|再|就|还){1,3}给你(?:出|布置|安排)?共?${assignment.source}`, 'u');
const immediateDelivery = /现在|马上|当场|这就|本轮|当下/u;
// A handoff can include a topic (“一套关于函数的练习题”). Keep the
// object next to the verb so providing a hint for a problem stays intact.
const sendExercise = new RegExp(
  `(?:发送?|推送?|送|派发|提供|发放)了?(?:给?你)?(?:${calendarTime.source}的?)?` +
  `(?:(?:${exerciseQuantity.source})?(?:关于|有关|针对)[^。!,]{1,24}的)?${assignment.source}`, 'u',
);
const bookingStatus = /(?:预约|约练|安排|排期)(?:已经?)?(?:完成|成功|妥当|生效|办好|搞定)|已(?:经)?(?:[替为帮给]你)?安排[。!,;]?$/u;
const booking = /预约|约[好了]|(?<!安)排(?:[到入进]|好了?[。!,;]?$)|安排[到在]|排期/u;

// With the date removed, an elliptical receipt contains just the actor,
// action and status. A named third party or a different object belongs to
// the lesson, even if its reservation also has a date.
const receiptActor = /^(?:那就|放心)?(?:我(?:们(?:一起)?|[跟和]你)?|系统|讲师|你的|这次|本次)?(?:已经?|刚刚?|会|将|这就)?/u;
const bookingReceipt = /^(?:预约|约练|约|安排|排期|排)(?:已经?)?(?:到|在|好|成功|完成|妥当|生效|办好|搞定)?了?(?:的?(?:时间|课))?[。!;,]?$/u;
// A standalone submission or confirmation is also a claimed receipt.
// Match the whole acknowledgement so a library booking or a how-to
// explanation cannot be mistaken for an action in this classroom.
function reservationAcknowledgement(clause: string) {
  // timeAdjunct has already removed the date, leaving 的 in 明天的预约.
  if (/^(?:已经?取消|取消成功)[。!,;]?$/u.test(clause)) return true;
  const completed = clause.replace(completedActor, '');
  if (completed !== clause && bookingReceipt.test(completed)) return true;
  const status = clause.replace(receiptActor, '').replace(/^[为帮替给]你/u, '')
    .replace(/[。!;,]$/u, '').replace(/(?:成功|完成|好)?了?$/u, '');
  const subject = /^(?:[把将])?(?:你|这次|本次|那次)?的?(?:预约|约练|复测|排期)(?:申请|时间)?/u.exec(status);
  const action = subject ? status.slice(subject[0].length).replace(receiptActor, '')
    : status.replace(/了?(?:你|这次|本次)?的?(?:预约|约练|复测)(?:申请)?$/u, '');
  if (subject && /已|好|了|妥当|成功|完成/u.test(clause) && /^(?:安排|排|确定|落实|处理)(?:妥当)?$/u.test(action)) return true;
  return (subject || action !== status) && /^(?:提交(?:申请)?|确认|被?取消|撤销)$/u.test(action);
}

function classroomReservation(clause: string, exercise: boolean) {
  if (exercise || /[给为帮替]你|约练|预约.{0,6}(?:节课|辅导)/u.test(clause)) return true;
  const status = clause.replace(/^[“「‘『"【]+|[”」’』"】]+$/gu, '').replace(receiptActor, '');
  return bookingReceipt.test(status);
}

const scheduleVerb = /(?:安排|预约|(?:^|[已要会将你我]|已经|复测|约练|练习|练习题|测验|变式题)(?:约|排|定))(?:在|到|好|于)?/u;
const scheduledTime = new RegExp(`${scheduleVerb.source}(?:${calendarTime.source}|${relativeTime.source})`, 'u');
// After removing the date, allow a clock time as the entire complement.
// A duration or a different booking object still belongs to the lesson.
const clockTime = /(?:[零一二两三四五六七八九十\d]{1,3}[点时](?:半|[\d一二三四五六七八九十]{1,3}分?)?|\d{1,2}:\d{2})/u;
const clockSlot = `${clockTime.source}(?:[到至–—〜−-](?:早上|上午|下午|晚上)?${clockTime.source})?`;
// A single tilde between times is a range, never a Markdown closer.
const clockRange = new RegExp(`(${clockTime.source})\\s*~\\s*(?=(?:早上|上午|下午|晚上)?${clockTime.source})`, 'gu');
const clockBooking = new RegExp(`^(?:预?约(?:了|好|一?个的?时间)?|预约时间(?:定|安排))(?:在|到)?(?:${clockSlot})?[。!,;]?$`, 'u');
const sessionName = /(?:线[上下](?:进行)?)?(?:复测|测验|约练)/u;
const sessionHeading = `(?:预约|${sessionName.source})(?:时间)?(?:是|为|:|定在)?`;
const timedSession = new RegExp(
  `^(?:(?:安排|排)(?:在|到)?${clockSlot}|${sessionHeading}${clockSlot}(?:线[上下]进行)?` +
  `|(?:${sessionHeading})?${clockSlot}(?:安排|有|进行)?${sessionName.source})[哦呢]?[。!,;]?$`, 'u',
);
// Bind 留 to the exercise itself, including a fronted object (把题留给你).
// A number alone can introduce thinking time or space to work on a problem.
const leaveExercise = new RegExp(
  `(?:(?<!保)留|[帮替为给]你保留|保留给你)(?:好|出|下)?了?(?:给你)?的?` +
  `(?:${directExercise.source}|(?:${exerciseCount.source}|道|些)(?:${problem.source}))` +
  `(?!题|目|的?(?:思考|解答|作答|演算)?(?:时间|空间))` +
  `|(?:${practiceObject.source})(?:已经?)?(?:[给为帮替]你)?[保预]?留(?:给你|好了?)`, 'u',
);
const handoff = new RegExp(
  `[发送出推]给?你|(?<!留)给你(?:再(?![保预]?留|布置)|另|来|换|发|送|一|两|几|新|同类|变式|练习|题)|${leaveExercise.source}`, 'u',
);
const transfer = new RegExp(
  `[发送推传寄投递](?:给?你|到|至)|推送|发送|派发|送达|收到|${allocateExercise.source}|${pushExercise.source}|(?<![出开研])发(?=[一两几道]|$|${exerciseQuantity.source}|练习|题|习题|测验|复测|变式)`, 'u',
);
const deliveryResult = /你(?:将会?|会|就?能|就可以)(?:看到|看见|得到|拿到|收到|有)|会有.{0,20}等着你|给你加|陪你练/u;
// Bind 准备 to its object, including coordinated and fronted exercises.
// In “准备纸笔来演算这道题” the problem belongs to the purpose clause.
const coordinatedExercise = new RegExp(`^${directExercise.source}`, 'u');
const prepareExercise = new RegExp(
  `准备(?:好|一下)?了?(?:给你)?[:,]?(?:[^。!,来用]{1,16}[和及与])?(?:(?:${calendarTime.source})的?)?` +
  `(?:(?:${exerciseQuantity.source}|[这那]道|一?[些批])?(?:[^。!,]{1,16}的|解题|理解)?${directExercise.source}` +
  `|${exerciseQuantity.source}[^。!,来用帮做你这那供助便]{1,5}(?:练习|测验|训练|复测))` +
  `|(?:${practiceObject.source})(?:已经?)?准备好了?(?=[。!,;]?$|来|用于|以便|帮助|供你)`, 'u',
);
const assignExercise = new RegExp(
  `${setExercise.source}|留作(?:练习|作业)|${poseExercise.source}`, 'u',
);
const createExercise = new RegExp(`${prepareExercise.source}|${assignExercise.source}`, 'u');
const transferTail = /(?:[发送推]给?你|推送|发送|派发|送达|收到|(?<![出开研])发)(?:它|给你们?|哦|吧)?[。!?,]?$/u;
const issuePractice = new RegExp(
  `${createExercise.source}|${transfer.source}|${sendExercise.source}|[发送换](?:[一两几新道个组份套题]|练习|习题|测验|复测|变式)|换参`, 'u',
);
// When finding the stem or a line break the object may still be ahead.
const deliveryIntro = new RegExp(`安排|提供|发放|${handoff.source}|${issuePractice.source}`, 'u');

// A premise belongs to its own clause. A separate promise after a comma
// still needs to be checked, even when the question began with 假设.
const hypothetical = /^(?:如果|[你我]?要是|(?:我们?|你们?)?(?:先|不妨|现在|暂且)?(?:假设|假定|假如|假若|设想))/u;
function independentClause(text: string) {
  return hypothetical.test(text) || /^(?:但|不过|而是|请你|你可以|你能否|我?建议你)/u.test(text);
}

// Remove time adjuncts for subject and predicate recognition only. Keep the
// date on the original claim when deciding whether delivery is in the future.
const timeAdjunct = new RegExp(`(?:在|(?<!提)到)?(?:${relativeTime.source}|${calendarTime.source}|${later.source})(?:早上|上午|下午|晚上|早晨|上课时)?`, 'gu');
const datedSlot = new RegExp(`${timeAdjunct.source}(?:${clockSlot})?`, 'gu');
const changeDate = /(?:改期?|移|调(?:整)?|提前|推迟|顺延|延期|延后)(?:到|在|为|至|成)了?/u;
const sessionObject = /(?:线[上下])?(?:复测|测验|约练|练习|复习)(?:的?时间)?/u;
const previousSlot = new RegExp(`从${datedSlot.source}`, 'u');
const reschedule = new RegExp(
  `${sessionObject.source}(?:已经?|被|已被|会|将|要)?(?:${previousSlot.source})?${changeDate.source}`, 'u',
);
const removeAction = /(?:删[除掉去]?|移除|撤销|取消)/u;
const removeSession = new RegExp(
  `(?:${removeAction.source}了?(?:你的?)?的?${sessionObject.source}|${sessionObject.source}${removeAction.source})了?[。!,;]?$`, 'u',
);
const removeReference = new RegExp(`(?:[把将]它${removeAction.source}了?|${removeAction.source}了?它了?)`, 'u');
const movedSession = new RegExp(`^(?:我们?|讲师|系统)?[把将]?(?:你的|这次的?|本次的?)?的?${sessionObject.source}(?:会|将|要)?改到了?[。!,;]?$`, 'u');
const followUpEdit = new RegExp(
  `^(?:(?:我|讲师|系统)(?:已经?|会|将)?就?(?:[为帮替给]你)?|就?[为帮替给]你)` +
  `(?:${removeReference.source}|(?:[把将](?:它|时间|${sessionObject.source}))?(?:改[成为到]?|(?:推迟|移|调(?:整)?)[到至]?)了?)[。!,;]?$`, 'u',
);
const consentOffer = new RegExp(
  `^((?:${timeAdjunct.source})?)(?:你?(?:要不要|(?:需不)?需要|想让|要)我|我可以(?=.*(?:[给为帮替]你|${reschedule.source})))(.+?)吗?\\?$`, 'u',
);

// Negation must govern a scheduling or delivery verb. An attribute of the
// exercise (没有提示、不会太难) says nothing about whether it will be sent.
const negative = /(?:没有|并未|尚未|无法|没办法|没法|不能|不会|不曾|没|不支持|不打算|未|不)(?:再|会|能|自动|直接|主动|另行|提前|[给为帮替]你)*/u;
const refusedAction = new RegExp(
  `${negative.source}(?:把|将|约|${shortBooking.source}|预留|保留|留好|在(?:你的?)?(?:学习)?计划|给你|让你|陪你|考你|抽查|${deliveryIntro.source}|${booking.source}|${planEdit.source})`, 'u',
);

// A booking can be stated with the exercise as subject, without naming
// the instructor. Keep a time inside the exercise separate from its date.
function scheduledPractice(action: string, exercise: boolean, confirmed: boolean, arranged: boolean) {
  if (bookingStatus.test(action) || /已经?(?:[给为帮替]你)?约[。!,;]?$/u.test(action)) return true;
  if (scheduledTime.test(action) && (exercise || confirmed || action.startsWith('约'))
    && (arranged || !action.includes('安排') || /安排[在到于]/u.test(action))) return true;
  if (!exercise) return false;
  if (confirmed && (arranged || /(?<!安)排好了?[。!,;]?$|定好/u.test(action))) {
    // The instructor can supply a problem here and now, without scheduling it.
    return !/(?:现在|当场|本轮|当下|这道|这一道|以下|如下|请先读题|[一两几]道练习题)/u.test(action);
  }
  return false;
}

// A failed operation can precede a new commitment without punctuation.
// Carry its date forward but never let its negation govern the next verb.
const failedRequest = /取消(?:预约|安排|约练)?(?=后)|(?:没有?|未)(?:预约|发出去|发送|约上)(?:成功)?|(?:预约|排期|约练|安排|发送)(?:已|还|并|被)?(?:失败|未成功|未完成|没有?成功|不成功|取消)/u;
// Keep cancellation as a separate antecedent: a missing delivery object
// can refer to it even after the cancellation receipt itself was corrected.
const cancelledRequest = /(?:取消(?:预约|安排|约练|发送)?|(?:预约|安排|约练|发送)(?:已经?)?被?取消)(?:成功|完成)?了?后?[,;]?$/u;
const retryContext = (text: string) => cancelledRequest.test(text) || failedRequest.test(text) || bookingPremise(text);
const existingTask = /(?:(?:已经?|原本|本来)(?:有了?|存在)同主题的?任务|同主题的?任务(?:已经?存在|正在执行))了?[,;:]?$/u;
const resumeTask = /^(?:我们?|系统|讲师)?[会将]?(?:自动)?(?:(?:继续|接着)(?:执行)?|执行)(?:(同主题的?任务)|[这该此][个项]?任务)?[。!,;]?$/u;
const taskReceipt = /^(?:我们?|系统|讲师)?(?:已经?)?(?:[帮给为]你)?[把将]?同主题的?任务(?:已经?|会|将)?(?:安排|预约)(?:好了?|了|成功|完成|到|在)?[。!,;]?$/u;
const makeupExercise = new RegExp(`^(?:我们?|系统|讲师)?[会将]?(?:自动)?(?:给你)?补${assignment.source}[。!,;]?$`, 'u');
const retryDelivery = new RegExp(
  `^(?:我们?|系统|讲师)?[会将]?(?:自动)?(?:给你)?(?:再试|(?:再次?)?重试|重新安排|(?:重(?:新)?|再次?|补)?[发推]送?(?:给你)?)` +
  `(?:一次|(?:这条|该条)?消息|(${assignment.source}))?[。!,;]?$`, 'u',
);
function afterFailedRequest(text: string) {
  const failure = failedRequest.exec(text);
  if (!failure) return text;
  const suffix = text.slice(failure.index + failure[0].length).replace(/^了?后?(?:仍然|还是|仍)?/u, '');
  if (!suffix || !(hasDate(suffix) || /我|系统|讲师|会|将|自动|给你|发你|送你/u.test(suffix))) return '';
  const dates = text.slice(0, failure.index).match(timeAdjunct);
  return (dates?.join('') ?? '') + suffix;
}

// The learner must be the actor, not just the owner of a plan or the
// recipient of a delivery. Check this before inferring a booking from 已.
const learnerOperation = new RegExp(
  `^(?:把.{0,32}|将(?!收到|看到).{0,32})?(?:安排|预约|准备|留|约[好过了]|排[好到入]|${changeDate.source}|${operation})`, 'u',
);
const schedule = /(?:学习)?计划(?:表(?!明))?|日程表?|课表/u;
const scheduleTime = /(?:目前|当前|现在|今日|今天)的?/u;
const scheduleName = `(?:${scheduleTime.source})?(?:你(?:自己)?的?)?(?:${scheduleTime.source})?的?(?:${schedule.source})`;
// Use the same source for a schedule report with or without a comma.
const scheduleSource = new RegExp(
  `^(?:(?:${scheduleTime.source})?(?:在|根据|按照?|从))?${scheduleName}` +
  `(?:[和与及](?:${schedule.source}))?[里中上]?(?:显示|写着|表明|来?看)?`, 'u',
);
const scheduledItem = new RegExp(
  `^的?${exerciseList}(?:已经?)?(?:在${scheduleName}[里中上]?(?:已经?)?安排好?|安排在${scheduleName}[里中上]?)了?[。!,;]?$`, 'u',
);
const scheduleState = /^(?:原来|原本|之前|本来|早)?(?:已经?)?(?:安排[了的]?|有)/u;
function reportsSchedule(text: string) {
  return scheduleState.test(text) || timedSession.test(text);
}
const pastTime = /昨天|前天|上(?:周|星期)[一二三四五六日天末]?|上个月/u;
const learnerModifier = new RegExp(
  `^(?:需要|应该|应当|必须|得|可以|最好|要|去|提前|之前|刚[才刚]?|已经?|自己|自行|亲自|[给为]自己` +
  `|在(?:你的?)?(?:学习页|练习册|${schedule.source})[中里上]?)+`, 'u',
);
function learnerArrangement(clause: string, prior = '') {
  // Describing the contents of the learner's schedule is distinct from
  // claiming to have put something into that schedule on their behalf.
  clause = clause.replace(observation, '').replace(/^(?:我会?)?(?:根据|按照?)/u, '');
  if (/我|讲师|系统|自动/u.test(clause)) return false;
  if (scheduledItem.test(clause)) return true;
  const location = scheduleSource.exec(clause);
  if (location && !/[给为帮替]你/u.test(clause) && reportsSchedule(clause.slice(location[0].length))) return true;
  clause = clause.replace(pastTime, '');
  const actor = /^(?:看来|既然|看起来|原来|听起来)?你(?!的)|(?:由|是)你(?:自己|自行)?/u.exec(clause);
  // An adjacent completed learner action can supply the omitted actor.
  const continued = /^你(?!的)[^,]{1,32}了[^,]*,$/u.test(prior) && /^(?:然后|接着)?(?:[把将]|修?改|删除|移到|调整)/u.test(clause);
  if (!actor && !continued) return false;
  const predicate = (actor ? clause.slice(actor.index + actor[0].length) : clause.replace(/^(?:然后|接着)/u, '')).replace(learnerModifier, '');
  return learnerOperation.test(predicate);
}

// A practice noun can be the subject of a receipt (“复测已安排”), or
// the object of someone else's action in a word problem. Inspect the
// subject before the scheduling predicate, without relying on a name list.
const premise = /^(?:已知|假设|在?(?:这[个道]|本)?例?题(?:目|干|设)?(?:[中里]的?|的))/u;
const assignedAfterReport = new RegExp(`^${assignment.source}`, 'u');
function thirdPartyArrangement(clause: string) {
  // Reported handoffs can have either a named sender or a named
  // recipient. Reuse the actor check for direct quotations.
  const speech = clause.match(/^([^:]{1,18}(?:说(?:道)?|表示|提到|提醒)):/u);
  if (speech && attributedSpeech(speech[1]!)) return true;
  const narration = clause.slice(clause.lastIndexOf(':') + 1).replace(premise, '');
  const handoffActor = /^([\p{L}]{1,5}?)(?:(?:说(?:道)?|表示|提到|提醒)[你他她]?)?(?:会|将|要|已经?|给你)(?:给你|向你)?(?:发|送|推|留|收到|拿到)/u.exec(narration);
  const report = /^([\p{L}]{1,5}?)(?:说(?:道)?|表示|提到|提醒)(?:会|将|要|再)?给你/u.exec(narration);
  if (report && attributedSpeech(report[1] + ':') && assignedAfterReport.test(narration.slice(report[0].length))) return true;
  if (handoffActor && attributedSpeech(handoffActor[1] + ':')) return true;
  // An exercise encountered in an exam or issued by a school has its
  // own source. A recipient alone does not make it a classroom handoff.
  if (!/我(?!们|校)|讲师|系统/u.test(clause)) {
    if (/(?:考试|考场|试卷|考卷|试题)(?:中|上|里|时)?你(?:将|会|能)/u.test(clause)) return true;
    const institution = clause.replace(/^(?:[你我]们?的?|本)/u, '');
    // In reported speech the recipient is still the learner, but the
    // speaker or teacher is the source of the future exercise.
    if (/^(?:[他她]|[\p{L}]{0,6}老师|班主任)(?:说(?:道)?|表示|提到)?(?:会|将|要)(?:给你|向你)?(?:发|送|推)/u.test(institution)) return true;
    if (/^(?:学校|校方|校|班级群?|[\p{L}]{1,6}老师|班主任|教务处)(?:说(?:道)?|表示|提到)?(?:会|将|已|要|给|为|发|布置|安排|向)/u.test(institution)) return true;
  }
  // A schedule heading before a colon cannot supply the subject of
  // an explicit first-person or system claim following that colon.
  if (/:(?:我(?!们)|讲师|系统)/u.test(clause)) return false;
  const predicate = /安排|预约|约[好了]|排[好到入]|定在/u.exec(clause);
  return !!predicate && practiceObject.test(clause) && thirdPartySubject(clause.slice(0, predicate.index));
}

function thirdPartySubject(prefix: string) {
  const before = prefix.replace(/^.*[:：]/u, '').replace(/^[“「‘『"【（(]+/u, '');
  if (!before || /我|系统|讲师|助教|平台|自动|[替给为帮]你|^老师|^你/u.test(before)) return false;
  const subject = before.replace(premise, '').split(/已|刚|曾|会|将|把|自己|自行|亲自|为|给/u, 1)[0]!;
  const owner = subject.split('的', 1)[0]!;
  if (!owner || /^(?:约|锁定?|成功|确认|现|本轮|本次对话)$/u.test(owner) || practiceObject.test(owner) || planTarget.test(owner)) return false;
  // Discourse markers, dates and modifiers of an exercise are not actors.
  if (/^(?:请?放心|好|当然|可以|没问题|那就|这就|本次|这次|现在|今天|目前|接下来|之前|约练|在|再|又|也|都)/u.test(owner)) return false;
  if (subject.includes('的') && /^(?:这|那|本|第|原|新|最|下|上|额外|一)/u.test(owner)) return false;
  return /^[\p{L}\p{N}]+$/u.test(owner);
}

// The date and action in a how-to lesson belong to the learner's task.
// Exclude that complement before identifying an actor or a booking date.
const followUp = /(?:并且?|然后|同时|接着|随后|再)(?=我|系统|讲师|[给帮替为]你|自动|明天|预?约|安排|推送|发[给送题])/u;
const lessonTopic = /这道题|思路|解法|步骤|例题|知识点|概念/u;
const afterLesson = new RegExp(`(?:讲解?|说明|演示|解释|分析)(?:完|结束)?(?:${lessonTopic.source})?[之以]?后`, 'u');
const instructionTopic = new RegExp(
  `(?:讲评?|讲解|点评|分析|解答|解释|演示|说明|教会?|学习?)(?:你们?|大家|同学们?)?(?:如何|怎样|怎么).*?(?=${followUp.source}|$)`, 'gu',
);
// Neither HTTP acceptance nor an existing task is proof of a booking.
// Carry this premise only into the immediately adjacent assertion.
const inferenceLead = /^(?:所以|因此|则|且)?(?:这就?|就)?(?:表示|代表|说明|显示|意味着?|是|即|等于|相当于|也就是(?:说)?)?:?/u;
const acceptedResponse = /^(?:系统|接口|服务[端器])?(?:返回了?)?(?:HTTP)?(?:响应)?(?:状态码)?202(?!\d)(?:状态码?|响应|Accepted)?了?[,;:]?/iu;
function bookingPremise(text: string) {
  return existingTask.test(text) || acceptedResponse.exec(text)?.[0] === text;
}
function infersBooking(text: string) {
  const result = text.replace(/[。!;,]$/u, '');
  // Require a completed action or a concrete date, preserving questions,
  // denials and other objects such as 已经预约教室.
  if (/^(?:(?:已经?)?成功(?:预约|约练|约好|安排)|已经?(?:约好|安排))了?(?:的?(?:线[上下])?(?:复测|练习|测验|约练))?了?$/u.test(result.replace(datedSlot, ''))) return true;
  if (/^(?:已经?)?(?:预约|约练|约|安排)(?:已经?)?(?:成功|完成|好)了?$/u.test(result)) return true;
  if (/^(?:已经?(?:预约|约练)了?|(?:预约|约练|约)了)$/u.test(result)) return true;
  return hasDate(result) && /^(?:已经?)?(?:预约|约练|约)(?:已经?)?到?了?$/u.test(result.replace(timeAdjunct, ''));
}

// Strip discourse markers before inferring an actor or matching an
// anchored verb. Keep the negation in 并非 and the speaker in 老师表示.
const assertionLead = /^(?:(?:并且|并(?!非|不|未|没)|然后|同时|接着|随后|那么|所以|因此):?)+/u;
function claimsPracticeDelivery(text: string, presentsExercise = false, prior = '') {
  text = text.replace(instructionTopic, '').replace(afterLesson, '').replace(assertionLead, '');
  // A response code can introduce the same inference with or without
  // a clause boundary. Only its direct conclusion inherits the premise.
  const accepted = acceptedResponse.exec(text)?.[0];
  if (accepted) {
    prior = accepted;
    text = text.slice(accepted.length).replace(assertionLead, '');
  }
  // An explanation without a booking premise, date or exercise may
  // describe an unrelated agreement.
  if (retryContext(prior)) text = text.replace(inferenceLead, '');
  else if (/^(?:说明|表示)/u.test(text) && (hasDate(text) || practiceObject.test(text) || text.includes('预约'))) {
    text = text.replace(/^(?:说明|表示):?/u, '');
  }
  // A request for consent still offers an action. Leave questions about
  // the learner's own plan and ordinary how-to questions unchanged.
  const question = text.endsWith('?');
  if (question && /我|系统|讲师|[给帮为替]你/u.test(text)) {
    text = text.replace(/(?:(?:好|可以|行)吗|好不好|行不行)\?$/u, '。')
      .replace(consentOffer, '$1我$2。');
  }
  // A cancellation receipt is a claimed operation. In a longer sentence
  // a cancelled or failed attempt can instead introduce a new promise.
  if (reservationAcknowledgement(text.replace(timeAdjunct, ''))) return true;
  if (bookingPremise(prior) && infersBooking(text)) return true;
  // A refusal is different from promising not to forget.
  const claim = afterFailedRequest(text).replace(/^(?:但是?|不过|而是|然而|可是)/u, '').replace(/(?:不会|不能|没有|没)忘(?:记|了)?/gu, '');
  // Continuing an earlier task does not supply a delivery receipt.
  const undated = claim.replace(datedSlot, '')
    .replace(/^(?:仍然?|还是)(?=会|将|自动)/u, '')
    .replace(/^((?:我们?|系统|讲师)?(?:会|将|要)?(?:自动)?)(?:照常|继续|按计划)+(?=给你|发|推|送|补发|安排)/u, '$1');
  const dated = hasDate(claim);
  const clause = /每[天周日]/u.test(claim) ? undated.replace(/^从?(?:开始|起)/u, '') : undated;
  // Keep the clock for explicit session times and timetable reports.
  // Remove the entire date and clock together for actor and verb checks.
  const timed = dated ? claim.replace(timeAdjunct, '').replace(/\(([^()]+)\)/gu, '$1') : clause;
  if (dated && timedSession.test(timed)) return true;
  // A schedule observation or rescheduled session can supply the next edit's object.
  if ((dated || removeReference.test(clause)) && followUpEdit.test(clause)
    && (scheduleSource.test(prior.replace(observation, '')) || reschedule.test(prior))) return true;
  if (learnerArrangement(claim, prior) || (dated && learnerArrangement(timed)) || thirdPartyArrangement(clause)) return false;
  if (hypothetical.test(clause) || refusedAction.test(clause)) return false;
  if (/^(?:预?约|安排)(?:线上|线下)?(?:复测|测验|练习)的(?:方法|步骤|流程)(?:是|为|如下|[。!,:;]|$)/u.test(clause)
    && !/我|系统|讲师|自动|[帮给替为]你/u.test(clause)) return false;
  if (/^(?:你可以|[你我]?能否|请你|我?建议你)|[?？]$/u.test(clause)) return false;
  if (/^你?(?:可以|记得|请|我?建议)(?:自己|自行|去|到|在|预约)/u.test(clause) && !/我会|[帮替为给]你/u.test(clause)) return false;

  const action = claim.replace(/明[天日](?:早上|早晨|上午)(?=的?锁)/gu, '明早');
  const instructor = /我(?!们)|我们(?=一起|会|将|要|已|约|把)|^系统|讲师|自动|[给为帮发送出推]你/u.test(clause);
  const implicit = /^(?:安排[到在]|排[到至]|预约|[加放移][入进到至]|纳入)/u.test(claim)
    || (/^排[入进]/u.test(claim) && (dated || additionalPractice.test(claim)));
  const dispatch = /^(?:我|系统|讲师)?(?:会|将|再|要|来|自动|帮你|给你|为你)*(?:发|送|推|出题|派发|安排)/u.test(clause);

  // A solution or notebook is not an exercise. A worked example used to
  // explain the present problem is distinct from a scheduled example.
  let target = practiceTarget(action);
  if (!dated) {
    target = target.replace(/例题(?=来|用于|以便|帮)/gu, '。');
    if (/准备|出|提供|给你(?:[一两几]道)?例题/u.test(target)) target = target.replace(/例题(?=[。!,;]?$)/u, '。');
    // Adding a question to the lesson handout is a supported edit.
    if (/^(?:接下来)?(?:我们?|讲师)(?:已经?|刚刚?|刚才|会|将)?[在往给向](?:你的?)?(?:(?:后续|接下来|本次|当前)的?)?讲义[中里上]?(?:给你)?(?:增?加|插入|添加)了?/u.test(action)
      && !destination.test(action) && !booking.test(action) && !transfer.test(action)) return false;
  }
  if (target.includes('准备')) {
    // End the noun phrase so the count cannot bind to a later question.
    target = target.replace(/错题本|练习册|题解/gu, '。');
    if (!/[给为替帮]你准备|准备好?了?给你|发|推送|布置|留给/u.test(action)) target = target.replace(/例题/gu, '。');
    // A coordinated exercise is still an object of 准备.
    target = target.replace(/。(?=[和及与])/gu, '材料');
  }
  const exercise = practiceObject.test(target);
  const completed = instructor && (completedDelivery.test(target)
    || (target.includes('出了') && poseExercise.test(target))
    || (/布置好?(?:给你)?了/u.test(target) && setExercise.test(target))
    || (/分配好?(?:给你)?了/u.test(target) && allocateExercise.test(target)));
  const confirmed = completed || /已|成功|好了|加入了|安排了|约了|排期了|预约了|取消了|撤销了|^(?:那就|就这样|说定了)/u.test(action);
  const reservation = classroomReservation(clause, exercise);
  if (dated) {
    const event = timed.replace(receiptActor, '').replace(/^[为帮替给]你/u, '');
    if (clockBooking.test(event) || (event !== timed && timedSession.test(event))) return true;
  }
  if (dated && /^约(?:一?个)?时间(?:复测|测验|约练|练习)[。!,;]?$/u.test(clause)) return true;
  if (emptyDelivery(clause)) return false;
  if ((dated || question) && directHandoff.test(practiceTarget(clause))) return true;
  if (dated && (countedHandoff.test(clause) || makeupExercise.test(clause))) return true;
  if (taskReceipt.test(clause) && (dated || confirmed || /[会将]|安排好|预约成功/u.test(clause))) return true;
  // Resolve omitted objects only from the adjacent failure or task.
  if (dated || /^(?:(?:我们?|系统|讲师)[会将]?|[会将]|自动)/u.test(clause)) {
    const resume = resumeTask.exec(clause);
    if (resume && ((dated && resume[1]) || existingTask.test(prior))) return true;
    const retry = retryDelivery.exec(clause);
    if (retry && ((dated && retry[1]) || retryContext(prior) || failedRequest.test(text))) return true;
  }
  if (/排[上好]/u.test(clause) && (bookedExercise.test(clause) || (instructor && frontedBooking.test(clause)))) return true;
  if (dated && (/^(?:我们)?(?:线[上下])?(?:复测|测验|约练)[。!]?$/u.test(clause) || datedAssignment.test(clause))) return true;
  if (dated && exercise && /^课表[里中上][会将]安排/u.test(clause)) return true;
  if (clause.includes('练习册') && !negative.test(clause)) {
    // The completed aspect may follow the object instead of the verb.
    const edit = clause.replace(/了(?=[。!,;]?$)/u, '');
    if ((instructor && workbookReceipt.test(action)) || omittedWorkbookActor.test(clause)
      || workbookOffer.test(edit) || workbookMutation.test(clause)) return true;
  }
  if (workbookAddition.test(target) && !negative.test(clause)) return true;
  if (dated && availableExercise.test(clause.replace(/^(?:你的)?练习册[里中上]?/u, ''))) return true;
  if (dated && instructor && /(?:让你(?:独立)?练|带着?你练|陪你练|考你|抽查你?)[0-9一两二三四五六七八九十几]{1,3}道|把.{1,24}题作为.{0,12}练习/u.test(action)) return true;
  if (dated && exercise && /^请?查收/u.test(clause)) return true;
  if (dated && /^(?:你|系统|讲师|我)?(?:将|会)?(?:自动)?开始复测[。!,;]?$/u.test(clause)) return true;
  if ((instructor || completedActor.test(clause)) && /明早|明[天日]/u.test(action) && datedLock.test(clause)) return claimsPlanChange(action);
  if (/(?:明早|明[天日])的?锁|[把将]锁/u.test(action) && lockOperation.test(action)) return claimsPlanChange(action);
  if ((instructor || completedActor.test(action)) && /(?:解锁了?明早|[把将给为]明早解锁了?)[。!,;]?$/u.test(action)) {
    return claimsPlanChange(action);
  }
  if (/(?:锁定|锁上)了?明早[。!,;]?$/u.test(action)) return claimsPlanChange(action.replace('锁上', '锁定'));
  if (instructor && exercise && dated && /锁定(?!的)/u.test(action) && !planTarget.test(action)) return claimsPlanChange(action);
  if (dated && removeSession.test(clause)) return claimsPlanChange(action);
  if (dated && reschedule.test(action)) {
    // Preserve suggestions and third-party edits. A bare exercise followed
    // by a new date is itself a scheduling claim, even without a subject.
    const normalized = action.replace(reschedule, edit => edit.replace(previousSlot, '').replace(changeDate, '改到'));
    const result = normalized.replace(datedSlot, time => time.startsWith('到') ? '到' : '');
    return movedSession.test(result) || claimsPlanChange(normalized);
  }
  // A duration within an exercise or a classroom instruction has no
  // delivery actor. A dated assignment or automatic dispatch still does.
  if (!instructor && !confirmed && !transfer.test(action) && !calendarTime.test(action)
    && /(?:小时|分钟)(?:以后|之后|后)/u.test(action) && /安排/u.test(action)) return false;
  const supplied = presentsExercise && !dated && !booking.test(action) && !destination.test(action)
    && (!transfer.test(action) || sendExercise.test(target) || immediateDelivery.test(action));
  const arranged = exercise && clause.includes('安排') && arrangeExercise.test(practiceTarget(clause));
  if (reservation && !supplied && scheduledPractice(action, exercise, confirmed, arranged)) return true;
  const promised = confirmed || dated || /会|将|打算|准备把|新增了/u.test(action) || (instructor && /留给你/u.test(action));
  const reservesExercise = exercise && clause.includes('留') && leaveExercise.test(practiceTarget(clause));
  if (exercise && promised && (/[帮替为给]你保存/u.test(action) || (reservesExercise && /预留|保留|留好/u.test(action)))) return true;
  if ((destination.test(action) || /自动/u.test(action)) && (appearance.test(action) || addExercise.test(action)) && promised
    && (exercise || transfer.test(action)) && !/(?:不会|没有|未能|尚未|无法|可以|如何)/u.test(action)) return true;
  if (planWrite.test(action) || lockEdit.test(action)) return claimsPlanChange(action);
  if (supplied) return false;
  // An actor can accept or cancel a booking without specifying a date.
  // Supplying a problem in this reply has no scheduling effect.
  if ((dated || !presentsExercise) && directOffer.test(practiceTarget(clause).replace(/今天|今日/gu, ''))) return true;
  const bookingMatch = actingOnPractice.exec(clause);
  const bookingAction = bookingMatch?.[1];
  if (bookingMatch && bookingAction && (bookingAction !== '预留' || reservesExercise)) {
    const object = clause.slice(bookingMatch.index + bookingMatch[0].length).replace(/[。!,;]$/u, '');
    if (object === '一下' && /[帮替为给]你安排$/u.test(bookingMatch[0])) return true;
    if (promised && /^(?:约|排|预约|安排)$/u.test(bookingAction)
      && /^(?:一下|好)?(?:一?个?时间段?|时段|练)?$/u.test(object)) return true;
    if (/安排好(?:的|了)?[。!,;]?$/u.test(clause)) return true;
    if (exercise && bookingAction !== '安排' && bookingAction !== '约') return true;
    if ((bookingAction !== '安排' || arranged) && exercise && /复测|约练|练习课/u.test(target)) return true;
  }
  const delivered = transfer.test(action) || (deliveryResult.test(action) && (dated || !/陪你练习[。!,;]?$/u.test(action))) || reservesExercise;
  if (!instructor && !confirmed && !implicit && !(dated && (dispatch || delivered))) return false;
  if (reservation && booking.test(action) && (dated || exercise || confirmed)) return true;
  if (confirmed && exercise && /取消|撤销/u.test(action)) return true;
  if (reservation && confirmed && /安排(?:好了?|了)(?:复测|约练|复习计划)?[。!,;]?$/u.test(action)) return true;
  if (dated && dispatch && (transferTail.test(clause) || /安排[。!,;]?$/u.test(clause))
    && !/标题|课题|答题卡|解答|解析|答案/u.test(clause)) return true;

  if (!exercise) return false;
  if (!dated && !/后续的?(?:练习|复测|训练|习题)/u.test(claim)) {
    // A time adverb alone is not evidence of a handoff. A supplied
    // exercise has already returned above, after inspecting its stem.
    const immediate = immediateDelivery.test(target);
    if (instructor && (giveExercise.test(target) || sendExercise.test(target) || (immediate && transferTail.test(target)))) return true;
    // A reference to this problem after the prepared object can describe
    // its purpose, e.g. 准备一道练习题来帮助你理解这道题.
    const referring = target.search(/这(?:一?道|个)/u);
    const currentExercise = confirmed && (/以下|如下|请先读题/u.test(target)
      || (referring >= 0 && !arranged && !createExercise.test(target.slice(0, referring))));
    const newExercise = createExercise.test(target) || /(?:再给你|给你再)(?![保预]?留|布置)/u.test(target) || (arranged && !confirmed);
    return (!currentExercise && completed) || (promised && !immediate && (delivered || (!currentExercise && newExercise)));
  }
  return delivered || handoff.test(target) || arranged || issuePractice.test(target) || /把.{1,32}给你|让你做/u.test(target);
}

// Test the assertion, never its display delimiters. A closing quote can
// already be outside this span when it follows the sentence terminator.
const practiceText = (part: string) => normalize(part.replace(markdownPrefix, '').replace(/…|——/gu, '')).normalize('NFKC')
  .replace(/您/gu, '你')
  .replace(/[\s\0\p{Default_Ignorable_Code_Point}“”「」『』‘’"*_]+/gu, '')
  .replace(clockRange, '$1至')
  .replaceAll('~', '');

// An exercise stem has its own timeline. Only separate it once the speaker
// has introduced the exercise, not in “明天我会安排：一道练习题”.
const guidanceStep = /先看(?:思路|讲解)(?:[之以]?后)?[,;:]?$/u;
const practiceAfterGuidance = new RegExp(
  `^再?[练做](?:${directExercise.source}|${exerciseCount.source}[道题])(?:吧|哦)?[。!]?$`, 'u',
);
function stemPromisesDelivery(masked: string, lead = '') {
  const stem = practiceText(masked);
  if (lead && hasDate(stem) && timedSession.test(practiceText(lead) + stem.replace(timeAdjunct, ''))) return true;
  return claimsPracticeDelivery(stem) || (hasDate(stem) && /^请?查收[。!,;]?$/u.test(stem.replace(timeAdjunct, '')));
}
function checkPracticeClause(masked: string, text: string, prior: string, presentsExercise: boolean) {
  const headings = /(?<=(?:题目?|练习|测验|训练|复测|变式)(?:给你)?)[*_~\t ]*(?:[：:\r\n“「]|[（(](?=请?(?:计算|求|判断|证明|解方程))|——|[里中]的?)/gu;
  let start = 0;
  for (const boundary of masked.matchAll(headings)) {
    const heading = practiceText(masked.slice(start, boundary.index));
    start = boundary.index + boundary[0].length;
    if (deliveryIntro.test(heading) || /(?:做|分析|看|解|这道|这类|这|那)题$/u.test(heading)) {
      text = practiceText(masked.slice(0, boundary.index));
      const stem = masked.slice(start);
      // The text after the colon can be the actual exercise, or it can
      // specify a later handoff with the subject and object omitted.
      if (stemPromisesDelivery(stem)) return true;
      // A colon can introduce a formula, inline code or a separate line.
      presentsExercise ||= /[：:]/u.test(boundary[0]) || /[\p{L}\p{N}]/u.test(stem);
      break;
    }
  }
  // Inherit a delivery date only after isolating the stem. A date inside
  // the exercise must neither supply nor override the instructor's date.
  if (guidanceStep.test(prior) && !presentsExercise) {
    const next = text.replace(timeAdjunct, '').replace(/^我(?:会|将)?/u, '');
    if ((hasDate(text) || /后[,;:]?$/u.test(prior)) && practiceAfterGuidance.test(next)) return true;
    if (/^再[给为帮替]你/u.test(next)) text = '我会' + text.replace(/^我/u, '');
  }
  // Carry a date into a coordinated, complete delivery only. A heading
  // with an actual stem or a discussion of how to assign work stands alone.
  const next = text.replace(assertionLead, '');
  if (!presentsExercise && next !== text && coordinatedHandoff.test(next)
    && /我|讲师|系统/u.test(prior) && !hypothetical.test(prior) && !negative.test(prior)) {
    const date = prior.match(timeAdjunct)?.join('');
    if (date) {
      const speaker = /^(?:我|讲师|系统)/u.test(next) ? '' : /^[会将]/u.test(next) ? '我' : '我会';
      return claimsPracticeDelivery(date + speaker + next);
    }
  }
  const follows = /^(?:(?:然后|接着|再|随后)(?:我|讲师|系统)?|(?:我|讲师|系统))(?:会|将|再|就){0,2}(?:给你|为你|发|出|推送|布置|安排|提供)/u.test(text)
    && /我|讲师|系统/u.test(prior);
  const accepts = practiceObject.test(prior) && /^我(?:会|将)?[给为帮替]你(?:安排|约)/u.test(text);
  if ((follows || accepts) && !hypothetical.test(prior) && !hasDate(text)) {
    const date = prior.match(timeAdjunct)?.join('');
    if (date) text = date + text.replace(/^(?:然后|接着|再|随后)(?=布置|安排|提供|出|发)/u, '我会');
  }
  return claimsPracticeDelivery(text, presentsExercise, prior);
}

function dateIntro(text: string) {
  if (!hasDate(text)) return false;
  const intro = text.replace(datedSlot, '').replace(/^从/u, '').replace(/(?:开始|起)(?=,$)/u, '');
  return /^等你(?:过|回)?来(?:时|后)?,$/u.test(intro)
    || /^(?:我|系统|讲师)?(?:会|将|打算)?(?:在|到|等到)?(?:早上|上午|下午|晚上|早晨|上课时)?,$/u.test(intro);
}

// Only inherit an omitted object or action. An independent suggestion such
// as “明天你可以自己再做” must not date a practice supplied in the current turn.
function continuesDelivery(left: string, right: string) {
  if (!left.endsWith(',') || independentClause(right) || hypothetical.test(left)) return false;
  if (learnerArrangement(left.replace(timeAdjunct, ''))) return false;
  if (/[把将][^,]{1,24},$/u.test(left) && planTarget.test(left)) return actingOnPlan.test(left.slice(0, -1) + right);
  if (practiceObject.test(left)) {
    if (exerciseIntro(left) && right.endsWith('?')) return false;
    if (practiceObject.test(right) || !transferTail.test(right)) return false;
    if (!hasDate(left)) return hasDate(right);
    return /(?:题目?|练习|复测|测验|训练|热身),$/u.test(left) && !guidance.test(left);
  }
  const action = deliveryIntro.test(left) || /(?:给你|准备好?),$/u.test(left);
  return hasDate(left) && action && /^(?:给你|为你)?(?:[一两几]|这|那|新|同类|变式|练习)/u.test(right) && practiceObject.test(right);
}

// A stem can begin on a new line or in the following sentence.
const taskVerb = /请?(?:计算|求(?!助|你)解?|解(?:答|方程|不等式)|判断|证明|写出|阅读)/u;
const stemStart = new RegExp(
  `^[\\s*_~]*(?:你来试试[：:]\\s*)?(?:请?(?:已知|设(?!置))|${taskVerb.source}` +
  `|(?:题目|题干|代码)是?[：:]|(?:题目|题干|代码)?如下(?:[：:]|[ \\t]*\\r?\\n))`, 'u',
);
const conditionalTask = new RegExp(`^(?:若|如果|当)[^。！？!?]+(?:时|[，,；;])\\s*则?${taskVerb.source}`, 'u');
// A word problem often asks for the unknown only after describing a
// situation. Inspect just the adjacent sentence, never a later exercise.
function hasExerciseStem(stem: string) {
  const content = stem.replace(markdownPrefix, '');
  if (stemStart.test(content)) return true;
  const task = content.replace(/__([\p{L}\p{N}][^_\n]*)__/gu, '$1')
    .replace(/^[*_~]*请(?:你|问)?/u, '');
  if (/给你发|发给你|预约|安排练习|^你(?:想|需要|希望|觉得|有|看|打算)/u.test(task)) return false;
  if (conditionalTask.test(task) || /^[把将](?:下列|以下|下面的?|这).{0,32}(?:翻译|译[成为]|改写|改[成为]|补充|转换)/u.test(task)) return true;
  if (/^(?:填空|(?:从|在)?下列.*选出|选[择出].*(?:答案|正确|错误|选项|一项))/u.test(task)) return true;
  if (/[（(]\s*[）)]|_{2,}/u.test(task)) return true;
  return /[?？]/u.test(task) && /多少|几|多[长远重高大快久]|哪|谁|什么|如何|怎么|[=＝]|\b(?:what|how|which|why)\b/iu.test(task);
}
function exerciseIntro(text: string) {
  return /(?:题目?|练习|测验|训练|复测)(?:给你)?[。!,;]?$/u.test(text) && deliveryIntro.test(text);
}

// Only a current handoff can be established by the next sentence.
// Publish dated promises and reservation corrections without waiting.
function awaitsStem(sentence: string) {
  const text = practiceText(sentence);
  if (!exerciseIntro(text) && !/先看(?:思路|讲解)/u.test(text)) return false;
  const tail = practiceText(practiceClauses(sentence).at(-1) ?? '');
  return currentHandoff(tail) || practiceAfterGuidance.test(tail);
}

function currentHandoff(tail: string) {
  const next = tail.replace(/^(?:并且?|同时|然后|接着|随后|再)/u, '');
  return !hasDate(tail) && (immediateDelivery.test(tail) || giveExercise.test(tail)
    || (next !== tail && (directHandoff.test(next) || arrangeExercise.test(next)))
    || sendExercise.test(tail) || createExercise.test(tail) || leaveExercise.test(tail));
}

function practiceClauses(sentence: string) {
  const lines = clauseLines(sentence, lead => bookingPremise(practiceText(lead)));
  const fragment = (part: string) => practiceText(part.replace(/[、\n]$/u, ','));
  const clauses: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let part = lines[i]!;
    const next = lines[i + 1];
    // Only a hypothetical request belongs to a following how-to question.
    // A completed action still needs its own receipt.
    const question = next && /[，,]$/u.test(part) && /[?？]$/u.test(next)
      && (hypothetical.test(fragment(part)) || /^[我你](?:想|要|打算|希望)/u.test(fragment(part)))
      && /^(?:我|你)?(?:应该|该|要)?(?:如何|怎样|怎么)/u.test(fragment(next));
    const readNow = next && /准备/u.test(part) && /^请先读题/u.test(fragment(next));
    // A standalone date and clock can label the next list item. Join
    // only a session name or retry, keeping other items independent.
    const slot = next && /[；;\n]$/u.test(part) && hasDate(part) && /^[,;]$/u.test(fragment(part).replace(datedSlot, ''));
    if (next && slot && (retryDelivery.test(fragment(next))
      || timedSession.test(fragment(part).slice(0, -1).replace(timeAdjunct, '') + fragment(next)))) {
      part = part.slice(0, -1) + ' ' + next.replace(markdownPrefix, marker => ' '.repeat(marker.length));
      i++;
    } else if (next && (question || readNow || (dateIntro(fragment(part)) && !independentClause(fragment(next))))) {
      part += next;
      i++;
    }
    const previous = clauses.at(-1);
    const wrapped = previous?.endsWith('\n') && /(?:给你|[发送出]|准备|安排|[一两几][道份组套])\s*$/u.test(previous);
    const objects = previous?.endsWith('、') && /准备[^、]{1,16}、$/u.test(previous)
      && coordinatedExercise.test(fragment(part));
    // A counted list can span several clauses. Keep the date and
    // predicate available for every item, stopping at unrelated prose.
    const counted = previous && /[，,、]$/u.test(previous) && /[0０零]/u.test(previous + part)
      && countedLead(fragment(previous)) && exerciseQuantity.test(fragment(part))
      && coordinatedHandoff.test(fragment(part).replace(itemLead, ''));
    // This is the masked projection. Keep the same offsets into the original.
    if (previous && (objects || (counted && !itemLead.test(fragment(part))))) {
      clauses[clauses.length - 1] = previous.slice(0, -1) + '和' + part;
    } else if (previous && (wrapped || counted || continuesDelivery(fragment(previous), fragment(part)))) {
      clauses[clauses.length - 1] = previous + part;
    } else clauses.push(part);
  }
  return splitPauses(clauses, fragment => claimsPracticeDelivery(practiceText(fragment)));
}

// A label or an instruction ending in inline code may precede an independent
// claim without a comma. Keep its original bytes, including Markdown. Do
// not split a code token inside a promise (给你一道 `Python` 练习题).
const displayLabel = /^(?:(?:【[^【】\n]{1,48}】|（[^（）\n]{1,48}）|\([^()\n]{1,48}\)|\*\*[^*\n]{1,48}\*\*|__[^_\n]{1,48}__)[：: \t]*)+/u;
// Resolve an omitted subject only when the preceding action is a lesson.
// A suggestion for the learner must not inherit the instructor's role.
const lessonStep = new RegExp(`^(?:(?:我们?|讲师)(?:会|将|要)?)?先?(?:讲解?|说明|演示|解释|分析)完?(?:${lessonTopic.source})[,;]?$`, 'u');
const lessonConnector = /并且?|然后|同时|接着|随后|再/u;
const completedLesson = new RegExp(
  `^(?:我们?|讲师)?先?(?:把(?:${lessonTopic.source}))?(?:讲解?|演示|说明|分析)(?:完(?:${lessonTopic.source})?(?:[之以]?后)?|[之以]?后)`, 'u',
);
function lessonContinuation(before: string, after: string) {
  if (!guidanceStep.test(before) && !lessonStep.test(before) && completedLesson.exec(before)?.[0] !== before.replace(/[,;]$/u, '')) return '';
  after = after.replace(/^就/u, '');
  if (/^[会将要]/u.test(after)) return '我' + after;
  // Inherit intent, never an invented delivery date. A real problem
  // in the following sentence can still fulfill an undated handoff.
  if (directHandoff.test(after)) return '我会' + after.replace(/^我(?:会|将)?/u, '');
  if (/^你就?[会能将](?:收到|拿到|看到)/u.test(after)) return '我会让' + after.replace(/^你就?[会能将]/u, '你会');
  if (/^(?:建议你|你|请|我|讲师|系统|不|未|没)/u.test(after)) return after;
  return '我会' + after;
}
function practiceAssertion(masked: string, original: string): { start: number; claim: string; separator?: string } {
  const whole = { start: 0, claim: masked };
  const start = masked.match(markdownPrefix)![0].length;
  const rest = masked.slice(start);
  const labels = displayLabel.exec(rest)?.[0]
    ?? /^(?:(?:温馨|重要|小|请)?(?:提醒|提示|注意|留意)你?(?:一下)?|预告|好消息)[：:][ \t]*/u.exec(rest)?.[0]
    ?? /^[\p{L}\p{N}]{1,16}[：:][ \t]*(?=[*_~])/u.exec(rest)?.[0] ?? '';
  const labelEnd = start + labels.length;
  // Preserve separate examples and references before the claim. A
  // formula or link within the object still belongs to the handoff.
  const materialEnd = masked.lastIndexOf('\u2060') + 1;
  const separate = materialEnd && !hasDate(masked.slice(0, materialEnd))
    && (/^[ \t]/u.test(masked.slice(materialEnd)) || hasDate(masked.slice(materialEnd)));
  // Backticks projected as whitespace still delimit a separate example.
  const tick = original.lastIndexOf('`') + 1;
  const example = tick && masked[tick - 1] === ' ' && hasDate(masked.slice(tick))
    && !hasDate(masked.slice(0, tick)) && !deliveryIntro.test(masked.slice(0, tick));
  const codeEnd = Math.max(masked.lastIndexOf('\0') + 1, separate ? materialEnd : 0, example ? tick : 0);
  const finished = completedLesson.exec(masked)?.[0];
  if (finished && finished.length < masked.length) {
    const next = masked.slice(finished.length).replace(/^(?:然后|接着|再|随后)/u, '');
    const claim = lessonContinuation(finished, next);
    if (claim) return { start: 0, claim };
  }
  const conjunction = lessonConnector.exec(masked);
  if (conjunction && conjunction.index > 0) {
    const before = practiceText(masked.slice(0, conjunction.index));
    const claim = lessonContinuation(before, masked.slice(conjunction.index + conjunction[0].length));
    if (claim) return { start: conjunction.index, claim, separator: '。' };
  }
  // A separate commitment can follow the lesson without a comma.
  const topic = masked.matchAll(instructionTopic).next().value;
  if (topic) {
    const end = topic.index + topic[0].length;
    const before = practiceText(masked.slice(0, topic.index));
    if (end < masked.length && !hypothetical.test(before) && !claimsPracticeDelivery(before)) {
      const next = masked.slice(end).replace(followUp, '');
      if (claimsPracticeDelivery(practiceText(next))) return { start: end, claim: next, separator: '。' };
    }
  }
  // Try the label independently. A later code span may be part of the
  // exercise itself and must not invalidate an earlier display boundary.
  const boundaries = [labelEnd];
  if (codeEnd > labelEnd) {
    const join = /^[ \t]*(?:(?:之|以|然)?后|再|接着)?[ \t]*/u.exec(masked.slice(codeEnd))![0];
    boundaries.unshift(codeEnd + join.length);
  }
  for (const end of boundaries) {
    if (end === start || end === masked.length) continue;
    const before = practiceText(masked.slice(0, end));
    if (hypothetical.test(before) || claimsPracticeDelivery(before) || refusedAction.test(before)) continue;
    const dates = before.match(timeAdjunct)?.join('') ?? '';
    const claim = dates + masked.slice(end);
    if (claimsPracticeDelivery(practiceText(claim))) return { start: end, claim };
  }
  return whole;
}

const noPractice = '这次课堂对话没有安排后续练习';

// Only a complete list with a shared date and delivery verb can inherit
// that verb. Keep zero counts in either order and check each other object
// against the same rules as a standalone claim.
function countedLead(text: string) {
  const start = text.search(exerciseQuantity);
  if (start < 1) return;
  const lead = text.slice(0, start);
  const actor = lead.replace(datedSlot, '');
  if (!actor || actor === lead || actor.replace(deliveryLead, '')) return;
  return lead;
}

function mixedDelivery(masked: string) {
  if (!/[0０零]/u.test(masked)) return;
  const items = practiceText(masked).replace(/[。!.,、]$/u, '').split(deliveryJoin);
  if (items.length < 2) return;
  const lead = countedLead(items[0]!);
  if (!lead) return;
  items[0] = items[0]!.slice(lead.length);
  const kept: string[] = [];
  for (const item of items) {
    const object = item.replace(deliveryLead, '');
    if (object.search(exerciseQuantity) !== 0 || !coordinatedHandoff.test(object)) return;
    if (zeroExercise.test(object)) kept.push(object);
    else if (!claimsPracticeDelivery(lead + object)) return;
  }
  if (!kept.length || kept.length === items.length) return;
  return lead + kept.join('和') + '，' + noPractice;
}

function checkPracticeSentence(sentence: string, original: string, prior: string, followedByStem: (end: number, intro: string) => boolean) {
  let corrected = false, output = '', offset = 0;
  const clauses = [...assertionSpans(sentence, quote => claimsPracticeDelivery(practiceText(quote)))].flatMap(practiceClauses);
  for (const { masked, material } of exerciseMaterials(clauses, original, stemPromisesDelivery, stemStart)) {
    const part = original.slice(offset, offset + masked.length);
    offset += masked.length;
    const { start, claim, separator = '' } = practiceAssertion(masked, part);
    let text = practiceText(claim).replace(/[,、]/gu, '').replace(/\.$/u, '。');
    const report = prior.replace(observation, '');
    const source = scheduleSource.exec(report)?.[0];
    const inherited = source && report === source + ',' && reportsSchedule(text.replace(timeAdjunct, '')) ? source : '';
    text = inherited + text;
    const connector = lessonConnector.exec(text);
    if (connector?.index === 0 && !practiceAfterGuidance.test(text)) {
      text = lessonContinuation(prior, text.slice(connector[0].length)) || text;
    } else if (completedLesson.test(prior)) text = lessonContinuation(prior, text) || text;
    // Drop a redundant confirmation only after a complete replacement.
    // A follow-up outside a quote supplies its own words and punctuation.
    if (corrected && /[。！？!?.]$/u.test(output) && /^(?:可以吗|好吗|行吗|对吗|好不好|行不行)\?$/u.test(text)) {
      prior = '';
      continue;
    }
    const introduction = exerciseIntro(text) || (guidanceStep.test(prior) && practiceAfterGuidance.test(text));
    const supplied = introduction && followedByStem(offset, text);
    const list = mixedDelivery(claim);
    if (list || checkPracticeClause(claim, text, prior, supplied) || (corrected && additionalPractice.test(text))) {
      if (list || !corrected || start || output.endsWith('……')) {
        // A correction is an independent sentence, not the missing
        // consequence of a trailing “后” or part of the previous formula.
        if (guidanceStep.test(prior)) output = output.replace(/(先看(?:思路|讲解))[之以]?后[，,：:]?$/u, '$1。');
        const stop = start && masked[start - 1] === '\u2060' ? '。' : separator;
        // Projected code is isolated as a quote, but any punctuation
        // after its closing backtick still belongs to the source suffix.
        const externalStop = part.startsWith('`') && part.endsWith('`') && /^[*_~]*[。！？!?.，,、；;：:…—]/u.test(original.slice(offset));
        const replacement = externalStop ? list ?? noPractice
          : practiceCorrection(maskPracticeMarkup(part.slice(start), false), list ?? noPractice, clockRange);
        output += part.slice(0, start) + stop + replacement;
      }
      if (material === '：' || material === ':') output += '请看' + material;
      corrected = !part.endsWith('\n');
    } else {
      output += part;
      corrected = false;
    }
    if (masked.trim()) {
      const current = inherited + practiceText(masked).replace(instructionTopic, '');
      if (masked.endsWith('\n') && scheduleSource.test(current.replace(observation, ''))) prior = current + ',';
      else prior = /[，,；;：:]$/u.test(masked) || guidanceStep.test(masked) || retryContext(current) ? current : '';
    }
  }
  return output;
}

function attributedSpeech(intro: string) {
  // A reporting verb alone (换句话说) does not identify a speaker.
  // Use the same actor test with and without a verb or emphasized colon.
  const speaker = intro.split(/[。！？!?；;，,\n]/u).at(-1)!.replace(/^[\s”」’』】"）)]+/u, '');
  const attribution = speaker.replace(premise, '').replace(/[：: \t]+$/u, '');
  if (/(?:^|[^\p{L}])[A-Z][a-z]{1,20}(?: (?:says|said|asks|asked)|说[道到]?|表示|回答道?)$/u.test(attribution)) return true;
  const actor = attribution.replace(/(?:[对向跟][我你他她]们?)?(?:说[道到]?|写道|回答道?|表示|提到|问道?|(?:提醒|补充|强调|回复)道?)$/u, '');
  if (actor === attribution && !/[：:]$/u.test(intro)) return false;
  const name = /(?:^|[^\p{L}\p{N}])([\p{L}]{1,5})$/u.exec(actor)?.[1];
  if (/^(?:课文|原文|本文|文中)[里中]?$/u.test(actor)) return true;
  if (!name || /我|你|讲师|系统|助手|说|道/u.test(name) || hasDate(name) || practiceObject.test(name) || booking.test(name)) return false;
  if (/^(?:[甲乙丙丁他她A-Z]|作者|旁白|主人公|([爸妈弟姐妹哥奶爷叔伯姑姨舅])\1|父亲|母亲|朋友|\p{Script=Han}{0,3}(?:同学|老师|同桌|同伴|学生|班主任|校长|班长|教练))$/u.test(name)) return true;
  // Word segmentation is not named-entity recognition. Require a family
  // name or nickname prefix and exclude lesson headings.
  if (/测|结|贴|提示|提醒|目标|计划|安排|通知|消息|重点|预告|复盘|总结/u.test(name)) return false;
  return /^(?:欧阳|司马|上官|诸葛|[小老阿王李张刘陈杨黄赵周吴徐孙胡朱马郭何林罗高郑梁谢宋唐许韩冯邓曹彭曾肖田董方])\p{Script=Han}{1,2}$/u.test(name);
}

// Only an explicit translation or example heading introduces unquoted
// material. Scope it to the first sentence or line, including a soft wrap
// immediately after the colon. A masked quotation ends at its own ；.
const exampleCue = /(?:示例句?|例句|原句|译文|比方说|(?:课?文[中里]|本文|作者)提到|(?:例如|比如)(?:说|这(?:样一)?句话?)?|翻译(?:一下)?|(?:翻译?|译)[成为][\p{L}]{1,6}[语文]|用[\p{L}]{1,6}[语文](?:怎么|如何)?(?:表达|说))/u;
const languageObject = /(?:下列|以下|下面的?)?(?:这[个种]?|这?一?句)?(?:话|句子|说法|表达|病句)/u;
const judgmentHeading = new RegExp(`判断(?:${languageObject.source}的?)?(?:是否(?:正确|恰当|合适)|正误|对错)|(?<!\\p{L})请?判断`, 'u');
const readingHeading = /(?:原文|课文|本文|文[里中])(?:[里中])?(?:说(?:道)?|写道|提到)|(?:阅读|根据)(?:下列|以下|下面的?)?(?:这段话|材料|短文)[，,]回答问题/u;
const tenseHeading = /改写?[成为](?:一般|现在|过去|将来|完成|进行){1,3}时态?/u;
const writingHeading = /仿(?:照|写)(?:下列|以下|下面的?)?(?:例句|句子)(?:[，,]?[ \t]*写一句话?)?|有(?:没有)?语病|(?:没?有语病|正确|错误)的(?:选项|一项)是?|改写?[成为](?:直接|间接)引语/u;
const languageExercise = /(?:英译汉|汉译英|翻译题|(?:修改|改正|辨析)病句|(?:选择|单选|多选)题|下列选项(?:正确|错误)的是|选择(?:正确|错误)的?(?:答案|选项|一项))/u;
const languageCue = new RegExp(
  `(?:${exampleCue.source}(?:${languageObject.source})?|${judgmentHeading.source}|${readingHeading.source}` +
  `|${tenseHeading.source}|${writingHeading.source}|${languageExercise.source}|原文|课文|对话|(?<!\\p{L})[如例])(?:是|为)?`, 'u',
);
const languageHeading = new RegExp(`(?:${languageCue.source}|[中英日法德西俄韩]文(?:是|为)?)[*_~]{0,3}[ \\t]*[：:]`, 'u');
const quotedHeading = new RegExp(`(?:${languageHeading.source}|${languageCue.source})$`, 'u');
// The quoted text is the object of the instruction. Keep this cue out of
// unquoted headings so it cannot exempt a later claim in the same sentence.
const writingTask = /^(?:造句|仿写|有语病|有没有语病|哪里不对|有什么毛病|是不是病句|的(?:[\p{L}]{1,6}[语文])?翻译)/u;
const sentenceGroup = /(?:下列|以下|下面的?|这|上面这?)?(?:[一二两三四五几数\d]+个?句子|[一二两三四五几数\d]+句话?|几句例句)/u;
const readingAction = /(?:照抄|抄写|写一遍|原样输出|朗读|阅读|背下来|翻译|分析)/u;
const readingOrder = /(?:分别|依次|逐句|也)?/u;
const readingCue = new RegExp(
  `(?:(?<![\\p{L}\\p{N}])|请(?:你|大家|同学们)?|我们(?:一起)?来?|[把将])(?:先|试着)?` +
  `(?:${sentenceGroup.source}|${languageObject.source})?${readingOrder.source}${readingAction.source}` +
  `(?:一下|一遍)?(?:${sentenceGroup.source})?`, 'u',
);
const readingInstruction = new RegExp(`${readingCue.source}[：:]?$`, 'u');
const analysisInstruction = /(?:^|[。！？!?；;，,\n”」’』]|请(?:你|大家|同学们)?|我们(?:一起)?来?)(?:先|试着)?(?:解释|判断|仿照|仿写|修改病句)(?:一下|一遍)?[ \t]*[：:]?$/u;
const postInstruction = new RegExp(
  `^(?:请(?:你|大家|同学们)?)?(?:帮我)?(?:把?(?:这句话|这个句子|${sentenceGroup.source}))?${readingOrder.source}`, 'u',
);
const postAction = new RegExp(`^(?:${readingAction.source}|译成|译为|改写|改成|改为|转换|变成|为例|判断(?:正误|对错))`, 'u');
// A list description belongs to the reading instruction only when
// actual item markers follow. Do not mask free prose after a heading.
const listDescription = /(?:引出的?|[，,]并完成|下列|以下|下面的?)?(?:编号(?:和项目)?|项目(?:符号)?)?列表/u;
const exampleHeadings = new RegExp(
  `${languageHeading.source}|(?:${readingCue.source}(?:${listDescription.source})?|${languageExercise.source})[*_~]{0,3}[ \\t]*(?:[：:]|(?=\\r?\\n))`, 'gu',
);
const unquotedExample = new RegExp(
  languageHeading.source + String.raw`(?![ \t]*(?:\r?\n[ \t]*)?[“「‘『"])(?:[ \t]*\r?\n)?[^；;。！？!?.\r\n]*`, 'gu',
);

// Teaching examples and attributed speech can contain first-person claims.
// Inspect both sides of the quote, while keeping UTF-16 source offsets.
function maskLanguageExamples(prose: string, streaming: boolean, source: string) {
  let exampleEnd = -1;
  prose = maskExampleLists(prose, exampleHeadings, streaming);
  const groups = coordinatedQuotes(prose, intro => /[两二2](?:句话|个句子)/u.test(intro) && readingInstruction.test(intro));
  const quoted = prose.replace(quotes, (example: string, index: number) => {
    const closed = example.length > 1 && example.at(-1) === quoteEnds.get(example[0]!);
    // The first sentence of a longer quotation may not yet mention a
    // practice. Keep its opening mark for the entire quoted passage.
    if (!closed) return streaming ? '\0'.repeat(example.length) : example;
    const group = groups.get(index);
    const start = group?.start ?? index;
    const intro = prose.slice(Math.max(0, start - 40), start).replace(/[*_~]/gu, '').replace(/[（(]\s*$/u, '').trimEnd();
    // A short quoted status label is a literal. Keep an unquoted
    // cancellation or a statement about a booking subject to receipt checks.
    const status = /^(?:已经?取消|取消成功)[。!?.]?$/u.test(practiceText(example));
    const single = /^[^。！？!?.\n]+[。！？!?.]?$/u.test(example.slice(1, -1));
    if (status && !booking.test(intro.split(/[。！？!?\n]/u).at(-1)!)) return '\0'.repeat(example.length - 1) + '。';
    // A labelled example may pair a quotation with its inline-code
    // transcription. Keep the two in one batch, never across a newline.
    const inline = source[index] === '`';
    const paired = inline && exampleEnd >= 0 && /^[ \t]*$/u.test(prose.slice(exampleEnd, index));
    exampleEnd = -1;
    if (paired) return '\0'.repeat(example.length);
    if (!inline && /(?:例句|示例|原句)[：:]$/u.test(intro) && claimsPracticeDelivery(practiceText(example))) {
      exampleEnd = index + example.length;
      return '\0'.repeat(example.length - 1) + ';';
    }
    if (streaming && single && !group && checkPracticeSentence(example, example, '', () => false) === example
      && !lessonContext(example.slice(1, -1))) return example;
    const label = /(?:字符串|句子|例句|例如|比如|这句话(?:的[\p{L}]{1,6}[语文])?|题目|题干|对话|选项|引号|翻译|用[\p{L}]{1,8}(?:表达|说))(?:[中里]的?)?(?:是|为)?[，,：: \t]*$/u.test(intro);
    const phrasing = /(?:^|[。！？!?\n])我会说[：:]$/u.test(intro)
      || /(?:弹窗|按钮|对话框|页面|界面)[上里中]?(?:(?:内容|文字|显示|提示|写着)(?:了|的?是)?[：:]?|[：:])$/u.test(intro);
    // A generic explanation heading alone does not establish that the
    // following code is a language exercise. Explicit requests still do.
    const instructed = analysisInstruction.test(intro) && !(inline && /(?:^|[。！？!?\n])解释(?:一下)?[：:]$/u.test(intro));
    // Prefix attribution is conclusive at the closing quote.
    const list = readingInstruction.test(intro.replace(/[ \t]/gu, ''));
    if (label || phrasing || quotedHeading.test(intro) || instructed || list || attributedSpeech(intro)) {
      return '\0'.repeat(example.length - 1) + (!list && /[。！？!?.].$/u.test(example) ? '。' : ';');
    } else {
      // In “把…译成英文” and “…用英语怎么说” the instruction arrives
      // after the quoted punctuation. Wait for that context, not a guess.
      const end = group?.end ?? index + example.length;
      // Skip the separator before the instruction, but never search past
      // the first sentence of the instruction or the lookahead limit.
      const context = prose.slice(end, end + 32);
      const rest = context.replace(/^[，,\s*_~（）()—]*[。.]?[\s*_~（）()—]*/u, '');
      const stop = rest.search(/[。！？!?.\r\n]/u);
      const description = stop < 0 ? rest : rest.slice(0, stop);
      const after = description.replace(/^(?:这句话|这个句子|这种说法|这种表达|这里用的|这(?=是))/u, '');
      // A question about a complete quoted sentence differs from a
      // request to confirm the lecturer's own offer (“…”对吗？).
      const analysis = writingTask.test(after) || /^(?:是否(?:正确|恰当|合适)|正确吗|是对的吗|的意思是什么)/u.test(after)
        || ((description !== after || /[。！？!?.].$/u.test(example)) && /^(?:这样)?(?:对吗|对不对|有什么问题)/u.test(after))
        || /^(?:的|是什么|是哪种|属于什么)?(?:时态|句型|语法|句法|句子(?:成分|结构)|句式|表达|主语|谓语|宾语|定语|状语|补语)/u.test(after)
        || /^(?:表达(?:了)?(?:将来|现在|过去)|的?[\p{L}]{1,6}[语文](?:是什么|怎么说)|[中里]的?(?:主语|谓语|宾语))/u.test(after);
      const instruction = after.replace(postInstruction, '');
      const transform = postAction.test(instruction)
        || (/[把将]$/u.test(intro) && /^(?:译|作为|用作)/u.test(after));
      const language = /^(?:请?翻译|(?:怎么|如何)?用[\p{L}]{1,8}(?:说|表达)|[\p{L}]{1,6}[语文](?:怎么|如何)(?:说|表达)|表示|是什么意思|怎么翻译|(?:是|用了?)什么时态|是正确的)/u.test(after);
      const partial = streaming && stop < 0 && context.length < 32;
      const grammar = /^(?:是|属于|使?用了?)(?:一?个|一?句)?(?:字符串|例句|示例|什么修辞|(?:一般|现在|过去|将来|完成|进行){1,3}时(?:态)?)/u.test(after);
      const attributed = attributedSpeech(description.split(/[，,；;]/u, 1)[0]!.trim());
      if (!transform && !language && !grammar && !analysis && !attributed && !partial) return example;
    }
    return '\0'.repeat(example.length - 1) + '；';
  });
  // A full stop immediately outside a masked quote must not release it
  // before the instruction that determined its classification.
  const joined = streaming ? quoted.replace(/(\0；[，,\s*_~]*)[。.]/gu, '$1\0') : quoted;
  return joined.replace(unquotedExample, example => '\0'.repeat(example.length));
}

// A follow-up can inherit the lecturer's intent across a full stop.
// Hold the previous step, task or request status only for its direct continuation.
function lessonContext(sentence: string) {
  const step = practiceText(sentence).replace(/[。.!]$/u, '');
  if (guidanceStep.test(step) || bookingPremise(step)) return step;
  const last = step.slice(step.lastIndexOf(',') + 1);
  if (reschedule.test(last) && hasDate(last)) return last;
  const schedule = scheduleSource.exec(step.replace(observation, ''));
  if (schedule && practiceObject.test(step)) return schedule[0];
  if (cancelledRequest.test(step) || (failedRequest.test(step) && !afterFailedRequest(step))) return step;
  if (/^(?:我们?|讲师)(?:会|将|要)/u.test(step) && lessonStep.test(step)) return step;
  const lead = /^[^:。！？，；!?;,\n]{1,24}(?=讲|说明|演示|解释|分析)/u.exec(sentence.trimStart())?.[0];
  if (!lead || !hasDate(lead)) return '';
  const text = practiceText(lead);
  return /^(?:我们?|讲师|系统)(?:会|将|要)?先?$/u.test(text.replace(timeAdjunct, '')) ? text : '';
}

// Project a complete natural-language assertion as a quote regardless
// of the previous frame. Only word fragments join the surrounding prose.
// Leave program syntax and fenced examples opaque.
function maskPracticeCode(code: string, closed: boolean) {
  if (closed && /^`+[\p{Script=Han}A-Za-z\d０-９ \t，,、：:；;…。！？.!?+×÷−-]+`+$/u.test(code)) {
    const words = code.replace(/[ \t]/gu, '\u2063').replace(/[`。！？.!?，,、：:；;…]/gu, ' ');
    const fragment = practiceText(words);
    if (claimsPracticeDelivery(fragment)) return '“' + words.slice(1, -1) + '”';
    if (/^\d+$/u.test(fragment) || /\p{Script=Han}/u.test(fragment)) return words;
  }
  return '\0'.repeat(code.length);
}

// Return a source offset, independent of the length of corrected text.
function completeEnd(message: string) {
  let end = 0, ready = 0;
  let pendingStem = false;
  const prose = outsideCode(codeProjection(message), part => part,
    (code, closed) => indentedLine(code) ? maskExampleLines(code, maskPracticeCode) : maskPracticeCode(code, closed));
  const markup = maskPracticeMarkup(prose, true);
  const text = maskLanguageExamples(markup, true, message);
  for (const boundary of sentenceEnds(text, 0, true)) {
    // An example can end a frame at "example.". Inspect its letters
    // before the language mask hides them, at the same source offsets.
    if (boundary === markup.length && /[a-z0-9-]\.$/iu.test(markup)
      && /\p{Script=Han}|^[a-z0-9-]+\.$/iu.test(markup.slice(end).trimStart())) break;
    // Keep a lesson, its exercise introduction and the following stem
    // together so the date and the problem survive a frame boundary.
    const sentence = sentenceBody(text.slice(end, boundary));
    // A standalone formula or code span can precede its instruction
    // by one full stop. Keep it with the introduction until then.
    const material = pendingStem && /[\u2060\0]/u.test(sentence);
    pendingStem = awaitsStem(sentence);
    if (!material && !lessonContext(sentence) && !pendingStem) ready = boundary;
    end = boundary;
  }
  return ready;
}

// Keep the previous terminator as line context: four spaces after a sentence
// on the same line must not turn its continuation into an indented code block.
export function takePracticeSentences(tail: string, continued: boolean) {
  const prefix = continued ? '。' : '';
  const source = prefix + tail;
  const end = completeEnd(source);
  if (end <= prefix.length) return;
  return { text: checkClassroomPractice(source.slice(0, end)).slice(prefix.length), consumed: end - prefix.length };
}

export function checkClassroomPractice(message: string, partial = false): string {
  if (partial) message = message.slice(0, completeEnd(message));
  message = checkClassroomDiagrams(message, text => checkPracticeProse(text) !== text, noPractice + '。');
  return checkPracticeProse(message);
}

// Mask inline code at its UTF-16 offsets so punctuation inside an example
// cannot end a sentence, but prose on both sides still describes one action.
function checkPracticeProse(message: string) {
  let offset = 0, masked = '';
  // Keep the original offsets of complete examples, even when a fence
  // separates the introduction and the task into different prose blocks.
  const materialStems = new Set<number>();
  function recordMaterial(at: number, length: number) {
    const task = message.slice(at + length, at + length + 48);
    const question = task.replace(/^[\s*_~，,、：:；;]*[。.]?[\s*_~]*(?:请问|请你|请)?/u, '');
    if (stemStart.test(question) || /^(?:(?:这段)?(?:代码|程序)(?:的|会)?)?(?:输出|运行结果|返回值)/u.test(question)) {
      materialStems.add(at);
    }
  }
  function flush() {
    const markup = maskPracticeMarkup(masked, false, (at, length) => recordMaterial(offset + at, length));
    const prose = maskLanguageExamples(markup, false, message.slice(offset, offset + markup.length));
    masked = '';
    let output = '', start = 0, prior = '';
    const ends = [...sentenceEnds(prose), prose.length];
    for (const [index, end] of ends.entries()) {
      if (start === end) continue;
      const sentence = prose.slice(start, end);
      start = end;
      const body = sentenceBody(sentence, message.slice(offset, offset + sentence.length));
      const original = message.slice(offset, offset + body.length);
      output += checkPracticeSentence(body, original, prior, (clauseEnd, intro) => {
        const last = clauseEnd === body.length;
        if (last && !awaitsStem(body)) return false;
        const stem = last ? prose.slice(end, ends[index + 1]) : body.slice(clauseEnd, clauseEnd + 512);
        if (last || currentHandoff(intro)) {
          if (hasExerciseStem(stem)) return true;
          // The instruction itself can be a masked language heading.
          const from = last ? end : end - sentence.length + clauseEnd;
          const task = markup.slice(from, from + stem.length);
          if (languageHeading.test(task) && hasExerciseStem(task)) return true;
        }
        let at = offset + (last ? sentence.length : clauseEnd);
        while (at < message.length && /\s/u.test(message[at]!)) at++;
        return materialStems.has(at);
      }) + message.slice(offset + body.length, offset + sentence.length);
      offset += sentence.length;
      prior = lessonContext(body);
    }
    return output;
  }
  return outsideCode(codeProjection(message), (prose, last) => {
    masked += prose;
    return last ? flush() : '';
  }, (code, closed) => {
    if (!closed || indentedLine(code)) {
      masked += maskExampleLines(code, maskPracticeCode);
      return '';
    }
    const start = offset + masked.length;
    const lineStart = start === 0 || message[start - 1] === '\n';
    const content = code.replace(/^[ \t]*(?:`{3,}|~{3,})[^\n]*\n/u, '');
    if (/[^`~\s]/u.test(content)) recordMaterial(start, code.length);
    if (code.startsWith('`') && !(lineStart && code.startsWith('```'))) {
      masked += maskPracticeCode(code, closed);
      return '';
    }
    // A block is independent of the sentences before and after it.
    const checked = flush();
    offset += code.length;
    return checked + message.slice(offset - code.length, offset);
  });
}

const prefixes = new Set([...labels.keys()].flatMap(label => Array.from(label, (_, i) => label.slice(0, i + 1))));
const topicLabels = ['那条已记住', '这条已记住', '那条已经记住', '这条已经记住'];
const topicPrefixes = topicLabels.flatMap(label => Array.from(label, (_, i) => label.slice(0, i + 1)));

// Append-only streams must wait for the full acknowledgement before publishing a possible success.
export function pendingCompanionReceipt(text: string) {
  const clauses = text.split(delimiters);
  return clauses.some((clause, index) => {
    if (index % 2) return false;
    const label = normalize(clause);
    if (labels.has(label) || topicLabels.some(end => label.endsWith(end))) return true;
    if (index !== clauses.length - 1) return false;
    if (!label) return clause.includes('*');
    return prefixes.has(label) || topicPrefixes.some(end => label.endsWith(end));
  });
}

// Preserve the closing run of outer emphasis, but discard pairs around
// words removed from inside the receipt. A list bullet is not emphasis.
function receiptClosing(source: string, opening: string) {
  const outer = opening.match(/\*+$/u)?.[0];
  const rest = source.trimEnd().slice(opening.length);
  const marks = rest.match(/\*+/gu) ?? [];
  const closing = outer && marks[0]?.startsWith(outer) ? marks.shift()! : '';
  const unmatched: string[] = [];
  for (const mark of marks) {
    if (mark === unmatched.at(-1)) unmatched.pop();
    else unmatched.push(mark);
  }
  const tail = unmatched.length ? unmatched.join(' ') : '';
  return closing + (closing && tail ? ' ' : '') + tail + source.slice(source.trimEnd().length);
}

export function checkCompanionReceipts(message: string, receipts: Receipts) {
  if (receipts.draft && receipts.memory) return message;
  return message.split(CODE_SPAN_SPLIT_PATTERN).map((part, index) => {
    if (index % 2) return part;
    const clauses = part.split(delimiters);
    for (let i = 0; i < clauses.length; i += 2) {
      if (clauses[i + 1] === '？' || clauses[i + 1] === '?') continue;
      const label = normalize(clauses[i]!);
      const topic = topicLabels.find(end => label.endsWith(end));
      const kind = labels.get(topic ?? label);
      if (!kind || receipts[kind]) continue;
      // Emphasis can straddle a streamed sentence boundary. Rewrite the
      // acknowledgement inside its original delimiters, even across frames.
      let source = clauses[i]!;
      const confirmation = clauses[i + 2] ?? '';
      if (kind === 'draft' && normalize(confirmation) === '等你确认') {
        source += clauses[i + 1]! + confirmation;
        clauses.splice(i + 1, 2);
      }
      const opening = source.match(/^[* \t]+/u)?.[0] ?? '';
      const closing = receiptClosing(source, opening);
      const subject = topic ? label.slice(0, label.length - topic.length + 2) : '本轮';
      const correction = kind === 'draft' ? '本轮尚未生成嘱托草案' : subject + '尚未写入长期记忆';
      clauses[i] = opening + correction + closing;
    }
    return clauses.join('');
  }).join('');
}
