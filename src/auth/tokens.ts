/**
 * Per-agent token & OAuth client configuration (`~/.engram/tokens.yaml`) and
 * timing-safe `CallerResolver` (plan §3.1, §4.1, Phase 2).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { CallerContext } from '../policy/index.js';

const scopeString = z.string().min(1).max(64).regex(/^(\*|[a-zA-Z0-9_\-.:]+\*?)$/);

const TokenEntrySchema = z.object({
  token: z.string().min(1).optional(),
  token_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  agent_id: z.string().min(1).max(128),
  role: z.string().max(64).optional(),
  default_namespace: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_.:-]+$/).optional(),
  read_scopes: z.array(scopeString).default(['global']),
  write_scopes: z.array(scopeString).default([]),
}).strict().refine(v => Boolean(v.token || v.token_sha256), {
  message: 'Each token entry must specify either `token` or `token_sha256`',
});

const OAuthClientSchema = z.object({
  client_id: z.string().min(1).max(128),
  client_secret: z.string().min(1).optional(),
  client_secret_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  redirect_uris: z.array(z.string().url()).default([]),
  agent_id: z.string().min(1).max(128),
  role: z.string().max(64).optional(),
  default_namespace: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_.:-]+$/).optional(),
  read_scopes: z.array(scopeString).default(['global']),
  write_scopes: z.array(scopeString).default([]),
}).strict();

export const TokensFileSchema = z.object({
  tokens: z.array(TokenEntrySchema).default([]),
  oauth_clients: z.array(OAuthClientSchema).default([]),
}).strict().refine(v => v.tokens.length > 0 || v.oauth_clients.length > 0, {
  message: 'tokens.yaml must contain at least one token or OAuth client',
});

export type TokenEntryConfig = z.infer<typeof TokenEntrySchema>;
export type OAuthClientConfig = z.infer<typeof OAuthClientSchema>;
export type TokensFileConfig = z.infer<typeof TokensFileSchema>;

export function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function timingSafeDigestEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Resolve the path to `tokens.yaml` if one exists (or if explicitly configured).
 */
export function resolveTokensFilePath(dataDir?: string, explicitPath?: string): string | null {
  if (explicitPath) return explicitPath;
  if (process.env['ENGRAM_TOKENS_FILE']) return process.env['ENGRAM_TOKENS_FILE'];

  const candidates: string[] = [];
  if (dataDir) candidates.push(path.join(dataDir, 'tokens.yaml'));
  const homeDefault = path.join(os.homedir(), '.engram', 'tokens.yaml');
  if (!candidates.includes(homeDefault)) candidates.push(homeDefault);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function loadTokensFile(filePath: string): TokensFileConfig {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('tokens.yaml must be a regular file');
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      throw new Error('tokens.yaml must be private (run chmod 600)');
    }
    return TokensFileSchema.parse(parseYaml(fs.readFileSync(fd, 'utf8')) ?? {});
  } finally {
    fs.closeSync(fd);
  }
}

interface CompiledToken {
  digest: Buffer;
  caller: CallerContext;
  allowHeaderAgentOverride: boolean;
}

export interface CallerResolverOptions {
  defaultNamespace: string;
  /** Legacy static API tokens (`ENGRAM_API_TOKEN` or `opts.authTokens`). */
  legacyTokens?: ReadonlyArray<string>;
  /** Parsed `tokens.yaml` configuration (takes precedence over loading from disk). */
  tokensConfig?: TokensFileConfig;
  /** Optional dynamic token lookup (used by OAuth 2.1 issued access tokens). */
  resolveDynamicToken?: (token: string) => CallerContext | null;
  /** True when OAuth 2.1 Dynamic Client Registration is enabled (requires auth even without static tokens). */
  oauthDynamicRegistration?: boolean;
}

/**
 * Resolves incoming HTTP/MCP Bearer tokens into a typed `CallerContext`.
 * Supports three credential sources simultaneously:
 *   1. OAuth 2.1 access tokens issued by `/token`
 *   2. Per-agent scoped tokens from `~/.engram/tokens.yaml`
 *   3. `ENGRAM_API_TOKEN` wildcard credentials for simple single-tenant deployments
 */
export class CallerResolver {
  private readonly compiledTokens: CompiledToken[] = [];
  private readonly oauthClients: OAuthClientConfig[] = [];
  private readonly defaultNamespace: string;
  private readonly resolveDynamicToken?: (token: string) => CallerContext | null;
  private readonly oauthDynamicRegistration: boolean;

  constructor(opts: CallerResolverOptions) {
    this.defaultNamespace = opts.defaultNamespace;
    this.resolveDynamicToken = opts.resolveDynamicToken;
    this.oauthDynamicRegistration = Boolean(opts.oauthDynamicRegistration);

    if (opts.tokensConfig) {
      for (const entry of opts.tokensConfig.tokens) {
        const digest = entry.token_sha256
          ? Buffer.from(entry.token_sha256, 'hex')
          : sha256Digest(entry.token!);
        this.compiledTokens.push({
          digest,
          caller: {
            agentId: entry.agent_id,
            role: entry.role,
            defaultNamespace: entry.default_namespace ?? opts.defaultNamespace,
            readScopes: entry.read_scopes,
            writeScopes: entry.write_scopes,
          },
          allowHeaderAgentOverride: false,
        });
      }
      this.oauthClients.push(...opts.tokensConfig.oauth_clients);
    }

    if (opts.legacyTokens) {
      for (const tok of opts.legacyTokens) {
        if (!tok) continue;
        this.compiledTokens.push({
          digest: sha256Digest(tok),
          caller: {
            agentId: 'api-token',
            defaultNamespace: opts.defaultNamespace,
            readScopes: ['*'],
            writeScopes: ['*'],
          },
          allowHeaderAgentOverride: true,
        });
      }
    }
  }

  /** True if any authentication mechanism is configured. */
  get isAuthRequired(): boolean {
    return this.compiledTokens.length > 0
      || this.oauthClients.length > 0
      || this.oauthDynamicRegistration;
  }

  get configuredOAuthClients(): ReadonlyArray<OAuthClientConfig> {
    return this.oauthClients;
  }

  get tokenCount(): number {
    return this.compiledTokens.length;
  }

  /**
   * Resolve a Bearer token string + optional request headers into a `CallerContext`.
   * Returns `null` when the token is invalid.
   */
  resolveBearer(
    token: string,
    headers: {
      agentId?: string;
      role?: string;
      taskId?: string;
      namespace?: string;
    } = {},
  ): CallerContext | null {
    // 1. OAuth 2.1 access tokens
    if (this.resolveDynamicToken) {
      const dynamic = this.resolveDynamicToken(token);
      if (dynamic) {
        return {
          ...dynamic,
          defaultNamespace: headers.namespace ?? dynamic.defaultNamespace,
          taskId: headers.taskId ?? dynamic.taskId,
        };
      }
    }

    // 2. Static tokens (`tokens.yaml` + legacy `ENGRAM_API_TOKEN`)
    const providedDigest = sha256Digest(token);
    for (const entry of this.compiledTokens) {
      if (timingSafeDigestEqual(entry.digest, providedDigest)) {
        return {
          ...entry.caller,
          defaultNamespace: headers.namespace ?? entry.caller.defaultNamespace,
          agentId: entry.allowHeaderAgentOverride && headers.agentId
            ? headers.agentId
            : entry.caller.agentId,
          role: entry.allowHeaderAgentOverride && headers.role
            ? headers.role
            : entry.caller.role,
          taskId: headers.taskId ?? entry.caller.taskId,
        };
      }
    }

    return null;
  }

  /** Caller used when auth is disabled (local/dev unauthenticated server). */
  anonymousCaller(headers: {
    agentId?: string;
    role?: string;
    taskId?: string;
    namespace?: string;
  } = {}): CallerContext {
    return {
      agentId: headers.agentId || 'http-anonymous',
      role: headers.role,
      taskId: headers.taskId,
      defaultNamespace: headers.namespace ?? this.defaultNamespace,
      readScopes: ['*'],
      writeScopes: ['*'],
    };
  }
}
