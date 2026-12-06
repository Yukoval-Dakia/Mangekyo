// Zhejiang 6-Subject high-reuse GenUI 2.0 micro-skeleton catalog & pure JSON builders.
// Covers: Physics, Chemistry, General Technology, Information Technology, Mathematics, Chinese/Politics.
import {
  MICRO_CANVAS_CSP,
  type InteractiveArtifactV2,
} from '../../../kernel/src/presentation-contract.ts';

export type ZhejiangSubject =
  | 'physics'
  | 'chemistry'
  | 'general_tech'
  | 'info_tech'
  | 'math'
  | 'chinese_politics';

export type SkeletonDescriptor = {
  readonly id: string;
  readonly subject: ZhejiangSubject;
  readonly title: string;
  readonly summary: string;
  readonly engine: 'native' | 'micro_canvas' | 'hybrid';
  readonly build: (revision?: string) => InteractiveArtifactV2;
};

const OPTICS_CANVAS_MARKUP = `<div class="mk-wrap"><svg id="opt" viewBox="0 0 360 190" role="img" aria-label="光路全反射示意图"></svg><div class="mk-bar"><label>入射角 θ₁ <output id="o-t">42°</output><input id="s-t" type="range" min="0" max="85" step="0.5" value="42"/></label><label>折射率 n <output id="o-n">1.50</output><input id="s-n" type="range" min="1.1" max="2.0" step="0.05" value="1.5"/></label></div><p id="inv" class="mk-inv"></p></div>`;
const OPTICS_CANVAS_STYLE = `.mk-wrap{font:13px/1.5 var(--font-sans,sans-serif);color:var(--on-surface,#181c19)}svg{width:100%;height:auto;background:var(--surface,#f8f9f5);border-radius:12px}.mk-bar{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:8px}.mk-bar label{display:grid;gap:4px;font-weight:600}.mk-inv{margin:8px 0 0;padding:6px 10px;border-radius:10px;background:var(--primary-container,#c9eed6);color:var(--on-primary-container,#093721);font-variant-numeric:tabular-nums}`;
const OPTICS_CANVAS_SCRIPT = `const st=document.getElementById('s-t'),sn=document.getElementById('s-n'),ot=document.getElementById('o-t'),on=document.getElementById('o-n'),svg=document.getElementById('opt'),inv=document.getElementById('inv');function draw(){const n=+sn.value,tc=Math.asin(1/n)*180/Math.PI;let t=+st.value;if(Math.abs(t-tc)<1.8){t=+tc.toFixed(1);st.value=String(t)}ot.textContent=t.toFixed(1)+'°';on.textContent=n.toFixed(2);const tir=t>=tc-0.05,r=t*Math.PI/180,ix=180-Math.sin(r)*120,iy=95+Math.cos(r)*80,rx=180+Math.sin(r)*120,ry=95+Math.cos(r)*80;let refr='';if(!tir){const r2=Math.asin(Math.min(1,n*Math.sin(r)));refr='<line x1="180" y1="95" x2="'+(180+Math.sin(r2)*120).toFixed(1)+'" y2="'+(95-Math.cos(r2)*80).toFixed(1)+'" stroke="var(--tertiary,#875313)" stroke-width="2.5"/>'}svg.innerHTML='<rect x="0" y="95" width="360" height="95" fill="var(--secondary-container,#d6e8db)" opacity="0.45"/><line x1="0" y1="95" x2="360" y2="95" stroke="var(--outline,#757e77)"/><line x1="180" y1="10" x2="180" y2="180" stroke="var(--outline,#757e77)" stroke-dasharray="4 4"/><line x1="'+ix.toFixed(1)+'" y1="'+iy.toFixed(1)+'" x2="180" y2="95" stroke="var(--primary,#1b6342)" stroke-width="2.5"/><line x1="180" y1="95" x2="'+rx.toFixed(1)+'" y2="'+ry.toFixed(1)+'" stroke="var(--primary,#1b6342)" stroke-width="2" opacity="'+(tir?'1':'0.45')+'"/>'+refr;inv.textContent='临界角 θc = arcsin(1/n) = '+tc.toFixed(1)+'° · '+(tir?'已发生全反射（折射光线消失）':'正常折射，sinθ₂ = n·sinθ₁');window.MangekyoBridge.setState({theta1:t,n,criticalAngle:+tc.toFixed(1),tir})}st.addEventListener('input',draw);sn.addEventListener('input',draw);draw();`;

const EM_CANVAS_MARKUP = `<div class="mk-wrap"><svg id="em" viewBox="0 0 360 185" role="img" aria-label="带电粒子磁场偏转"></svg><div class="mk-bar"><label>磁感应强度 B <output id="ob">1.0 T</output><input id="sb" type="range" min="0.4" max="2.4" step="0.1" value="1.0"/></label><label>入射速度 v₀ <output id="ov">2.0</output><input id="sv" type="range" min="0.8" max="3.2" step="0.1" value="2.0"/></label></div><p id="emi" class="mk-inv"></p></div>`;
const EM_CANVAS_SCRIPT = `const sb=document.getElementById('sb'),sv=document.getElementById('sv'),ob=document.getElementById('ob'),ov=document.getElementById('ov'),svg=document.getElementById('em'),emi=document.getElementById('emi');function draw(){const B=+sb.value,v=+sv.value,R=v/B,pxR=Math.min(72,Math.max(18,R*24));ob.textContent=B.toFixed(1)+' T';ov.textContent=v.toFixed(1)+'×10⁵ m/s';svg.innerHTML='<rect x="110" y="12" width="236" height="160" rx="10" fill="var(--info-container,#dce7f5)" opacity="0.45"/><line x1="20" y1="130" x2="110" y2="130" stroke="var(--primary,#1b6342)" stroke-width="2.5"/><path d="M 110 130 A '+pxR.toFixed(1)+' '+pxR.toFixed(1)+' 0 0 0 110 '+(130-2*pxR).toFixed(1)+'" fill="none" stroke="var(--tertiary,#875313)" stroke-width="3"/><circle cx="110" cy="130" r="4" fill="var(--primary,#1b6342)"/>';emi.textContent='轨道半径 R = mv/(qB) ∝ '+R.toFixed(2)+' · 周期 T = 2πm/(qB) 与 v₀ 无关';window.MangekyoBridge.setState({B,v0:v,radiusRatio:+R.toFixed(2)})}sb.addEventListener('input',draw);sv.addEventListener('input',draw);draw();`;

const THREE_VIEW_MARKUP = `<div class="mk-wrap"><div class="tv-grid"><button type="button" data-f="slot">主视图：前槽</button><button type="button" data-f="rib">俯视图：肋板</button><button type="button" data-f="hole">左视图：通孔</button></div><svg id="tv" viewBox="0 0 360 150" role="img" aria-label="三视图联动"></svg><p id="tvi" class="mk-inv">长对正（主/俯）、高平齐（主/左）、宽相等（俯/左）</p></div>`;
const THREE_VIEW_STYLE = `.mk-wrap{font:13px/1.5 var(--font-sans,sans-serif);color:var(--on-surface,#181c19)}.tv-grid{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px}.tv-grid button{border:1px solid var(--outline-variant,#d3d9d2);background:var(--surface-container-low,#f2f4ee);color:inherit;border-radius:999px;padding:4px 10px;cursor:pointer}svg{width:100%;height:auto;background:var(--surface,#f8f9f5);border-radius:12px}.mk-inv{margin:8px 0 0;padding:6px 10px;border-radius:10px;background:var(--secondary-container,#d6e8db);color:var(--on-secondary-container,#12291c)}`;
const THREE_VIEW_SCRIPT = `const svg=document.getElementById('tv'),info=document.getElementById('tvi');let active='slot';const notes={slot:'前槽：主视图现矩形缺口，俯视图宽对齐虚/实线，左视图高度齐平。',rib:'肋板：主视图见斜棱，俯视图定宽度，左视图高平齐。',hole:'通孔：左视图圆心定位，主视图与俯视图对应两条虚线。'};function draw(){const hi=(k)=>active===k?'var(--tertiary,#875313)':'var(--primary,#1b6342)';svg.innerHTML='<g stroke-width="2" fill="none"><rect x="20" y="18" width="90" height="52" stroke="'+hi('slot')+'"/><rect x="135" y="18" width="90" height="52" stroke="'+hi('hole')+'"/><rect x="20" y="88" width="90" height="44" stroke="'+hi('rib')+'"/><line x1="110" y1="44" x2="135" y2="44" stroke="var(--outline,#757e77)" stroke-dasharray="3 3"/><line x1="65" y1="70" x2="65" y2="88" stroke="var(--outline,#757e77)" stroke-dasharray="3 3"/></g><text x="45" y="14" font-size="11" fill="currentColor">主视图</text><text x="160" y="14" font-size="11" fill="currentColor">左视图</text><text x="45" y="146" font-size="11" fill="currentColor">俯视图</text>';info.textContent=notes[active];window.MangekyoBridge.setState({feature:active})}document.querySelectorAll('[data-f]').forEach(b=>b.addEventListener('click',()=>{active=b.dataset.f;draw()}));draw();`;

const IT_POINTER_MARKUP = `<div class="mk-wrap"><div class="mk-bar"><label>二分查找步骤 <output id="os">0</output><input id="ss" type="range" min="0" max="3" step="1" value="0"/></label></div><div id="arr" class="arr"></div><p id="iti" class="mk-inv"></p></div>`;
const IT_POINTER_STYLE = `.mk-wrap{font:13px/1.5 var(--font-sans,sans-serif);color:var(--on-surface,#181c19)}.mk-bar label{display:grid;gap:4px;font-weight:600}.arr{display:grid;grid-template-columns:repeat(7,1fr);gap:6px;margin:10px 0}.cell{padding:8px 4px;border-radius:10px;text-align:center;border:1px solid var(--outline-variant,#d3d9d2);background:var(--surface-container-low,#f2f4ee)}.cell.mid{background:var(--primary-container,#c9eed6);border-color:var(--primary,#1b6342);font-weight:700}.cell.out{opacity:0.4}.mk-inv{margin:6px 0 0;padding:6px 10px;border-radius:10px;background:var(--secondary-container,#d6e8db);color:var(--on-secondary-container,#12291c)}`;
const IT_POINTER_SCRIPT = `const data=[3,8,14,19,25,31,42],steps=[[0,6,3,'比较 a[3]=19 < 31，右移 L=mid+1'],[4,6,5,'比较 a[5]=31 === 31，命中目标！'],[4,6,5,'循环终止，返回下标 5'],[4,6,5,'不变量：若目标存在必在 [L, R] 闭区间内']],ss=document.getElementById('ss'),os=document.getElementById('os'),arr=document.getElementById('arr'),iti=document.getElementById('iti');function draw(){const k=+ss.value,[L,R,M,msg]=steps[k];os.textContent='第 '+(k+1)+' 步';arr.innerHTML=data.map((v,i)=>'<div class="cell'+(i===M?' mid':'')+(i<L||i>R?' out':'')+'"><div>'+v+'</div><small>'+(i===L?'L':'')+(i===M?' M':'')+(i===R?' R':'')+'</small></div>').join('');iti.textContent='target=31 · L='+L+', M='+M+', R='+R+' · '+msg;window.MangekyoBridge.setState({step:k,L,M,R})}ss.addEventListener('input',draw);draw();`;

export const ZHEJIANG_SKELETONS: readonly SkeletonDescriptor[] = [
  {
    id: 'physics_optics_refraction',
    subject: 'physics',
    title: '物理 · 光的全反射与临界角实验',
    summary: '光从光密介质射向光疏介质，当入射角达到临界角 θc = arcsin(1/n) 时发生全反射。',
    engine: 'hybrid',
    build: (revision = 'r1') => ({
      version: 2,
      id: 'sk-physics-optics',
      revision,
      title: '物理 · 光的全反射与临界角实验',
      simpleSummary: '临界角 θc = arcsin(1/n)，入射角达到 θc 时折射角为 90° 并发生全反射。',
      fallback: '光从折射率为 n 的介质射入空气，临界角 θc = arcsin(1/n)；入射角 ≥ θc 时只保留反射光。',
      specimenId: 'physics_optics_refraction',
      detents: [41.8],
      predictGate: {
        prompt: '若把折射率 n 从 1.5 增大到 1.8，你猜测临界角 θc 会变大还是变小？',
        skippable: true,
        lockedLayerIds: ['verified'],
      },
      sections: [
        {
          id: 'sec_optics',
          title: '光路实时仿真与临界角吸附',
          layout: 'stack',
          nodes: [
            {
              kind: 'micro_canvas',
              id: 'canvas_optics',
              label: '光路折射与全反射画布',
              markup: OPTICS_CANVAS_MARKUP,
              style: OPTICS_CANVAS_STYLE,
              script: OPTICS_CANVAS_SCRIPT,
              height: 290,
              csp: MICRO_CANVAS_CSP,
              fallback: '调节入射角 θ₁ 与折射率 n，在 θ₁ = arcsin(1/n) 处发生全反射。',
            },
            {
              kind: 'pivot_actions',
              id: 'pivot_optics',
              label: '换个维度观察',
              actions: [
                { id: 'act_fiber', label: '联系光纤导光条件', actionKind: 'follow_up_prompt', payload: { prompt: '请结合临界角公式解释光纤内芯与包层折射率的关系' }, tone: 'primary' },
                { id: 'act_prism', label: '看全反射棱镜应用', actionKind: 'switch_dimension', payload: { dimension: 'prism' }, tone: 'accent' },
              ],
            },
          ],
        },
      ],
    }),
  },
  {
    id: 'physics_em_deflection',
    subject: 'physics',
    title: '物理 · 带电粒子在匀强磁场中的偏转',
    summary: '洛伦兹力提供向心力：R = mv/(qB)，周期 T = 2πm/(qB) 与入射速率无关。',
    engine: 'micro_canvas',
    build: (revision = 'r1') => ({
      version: 2,
      id: 'sk-physics-em',
      revision,
      title: '物理 · 带电粒子在匀强磁场中的偏转',
      simpleSummary: '半径 R = mv/(qB) 随 v₀ 增大、随 B 减小；周期 T 与 v₀ 无关。',
      fallback: '带电粒子垂直进入匀强磁场做匀速圆周运动，半径 R = mv/(qB)，周期 T = 2πm/(qB)。',
      specimenId: 'physics_em_deflection',
      sections: [
        {
          id: 'sec_em',
          title: '磁场偏转轨迹与不变量读数',
          layout: 'stack',
          nodes: [
            {
              kind: 'micro_canvas',
              id: 'canvas_em',
              label: '磁场偏转微画布',
              markup: EM_CANVAS_MARKUP,
              style: OPTICS_CANVAS_STYLE,
              script: EM_CANVAS_SCRIPT,
              height: 280,
              csp: MICRO_CANVAS_CSP,
              fallback: '增大 B 轨道变紧，增大 v₀ 轨道变大，周期 T 仅由 q/m 与 B 决定。',
            },
          ],
        },
      ],
    }),
  },
  {
    id: 'physics_force_incline',
    subject: 'physics',
    title: '物理 · 斜面受力分解与临界滑动角',
    summary: '沿斜面向下分力 mg·sinθ 与最大静摩擦力 μmg·cosθ 在 tanθ = μ 处交汇。',
    engine: 'native',
    build: (revision = 'r1') => ({
      version: 2,
      id: 'sk-physics-force',
      revision,
      title: '物理 · 斜面受力分解与临界滑动角',
      simpleSummary: '斜面倾角满足 tanθ = μ 时达到临界滑动点，此临界角与质量 m 无关。',
      fallback: '下滑分力 F₁ = sinθ，最大静摩擦力 f_max = μcosθ，交点即临界角 arctan(μ)。',
      specimenId: 'physics_force_incline',
      sections: [
        {
          id: 'sec_force',
          title: '分力对比曲线与临界点',
          layout: 'stack',
          nodes: [
            {
              kind: 'plot',
              id: 'plot_force',
              label: '重力下滑分力 vs 最大静摩擦力（单位 mg）',
              axes: { xLabel: '斜面倾角 θ (rad)', yLabel: '力 / mg', xDomain: [0, 1.4], yDomain: [0, 1.2] },
              sliders: [
                { id: 'mu', label: '摩擦因数 μ', min: 0.2, max: 1.2, step: 0.05, initial: 0.58, detents: [0.58, 1.0] },
              ],
              series: [
                { id: 's_down', label: '下滑分力 sin(θ)', expr: 'sin(x)', tone: 'primary' },
                { id: 's_fric', label: '最大静摩擦 μ·cos(θ)', expr: 'mu * cos(x)', tone: 'warn' },
              ],
              annotations: [{ id: 'ann_crit', x: 0.52, y: 0.5, text: '临界滑动点 tanθ = μ', tone: 'accent' }],
            },
          ],
        },
      ],
    }),
  },
  {
    id: 'chemistry_titration_eq',
    subject: 'chemistry',
    title: '化学 · 酸碱中和滴定曲线与突跃点',
    summary: '强碱滴定弱酸在半等当点呈缓冲平台（pH = pKa），在等当点 V = V_eq 出现陡峭 pH 突跃。',
    engine: 'native',
    build: (revision = 'r1') => ({
      version: 2,
      id: 'sk-chem-titration',
      revision,
      title: '化学 · 酸碱中和滴定曲线与突跃点',
      simpleSummary: '等当点 V = 20 mL 处 pH 发生剧烈突跃，半等当点 V = 10 mL 处 pH = pKa。',
      fallback: 'NaOH 滴定弱酸时，半等当点为缓冲中心，等当点因共轭碱水解呈弱碱性（pH > 7）。',
      specimenId: 'chemistry_titration_eq',
      detents: [10, 20],
      sections: [
        {
          id: 'sec_chem',
          title: 'pH 随滴定体积变化曲线',
          layout: 'stack',
          nodes: [
            {
              kind: 'plot',
              id: 'plot_titration',
              label: 'pH - V(NaOH) 滴定曲线',
              axes: { xLabel: 'V(NaOH) / mL', yLabel: 'pH', xDomain: [0, 30], yDomain: [2, 13] },
              sliders: [
                { id: 'pka', label: '弱酸 pKa', min: 3.0, max: 6.5, step: 0.25, initial: 4.75, detents: [4.75] },
                { id: 'veq', label: '等当体积 V_eq', min: 15, max: 25, step: 1, initial: 20, unit: 'mL', detents: [20] },
              ],
              series: [
                { id: 's_ph', label: '滴定曲线 pH(V)', expr: 'pka + 0.55 * (x - veq / 2) / (1 + abs(x - veq) * 0.28) + 3.2 * (1 / (1 + exp(-1.2 * (x - veq))))', tone: 'primary' },
              ],
              regions: [{ id: 'reg_buf', label: '缓冲平台区', xRange: [6, 14], tone: 'positive' }],
              annotations: [{ id: 'ann_eq', x: 20, y: 8.7, text: '等当点（酚酞变色区）', tone: 'warn' }],
            },
          ],
        },
      ],
    }),
  },
  {
    id: 'tech_three_views',
    subject: 'general_tech',
    title: '通用技术 · 三视图投影联动',
    summary: '主/俯长对正、主/左高平齐、俯/左宽相等，点击特征高亮对应投影线。',
    engine: 'micro_canvas',
    build: (revision = 'r1') => ({
      version: 2,
      id: 'sk-tech-three-views',
      revision,
      title: '通用技术 · 三视图投影联动',
      simpleSummary: '三视图严格满足长对正、高平齐、宽相等，不可见轮廓线以虚线表示。',
      fallback: '三视图特征联动：主视图与俯视图长对正，主视图与左视图高平齐，俯视图与左视图宽相等。',
      specimenId: 'tech_three_views',
      sections: [
        {
          id: 'sec_tv',
          title: '三视图特征联动',
          layout: 'stack',
          nodes: [
            {
              kind: 'micro_canvas',
              id: 'canvas_tv',
              label: '三视图联动微画布',
              markup: THREE_VIEW_MARKUP,
              style: THREE_VIEW_STYLE,
              script: THREE_VIEW_SCRIPT,
              height: 265,
              csp: MICRO_CANVAS_CSP,
              fallback: '依次核对前槽、肋板、通孔在主/左/俯三视图中的实虚线对齐关系。',
            },
          ],
        },
      ],
    }),
  },
  {
    id: 'tech_logic_gates',
    subject: 'general_tech',
    title: '通用技术 · 逻辑门电路拓扑与真值对照',
    summary: '自动排版门电路信号拓扑并对照关键输入组合的输出电平。',
    engine: 'native',
    build: (revision = 'r1') => ({
      version: 2,
      id: 'sk-tech-logic',
      revision,
      title: '通用技术 · 逻辑门电路拓扑与真值对照',
      simpleSummary: '信号经与非门与反相器级联后，仅当双输入同时为高电平时触发低电平保护。',
      fallback: '输入 A、B 经 NAND 门再接报警执行器，A=1 且 B=1 时输出 0。',
      specimenId: 'tech_logic_gates',
      sections: [
        {
          id: 'sec_logic',
          title: '门电路信号流与真值表',
          layout: 'columns',
          nodes: [
            {
              kind: 'graph',
              id: 'graph_logic',
              label: '组合逻辑拓扑（自动布局）',
              layout: 'dag',
              invariants: ['Y = NOT(A AND B)'],
              nodes: [
                { id: 'in_a', label: '传感器 A', tone: 'primary' },
                { id: 'in_b', label: '传感器 B', tone: 'primary' },
                { id: 'gate_nand', label: 'NAND 与非门', tone: 'accent' },
                { id: 'out_y', label: '执行输出 Y', tone: 'positive' },
              ],
              edges: [
                { from: 'in_a', to: 'gate_nand', label: '高/低', directed: true },
                { from: 'in_b', to: 'gate_nand', label: '高/低', directed: true },
                { from: 'gate_nand', to: 'out_y', label: '驱动', directed: true },
              ],
            },
            {
              kind: 'compare',
              id: 'cmp_truth',
              label: '真值表核对',
              dimensions: [{ id: 'a', label: '输入 A' }, { id: 'b', label: '输入 B' }, { id: 'y', label: '输出 Y' }],
              items: [
                { id: 'c00', label: '常态', cells: { a: '0', b: '0', y: '1' }, tone: 'muted' },
                { id: 'c10', label: '单触发', cells: { a: '1', b: '0', y: '1' }, tone: 'primary' },
                { id: 'c11', label: '双触发保护', cells: { a: '1', b: '1', y: '0' }, tone: 'warn' },
              ],
            },
          ],
        },
      ],
    }),
  },
  {
    id: 'it_pointer_trace',
    subject: 'info_tech',
    title: '信息技术 · 二分查找指针单步追踪',
    summary: '单步拖动观察 L / M / R 指针收缩区间及循环不变量。',
    engine: 'hybrid',
    build: (revision = 'r1') => ({
      version: 2,
      id: 'sk-it-pointer',
      revision,
      title: '信息技术 · 二分查找指针单步追踪',
      simpleSummary: '有序数组二分查找每步折半，不变量保证目标始终位于 [L, R] 内。',
      fallback: '初始 L=0, R=6, M=3；a[3]=19 < 31，故 L=4, M=5，命中 31。',
      specimenId: 'it_pointer_trace',
      sections: [
        {
          id: 'sec_it',
          title: '指针演进与循环不变量',
          layout: 'stack',
          nodes: [
            {
              kind: 'micro_canvas',
              id: 'canvas_it',
              label: '数组与三指针追踪器',
              markup: IT_POINTER_MARKUP,
              style: IT_POINTER_STYLE,
              script: IT_POINTER_SCRIPT,
              height: 225,
              csp: MICRO_CANVAS_CSP,
              fallback: '步骤 1：L=0,R=6,M=3；步骤 2：L=4,R=6,M=5 命中目标 31。',
            },
            {
              kind: 'timeline',
              id: 'tl_it',
              label: '关键判定节点',
              orientation: 'horizontal',
              events: [
                { id: 'e1', marker: 'Step 1', title: '中点 M=3 (19 < 31)', detail: '排除左半区间，令 L = M + 1', tone: 'primary' },
                { id: 'e2', marker: 'Step 2', title: '中点 M=5 (31 == 31)', detail: '精准命中并结束查找', tone: 'positive' },
              ],
            },
          ],
        },
      ],
    }),
  },
  {
    id: 'math_parametric_envelope',
    subject: 'math',
    title: '数学 · 参变二次函数与判别式临界点',
    summary: '拖动参数 a、b 观察抛物线与 x 轴交点个数，临界吸附于 Δ = 0 相切处。',
    engine: 'native',
    build: (revision = 'r1') => ({
      version: 2,
      id: 'sk-math-param',
      revision,
      title: '数学 · 参变二次函数与判别式临界点',
      simpleSummary: '当 b² - 4a = 0 时抛物线 y = ax² + bx + 1 与 x 轴恰好相切。',
      fallback: 'f(x) = a·x² + b·x + 1，判别式 Δ = b² - 4a 决定零点个数（Δ=0 为相切临界）。',
      specimenId: 'math_parametric_envelope',
      sections: [
        {
          id: 'sec_math',
          title: '参数滑块与零点相切临界点',
          layout: 'stack',
          nodes: [
            {
              kind: 'plot',
              id: 'plot_math',
              label: '$f(x) = a x^2 + b x + 1$',
              axes: { xLabel: '$x$', yLabel: '$f(x)$', xDomain: [-4, 4], yDomain: [-3, 6] },
              sliders: [
                { id: 'a', label: '二次项系数 $a$', min: 0.25, max: 2, step: 0.05, initial: 1, detents: [1] },
                { id: 'b', label: '一次项系数 $b$', min: -3, max: 3, step: 0.1, initial: -2, detents: [-2, 0, 2] },
              ],
              presets: [
                { id: 'p_tangent', label: 'Δ = 0 相切 (a=1, b=-2)', values: { a: 1, b: -2 }, tone: 'accent' },
                { id: 'p_two', label: 'Δ > 0 双零点 (a=1, b=-2.8)', values: { a: 1, b: -2.8 }, tone: 'positive' },
              ],
              series: [
                { id: 's_quad', label: '$y = ax^2 + bx + 1$', expr: 'a * x * x + b * x + 1', tone: 'primary' },
                { id: 's_zero', label: '$y = 0$', expr: '0', tone: 'muted' },
              ],
            },
          ],
        },
      ],
    }),
  },
  {
    id: 'chinese_annotated_passage',
    subject: 'chinese_politics',
    title: '语文 · 文本精读红笔批注与文言断句',
    summary: '在原句上高亮关键意象、虚词与红笔批注，支持点击展开细读。',
    engine: 'native',
    build: (revision = 'r1') => ({
      version: 2,
      id: 'sk-chinese-read',
      revision,
      title: '语文 · 文本精读红笔批注与文言断句',
      simpleSummary: '抓句末语气词与对称排比即可快速切分文言句读与情感转折。',
      fallback: '《祝福》节选与文言断句红笔批注：聚焦反常修饰词与语气停顿。',
      specimenId: 'chinese_annotated_passage',
      sections: [
        {
          id: 'sec_zh',
          title: '红笔精读批注',
          layout: 'stack',
          nodes: [
            {
              kind: 'annotatedText',
              id: 'ann_zh',
              label: '细读文本与红笔旁批',
              format: 'passage',
              breakMode: 'inline',
              paragraphs: [
                '我因为常见些但愿不如所料，以为未必竟如所料的事，却每每恰如所料的起来，所以很恐怕这事也一律。',
              ],
              segments: [
                { spanId: 'sp1', text: '但愿不如所料', highlightTone: 'warn', note: '红笔：层层转折的心理预期，铺垫悲剧必然感。' },
                { spanId: 'sp2', text: '每每恰如所料', highlightTone: 'negative', note: '红笔：冷峻反讽，“每每”凸显社会惯性而非偶然。' },
              ],
            },
          ],
        },
      ],
    }),
  },
  {
    id: 'politics_argument_topology',
    subject: 'chinese_politics',
    title: '思政 · 论证链条与辩证拓扑',
    summary: '以自动排版拓扑梳理材料主旨、制度前提、现实机制与价值落点。',
    engine: 'native',
    build: (revision = 'r1') => ({
      version: 2,
      id: 'sk-politics-arg',
      revision,
      title: '思政 · 论证链条与辩证拓扑',
      simpleSummary: '由制度优势 → 治理效能 → 人民获得感，构成三层因果传导链。',
      fallback: '主旨论证拓扑：坚持党的领导与全过程人民民主 → 基层协同治理 → 高质量发展成果共享。',
      specimenId: 'politics_argument_topology',
      sections: [
        {
          id: 'sec_pol',
          title: '论证因果拓扑',
          layout: 'stack',
          nodes: [
            {
              kind: 'graph',
              id: 'graph_pol',
              label: '答题逻辑链（自动排版）',
              layout: 'dag',
              invariants: ['主体定位 → 制度机制 → 现实效能'],
              nodes: [
                { id: 'p_root', label: '制度前提：党的领导与法治保障', tone: 'primary' },
                { id: 'p_mech', label: '运行机制：多元共治与数字赋能', tone: 'accent' },
                { id: 'p_goal', label: '价值落点：人民群众获得感提升', tone: 'positive' },
              ],
              edges: [
                { from: 'p_root', to: 'p_mech', label: '提供方向保障', directed: true, polarity: 'positive' },
                { from: 'p_mech', to: 'p_goal', label: '转化为治理效能', directed: true, polarity: 'positive' },
              ],
            },
            {
              kind: 'checklist',
              id: 'chk_pol',
              label: '大题采分点自查',
              items: [
                { id: 'k1', title: '点明行为主体与制度依据', detail: '避免只抄材料不落教材术语', collapsible: true },
                { id: 'k2', title: '写出中间传导机制', detail: '说明“如何”促成最终结果', collapsible: true },
              ],
            },
          ],
        },
      ],
    }),
  },
];

export function buildSkeletonArtifact(id: string, revision = 'r1'): InteractiveArtifactV2 | undefined {
  const entry = ZHEJIANG_SKELETONS.find((s) => s.id === id);
  return entry ? entry.build(revision) : undefined;
}

export function listSkeletonCatalog() {
  return ZHEJIANG_SKELETONS.map(({ id, subject, title, summary, engine }) => ({
    id,
    subject,
    title,
    summary,
    engine,
  }));
}
