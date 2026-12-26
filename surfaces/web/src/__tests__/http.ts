import { vi } from 'vitest';

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

export const watermarked = (body: unknown, status = 200, watermark = '0') =>
  json(body, status, { 'X-Deletion-Watermark': watermark });

export const lifecycle = (watermark = '0') => watermarked({ watermark, tombstones: [] }, 200, watermark);

export type Reply = (url: string, init: RequestInit | undefined) => Response | Promise<Response>;

export function mockFetch(reply: Reply) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, init });
    return reply(url, init);
  });
  return calls;
}

export function mockPosts<Body = Record<string, unknown>>(
  endpoint: string, respond: (count: number) => ReturnType<Reply>, fallback: Reply = () => json({}),
) {
  const posts: Body[] = [];
  mockFetch((url, init) => {
    if (!url.endsWith(endpoint) || init?.method !== 'POST') return fallback(url, init);
    posts.push(JSON.parse(String(init.body)));
    return respond(posts.length);
  });
  return posts;
}
