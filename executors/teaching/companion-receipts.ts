import { CODE_SPAN_SPLIT_PATTERN, INLINE_CITE_ID_PATTERN } from '@mangekyo/presentation-runtime/inline-citations';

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

// Classroom chat has no dated practice write. A model's promise is never a booking receipt.
// Check the complete sentence before exposing even its first bytes to the append-only stream.
function claimsPracticeDelivery(sentence: string) {
  const text = normalize(sentence).normalize('NFKC').replace(/\s+/gu, '');
  const practice = /题|练习|复测|测验|训练|复习|变式|再练|换参|(?:自己|独立)(?:来)?(?:做|练|试)/u.test(text);
  const later = /明[天日早晚]|后天|次日|隔天|下(?:周|星期|次|节课)|[0-9一二三四五六七八九十]+[月日号]|周[一二三四五六日天]/u.test(text);
  if (!practice && !(later && /预约|约好|安排好|排好|排入/u.test(text))) return false;
  const booked = /(?:已(?:经)?|给你|帮你|为你|我会)(?:帮你|给你|为你)?(?:排[到入进好]|预约|约[在到好]|加入计划)|(?:约好|安排好|排好)了|(?:预约|安排|排期)(?:成功|完成)/u;
  const assigned = /(?:已(?:经)?(?:帮你|给你|为你)?|我会|给你|帮你|为你)安排/u;
  const delivery = /(?:给你|帮你|为你|我(?!们)|系统|讲师|自动|到时).{0,12}(?:出|换|发|送|布置|推送|准备|提供|留|一道|一[组套题份]|复测)|(?:出|推|发|送)给你|(?:会|将)收到/u;
  return text.split(/[,;:]/u).some(clause => {
    if (/没有|并未|尚未|无法|不能|不会|不曾|还没|不支持|不自动|未安排|未预约/u.test(clause)) return false;
    if (booked.test(clause)) return true;
    if (assigned.test(clause) && (later || /练习|复测|测验|为你|给你|帮你/u.test(clause))) return true;
    return practice && later && delivery.test(clause);
  });
}

export function checkClassroomPractice(message: string, partial = false) {
  const sentences = message.split(/(?<=[。！？!?])/u);
  if (partial) sentences.pop();
  return sentences.map(sentence => {
    if (!claimsPracticeDelivery(sentence)) return sentence;
    return sentence.slice(0, sentence.length - sentence.trimStart().length) + '这次课堂对话没有安排后续练习。';
  }).join('');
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
      if (kind === 'draft') {
        clauses[i] = '本轮尚未生成嘱托草案';
        if (normalize(clauses[i + 2] ?? '') === '等你确认') clauses.splice(i + 1, 2);
      } else {
        const subject = topic ? label.slice(0, label.length - topic.length + 2) : '本轮';
        clauses[i] = subject + '尚未写入长期记忆';
      }
    }
    return clauses.join('');
  }).join('');
}
