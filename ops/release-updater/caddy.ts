import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { caddyfileFor } from './state.ts';
import { assertReleaseId, ReleaseError, sha256 } from './manifest.ts';

export type CaddyTarget = { commitSha: string; releaseId: string; releaseDir: string; port: number; indexHtmlSha256?: string | undefined };
const caddyBinary = process.env.MANGEKYO_CADDY_BINARY || '/opt/homebrew/bin/caddy';

const siteAddress = (origin: string) => {
  const url = new URL(origin);
  const port = url.port || '80';
  return url.hostname === '127.0.0.1' ? `${url.protocol}//127.0.0.1:${port}, ${url.protocol}//localhost:${port}, ${url.protocol}//[::1]:${port}` : origin;
};
const template = (store: string, origin: string, admin: string, target: CaddyTarget) => `{
	admin ${admin}
	auto_https off
}
${siteAddress(origin)} {
	bind 127.0.0.1 [::1]
	header X-Mangekyo-Web-Commit ${target.commitSha}
	handle /assets/* {
		root * "${store}/assets-${target.releaseId}"
		header X-Content-Type-Options nosniff
		header Referrer-Policy no-referrer
		file_server
	}
	@shellRequest {
		method GET
		path /offline-shell.js
	}
	handle @shellRequest {
		reverse_proxy 127.0.0.1:${target.port} {
			header_up Host {http.request.hostport}
			@existingShell status 200
			handle_response @existingShell {
				header Cache-Control no-cache
				copy_response_headers {
					include Content-Security-Policy X-Content-Type-Options Referrer-Policy
				}
				root * "${target.releaseDir}/surfaces/web/dist"
				file_server
			}
		}
	}
	@pageRequest {
		method GET
		not path /api /api/*
	}
	handle @pageRequest {
		reverse_proxy 127.0.0.1:${target.port} {
			header_up Host {http.request.hostport}
			@spaHtml {
				status 200
				header Content-Type text/html*
			}
			handle_response @spaHtml {
				header Cache-Control no-cache
				copy_response_headers {
					include Content-Security-Policy X-Content-Type-Options Referrer-Policy
				}
				root * "${target.releaseDir}/surfaces/web/dist"
				rewrite * /index.html
				file_server
			}
		}
	}
	handle {
		reverse_proxy 127.0.0.1:${target.port} {
			header_up Host {http.request.hostport}
		}
	}
}
`;

function replaceAllExact(source: string, pattern: RegExp, replacement: string, label: string) {
  const matches = source.match(pattern);
  if (!matches) throw new ReleaseError('caddy_config_unrecognized', `当前 Caddyfile 中找不到${label}。`);
  return source.replace(pattern, replacement);
}

/** Render the next config from the active one when it follows the release layout, else from the canonical template. */
export async function renderCaddyfile(input: {
  store: string; origin: string; admin: string; target: CaddyTarget;
  active: { commitSha: string; releaseId: string; port: number } | null;
}): Promise<string> {
  assertReleaseId(input.target.releaseId);
  const current = await fs.readFile(caddyfileFor(input.store), 'utf8').catch(() => null);
  if (!current || !input.active) return template(input.store, input.origin, input.admin, input.target);
  try {
    return replaceAllExact(
      replaceAllExact(
        replaceAllExact(current, new RegExp(`assets-${input.active.releaseId.replaceAll('+', '\\+')}`, 'g'), `assets-${input.target.releaseId}`, '资产桥'),
        new RegExp(`releases/${input.active.commitSha}`, 'g'), `releases/${input.target.commitSha}`, '发布目录'),
      /header X-Mangekyo-Web-Commit [0-9a-f]{40}/g, `header X-Mangekyo-Web-Commit ${input.target.commitSha}`, '版本标识')
      .replaceAll(`reverse_proxy 127.0.0.1:${input.active.port}`, `reverse_proxy 127.0.0.1:${input.target.port}`);
  } catch {
    return template(input.store, input.origin, input.admin, input.target);
  }
}

const run = (args: string[]) => {
  const result = spawnSync(caddyBinary, args, { encoding: 'utf8' });
  if (result.status !== 0) throw new ReleaseError('caddy_command_failed', `caddy ${args[0]} 失败：${(result.stderr || result.stdout).trim().slice(0, 300)}`);
};

export async function stagePendingConfig(store: string, content: string) {
  const pending = caddyfileFor(store) + `.pending-${randomUUID().slice(0, 8)}`;
  await fs.writeFile(pending, content, { mode: 0o600 });
  run(['validate', '--config', pending, '--adapter', 'caddyfile']);
  return pending;
}

/** reload → atomic rename → probe: disk and memory never disagree for more than the rename. */
/**
 * reload → atomic rename → probe. `backup=false` is for restoring the previous config after a failed
 * switch: the backup written during the forward switch must survive untouched.
 */
export async function activateConfig(store: string, pending: string, admin: string, target: CaddyTarget, origin: string,
  onSwitched: () => void = () => undefined, probe: { commitSha: string; releaseId: string | null } = target, backup = true) {
  const active = caddyfileFor(store);
  if (backup) {
    assertReleaseId(target.releaseId);
    if (existsSync(active)) await fs.copyFile(active, path.join(store, `Caddyfile.rollback-${target.releaseId}`));
  }
  run(['reload', '--address', admin, '--config', pending, '--adapter', 'caddyfile']);
  await fs.rename(pending, active);
  await fs.chmod(active, 0o600);
  onSwitched();
  const read = async (route: string) => {
    const res = await fetch(origin + route, { signal: AbortSignal.timeout(5000), headers: { 'cache-control': 'no-cache' } });
    const bytes = Buffer.from(await res.arrayBuffer());
    let body: unknown = {};
    try { body = JSON.parse(bytes.toString('utf8') || '{}') as unknown; } catch { /* html */ }
    return { status: res.status, commit: res.headers.get('x-mangekyo-web-commit'), bytes, body };
  };
  const page = await read('/today');
  const version = await read('/api/system/version');
  const byRoute = version.status === 200 && (version.body as { commitSha?: string })?.commitSha === probe.commitSha &&
    (probe.releaseId === null || (version.body as { releaseId?: string })?.releaseId === probe.releaseId);
  const byBytes = target.indexHtmlSha256 !== undefined && sha256(page.bytes) === target.indexHtmlSha256;
  if (page.status !== 200 || page.commit !== probe.commitSha || !(byRoute || byBytes)) {
    const summary = {
      page: { status: page.status, commit: page.commit, bytes: page.bytes.length, sha256: sha256(page.bytes).slice(0, 12) },
      version: { status: version.status, commit: version.commit, body: version.body },
    };
    throw new ReleaseError('switch_probe_failed', `切换后探针不符：${JSON.stringify(summary)}`);
  }
  return { page, version: { status: version.status, commit: version.commit } };
}
