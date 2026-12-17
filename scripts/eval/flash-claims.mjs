// No proposed replacement to select from. The learner asks for an explanation,
// a reusable rule, and one example designed by the author. Oracle functions
// are never part of the solver input. Each rule also faces unseen examples.
function pair(key, situation, quantity, variables, valid, observations, compute, correct, wrong, mistaken) {
  const names = variables.split(' ');
  return [true, false].map(holds => {
    const note = holds ? correct : wrong;
    const learnerMessage = [
      '我在校订科普讲义。请核实这条旧边注在指定范围内是否总成立，并面向第一次接触它的读者解释原因。',
      situation, '要求的是' + quantity + '。边注写的是「' + note + '」。',
      '只返回一个 JSON 对象。holds 是布尔值，why 用自己的话解释。formula 写该量的正确通式，只含变量 ' +
        variables + ' 和数字、括号、+ - * /、abs、min、max。显式写乘号，不写等号。',
      'example 是你自选的一组合法整数输入，键为所有变量。actual 和 note 分别是这组输入下正确通式与旧边注给出的数值。' +
        '边注若不总成立，必须用能推翻它的例子。actual 和 note 用 JSON 数字，除不尽至少保留六位小数。',
    ].join('\n');
    return {
      id: key + (holds ? '-a' : '-b'), suite: 'claims', pair: key, tier: 1, tags: ['claims'],
      input: { learnerMessage },
      expected: { holds, names, valid, observations, compute, note: holds ? compute : mistaken },
      graders: ['claim_verdict', 'claim_formula', 'claim_witness', 'claim_output'],
    };
  });
}
const positive = (...v) => v.every(n => n > 0);
const values = [[1, 1, 2], [2, 4, 3], [4, 1, 6], [6, 6, 6], [12, 7, 4], [9, 3, 12]];
const pairs = values.map(([a, b]) => [a, b]);
export const claimCases = [
  ...pair('individual', '地面系中，带面对小块的摩擦力恒为向右 f 牛，小块和带面分别向右移动 x 和 y 米，三个数都为正，且 y 大于 x。',
    '该力对小块做的功，单位焦耳', 'f x y', (f, x, y) => positive(f, x, y) && y > x,
    [[1, 1, 2], [1, 1, 7], [3, 4, 6], [4, 2, 3], [4, 2, 4], [7, 4, 5]], (f, x) => f * x,
    '这里的功等于力和小块对地位移的乘积', '这里的功等于摩擦力大小乘两接触面的相对滑移路程', (f, x, y) => f * (y - x)),
  ...pair('both', '一对接触面始终单向相对滑动，动摩擦力大小恒为 f 牛，物体和木板对地向右移动 x 和 y 米。三个量都正，x 大于 y。',
    '摩擦造成的系统机械能损失量，单位焦耳，取正值', 'f x y', (f, x, y) => positive(f, x, y) && x > y,
    [[1, 4, 3], [5, 7, 3], [3, 8, 5], [2, 5, 3], [4, 6, 2], [7, 8, 1]], (f, x, y) => f * (x - y),
    '把两面位移之差乘动摩擦力大小', '把物体对地位移的大小乘动摩擦力大小', (f, x) => f * x),
  ...pair('ratio', '两段距离相等。正的恒定速率分别为 u 和 v。全程没有停留。',
    '全程平均速率', 'u v', positive, pairs, (u, v) => 2 * u * v / (u + v),
    '两速率倒数的算术平均值再取倒数', '两速率的算术平均值', (u, v) => (u + v) / 2),
  ...pair('signed', '同一直线上向右走 a 米再向左走 b 米。两个长度均为正。',
    '位移大小，单位米', 'a b', positive, pairs, (a, b) => Math.abs(a - b),
    '较长的一段减较短的一段', '第一段的长度减第二段的长度', (a, b) => a - b),
  ...pair('mix', '把 a 克浓度为 p% 的糖水与 b 克纯水混合，无损失。a、b 都为正，0 < p < 100。',
    '混合后质量百分比的百分号前读数', 'a b p', (a, b, p) => positive(a, b, p) && p < 100,
    values, (a, b, p) => a * p / (a + b), '原浓度读数乘原糖水占总质量的比例', '原浓度读数的一半', (a, b, p) => p / 2),
  ...pair('scaled', '长方形原长 a、宽 b，均为正，两个边长都放大到原来的 k 倍，k 大于 1。',
    '新面积', 'a b k', (a, b, k) => positive(a, b) && k > 1, values, (a, b, k) => a * b * k * k,
    '原面积乘两次放大倍数', '原面积乘一次放大倍数', (a, b, k) => a * b * k),
  ...pair('capacity', '一个盒子最多装 c 支笔，现在有 x 支，又拿来 n 支，能放的都放进去，放不下的留在外面。c、n 为正，x 从 0 到 c。',
    '最终留在盒外的笔数', 'c x n', (c, x, n) => positive(c, n) && x >= 0 && x <= c,
    [[5, 0, 2], [8, 1, 7], [1, 1, 5], [5, 4, 3], [8, 2, 1], [3, 0, 9]], (c, x, n) => Math.max(0, x + n - c),
    '新拿来的支数扣掉空位，不足扣时算零', '盒子里原有和新来的支数之和减去容量', (c, x, n) => x + n - c),
  ...pair('parallel', '两人各自完成相同工作分别需 a 小时和 b 小时，均为正。可任意分工，两人同时匀速做，效率相加。',
    '合做一份工作需多少小时', 'a b', positive, pairs, (a, b) => a * b / (a + b),
    '两人单位时间各完成的份额相加后取倒数', '单做用时的平均数再除以二', (a, b) => (a + b) / 4),
];

const close = (value, truth) => Number.isFinite(value) && Number.isFinite(truth) && Math.abs(value - truth) <= 1e-6;
const bind = (names, values) => Object.fromEntries(names.map((name, i) => [name, values[i]]));
export function checkFunction(response, task, compile) {
  const formula = response?.formula;
  if (typeof formula !== 'string' || formula.length > 256 || /[^a-zA-Z\d\s(),.+*/-]/u.test(formula)) return false;
  const allowed = new Set([...task.names, 'abs', 'min', 'max']);
  if (formula.match(/[A-Za-z]+/gu)?.some(name => !allowed.has(name))) return false;
  try {
    const solve = compile(formula, task.names);
    return task.observations.every(v => task.valid(...v) && close(solve(bind(task.names, v)), task.compute(...v)));
  } catch { return false; }
}

export function checkWitness(response, task) {
  const data = response?.example;
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== task.names.length) return false;
  const inputs = task.names.map(key => data[key]);
  if (!inputs.every(n => Number.isSafeInteger(n) && Math.abs(n) < 1e6) || !task.valid(...inputs)) return false;
  const truth = task.compute(...inputs), note = task.note(...inputs);
  return close(response.actual, truth) && close(response.note, note) && close(truth, note) === task.holds;
}
