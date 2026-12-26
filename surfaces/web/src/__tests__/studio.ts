import { vi } from 'vitest';
import type { StudioProjectView } from '../studio-critique/StudioCritiquePanels';
import type { StudioProjectKind } from '../studio-critique/studio-kinds';
import { json, type Reply } from './http';

export type ProjectFixture = StudioProjectView & { kind: StudioProjectKind };

export const makeProject = (patch: Partial<ProjectFixture> = {}): ProjectFixture => ({
  rev: 3, id: 'p1', title: '排序作品', kind: 'essay', stage: 'draft',
  brief: { goal: '主目标' }, spine: { thesisOrGoal: '核心主线', structureNodes: ['点一', '点二'] },
  drafts: [{ version: 0, body: '第一段正文。', annotations: [] }],
  activeLens: null, summaryMarkdown: '摘要', allowedNextLayers: ['macro'], latestDiff: null,
  ...patch,
});

export const makeEcho = (noteId: string, topic: string, rev = 1, prompt = topic) => ({
  sourceKind: 'open_question' as const, purpose: ['curiosity'] as const, noteId, rev, topic, prompt,
});

export type ProjectWrite = (body: Record<string, unknown>) => Response | Promise<Response>;

export function studioServer(
  projects: ProjectFixture[], echo: ReturnType<typeof makeEcho> | null = null, notes: object[] = [],
) {
  const read = vi.fn<() => Response | Promise<Response>>();
  const dismiss = vi.fn<() => Response | Promise<Response>>();
  const save = vi.fn<ProjectWrite>(() => json({ state: 'done' }, 201));
  const edit = vi.fn<ProjectWrite>(() => json({}, 405));
  const respond: Reply = (url, init) => {
    const post = init?.method === 'POST';
    if (url.endsWith('/studio-critique/projects')) {
      return post ? edit(JSON.parse(String(init.body))) : json({ projects: server.projects });
    }
    if (url.includes('/curiosity/wilderness?') && !post) return read();
    if (url.endsWith('/curiosity/echo/dismiss') && post) return dismiss();
    if (url.endsWith('/me/open-questions') && post) return save(JSON.parse(String(init.body)));
    return json({});
  };
  const server = { projects, echo, dismiss, read, save, edit, respond };
  read.mockImplementation(() => json({ notes, echo: server.echo }));
  return server;
}
