import type { EngramCore } from '../service.js';
import { authorizeCaller, scopeAllowed, type CallerContext, type PolicyHookService } from '../policy/index.js';
import type { Context } from 'hono';

export type AppEnv = {
  Variables: {
    caller: CallerContext;
    authVerified: boolean;
  };
};

export function safeInt(val: string | undefined, fallback: number): number {
  if (val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** M3: robustly parse env var as positive number with fallback */
export function envInt(name: string, fallback: number, env = process.env): number {
  return safeInt(env[name], fallback);
}

export function validateNamespace(ns: string): boolean {
  return /^[a-zA-Z0-9_\-.:]+$/.test(ns) && ns.length >= 1 && ns.length <= 64;
}

function parseAllowlist(raw: string | undefined): Set<string> | null {
  if (!raw) return null;
  const list = raw.split(',').map(s => s.trim()).filter(Boolean);
  return list.length > 0 ? new Set(list) : null;
}

export function createRouteContext(defaultCore: EngramCore, policy: PolicyHookService, allowPerRequest: boolean, env = process.env) {
  const namespaceAllowlist = parseAllowlist(env['ENGRAM_NAMESPACE_ALLOWLIST']);
  namespaceAllowlist?.add(defaultCore.config.namespace);
  const allowed = namespaceAllowlist ? [...namespaceAllowlist] : null;
  if (allowed?.some(ns => !validateNamespace(ns))) throw new Error('Invalid namespace in ENGRAM_NAMESPACE_ALLOWLIST');

  // Apply the same deployment boundary to MCP, REST and explicit read_scopes.
  // Intersecting with each grant keeps a read-only credential read-only.
  function restrictCaller(caller: CallerContext): CallerContext {
    if (!allowed) return caller;
    return {
      ...caller,
      readScopes: allowed.filter(ns => scopeAllowed(caller.readScopes, ns)),
      writeScopes: allowed.filter(ns => scopeAllowed(caller.writeScopes, ns)),
    };
  }

  function getScopedCore(ns: string): EngramCore {
    if (!ns || ns === defaultCore.config.namespace) return defaultCore;
    if (!validateNamespace(ns)) {
      throw new Error('Invalid namespace format');
    }
    if (namespaceAllowlist && !namespaceAllowlist.has(ns)) {
      throw new Error(`Namespace '${ns}' is not in the allowlist`);
    }
    return defaultCore.forNamespace(ns);
  }

  /** Resolve which EngramCore to use for a REST request */
  function resolveCore(c: Context<AppEnv>, bodyNamespace?: string): EngramCore {
    if (!allowPerRequest) return defaultCore;
    const caller = c.get('caller');
    const requested = bodyNamespace
      ?? c.req.query('namespace')
      ?? c.req.header('x-engram-namespace')
      ?? caller.defaultNamespace;
    if (!requested || requested === defaultCore.config.namespace) {
      return defaultCore;
    }
    return getScopedCore(requested);
  }

  async function authorizeReadNamespace(c: Context<AppEnv>, tool: string, namespace: string): Promise<void> {
    const caller = c.get('caller');
    await authorizeCaller(policy, caller, tool, { namespace });
  }

  return {
    defaultCore, policy, getScopedCore, resolveCore, authorizeReadNamespace, restrictCaller,
    maxContextBytes: envInt('ENGRAM_CONTEXT_MAX_BYTES', 64_000, env),
    maxMutateBytes: envInt('ENGRAM_MUTATE_MAX_BYTES', 512_000, env),
    maxImportBytes: envInt('ENGRAM_IMPORT_MAX_BYTES', 16 * 1024 * 1024, env),
  };
}

export type RouteContext = ReturnType<typeof createRouteContext>;
