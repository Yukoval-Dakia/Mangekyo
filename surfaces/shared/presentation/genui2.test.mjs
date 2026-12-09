import { describe, expect, it } from 'vitest';
import { splitInterleavedTurn, stripArtifactAnchors } from '../../../packages/presentation-runtime/interleave.ts';
import {
  artifactRequiresSubmission,
  compileArtifact,
  extractStreamingArtifactPreview,
  interpolateReactiveText,
  MICRO_CANVAS_CSP,
  normalizeVisualMode,
  validateBridgeMessage,
} from './index.ts';
import { verifyBridgeStatePatch, verifyBridgeSubmitPayload } from '../../../runtime/host/classroom-workbook/host-authority.ts';
import { parseTextbookBlockBody } from '../../../modules/content/views/asset-contract.ts';
import { publicAnswerControls } from '../../../modules/content/views/question-controls.ts';
import { evaluateMathExpr } from './math-expr.ts';
import { flatten, mergeSettings, normalizeSaved, publicSettings } from '../../../executors/llm-transport/provider-settings.ts';

function v2Plot(id, title, expr, sliders, extra = {}) {
  return {
    version: 2,
    id,
    title,
    sections: [
      {
        id: `${id}_s`,
        title,
        nodes: [
          {
            kind: 'plot',
            id: `${id}_p`,
            label: title,
            axes: { xLabel: 'x', yLabel: 'y', xDomain: [-5, 5], yDomain: [-5, 5] },
            series: [{ id: `${id}_c`, label: '曲线', expr }],
            ...(sliders ? { sliders } : {}),
          },
        ],
      },
    ],
    ...extra,
  };
}

function v2Graph(id, title, nodes, edges) {
  return {
    version: 2,
    id,
    title,
    sections: [{ id: `${id}_s`, title, nodes: [{ kind: 'graph', id: `${id}_g`, label: title, layout: 'dag', nodes, edges }] }],
  };
}

function v2Canvas(id, title, markup, script = '') {
  return {
    version: 2,
    id,
    title,
    sections: [{ id: `${id}_s`, title, nodes: [{ kind: 'micro_canvas', id: `${id}_mc`, label: title, markup, script }] }],
  };
}

function sampleReactiveCanvas() {
  const compiled = compileArtifact({
    version: 2,
    id: 'sample_canvas',
    title: '通用参数交互微画布',
    fallback: '拖动参数滑块观察状态变化。',
    presets: [{ id: 'p1', label: '默认', values: { theta1: 30 } }],
    sections: [
      {
        id: 's1',
        title: '交互演示',
        nodes: [{ kind: 'micro_canvas', id: 'mc1', label: '交互画布', markup: '<svg viewBox="0 0 240 120"></svg>', initialState: { theta1: 30 } }],
      },
    ],
  });
  if (!compiled.ok || compiled.view.version !== 2) throw new Error('sample canvas failed to compile');
  return compiled.view;
}

describe('GenUI 3.0 30-item cross-discipline benchmark & reactive contracts', () => {
  it('achieves >= 95% first-compile render success rate across 30 diverse cross-discipline cases', () => {
    const benchmark = [
      // 1-10: Diverse general-purpose Native Kit & MicroCanvas benchmark cases (zero hardcoded subject skeletons)
      { name: 'gen-optics-canvas', raw: v2Canvas('p01', '光线折射微画布', '<svg viewBox="0 0 200 100"></svg>', 'window.MangekyoBridge.setState({theta:30});') },
      { name: 'gen-motion-plot', raw: v2Plot('p02', '抛体轨迹曲线', 'x - 0.1 * x^2', [{ id: 'v0', label: 'v0', min: 1, max: 10, initial: 5 }]) },
      { name: 'gen-titration-plot', raw: v2Plot('p03', '滴定曲线突跃', '7 + 4 * atan(x)', [{ id: 'c', label: 'c', min: 1, max: 5, initial: 1 }]) },
      { name: 'gen-circuit-graph', raw: v2Graph('p04', '串联分压拓扑', [{ id: 'v', label: '电源' }, { id: 'r1', label: 'R1' }], [{ from: 'v', to: 'r1' }]) },
      { name: 'gen-logic-canvas', raw: v2Canvas('p05', '逻辑门真值实验', '<div id="gate"></div>', 'window.MangekyoBridge.setState({a:1});') },
      { name: 'gen-conic-plot', raw: v2Plot('p06', '二次曲线焦点', 'a * x^2', [{ id: 'a', label: 'a', min: -3, max: 3, initial: 1 }]) },
      { name: 'gen-poetry-anno', raw: { version: 2, id: 'p07', title: '意象精读', sections: [{ id: 's07', title: '句段', nodes: [{ kind: 'annotatedText', id: 'a07', label: '精读', format: 'passage', paragraphs: ['明月松间照，清泉石上流。'], segments: [{ spanId: 'sp1', text: '明月', note: '视觉意象' }] }] }] } },
      { name: 'gen-history-tl', raw: { version: 2, id: 'p08', title: '因果时间轴', sections: [{ id: 's08', title: '脉络', nodes: [{ kind: 'timeline', id: 't08', label: '阶段', events: [{ id: 'e1', title: '起因' }, { id: 'e2', title: '转折' }] }] }] } },
      { name: 'gen-compare-tbl', raw: { version: 2, id: 'p09', title: '概念对照', sections: [{ id: 's09', title: '表', nodes: [{ kind: 'compare', id: 'c09', label: '比较', dimensions: [{ id: 'd1', label: '特征' }], items: [{ id: 'i1', label: '甲', cells: { d1: '快' } }, { id: 'i2', label: '乙', cells: { d1: '稳' } }] }] }] } },
      { name: 'gen-presets-reactive', raw: v2Plot('p10', '跨节预设联动', 'k * x', [{ id: 'k', label: 'k', min: 1, max: 5, initial: 2 }], { presets: [{ id: 'pr1', label: 'k=4', values: { k: 4 } }] }) },
      // 11-15: Physics & Chemistry Native Kit + Forgiving compiler defaults
      { name: 'phy-shm', raw: v2Plot('p11', '简谐振动位移曲线', 'a * sin(w * x)', [{ id: 'a', label: 'A', min: 1, max: 5, initial: 2 }, { id: 'w', label: 'ω', min: 1, max: 4, initial: 2, detents: [2] },
          ], { extraHarmless: 'ignored' },
        ),
      },
      { name: 'phy-lens', raw: v2Canvas('p12', '凸透镜成像', '<svg viewBox="0 0 200 100"></svg>', 'window.MangekyoBridge.setState({u:20});'),
      },
      { name: 'phy-ac', raw: v2Plot('p13', '交变电流有效值', 'sin(x)', [{ id: 'f', label: 'f', min: 1, max: 5, initial: 2 }], { predictGate: { prompt: '猜猜峰值变化？' },
        }),
      },
      { name: 'chem-eq', raw: v2Plot('p14', '勒夏特列平衡移动', 'k / (1 + x)', [{ id: 'k', label: 'K', min: 1, max: 10, initial: 4, detents: [4] }]),
      },
      { name: 'chem-rate', raw: v2Plot('p15', '活化能与速率', 'exp(-x)', undefined, { simpleSummary: '升温提高活化分子百分数' }) },
      // 16-20: General Tech & IT
      { name: 'tech-closedloop', raw: v2Graph('p16', '闭环控制方框图', [{ id: 'n1', label: '控制器' }, { id: 'n2', label: '执行器' },
          ], [{ from: 'n1', to: 'n2' }],
        ),
      },
      { name: 'tech-material', raw: { version: 2, id: 'p17', title: '材料性能对比', sections: [{ id: 's17', title: '对比', nodes: [{ kind: 'compare', id: 'c17', label: '金属与塑料', dimensions: [{ id: 'd1', label: '强度' }], items: [{ id: 'i1', label: '钢', cells: { d1: '高' } }, { id: 'i2', label: 'ABS', cells: { d1: '中' } },
                  ],
                },
              ],
            },
          ],
        },
      },
      { name: 'it-sort', raw: { version: 2, id: 'p18', title: '冒泡排序追踪', sections: [{ id: 's18', title: '轮次', nodes: [{ kind: 'timeline', id: 't18', label: '排序步骤', events: [{ id: 'e1', title: '第1趟' }, { id: 'e2', title: '第2趟' },
                  ],
                },
              ],
            },
          ],
        },
      },
      { name: 'it-recursion', raw: v2Graph('p19', '递归调用树', [{ id: 'r1', label: 'f(3)' }, { id: 'r2', label: 'f(2)' }, { id: 'r3', label: 'f(1)' },
          ], [{ from: 'r1', to: 'r2' }, { from: 'r1', to: 'r3' },
          ],
        ),
      },
      { name: 'it-stack', raw: v2Canvas('p20', '栈操作演示', '<div id="st"></div>', 'window.MangekyoBridge.setState({top:1});') },
      // 21-25: Mathematics (including overflow slider folding & topology alias)
      { name: 'math-deriv', raw: v2Plot('p21', '导数切线斜率', 'x^2 - 2*x', [{ id: 'x0', label: '切点', min: -3, max: 3, initial: 1, detents: [1] }]),
      },
      { name: 'math-trig', raw: v2Plot('p22', '三角函数平移', 'a * sin(b * x + c)', [{ id: 'a', label: 'A', min: 1, max: 3, initial: 1 }, { id: 'b', label: 'ω', min: 1, max: 4, initial: 2 }, { id: 'c', label: 'φ', min: 0, max: 3, initial: 0 },
        ]),
      },
      { name: 'math-conic', raw: v2Plot('p23', '双曲线渐近线', 'sqrt(1 + x^2)') },
      { name: 'math-seq', raw: { version: 2, id: 'p24', title: '数列递推核查', sections: [{ id: 's24', title: '清单', nodes: [{ kind: 'checklist', id: 'k24', label: '递推三步', items: [{ id: 'i1', title: '验首项' }, { id: 'i2', title: '构造等比' },
                  ],
                },
              ],
            },
          ],
        },
      },
      { name: 'math-topology-alias', raw: { version: 2, id: 'p25', title: '函数性质关系', sections: [{ id: 's25', title: '图', nodes: [{ kind: 'topology', id: 'g25', label: '推导', layout: 'dag', nodes: [{ id: 'a25', label: '奇函数' }, { id: 'b25', label: 'f(0)=0' },
                  ], edges: [{ from: 'a25', to: 'b25' }],
                },
              ],
            },
          ],
        },
      },
      // 26-30: Chinese / Politics / History / Bio / English
      { name: 'zh-classical', raw: { version: 2, id: 'p26', title: '文言虚词精读', sections: [{ id: 's26', title: '批注', nodes: [{ kind: 'linkedText', id: 'a26', label: '《师说》', format: 'passage', paragraphs: ['师者，所以传道受业解惑也。'], segments: [{ spanId: 'sp', text: '所以', note: '用来……的' }],
                },
              ],
            },
          ],
        },
      },
      { name: 'pol-supply', raw: v2Plot('p27', '供求均衡曲线', '5 - x') },
      { name: 'bio-mitosis', raw: { version: 2, id: 'p28', title: '有丝分裂时序', sections: [{ id: 's28', title: '时期', nodes: [{ kind: 'timeline', id: 't28', label: '细胞周期', orientation: 'horizontal', events: [{ id: 'm1', title: '间期' }, { id: 'm2', title: '中期' },
                  ],
                },
              ],
            },
          ],
        },
      },
      { name: 'eng-clause', raw: { version: 2, id: 'p29', title: '定语从句剖析', sections: [{ id: 's29', title: '长难句', nodes: [{ kind: 'annotatedText', id: 'a29', label: '从句拆解', format: 'prose', paragraphs: ['The book that I bought is useful.'], segments: [{ spanId: 'c1', text: 'that I bought', note: '限制性定语从句' }],
                },
              ],
            },
          ],
        },
      },
      { name: 'pivot-demo', raw: { version: 2, id: 'p30', title: '多维视角切换', sections: [{ id: 's30', title: '切角', nodes: [{ kind: 'pivot_actions', id: 'pv30', actions: [{ id: 'a1', label: '看极限特例', actionKind: 'switch_dimension', payload: { dim: 'extreme' } }],
                },
              ],
            },
          ],
        },
      },
    ];

    expect(benchmark.length).toBe(30);
    let passed = 0;
    for (const item of benchmark) {
      const res = compileArtifact(item.raw);
      if (res.ok) passed++;
    }
    expect(passed / benchmark.length).toBeGreaterThanOrEqual(0.95);
    expect(passed).toBe(30);
  });

  it('enforces Epiphany Contract: folds >2 sliders into presets, preserves detents, and requires skippable predictGate', () => {
    const res=compileArtifact(v2Plot('ep1','三参数测试','a*x + b + c',[{id:'a',label:'a',min:0,max:10,initial:5,detents:[5,2,100]},{id:'b',label:'b',min:-2,max:2,initial:0},{id:'c',label:'c',min:0,max:4,initial:1},],{predictGate:{prompt:'猜一猜？'}},),);
    expect(res.ok).toBe(true);
    if (!res.ok || res.view.version !== 2) return;
    const plot = res.view.sections[0].nodes[0];
    expect(plot.kind).toBe('plot');
    expect(plot.sliders.length).toBe(2);
    expect(plot.sliders[0].detents).toEqual([2, 5]);
    expect(plot.presets.length >= 2).toBe(true);
    expect(res.view.predictGate?.skippable).toBe(true);
    expect(res.warnings.some(w => w.includes('folded 1 overflow sliders'))).toBe(true);

    const nonSkippable = compileArtifact(v2Plot('ep2', '不可跳过拒绝', 'x', undefined, { predictGate: { prompt: 'x', skippable: false } }));
    expect(nonSkippable.ok).toBe(false);
    if (!nonSkippable.ok) expect(nonSkippable.selfHeal.code).toBe('PREDICT_GATE_NOT_SKIPPABLE');
  });

  it('hard-rejects assessment_contract, CSP/network/storage/eval violations, and graph hardcoded x/y with selfHeal hints', () => {
    const leaked = compileArtifact({ ...v2Plot('sec1', '泄露测试', 'x'), assessment_contract: [{ expected: 42 }] });
    expect(leaked.ok).toBe(false);
    if (!leaked.ok) expect(leaked.selfHeal.code).toBe('FORBIDDEN_ASSESSMENT_CONTRACT');

    const badFetch = compileArtifact(v2Canvas('sec2', '外联', '<div></div>', 'fetch("https://evil.test")'));
    expect(badFetch.ok).toBe(false);
    if (!badFetch.ok) expect(badFetch.selfHeal.code).toBe('MICRO_CANVAS_SECURITY_VIOLATION');

    const badStorage = compileArtifact(v2Canvas('sec3', '存储', '<div></div>', 'localStorage.setItem("k","v")'));
    expect(badStorage.ok).toBe(false);

    const badEval = compileArtifact(v2Canvas('sec4', '动态执行', '<div></div>', 'new Function("return 1")()'));
    expect(badEval.ok).toBe(false);

    const badGraph=compileArtifact({version:2,id:'sec5',title:'硬编码坐标',sections:[{id:'s',title:'s',nodes:[{kind:'graph',id:'g',label:'g',layout:'dag',nodes:[{id:'n1',label:'A',x:10,y:20}],edges:[]}],
        },
      ],});
    expect(badGraph.ok).toBe(false);
    if (!badGraph.ok) expect(badGraph.selfHeal.code).toBe('GRAPH_HARDCODED_COORDS');
    expect(MICRO_CANVAS_CSP).toContain("default-src 'none'");
  });

  it('validates MangekyoBridge protocol, Textbook interaction block, V2 publicAnswerControls, math expr, and visualMode settings', () => {
    expect(validateBridgeMessage({ type: 'mangekyo:setState', nonce: 'n1', patch: { x: 2 } }, 'n1')?.type).toBe('mangekyo:setState');
    expect(validateBridgeMessage({ type: 'mangekyo:setState', nonce: 'wrong', patch: { x: 2 } }, 'n1')).toBeUndefined();
    expect(validateBridgeMessage({ type: 'mangekyo:submit', nonce: 'n1', capturePayload: { ans: 42 } }, 'n1')?.type).toBe('mangekyo:submit',
    );

    const view = sampleReactiveCanvas();
    expect(verifyBridgeStatePatch(view, { theta1: 41.8 }).ok).toBe(true);
    expect(verifyBridgeSubmitPayload({ ...view, capture: { slots: [{ id: 'ans', label: '答案', kind: 'quantity', required: true }] } }, {}).ok,
    ).toBe(false);
    expect(verifyBridgeSubmitPayload({ ...view, capture: { slots: [{ id: 'ans', label: '答案', kind: 'quantity', required: true }] } }, { ans: 41.8 },
      ).ok,
    ).toBe(true);
    expect(artifactRequiresSubmission({ ...view, capture: { slots: [{ id: 'ans', label: '答案', kind: 'quantity' }] } })).toBe(true);

    // Textbook interaction block acceptance + bridgeState + assessment_contract block rejection
    const tbBlock = parseTextbookBlockBody({ kind: 'interaction', view, bridgeState: { theta1: 42 } });
    expect(tbBlock.kind).toBe('interaction');
    if (tbBlock.kind === 'interaction') expect(tbBlock.bridgeState).toEqual({ theta1: 42 });
    expect(() => parseTextbookBlockBody({ kind: 'interaction', view: { ...view, assessment_contract: [] } })).toThrow();
    expect(() => parseTextbookBlockBody({ kind: 'interaction', view, bridgeState: { assessment_contract: [] } })).toThrow();

    // V2 publicAnswerControls projection (zero spoiler)
    const v2QuestionView={version:2,id:'q-v2',revision:'r1',title:'临界角作答',fallback:'求临界角',capture:{slots:[{id:'theta_c',label:'临界角',kind:'quantity'}]},sections:[{id:'s1',title:'图',layout:'stack',nodes:[{kind:'text',id:'t1',text:'调节滑块后提交'}]}],};
    const controls=publicAnswerControls(v2QuestionView,'求临界角',[{slotId:'theta_c',schemaVersion:'v1',fields:[{path:'',kind:'numeric'}]},]);
    expect(controls).toBeTruthy();

    // Safe math evaluator (zero eval)
    expect(evaluateMathExpr('2 * x^2 + sin(0) + a', { x: 3, a: 1 })).toBeCloseTo(19, 6);

    // Settings visualMode flow
    expect(normalizeVisualMode('simple')).toBe('simple');
    expect(normalizeVisualMode('off')).toBe('simple');
    const saved=normalizeSaved({providers:[{id:'p1',label:'M',baseUrl:'https://api.example.com/v1',model:'gpt-5'}],activeProviderId:'p1',allowSearch:true,visualMode:'simple',});
    const merged = mergeSettings(saved, { visualMode: 'rich' });
    expect(publicSettings(flatten(merged)).visualMode).toBe('rich');
  });

  it('blocks CSP override, forbidden HTML tags, math-expr prototype/stack crashes, and unsafe bridge payloads (R2 security)', () => {
    // 1. Custom permissive CSP is unconditionally overwritten with strict MICRO_CANVAS_CSP
    const customCsp=compileArtifact({version:2,id:'r2-csp',title:'CSP override',sections:[{id:'s1',title:'s',nodes:[{kind:'micro_canvas',id:'mc1',label:'c',markup:'<svg></svg>',csp:'default-src *'}]},
      ],});
    expect(customCsp.ok).toBe(true);
    if (customCsp.ok && customCsp.view.version === 2) {
      expect(customCsp.view.sections[0].nodes[0].csp).toBe(MICRO_CANVAS_CSP);
    }

    // 2. Defense-in-depth HTML tag rejection in markup & script
    for (const badTag of ['<iframe src="about:blank"></iframe>', '<object data="x"></object>', '<embed src="x">', '<meta http-equiv="refresh" content="0">',
    ]) {
      const r1 = compileArtifact(v2Canvas('r2-tag', 'bad', badTag));
      expect(r1.ok).toBe(false);
      if (!r1.ok) expect(r1.selfHeal.code).toBe('MICRO_CANVAS_SECURITY_VIOLATION');
      const r2 = compileArtifact(v2Canvas('r2-tag-s', 'bad', '<div></div>', `const s = '${badTag}';`));
      expect(r2.ok).toBe(false);
    }

    // 3. math-expr prototype lookup & deep nesting / length caps return NaN safely
    expect(Number.isNaN(evaluateMathExpr('__proto__(1)', {}))).toBe(true);
    expect(Number.isNaN(evaluateMathExpr('constructor(1)', {}))).toBe(true);
    expect(Number.isNaN(evaluateMathExpr('toString(1)', {}))).toBe(true);
    expect(Number.isNaN(evaluateMathExpr('('.repeat(5000) + '1' + ')'.repeat(5000), {}))).toBe(true);
    expect(Number.isNaN(evaluateMathExpr('('.repeat(80) + '1' + ')'.repeat(80), {}))).toBe(true);
    expect(Number.isNaN(evaluateMathExpr('1+'.repeat(1100) + '1', {}))).toBe(true);

    // 4. Bridge validators: empty nonce, prototype pollution keys, circular/NaN/Infinity, UTF-8 byte cap
    expect(validateBridgeMessage({ type: 'mangekyo:ready', nonce: '' }, '')).toBeUndefined();
    const protoObj = JSON.parse('{"__proto__":{"polluted":true}}');
    expect(validateBridgeMessage({ type: 'mangekyo:setState', nonce: 'n1', patch: protoObj }, 'n1')).toBeUndefined();
    expect(validateBridgeMessage({ type: 'mangekyo:submit', nonce: 'n1', capturePayload: { nested: { constructor: 1 } } }, 'n1'),
    ).toBeUndefined();

    const view = sampleReactiveCanvas();
    const circular = {};
    circular.self = circular;
    expect(verifyBridgeStatePatch(view, protoObj).ok).toBe(false);
    expect(verifyBridgeStatePatch(view, { nested: { prototype: 1 } }).ok).toBe(false);
    expect(verifyBridgeStatePatch(view, circular).ok).toBe(false);
    expect(verifyBridgeStatePatch(view, { x: Number.NaN }).ok).toBe(false);
    expect(verifyBridgeSubmitPayload(view, { x: Number.POSITIVE_INFINITY }).ok).toBe(false);
    // 6,000 CJK chars = 18,000 UTF-8 bytes (> 16,384) despite UTF-16 length ~6,010
    expect(verifyBridgeStatePatch(view, { note: '测'.repeat(6000) }).ok).toBe(false);
    expect(verifyBridgeSubmitPayload(view, { note: '测'.repeat(6000) }).ok).toBe(false);
    // 5. Forgiving pre-sanitizer: strips null props on v1/v2, normalizes common LLM shorthand, rejects empty micro_canvas
    const v1WithNull = compileArtifact({ version: 1, id: 'n1', revision: 'r1', title: '图', fallback: '图', sections: [{ id: 's1', title: 's', layout: 'stack', nodes: [{ kind: 'scene', id: 'sc1', label: '图', description: '说明', width: 200, height: 100, objects: [{ kind: 'rect', id: 'r1', x: 10, y: 10, width: 40, height: 20, fill: 'ink', stroke: 'none', extra: null }],
            },
          ],
        },
      ],
    });
    expect(v1WithNull.ok).toBe(true);
    const v2Shorthand = compileArtifact({ title: '对照', nodes: [{ kind: 'table', title: '对比', columns: ['含义', '条件'], rows: [{ title: 'A', cells: ['一', '二'] }] }, { kind: 'canvas', title: '图', code: '<svg viewBox="0 0 100 40"></svg>' }, { kind: 'graph', title: '因', nodes: [{ id: 'a', label: '因' }, { id: 'b', label: '果' },
          ], edges: [{ source: 'a', target: 'b' }],
        },
      ],
    });
    expect(v2Shorthand.ok).toBe(true);
    const emptyCanvas = compileArtifact({ version: 2, id: 'ec1', title: '空画布', sections: [{ id: 's1', title: 's', nodes: [{ kind: 'micro_canvas', id: 'mc1', label: '空' }] }],
    });
    expect(emptyCanvas.ok).toBe(false);
    if (!emptyCanvas.ok) expect(emptyCanvas.selfHeal.code).toBe('MICRO_CANVAS_EMPTY');
  });

  it('allows standard SVG namespaces & JS line comments while blocking network, Function, parent/top, and indexedDB', () => {
    const svgXmlns = compileArtifact(
      v2Canvas(
        'svg-ns',
        'SVG 命名空间',
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 50"><circle cx="50" cy="25" r="10"/></svg>',
        '//init\n//calculate\nconst el = document.createElementNS("http://www.w3.org/2000/svg", "line");\nconst fn = function(x) { return x + 1; };',
      ),
    );
    expect(svgXmlns.ok).toBe(true);

    const blockedCases = [
      v2Canvas('b-https', 'https', '<a href="https://evil.com">x</a>'),
      v2Canvas('b-http', 'http', '<img src="http://evil.com/a.png">'),
      v2Canvas('b-ns-spoof', 'spoof', '<svg xmlns="http://www.w3.org/2000/svg.evil.com"></svg>'),
      v2Canvas('b-proto-attr', 'proto-attr', '<img src="//evil.com/p.png">'),
      v2Canvas('b-proto-str', 'proto-str', '<div></div>', 'const u = "//evil.com/api";'),
      {
        version: 2,
        id: 'b-proto-css',
        title: 'css',
        sections: [
          {
            id: 's',
            title: 's',
            nodes: [{ kind: 'micro_canvas', id: 'mc', label: 'c', markup: '<div></div>', style: 'div{background:url(//evil.com/x.png)}' }],
          },
        ],
      },
      v2Canvas('b-fetch', 'fetch', '<div></div>', "fetch('/api/sessions')"),
      v2Canvas('b-fn', 'fn', '<div></div>', 'Function("return 1")()'),
      v2Canvas('b-top', 'top', '<div></div>', 'window.top.location = "/"'),
      v2Canvas('b-parent', 'parent', '<div></div>', 'window.parent.postMessage({}, "*")'),
      v2Canvas('b-idb', 'idb', '<div></div>', 'indexedDB.open("db")'),
      v2Canvas('b-script-src', 'script-src', '<script src="/app.js"></script>'),
    ];
    for (const raw of blockedCases) {
      const res = compileArtifact(raw);
      expect(res.ok, `expected ${raw.id} to be rejected`).toBe(false);
      if (!res.ok) expect(res.selfHeal.code).toBe('MICRO_CANVAS_SECURITY_VIOLATION');
    }

    // Height cap raised to 6000 in compiler & bridge validator for tall streaming GenUI 3.6 canvases.
    const tall = compileArtifact({
      version: 2,
      id: 'tall-mc',
      title: '高画布',
      sections: [
        { id: 's', title: 's', nodes: [{ kind: 'micro_canvas', id: 'mc', label: '高画布', markup: '<svg></svg>', height: 1200 }] },
      ],
    });
    expect(tall.ok).toBe(true);
    if (tall.ok && tall.view.version === 2) {
      expect(tall.view.sections[0].nodes[0].height).toBe(1200);
    }
    expect(validateBridgeMessage({ type: 'mangekyo:height', nonce: 'n1', height: 2500 }, 'n1')).toEqual({
      type: 'mangekyo:height',
      nonce: 'n1',
      height: 2500,
    });
    expect(validateBridgeMessage({ type: 'mangekyo:height', nonce: 'n1', height: 7500 }, 'n1')).toEqual({
      type: 'mangekyo:height',
      nonce: 'n1',
      height: 6000,
    });
  });

  it('interpolates reactive text safely without harming LaTeX and extracts streaming artifact previews', () => {
    expect(
      interpolateReactiveText('角={{theta:.1f}}°, n={{n:.2f}}, 整数={{whole}}, 尾零={{half}}, 全反射={{tir}}, 标签={{tag}}, 空={{nil}}', {
        theta: 41.84,
        n: 1.5,
        whole: 4.0,
        half: 4.5,
        tir: true,
        tag: '玻璃',
        nil: null,
      }),
    ).toBe('角=41.8°, n=1.50, 整数=4, 尾零=4.5, 全反射=是, 标签=玻璃, 空=—');
    expect(interpolateReactiveText('flag={{ok}}, tiny={{z}}, ten={{ten}}', { ok: false, z: -0.001, ten: 10 })).toBe(
      'flag=否, tiny=0, ten=10',
    );
    // LaTeX double braces and missing keys remain completely untouched.
    const latex = '$\\frac{{a}}{{b}} + {{missing}} + {{123}} + {{a + b}} = {{x}}$';
    expect(interpolateReactiveText(latex, { x: 2.5 })).toBe('$\\frac{{a}}{{b}} + {{missing}} + {{123}} + {{a + b}} = 2.5$');

    // Partial JSON with only title arrived -> streaming placeholder section.
    const titleOnly = extractStreamingArtifactPreview('{"view":{"version":2,"title":"函数极限探索","simpleSummary":"拖动 x 观察逼近过程');
    expect(titleOnly).toMatchObject({
      version: 2,
      id: 'streaming-preview',
      revision: 'stream',
      title: '函数极限探索',
      streamingState: 'streaming',
      fallback: '拖动 x 观察逼近过程',
      sections: [
        {
          id: 'streaming-init',
          title: '正在构建图解',
          layout: 'stack',
          nodes: [{ kind: 'text', id: 'streaming-hint', text: '拖动 x 观察逼近过程' }],
        },
      ],
    });

    // Partial JSON mid-node, dangling escape, trailing key/colon/partial literal -> drops half-baked node, keeps closed ones.
    const midStream = extractStreamingArtifactPreview(
      '{"view":{"version":2,"id":"live-1","title":"参数图","presets":[{"id":"p1","label":"默认","values":{"a":1}}],' +
        '"sections":[{"id":"s1","title":"演示","nodes":[{"kind":"text","id":"t1","text":"a={{a}}"},{"kind":"text","id":"t2"',
    );
    expect(midStream?.id).toBe('live-1');
    expect(midStream?.streamingState).toBe('streaming');
    expect(midStream?.presets).toHaveLength(1);
    expect(midStream?.sections[0]?.nodes).toEqual([{ kind: 'text', id: 't1', text: 'a={{a}}' }]);

    const unicodeTail = extractStreamingArtifactPreview('{"view":{"title":"截断恢复\\u4e');
    expect(unicodeTail?.title).toBe('截断恢复');
    const trickyTail = extractStreamingArtifactPreview('{"view":{"title":"截断恢复","predictGate":{"prompt":"猜一猜","skippable":tr');
    expect(trickyTail?.title).toBe('截断恢复');
    expect(trickyTail?.predictGate).toEqual({ prompt: '猜一猜', skippable: true });

    // Complete JSON stays marked streaming until final mount_artifact result replaces it.
    const complete = extractStreamingArtifactPreview(
      JSON.stringify({
        view: {
          version: 2,
          id: 'done-1',
          revision: 'r2',
          title: '完整预览',
          detents: [0, 1],
          visualMode: 'rich',
          sections: [{ id: 's1', title: '主图', nodes: [{ kind: 'text', id: 'n1', text: '正文' }] }],
        },
      }),
    );
    expect(complete).toMatchObject({
      version: 2,
      id: 'done-1',
      revision: 'r2',
      streamingState: 'streaming',
      detents: [0, 1],
      visualMode: 'rich',
    });

    // Malformed, non-JSON, empty, or server-only assessment_contract payloads return undefined without throwing.
    expect(extractStreamingArtifactPreview('')).toBeUndefined();
    expect(extractStreamingArtifactPreview('not json')).toBeUndefined();
    expect(extractStreamingArtifactPreview('{"view":{')).toBeUndefined();
    expect(extractStreamingArtifactPreview('{"view":{"title":"坏","assessment_contract":[]}}')).toBeUndefined();
  });

  it('MAN-63 compiles sectionLayout tabs/split, section summary/badge, 64KB micro_canvas budget, and mangekyo:math bridge messages', () => {
    const richCanvasHtml = `<div class="mk-stack">${'<p>结构化层次块</p>'.repeat(1800)}</div>`;
    const compiled = compileArtifact({
      version: 2,
      id: 'man63-rich',
      title: '多视角精读台',
      sectionLayout: 'tabs',
      sections: [
        {
          id: 'sec_a',
          title: '层次树',
          summary: '核心母思想到分支',
          badge: 'L0→L2',
          nodes: [{ kind: 'micro_canvas', id: 'mc_rich', label: '交互精读', html: richCanvasHtml, fallback: '摘要' }],
        },
        {
          id: 'sec_b',
          title: '对照矩阵',
          nodes: [{ kind: 'text', id: 't_b', text: '对照说明' }],
        },
      ],
    });
    expect(compiled.ok).toBe(true);
    if (compiled.ok && compiled.view.version === 2) {
      expect(compiled.view.sectionLayout).toBe('tabs');
      expect(compiled.view.sections[0].summary).toBe('核心母思想到分支');
      expect(compiled.view.sections[0].badge).toBe('L0→L2');
    }

    const badLayout = compileArtifact({
      version: 2,
      id: 'bad-layout',
      title: '回退布局',
      sectionLayout: 'carousel',
      sections: [{ id: 's1', title: '节', nodes: [{ kind: 'text', id: 't1', text: '正文' }] }],
    });
    expect(badLayout.ok).toBe(true);
    if (badLayout.ok && badLayout.view.version === 2) {
      expect(badLayout.view.sectionLayout).toBeUndefined();
    }

    expect(validateBridgeMessage({ type: 'mangekyo:math', nonce: 'n1', id: 'm1', tex: 'S_n - S_{n-1}', display: true }, 'n1')).toEqual({
      type: 'mangekyo:math',
      nonce: 'n1',
      id: 'm1',
      tex: 'S_n - S_{n-1}',
      display: true,
    });
    expect(validateBridgeMessage({ type: 'mangekyo:math', nonce: 'n1', id: '', tex: 'x' }, 'n1')).toBeUndefined();
    expect(validateBridgeMessage({ type: 'mangekyo:math', nonce: 'n1', id: 'm2', tex: '   ' }, 'n1')).toBeUndefined();
  });

  it('MAN-65 streams clean micro_canvas previews (trims broken tail, drops partial script) and interleaves inline turn segments', () => {
    const partialCanvas = extractStreamingArtifactPreview(
      '{"view":{"version":2,"id":"qc-demo","title":"浓度商演示","sectionLayout":"tabs","sections":[{"id":"s1","title":"互动","badge":"实验","summary":"拖动滑块","nodes":[{"kind":"micro_canvas","id":"mc1","label":"滑块","html":"<div class=\\"mk-card\\"><p>Q < K 时正向进行</p></div><div class=\\"incomp","script":"const broken = ("}]}]}}',
    );
    expect(partialCanvas?.sectionLayout).toBe('tabs');
    expect(partialCanvas?.sections[0]?.badge).toBe('实验');
    expect(partialCanvas?.sections[0]?.summary).toBe('拖动滑块');
    const mcNode = partialCanvas?.sections[0]?.nodes[0];
    expect(mcNode?.kind).toBe('micro_canvas');
    if (mcNode?.kind === 'micro_canvas') {
      expect(mcNode.html).toBe('<div class="mk-card"><p>Q < K 时正向进行</p></div>');
      expect(mcNode.script).toBeUndefined();
    }

    const demoItem = { key: 'qc-demo', matchIds: ['mnt_1', 'qc-demo'], isPractice: false };
    const practiceItem = { key: 'qc-check', matchIds: ['mnt_2', 'qc-check'], isPractice: true };

    // Auto editorial interleaving: keeps intro + standalone display math above demo, puts tables/details below, keeps practice at bottom.
    const msg = [
      '浓度商衡量此刻反应走到哪一步：',
      '$$Q_c = \\frac{[B]^b}{[A]^a}$$',
      '### 三种关系对照\n\n当 $Q_c < K_c$ 时，反应正向进行。',
    ].join('\n\n');
    const autoSegs = splitInterleavedTurn(msg, [demoItem, practiceItem]);
    expect(autoSegs.map(s => (s.kind === 'artifact' ? `art:${s.key}` : 'text'))).toEqual([
      'text',
      'art:qc-demo',
      'text',
      'art:qc-check',
    ]);
    expect(autoSegs[0]?.kind === 'text' && autoSegs[0].text).toContain('$$Q_c = \\frac{[B]^b}{[A]^a}$$');
    expect(autoSegs[2]?.kind === 'text' && autoSegs[2].text).toContain('三种关系对照');

    // Does NOT split between intro and its lone trailing formula while still streaming paragraph 1 + formula.
    const leadOnlySegs = splitInterleavedTurn('浓度商定义：\n\n$$Q_c = \\frac{[B]^b}{[A]^a}$$', [demoItem], { streaming: true });
    expect(leadOnlySegs.map(s => s.kind)).toEqual(['text', 'artifact']);

    // Explicit [[artifact:<id>]] anchor places visual at exact requested spot and trims trailing partial anchor mid-stream.
    const explicitSegs = splitInterleavedTurn(
      '先看背景。\n\n[[artifact:qc-demo]]\n\n再做总结。\n\n[[artif',
      [demoItem],
      { streaming: true },
    );
    expect(explicitSegs).toEqual([
      { kind: 'text', text: '先看背景。' },
      { kind: 'artifact', key: 'qc-demo' },
      { kind: 'text', text: '再做总结。' },
    ]);

    // Strips stray anchors cleanly when no artifacts are mounted.
    expect(splitInterleavedTurn('正文 [[artifact:ghost]] 结尾', [])).toEqual([{ kind: 'text', text: '正文  结尾' }]);
    expect(stripArtifactAnchors('前文\n\n[[artifact:qc-demo]]\n\n后文')).toBe('前文\n\n后文');
  });
});
