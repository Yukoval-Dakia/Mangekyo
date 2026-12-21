import { isAuthRequired } from '../api';
import {
  classroomRoomIdentity, focusClassroomCopilot, focusCompanionComposer,
  openDeskLens, setPendingCompanionDraft,
} from './desk-lens-events';

export const MAX_SELECTION_CAPTURE_LENGTH = 600;

export interface CopilotIntentChip {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
}

export interface CopilotRouteContext {
  readonly id: string;
  readonly badge: string;
  readonly summary: string;
  readonly carryInChat: boolean;
  readonly chips: readonly CopilotIntentChip[];
}

const PAPER_DETAIL_RE = /^\/papers\/[0-9A-HJKMNP-TV-Z]{26}(?:\/|$)/;
const SAVED_MATERIAL_RE = /^\/materials\/saved\//;

const SENSITIVE_SELECTOR = [
  'input[type="password"]',
  'input[autocomplete*="password"]',
  'input[autocomplete="one-time-code"]',
  'input[autocomplete="cc-number"]',
  'input[autocomplete="cc-csc"]',
  '[data-secret]',
  '[data-sensitive]',
  '.auth-gate',
  '[aria-labelledby="auth-gate-title"]',
  '.settings-secret-row',
  '.exam-taper-worry-field',
  '[data-ask-scope][data-source-id]',
].join(',');

const COPILOT_SURFACE_SELECTOR = [
  '[data-copilot-surface]',
  '.desk-lens-sheet',
  '.companion-sheet',
  '.personal-chat',
  '.classroom-copilot-pane',
  '.cmd-palette',
].join(',');

const EXCLUDED_SELECTION_SELECTOR = `${SENSITIVE_SELECTOR},${COPILOT_SURFACE_SELECTOR}`;

export function isCompanionRoute(route: string): boolean {
  const path = (route.split(/[?#]/)[0] ?? route).trim();
  return path === '/companion';
}

function isSensitiveElement(el: Element | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLInputElement) {
    const type = (el.getAttribute('type') || el.type || '').toLowerCase();
    if (type === 'password') return true;
    const auto = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (auto.includes('password') || auto === 'one-time-code' || auto.startsWith('cc-')) return true;
  }
  return Boolean(el.closest(SENSITIVE_SELECTOR));
}

function isExcludedElement(el: Element | null): boolean {
  if (!el) return false;
  return isSensitiveElement(el) || Boolean(el.closest(COPILOT_SURFACE_SELECTOR));
}

function isExcludedNode(node: Node | null | undefined): boolean {
  if (!node) return false;
  const el = node instanceof Element ? node : node.parentElement;
  return isExcludedElement(el);
}

function isVisibleActiveElement(el: Element): boolean {
  return !el.closest('[hidden],[inert],[aria-hidden="true"]');
}

export function captureSafePageSelection(route?: string): string | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  if (route && SAVED_MATERIAL_RE.test(route.split(/[?#]/)[0] ?? route)) return null;
  const active = document.activeElement;
  if (active instanceof Element) {
    if (isSensitiveElement(active)) return null;
    if (isVisibleActiveElement(active) && active.closest(COPILOT_SURFACE_SELECTOR)) return null;
  }
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed === true || !(sel.rangeCount > 0)) return null;
  if (isExcludedNode(sel.anchorNode) || isExcludedNode(sel.focusNode)) return null;
  const parts: string[] = [];
  for (let i = 0; i < sel.rangeCount; i++) {
    let range: Range;
    try {
      range = sel.getRangeAt(i);
    } catch {
      return null;
    }
    if (
      isExcludedNode(range.startContainer)
      || isExcludedNode(range.endContainer)
      || isExcludedNode(range.commonAncestorContainer)
    ) {
      return null;
    }
    try {
      const fragment = range.cloneContents();
      if (fragment.querySelector(EXCLUDED_SELECTION_SELECTOR)) return null;
      const text = range.toString();
      if (text) parts.push(text);
    } catch {
      return null;
    }
  }
  const normalized = parts.join('\n')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!normalized) return null;
  return normalized.length > MAX_SELECTION_CAPTURE_LENGTH
    ? normalized.slice(0, MAX_SELECTION_CAPTURE_LENGTH).trimEnd()
    : normalized;
}

export function resolveCopilotRouteContext(route: string, pageLabel?: string): CopilotRouteContext {
  const noHash = route.split('#')[0] ?? route;
  const qIndex = noHash.indexOf('?');
  const path = qIndex >= 0 ? noHash.slice(0, qIndex) : noHash;
  const params = new URLSearchParams(qIndex >= 0 ? noHash.slice(qIndex + 1) : '');

  if (path === '/' || path === '/today' || path === '/plan') {
    return {
      id: 'today',
      badge: '今天',
      summary: '正在查看今日学习安排与节奏',
      carryInChat: true,
      chips: [
        {
          id: 'today-replan',
          label: '帮我重排今天计划',
          prompt: '请结合我今天的可用时间和薄弱点，帮我重新排一下今天的学习安排。',
        },
        {
          id: 'today-goal',
          label: '调整学习目标或考期',
          prompt: '我想调整当前的学习目标、考试范围或考期节奏，请先帮我梳理修改方案。',
        },
        {
          id: 'today-first',
          label: '今天先做哪一项',
          prompt: '今天这几项安排里，我应该先做哪一项？请告诉我最关键的理由。',
        },
      ],
    };
  }
  if (path === '/onboarding') {
    return {
      id: 'onboarding',
      badge: '开始建档',
      summary: '正在用对话快速搭好学习起点',
      carryInChat: true,
      chips: [
        {
          id: 'onboarding-quick',
          label: '一句话帮我建档开局',
          prompt: '我想快速开始学习：请用 2 个简短问题了解我的学科目标和每日可用时间，帮我搭好起点。',
        },
        {
          id: 'onboarding-week',
          label: '制定第一周轻量节奏',
          prompt: '请帮我按零压力起步，先安排一份第一周的轻量学习节奏。',
        },
        {
          id: 'onboarding-lesson',
          label: '先体验一节微课',
          prompt: '不用先填表，直接带我选一个主题体验一节 10 分钟的入门微课。',
        },
      ],
    };
  }
  if (path === '/classroom') {
    return {
      id: 'classroom',
      badge: '课堂',
      summary: '正在课堂大厅挑选或准备新课',
      carryInChat: true,
      chips: [
        {
          id: 'classroom-prepare',
          label: '帮我备一节新课',
          prompt: '请根据我最近的薄弱点，帮我规划并准备一节 15 分钟的互动新课。',
        },
        {
          id: 'classroom-recap',
          label: '回顾上节课卡点',
          prompt: '帮我梳理最近一节课堂里最容易卡住的核心步骤，并补一个直观例子。',
        },
      ],
    };
  }
  if (
    path === '/memorize' || path.startsWith('/memorize/')
    || (path === '/materials' && params.get('tab') === 'memorize')
  ) {
    return {
      id: 'memorize',
      badge: '词书与背诵',
      summary: '正在做记忆提取与巩固（不直接透答案）',
      carryInChat: true,
      chips: [
        {
          id: 'memorize-cue',
          label: '给一个不剧透的记忆线索',
          prompt: '不要直接说出完整答案，请给我一个联想线索或词根提示帮我回忆。',
        },
        {
          id: 'memorize-contrast',
          label: '对比容易混淆的词条',
          prompt: '帮我把这一组容易记混的词条放在一起，对比核心区别和典型用法。',
        },
      ],
    };
  }
  if (path === '/textbooks' || path.startsWith('/textbooks/')) {
    return {
      id: 'textbooks',
      badge: '活教材',
      summary: '正在阅读或编写个人活教材',
      carryInChat: true,
      chips: [
        {
          id: 'textbook-draft',
          label: '从材料写一章活教材',
          prompt: '请结合我已授权的学习材料，帮我起草或扩写一章结构清晰的活教材。',
        },
        {
          id: 'textbook-example',
          label: '给本节补一道典型例题',
          prompt: '请为当前活教材这一节补一道直观例题，并标出最容易跳步的地方。',
        },
        {
          id: 'textbook-check',
          label: '提炼本节核心与自检题',
          prompt: '帮我把当前章节提炼成 3 条核心结论，并出一道 1 分钟自检小题。',
        },
      ],
    };
  }
  if (/^\/studio(?:[-/]|$)/.test(path)) {
    return {
      id: 'studio',
      badge: '精修工作室',
      summary: '正在打磨与压测当前稿件',
      carryInChat: true,
      chips: [
        {
          id: 'studio-pressure',
          label: '帮我压测当前稿件',
          prompt: '请按「结构 → 段落 → 字句」帮我压测当前稿件，挑出最值得先改的 3 处。',
        },
        {
          id: 'studio-logic',
          label: '检查论证漏洞与反例',
          prompt: '帮我找出当前稿件里最薄弱的推理环节，并给出一个反例或追问。',
        },
        {
          id: 'studio-outline',
          label: '起草更紧凑的提纲',
          prompt: '请基于当前主题帮我起草一版逻辑更紧凑的精修提纲。',
        },
      ],
    };
  }
  if (path === '/review') {
    return {
      id: 'review',
      badge: '错题回看',
      summary: '正在复盘错题规律与易错机理',
      carryInChat: true,
      chips: [
        {
          id: 'review-first-slip',
          label: '给我讲清最早走偏的一步',
          prompt: '请结合我最近的错题记录，帮我讲清最早是在哪一步走偏的，以及下次怎么拦截。',
        },
        {
          id: 'review-variant',
          label: '针对同类错因出变式题',
          prompt: '针对我反复踩坑的这类错因，给我出 2 道能验证我真懂了的变式题。',
        },
        {
          id: 'review-checklist',
          label: '整理我的避坑检查清单',
          prompt: '帮我把这组错题里共性的失分点整理成一份简短的避坑检查清单。',
        },
      ],
    };
  }
  if (PAPER_DETAIL_RE.test(path)) {
    return {
      id: 'paper-focus',
      badge: '答题书桌',
      summary: '正在作答试卷（仅给提示，不直接透答案）',
      carryInChat: true,
      chips: [
        {
          id: 'paper-first-slip',
          label: '给我讲清最早走偏的一步',
          prompt: '不要直接给答案，请先帮我定位我在当前这道题里最早走偏或卡住的那一步。',
        },
        {
          id: 'paper-next-hint',
          label: '只给下一步思路提示',
          prompt: '不要透答案，请只给我当前这一步的最小思路提示。',
        },
        {
          id: 'paper-reframe',
          label: '换个视角看题干条件',
          prompt: '不要直接给答案，请换一个更直观的角度帮我重新看清题干条件。',
        },
      ],
    };
  }
  if (path === '/papers' || path.startsWith('/papers/')) {
    return {
      id: 'papers',
      badge: '试卷',
      summary: '正在挑选、组卷或回看试卷',
      carryInChat: true,
      chips: [
        {
          id: 'papers-first-slip',
          label: '给我讲清最早走偏的一步',
          prompt: '结合我最近完成的试卷，帮我讲清失分最集中的第一步原因。',
        },
        {
          id: 'papers-micro',
          label: '针对薄弱点出一套微卷',
          prompt: '请针对我最近的薄弱知识点，帮我组一套 15 分钟内可完成的聚焦微卷。',
        },
        {
          id: 'papers-pace',
          label: '规划近期刷题节奏',
          prompt: '结合我的考试范围，帮我规划接下来几天的整卷与专项练习节奏。',
        },
      ],
    };
  }
  if (path === '/me/memory') {
    return {
      id: 'memory',
      badge: '记忆网络',
      summary: '正在查看同伴对你的理解与长期规则',
      carryInChat: true,
      chips: [
        {
          id: 'memory-style',
          label: '更新目标与同伴风格',
          prompt: '我想更新我的学习目标、每日时间安排或同伴的讲解风格，请一步步和我确认。',
        },
        {
          id: 'memory-directive',
          label: '写一条新的长期嘱托',
          prompt: '帮我起草一条给同伴的长期学习规则，先给我看确认卡再保存。',
        },
        {
          id: 'memory-audit',
          label: '核对同伴对我的判断',
          prompt: '请帮我梳理目前你对我掌握度最不确定的 2 个知识点，让我核对是否准确。',
        },
      ],
    };
  }
  if (path === '/me') {
    return {
      id: 'me',
      badge: '我',
      summary: '正在查看目标、学情进展与学习偏好',
      carryInChat: true,
      chips: [
        {
          id: 'me-style',
          label: '更新目标与同伴风格',
          prompt: '我想更新我的学习目标、每日时间安排或同伴的讲解风格，请一步步和我确认。',
        },
        {
          id: 'me-progress',
          label: '直白解读我的学情进展',
          prompt: '结合我最近的掌握度与对账记录，直白告诉我哪些稳了、哪些还不确定。',
        },
        {
          id: 'me-directive',
          label: '写一条新的长期嘱托',
          prompt: '帮我起草一条给同伴的长期学习规则，先给我看确认卡再保存。',
        },
      ],
    };
  }
  if (
    path === '/materials' || path.startsWith('/materials/') || path === '/intake' || path === '/notes'
  ) {
    const isSaved = SAVED_MATERIAL_RE.test(path);
    return {
      id: isSaved ? 'materials-saved' : 'materials',
      badge: isSaved ? '已存材料' : params.get('tab') === 'graph' ? '概念中心' : '材料',
      summary: isSaved ? '正在查看已保存原件（未授权内容不会自动带入）' : '正在浏览材料库、笔记与知识点',
      carryInChat: !isSaved,
      chips: [
        {
          id: 'materials-micro-paper',
          label: '针对薄弱点出一套微卷',
          prompt: '请针对我最近的薄弱知识点，帮我组一套 3–5 题的聚焦微卷。',
        },
        {
          id: 'materials-textbook',
          label: '从材料写一章活教材',
          prompt: '请结合我已授权的学习材料，帮我起草一章结构清晰的活教材讲义。',
        },
        {
          id: 'materials-connect',
          label: '串联核心概念与易错点',
          prompt: '帮我把这组材料里的核心概念、适用条件和易错点串成一条主线。',
        },
      ],
    };
  }
  const fallbackBadge = pageLabel?.trim() || '当前页面';
  return {
    id: 'general',
    badge: fallbackBadge,
    summary: `正在浏览「${fallbackBadge}」，随时可与同伴协作`,
    carryInChat: true,
    chips: [
      {
        id: 'general-next',
        label: '帮我理清下一步',
        prompt: '结合我当前的学习状态，告诉我现在最值得先做的下一步是什么。',
      },
      {
        id: 'general-micro-paper',
        label: '针对薄弱点出一套微卷',
        prompt: '请针对我最近的薄弱知识点，帮我组一套简短的聚焦练习。',
      },
    ],
  };
}

export function invokeCopilotFromOmnibox(options: {
  readonly route?: string | undefined;
  readonly pageLabel?: string | undefined;
  readonly prompt?: string | undefined;
}): void {
  if (isAuthRequired()) return;
  const effectiveRoute = options.route
    ?? (typeof location !== 'undefined' ? location.pathname + location.search : '/today');
  const trimmedPrompt = options.prompt?.trim();
  if (isCompanionRoute(effectiveRoute)) {
    focusCompanionComposer({ target: 'page', ...(trimmedPrompt ? { prompt: trimmedPrompt } : {}) });
    return;
  }
  const classroom = classroomRoomIdentity(effectiveRoute);
  if (classroom) {
    if (!classroom.isPrint) focusClassroomCopilot(trimmedPrompt ? { prompt: trimmedPrompt } : undefined);
    return;
  }
  if (trimmedPrompt) {
    const ctx = resolveCopilotRouteContext(effectiveRoute, options.pageLabel);
    setPendingCompanionDraft({
      title: options.pageLabel?.trim() || ctx.badge,
      topic: effectiveRoute,
      draft: trimmedPrompt,
      direct: true,
    });
  }
  openDeskLens('companion');
}
