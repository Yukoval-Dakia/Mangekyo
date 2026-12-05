import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { connectorOAuthCallbackPaths, createDefaultConnectorRegistry } from './connectors.ts';
import {
  compilePattern, createStudioRouteKit, isRequestError, readJsonBody, requestError, sendJson,
  type RoutePack,
} from './endpoint-kit.ts';
import { createLocalSpaHttpServer } from './http-kit.ts';
import { ulidPattern } from './identity.ts';

export { compilePattern, readJsonBody, sendJson, ulidPattern };

const defaultWebDistRoot = fileURLToPath(new URL('../../surfaces/web/dist/', import.meta.url));
/** Managed container slots serve their own immutable web bytes; unmanaged dev keeps the checkout dist. */
export const studioWebDistRoot = process.env.MANGEKYO_RELEASE_DIR
  ? fileURLToPath(new URL('surfaces/web/dist/', `file://${process.env.MANGEKYO_RELEASE_DIR.replace(/\/+$/, '')}/`))
  : defaultWebDistRoot;
export const studioSpaPages = new Set([
  '/', '/today', '/onboarding', '/papers', '/papers/new', '/papers/issued', '/workbook', '/plan',
  '/notes', '/review', '/intake', '/materials', '/materials/workspace', '/textbooks', '/textbooks/page',
  '/materials/riding', '/practice/riding', '/companion', '/me', '/classroom', '/inbox', '/me/memory',
  '/classroom/first45', '/classroom/session', '/memorize', '/memorize/session',
]);
export const studioSpaPageRegex = new RegExp(
  `^/(?:(?:classroom|papers)/${ulidPattern}(?:/print)?|materials/(?:saved|records)/${ulidPattern})$`,
);

export type HostCoreHttpOptions = {
  readonly port: number;
  readonly routePacks: readonly RoutePack[];
  readonly registerServices?: () => void;
  readonly allowedHostsEnv?: string | undefined;
  readonly webDistRoot?: string;
  readonly spaPages?: ReadonlySet<string>;
  readonly spaPageRegex?: RegExp;
  readonly oauthCallbackPath?: string;
  readonly oauthCallbackPaths?: readonly string[];
  readonly customErrorResponse?: (error: unknown) => { readonly status: number; readonly body: unknown } | undefined;
  readonly isExpectedRequestError?: (error: unknown) =>
    | { readonly status: number; readonly message: string; readonly responseCode?: string }
    | undefined;
  readonly beforeRoutes?: (req: IncomingMessage, res: ServerResponse, path: string, method: string | undefined) => Promise<boolean>;
};

export function createHostCoreHttp(options: HostCoreHttpOptions) {
  options.registerServices?.();
  const kit = createStudioRouteKit([]);
  for (const pack of options.routePacks) pack(kit);

  return createLocalSpaHttpServer({
    port: options.port,
    allowedHostsEnv: options.allowedHostsEnv ?? process.env.MANGEKYO_ALLOWED_HOSTS,
    webDistRoot: options.webDistRoot ?? studioWebDistRoot,
    spaPages: options.spaPages ?? studioSpaPages,
    spaPageRegex: options.spaPageRegex ?? studioSpaPageRegex,
    ...(options.oauthCallbackPath ? { oauthCallbackPath: options.oauthCallbackPath } : {}),
    oauthCallbackPaths: options.oauthCallbackPaths ?? connectorOAuthCallbackPaths(createDefaultConnectorRegistry()),
    oauthCallbackPattern: /^\/api\/connectors\/[a-z0-9_-]+\/oauth\/callback$/,
    routes: kit.routes,
    makeError: requestError,
    ...(options.customErrorResponse ? { customErrorResponse: options.customErrorResponse } : {}),
    isExpectedRequestError: error =>
      (isRequestError(error)
        ? { status: error.status, message: error.message, ...(error.responseCode && { responseCode: error.responseCode }) }
        : undefined) ?? options.isExpectedRequestError?.(error),
    ...(options.beforeRoutes ? { beforeRoutes: options.beforeRoutes } : {}),
  });
}
