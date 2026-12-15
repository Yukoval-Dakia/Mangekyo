import { CODE_SPAN_SPLIT_PATTERN, INLINE_CITE_ID_PATTERN } from '@mangekyo/presentation-runtime/inline-citations';
import { outsideCode } from '@mangekyo/presentation-runtime/mkx';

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

// Classroom chat cannot write a plan. Check the claimed action and its object
// independently of word order (including 把… and a colon before the object).
const calendarTime = /明[天日早晚]|后天|次日|隔天|课后|下(?:个?周|个?星期|个?月|次|节课)|(?:周|星期)[一二三四五六日天]/u;
const relativeTime = /[0-9一二两三四五六七八九十几]+(?:月|日|号|(?:个?小时|天|周|个?星期|个?月|分钟)(?:之|以)?后)/u;
const practiceObject = /(?<![问主话])题|练习|复测|测验|训练|复习|变式|再练|换参/u;
const planWrite = /(?:修改|调整|更改|更新|改写|锁定|加[入进]|排[入进]|放[入进]|列入|写入|纳入).{0,16}(?:计划|日程|课表)|(?:计划|日程|课表).{0,8}(?:已改|已更新|已调整)/u;
const booking = /预约|约[在到好]|(?<!安)排[到入进好]|安排到|排期/u;
const handoff = /[发送]给?你|给你(?:再|另|来|换|一|两|几|新|同类|变式|练习|题)|留给你|(?<![保预])留(?:一|两|几|道|题|练习)/u;
const issuePractice = /安排|布置|推送|准备|提供|发送|发放|派发|送达|收到|[发送]题|(?<![求算画得写推导列看指])出(?:[一两几新道个组份]|题)|换(?:一|个|题|参)/u;

const independentClause = /^(?:但是|不过|而是|如果|假如|请你|你可以|你能否|我?建议你)/u;

function claimsPracticeDelivery(text: string) {
  // A refusal is different from promising not to forget.
  const claim = text.replace(/(?:不会|不能|没有|没)忘(?:记|了)?/gu, '');
  if (/没有|并未|尚未|无法|不能|不会|不曾|还没|不支持|不自动|不安排|不打算|未安排|未预约/u.test(claim)) return false;
  if (/^(?:你可以|你能否|请你|我?建议你|如果|假如)|[?？]$/u.test(claim)) return false;

  const confirmed = /已|成功|完成|好了|加入了|安排了|约了/u.test(claim);
  const instructor = /我(?!们)|系统|讲师|自动|[给为帮]你|会收到|将收到/u.test(claim);
  if (!instructor && !confirmed) return false;
  const dated = hasDate(claim);
  if (planWrite.test(claim)) return true;
  if (booking.test(claim) && (dated || practiceObject.test(claim))) return true;
  if (!dated && !/后续的?(?:练习|复测|训练|习题)/u.test(claim)) return false;

  // “准备这道题的讲解” delivers an explanation, not an exercise.
  const target = claim.replace(/(?:练习题|题目?|练习)的.{0,8}(?:讲解|解法|解析|思路|答案|说明|提示|图解|推导)/gu, '');
  if (!practiceObject.test(target)) return false;
  return handoff.test(target) || issuePractice.test(target);
}

const practiceText = (part: string) => normalize(part).normalize('NFKC').replace(/[\s\0]+/gu, '');
const hasDate = (text: string) => calendarTime.test(text) || relativeTime.test(text);

// An exercise stem has its own timeline. Only separate it once the speaker
// has introduced the exercise, not in “明天我会安排：一道练习题”.
function checkPracticeClause(masked: string, text: string) {
  const headings = /(?<=题|练习|测验|训练|复测|变式)[*\t ]*(?:[：:\r\n“「]|——)/gu;
  let start = 0;
  for (const boundary of masked.matchAll(headings)) {
    const heading = practiceText(masked.slice(start, boundary.index));
    start = boundary.index + boundary[0].length;
    if (handoff.test(heading) || issuePractice.test(heading)) {
      const lead = practiceText(masked.slice(0, boundary.index));
      const stem = practiceText(masked.slice(start));
      return claimsPracticeDelivery(lead) || claimsPracticeDelivery(stem);
    }
  }
  return claimsPracticeDelivery(text);
}

function dateIntro(text: string) {
  if (!hasDate(text)) return false;
  const intro = text.replace(calendarTime, '').replace(relativeTime, '');
  return /^(?:我|系统|讲师)?(?:会|将|打算)?(?:在|到|等到)?(?:早上|上午|下午|晚上|早晨|上课时)?,$/u.test(intro);
}

// Only inherit an omitted object or action. An independent suggestion such
// as “明天你可以自己再做” must not date a practice supplied in the current turn.
function continuesDelivery(left: string, right: string) {
  if (!left.endsWith(',') || independentClause.test(right)) return false;
  if (practiceObject.test(left)) {
    if (hasDate(left) || !hasDate(right) || practiceObject.test(right)) return false;
    return /(?:[发送]给你|推送|发送|派发|送达|收到)(?:它|给你们?|哦|吧)?[。!?,]?$/u.test(right);
  }
  const action = handoff.test(left) || issuePractice.test(left) || left.endsWith('给你,');
  return hasDate(left) && action && /^(?:给你|为你)?(?:[一两几]|这|那|新|同类|变式|练习)/u.test(right) && practiceObject.test(right);
}

function practiceClauses(sentence: string) {
  const parts = sentence.split(/(?<=[，；;])|(?<=,)(?!\d)|(?=但是|不过|而是)/u);
  const clauses: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    let part = parts[i]!;
    const next = parts[i + 1];
    if (next && dateIntro(practiceText(part)) && !independentClause.test(practiceText(next))) {
      part += next;
      i++;
    }
    const previous = clauses.at(-1);
    if (previous && continuesDelivery(practiceText(previous), practiceText(part))) {
      clauses[clauses.length - 1] = previous + part;
    } else clauses.push(part);
  }
  return clauses;
}

function checkPracticeSentence(sentence: string, original: string) {
  let corrected = false, output = '', offset = 0;
  for (const masked of practiceClauses(sentence)) {
    const part = original.slice(offset, offset + masked.length);
    offset += masked.length;
    const text = practiceText(masked).replaceAll(',', '');
    const continuation = corrected && /^(?:并|还|又)?(?:加[进入]|放[进入]|安排|添加|排入)/u.test(text) && practiceObject.test(text);
    if (continuation || checkPracticeClause(masked, text)) {
      if (!corrected) output += part.slice(0, part.length - part.trimStart().length) + '这次课堂对话没有安排后续练习。';
      corrected = true;
    } else {
      output += part;
      corrected = false;
    }
  }
  return output;
}

// Mask inline code at its UTF-16 offsets so punctuation inside an example
// cannot end a sentence, but prose on both sides still describes one action.
export function checkClassroomPractice(message: string, partial = false) {
  let offset = 0, masked = '';
  function flush(incomplete: boolean) {
    const sentences = masked.split(/(?<=[。！？!?])/u);
    masked = '';
    if (incomplete) sentences.pop();
    return sentences.map(sentence => {
      const body = sentence.trimEnd();
      const original = message.slice(offset, offset + body.length);
      offset += sentence.length;
      return checkPracticeSentence(body, original) + sentence.slice(body.length);
    }).join('');
  }
  const checked = outsideCode(message, (prose, last) => {
    masked += prose;
    return last ? flush(partial) : '';
  }, code => {
    const start = offset + masked.length;
    const lineStart = start === 0 || message[start - 1] === '\n';
    if (code.startsWith('`') && !(lineStart && code.startsWith('```'))) {
      masked += '\0'.repeat(code.length);
      return '';
    }
    // A block is independent of the sentences before and after it.
    const before = flush(false);
    offset += code.length;
    return before + code;
  });
  // The provider's final reply is trimmed. Keep trailing whitespace pending
  // until the next chunk confirms it is internal to the example.
  return partial ? checked.trimEnd() : checked;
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
