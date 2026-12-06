import type { ExternalSourceVerifyOutcome, JsonObject } from '@mangekyo/kernel';
import type { CredentialVault } from './credential-vault.ts';

export interface ConnectorFieldSchema {
  readonly key: string;
  readonly label: string;
  readonly type: 'text' | 'secret' | 'url' | 'select' | 'boolean';
  readonly required?: boolean;
  readonly placeholder?: string;
  readonly options?: readonly { readonly value: string; readonly label: string }[];
}

export interface ConnectorDescriptor {
  readonly id: string;
  readonly kind: 'source' | 'ocr' | 'search' | 'mcp';
  readonly label: string;
  readonly description: string;
  readonly authModes: readonly ('oauth_pkce' | 'oauth_client' | 'api_key' | 'none')[];
  readonly configSchema: readonly ConnectorFieldSchema[];
  readonly legacyRoutePrefix?: string;
  readonly readToolAlias?: string;
}

export interface ConnectorFetchedBlock {
  readonly id: string;
  readonly parentId: string | null;
  readonly text: string;
  readonly body: JsonObject;
}

export interface ConnectorFetchedSource {
  readonly resourceId: string;
  readonly title: string;
  readonly lastEditedTime: string;
  readonly blocks: readonly ConnectorFetchedBlock[];
  readonly metadata?: JsonObject;
}

export interface ConnectorRoot {
  readonly kind: string;
  readonly id: string;
}

export interface ConnectorConfirmParams {
  readonly remote?: string;
  readonly root: ConnectorRoot;
  readonly resourceId: string;
  readonly authorize: () => Promise<unknown>;
  readonly signal?: AbortSignal;
}

export interface ConnectorFetchParams {
  readonly remote?: string;
  readonly root: ConnectorRoot;
  readonly resourceId?: string;
  readonly since?: { readonly resourceId: string; readonly lastEditedTime: string };
  readonly authorize: () => Promise<unknown>;
  readonly signal?: AbortSignal;
}

export interface SourceConnector {
  readonly descriptor: ConnectorDescriptor;
  readonly vault: CredentialVault;
  getAuthStatus(hostHeader?: string): Promise<Record<string, unknown>>;
  saveConfig?(input: Record<string, unknown>, hostHeader?: string): Promise<Record<string, unknown>>;
  startOAuth?(mode: string, hostHeader: string | undefined, binder?: string, callbackPath?: string): Promise<{ readonly authorizeUrl: string; readonly redirectUri: string }>;
  completeOAuth?(
    params: URLSearchParams,
    binder: string,
    hostHeader: string | undefined,
    beforeConnect: (mode: string) => Promise<void>,
    callbackPath?: string,
  ): Promise<{ readonly ok: true; readonly mode: string } | { readonly ok: false; readonly reason: string }>;
  disconnect?(
    mode: string,
    clearLocal: (mode: string) => Promise<void>,
  ): Promise<{ readonly disconnected: true; readonly revision: string; readonly remoteRevoked: boolean }>;
  normalizeRoot?(input: unknown): ConnectorRoot;
  confirmResourceAccess?(params: ConnectorConfirmParams): Promise<ExternalSourceVerifyOutcome>;
  fetchSelectionResources?(params: ConnectorFetchParams): Promise<readonly ConnectorFetchedSource[]>;
  hasActiveRemote(): boolean;
  activeGrantId?(remote?: string): string | undefined;
}
