import { describe, expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel'; import type { AnswerSlot, AssessmentCriterion } from './views/assessment.ts';
import { CodeSandboxExecutorError, codeTestSuiteEvaluator, isolatedCodeSandboxExecutorKind, projectCodeSandboxOutcome, validateCodeTestSuiteCriterion,
} from './views/code-sandbox-contract.ts'; import { StudyMethodInvariantError, builtInStudyMethodTemplateById, builtInStudyMethodTemplates, instantiateStudyMethodPlan, parseStudyMethodTemplate, reviseStudyMethodTemplate,
} from './views/study-method-template.ts'; import { CalcArtifactSpoilerError, attachCalcBindingsToInteractionView, extractCalcHandlesFromView, parseCalcArtifactBinding,
  requiresSandboxCalculation,
  verifyCalcBindingsFrozen,
} from './views/calc-artifact-binding.ts';
import { conceptVisualEnhancementFor } from '../plan/views/concept-visual.ts'; import { validateArtifact } from '../../surfaces/shared/presentation/index.ts';
describe('Wave Feature-5 W5-Content: sandbox contract, study method template, calc binding', () => {
  const fid = (t: string) => factId(`01KFS5W5C000000000000000${t}`), shaA = 'a'.repeat(64), shaB = 'b'.repeat(64);
  const slot = (kind: AnswerSlot['fields'][number]['kind']): AnswerSlot[] => [{ slotId: 'code', schemaVersion: '1', fields: [{ path: '', kind }] },
  ];
  it('validates code-test-suite slots, rejects non-isolated executors, scores & guards qualitative dims', () => {
    const crit: AssessmentCriterion = { criterionId: 'code-1', inputs: [{ slotId: 'code', path: '' }], evaluator: codeTestSuiteEvaluator, parameters: { language: 'python', limits: { timeoutMs: 2000, memoryMb: 128, maxOutputBytes: 4096 }, qualitativeDimensions: ['readability'], cases: [{ caseId: 'c1', input: '1', expectedOutput: '{"x":1,"y":2}', weight: 2, compareMode: 'json_deep' }, { caseId: 'c2', input: '2', expectedOutput: '3.14', weight: 1, compareMode: 'numeric_tolerance', tolerance: 0.01 }, { caseId: 'c3', input: '3', expectedOutput: 'ok', weight: 1, hidden: true },
        ],
      }, source: { kind: 'product-rubric', ref: { id: fid('01'), rev: 1 as Revision } }, maximum: 12, missingEvidence: 'insufficient-evidence',
    };
    expect(() => validateCodeTestSuiteCriterion(crit, slot('text'))).not.toThrow(); expect(() => validateCodeTestSuiteCriterion(crit, slot('structured'))).not.toThrow(); expect(() => validateCodeTestSuiteCriterion(crit, slot('attachment'))).toThrow(); expect(() => validateCodeTestSuiteCriterion(crit, slot('trace'))).toThrow(); expect(() => validateCodeTestSuiteCriterion(crit, slot('numeric'))).toThrow();
    expect(() => projectCodeSandboxOutcome(crit, { executorKind: 'python-memory-worker', language: 'python', results: [] })).toThrow(CodeSandboxExecutorError,
    ); expect(() => projectCodeSandboxOutcome(crit, { executorKind: 'llm-mental-sim', language: 'python', results: [] })).toThrow(CodeSandboxExecutorError,
    );
    const full = projectCodeSandboxOutcome(crit, { executorKind: isolatedCodeSandboxExecutorKind, language: 'python', executedAtIso: '2026-11-26T00:00:00Z', results: [{ caseId: 'c1', status: 'passed', actualOutput: '{"y":2,"x":1}' }, { caseId: 'c2', status: 'passed', actualOutput: '3.149' }, { caseId: 'c3', status: 'timeout', stderr: 'TLE' },
      ], qualitativeDimensions: ['readability', 'modularity'],
    });
    const part = projectCodeSandboxOutcome(crit, { executorKind: isolatedCodeSandboxExecutorKind, language: 'python', results: [{ caseId: 'c1', status: 'passed', actualOutput: '{"x":9}' }],
      }), ungr = projectCodeSandboxOutcome(crit, { executorKind: isolatedCodeSandboxExecutorKind, language: 'python', results: [] }), comp = projectCodeSandboxOutcome(crit, { executorKind: isolatedCodeSandboxExecutorKind, language: 'python', compileError: 'SyntaxError', results: [],
      });
    expect([full.state, full.earned, full.passedCount, full.failedCount, full.caseOutcomes[2]?.stderr, full.caseOutcomes[2]?.diagnostic, full.qualitativeDimensions.map(d => [d.dimension, d.state, d.countsTowardMastery]), part.state, part.proportion, part.missingCaseIds, ungr.state, comp.state, comp.earned,
    ]).toEqual(['scored', 9, 2, 1, undefined, '隐藏用例执行超时。', [['readability', 'unknown', false], ['modularity', 'unknown', false],
      ], 'partial', 0, ['c2', 'c3'], 'ungradable', 'scored', 0,
    ]);
  });
  it('redacts hidden failures, invalidates unverifiable passes and rejects bad compare expectations', () => { const crit: AssessmentCriterion = { criterionId: 'code-1', inputs: [{ slotId: 'code', path: '' }], evaluator: codeTestSuiteEvaluator, parameters: { language: 'python', limits: { timeoutMs: 2000, memoryMb: 128, maxOutputBytes: 4096 }, cases: [{ caseId: 'c1', input: '1', expectedOutput: '{"x":1,"y":2}', weight: 2, compareMode: 'json_deep' }, { caseId: 'c2', input: '2', expectedOutput: '3.14', weight: 1, compareMode: 'numeric_tolerance', tolerance: 0.01 }, { caseId: 'c3', input: '3', expectedOutput: 'ok', weight: 1, hidden: true },
        ],
      }, source: { kind: 'product-rubric', ref: { id: fid('01'), rev: 1 as Revision } }, maximum: 12, missingEvidence: 'insufficient-evidence',
    };
    const missingOutput = projectCodeSandboxOutcome(crit, { executorKind: isolatedCodeSandboxExecutorKind, language: 'python', results: [{ caseId: 'c1', status: 'passed' }, { caseId: 'c2', status: 'failed', stderr: 'raw secret' }, { caseId: 'c3', status: 'failed', stderr: 'raw secret' },
      ],
    });
    expect(missingOutput.caseOutcomes.map(item => [item.status, item.diagnostic])).toEqual([['failed', '缺少实际输出，无法核验通过状态。'], ['failed', '用例输出与期望不符。'], ['failed', '隐藏用例未通过。'],
    ]); expect(missingOutput.caseOutcomes[2]?.stderr).toBeUndefined();
    expect(projectCodeSandboxOutcome(crit, { executorKind: isolatedCodeSandboxExecutorKind, language: 'python', timedOut: true, results: [] }).state,
    ).toBe('ungradable'); expect(projectCodeSandboxOutcome(crit, { executorKind: isolatedCodeSandboxExecutorKind, language: 'python', compileError: 'SyntaxError', results: [{ caseId: 'c1', status: 'passed', actualOutput: '{"x":1,"y":2}' }],
      }).caseOutcomes[0],
    ).toMatchObject({ passed: false, status: 'syntax_error' });

    const params = crit.parameters as { cases: readonly Record<string, unknown>[] }, badCases = (index: number, expectedOutput: string) => ({ ...crit, parameters: { ...params, cases: params.cases.map((item, at) => (at === index ? { ...item, expectedOutput } : item)),
        } as typeof crit.parameters,
      });
    expect(() => validateCodeTestSuiteCriterion(badCases(0, '{bad'), slot('text'))).toThrow(); expect(() => validateCodeTestSuiteCriterion(badCases(1, 'not-a-number'), slot('text'))).toThrow(); });
  it('enforces study method teach_companion invariant, immutable revisions, and frozen plans', () => {
    expect(builtInStudyMethodTemplates.map(t => parseStudyMethodTemplate(t).templateId)).toEqual(['predict_counterexample_check', 'worked_faded_independent', 'teach_companion_transfer',
    ]); const base = builtInStudyMethodTemplateById.teach_companion_transfer;
    expect(() => parseStudyMethodTemplate({ ...base, steps: [base.steps[1]!, { ...base.steps[2]!, blocksSpoiler: false }] })).toThrow(StudyMethodInvariantError,
    ); const v2 = reviseStudyMethodTemplate(base, { goal: '强化迁移验证', author: 'learner' }), plan = instantiateStudyMethodPlan(v2, { instanceId: 'plan-1', instantiatedAtIso: '2026-11-26T01:00:00Z', targetConceptIds: [fid('11')],
      });
    expect([base.version, v2.version, v2.replacesVersion, v2.undoToken?.startsWith('undo:method-template:'), plan.frozen, plan.templateVersion, plan.steps.every(s => s.status === 'pending'),
    ]).toEqual([1, 2, 1, true, true, 2, true]); expect(() => reviseStudyMethodTemplate(base, {})).toThrow(); expect(() => parseStudyMethodTemplate({ ...v2, undoToken: `undo:method-template:${v2.templateId}:v999:from-v${v2.replacesVersion}` }),
    ).toThrow();
  });
  it('guards calc bindings against spoilers, binds non-destructively, and verifies frozen history', () => {
    const b1 = parseCalcArtifactBinding({ handle: '@calc_tbl1', artifactId: fid('21'), artifactRev: 1 as Revision, outputSha256: shaA, producer: 'python_calculation_sandbox', mediaKind: 'table_json', frozenAtIso: '2026-11-26T02:00:00Z', seriesSummary: { pointCount: 5, unit: 'm/s' },
      }), b2 = parseCalcArtifactBinding({ handle: '@calc_plt2', artifactId: fid('22'), artifactRev: 2 as Revision, outputSha256: shaB, producer: 'python_calculation_sandbox', mediaKind: 'svg_plot', frozenAtIso: '2026-11-26T02:00:00Z',
      });
    expect(() => parseCalcArtifactBinding({ ...b1, answer: '42' })).toThrow(CalcArtifactSpoilerError); expect(() => attachCalcBindingsToInteractionView({ title: '题', rubric: 'leak' }, [b1])).toThrow(CalcArtifactSpoilerError); expect(() => attachCalcBindingsToInteractionView({ prompt: '看 @calc_tbl1 与 @calc_missing' }, [b1])).toThrow(); expect(() => extractCalcHandlesFromView({ bad: `@calc_${'a'.repeat(65)}` })).toThrow();
    const view = { prompt: '对比 @calc_plt2 与 @calc_tbl1', nested: ['@calc_tbl1'] }, attached = attachCalcBindingsToInteractionView(view, [b1, b2]);
    expect([extractCalcHandlesFromView(view), 'calcBindings' in view, attached.calcBindings.length, verifyCalcBindingsFrozen([b1], [{ artifactId: fid('21'), artifactRev: 1 as Revision, outputSha256: shaA }]).status, verifyCalcBindingsFrozen([b1], [{ artifactId: fid('21'), artifactRev: 2 as Revision, outputSha256: shaB }]).status, verifyCalcBindingsFrozen([b1, b2], [{ artifactId: fid('21'), artifactRev: 1 as Revision, outputSha256: shaA }]).status, verifyCalcBindingsFrozen([b1], []).preservedFrozen,
    ]).toEqual([['@calc_plt2', '@calc_tbl1'], false, 2, 'exact', 'drifted_keep_frozen', 'missing_keep_frozen', true]); expect(extractCalcHandlesFromView({ mail: 'user@calc_team.com', bare: '@calc_' })).toEqual([]); expect(() => parseCalcArtifactBinding({ ...b1, ANSWER: '42' })).toThrow(CalcArtifactSpoilerError); expect(() => verifyCalcBindingsFrozen([b1, b1], [])).toThrow(); expect(() => verifyCalcBindingsFrozen([b1], [{ artifactId: fid('21'), artifactRev: 1 as Revision, outputSha256: shaA }, { artifactId: fid('21'), artifactRev: 1 as Revision, outputSha256: shaA },
        ],
      ),
    ).toThrow();
    // requiresSandboxCalculation: require sandbox for statistical regression/fitting, not conceptual equilibrium phrasing.
    expect(requiresSandboxCalculation({ title: '实验数据拟合', fallback: '测量结果' }, null)).toBe(true);
    expect(requiresSandboxCalculation({ title: '实验描点与线性回归', fallback: '求回归方程' }, null)).toBe(true);
    expect(requiresSandboxCalculation({ title: '测量数据回归直线', fallback: '求斜率' }, null)).toBe(true);
    expect(requiresSandboxCalculation({ title: '虚拟化学实验：勒夏特列平衡', fallback: '扰动后平衡后比值回归 K' }, null)).toBe(false);
    expect(requiresSandboxCalculation({ title: '单摆实验', fallback: '摆球回归平衡位置' }, null)).toBe(false);
  }); });
describe('Wave C concept visual templates', () => {
  const object = { id: factId('01KFS5W5C00000000000000031'), rev: 3 as Revision };
  it('builds three discipline templates as closed-schema artifacts and rejects false matches', () => {
    for (const [title, text, template, count] of [['安培力、洛伦兹力与圆周运动', '磁场 半径 周期', 'magnetic-circular-motion', 4], ['函数单调性与导数', '导数 单调', 'derivative-monotonicity', 2], ['酸碱中和滴定曲线', 'pH 滴定 酸碱', 'acid-base-titration', 2],
    ] as const) {
      const enhancement = conceptVisualEnhancementFor({ ...object, title, text });
      expect([enhancement?.template, enhancement?.objectRef, enhancement?.formulas.length]).toEqual([template, object, count]);
      const parsed = validateArtifact(JSON.parse(JSON.stringify(enhancement?.artifact)));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok || !enhancement?.response) continue;
      const { sceneId, frames } = enhancement.response;
      for (const frame of frames) {
        const sections = parsed.view.sections.map(section => ({ ...section, nodes: section.nodes.map(node =>
          node.kind === 'scene' && node.id === sceneId ? { ...node, objects: [...node.objects, ...frame.objects] } : node,
          ),
        }));
        expect(validateArtifact({ ...parsed.view, sections }).ok).toBe(true);
      }
    }
    const frames = conceptVisualEnhancementFor({ ...object, title: '安培力、洛伦兹力与圆周运动', text: '' })?.response?.frames;
    expect([frames?.[37]?.readouts, frames?.[53]?.readouts, frames?.[41]?.readouts, frames?.[38]?.readouts]).toEqual([
      ['轨道半径 r · 40.0 mm', '周期 T · 125.7 ns'], ['轨道半径 r · 50.0 mm', '周期 T · 125.7 ns'],
      ['轨道半径 r · 33.3 mm', '周期 T · 104.7 ns'], ['轨道半径 r · 32.0 mm', '周期 T · 100.5 ns'],
    ]);
    expect(conceptVisualEnhancementFor({ ...object, title: '牛顿第二定律', text: 'F=ma' })).toBeUndefined();
    expect(conceptVisualEnhancementFor({ ...object, rev: 0 as Revision, title: '安培力、洛伦兹力与圆周运动', text: '磁场 半径 周期' }),
    ).toBeUndefined();
  });
});
