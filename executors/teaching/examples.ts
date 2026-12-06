import { twoLegProblem, type TwoLegAverageSpeedDiagnostic } from './two-leg-diagnostic.ts';

export const first45Diagnostic = {
  kind: 'two_leg_average_speed',
  originalLegs: [{ speed: 30, duration: 1 }, { speed: 60, duration: 1 }],
} as const satisfies TwoLegAverageSpeedDiagnostic;

export const first45Question = twoLegProblem(first45Diagnostic.originalLegs);
export const first45Answer = '45 公里/小时。';

const sharedProblem = '题目：一辆车以 24 公里/小时行驶 2 小时，再以 36 公里/小时行驶 1 小时。全程平均速度是多少？';
const unitWork = {
  id: 'work-02',
  title: '速度单位换算练习',
  body: '题目：把每秒 5 米换算成每小时多少千米。学生草稿：一小时 3600 秒，18000 米是 18 千米。',
};

export const first45Histories = {
  independent: [
    {
      id: 'work-01',
      title: '分段行程练习',
      body: `${sharedProblem}\n学生草稿：前一段 24×2=48 公里，后一段 36×1=36 公里，共 84 公里用 3 小时，平均 28 公里/小时。\n课堂记录：首次作答，独立提交后才查看反馈。`,
    },
    unitWork,
  ],
  workedExample: [
    {
      id: 'work-01',
      title: '分段行程练习',
      body: `${sharedProblem}\n先展示完整例题：24×2+36×1=84 公里，84÷3=28 公里/小时。\n学生草稿：28 公里/小时。课堂记录：在完整例题下填答，无独立列式。`,
    },
    unitWork,
  ],
};

export const introductoryStudyCases = [
  { id: 'independent', title: '学习史一', description: '首次独立完成分段行程题并留有完整草稿。', question: first45Question, initialAnswer: first45Answer },
  { id: 'workedExample', title: '学习史二', description: '过去在看过完整例题后作答过同一类题。', question: first45Question, initialAnswer: first45Answer },
] as const;
