import os from 'node:os';
import path from 'node:path';
import { ConfigSchema, type Config } from './schema.js';
import { readEngramEnv } from './load-env-file.js';
import { LOCAL_DIMENSION, LOCAL_MODEL } from '../embeddings/local.js';

export type { Config };

export interface ConfigOverrides {
  dataDir?: Config['dataDir'];
  dbFilename?: Config['dbFilename'];
  vecDbFilename?: Config['vecDbFilename'];
  namespace?: Config['namespace'];
  cache?: Partial<Config['cache']>;
  embedding?: Partial<Config['embedding']>;
  maintenance?: Partial<Config['maintenance']>;
  dedup?: Partial<Config['dedup']>;
}

/**
 * Precedence (highest → lowest): explicit overrides > environment > selected engram.env > defaults.
 * Programmatic overrides must win so request-scoped settings (e.g., namespace
 * per REST request) aren't clobbered by ambient environment variables.
 * Read only the selected data directory's file without changing process.env.
 */
export function loadConfig(overrides: ConfigOverrides = {}): Config {
  const env = readEngramEnv(overrides.dataDir);
  const explicitDataDir = overrides.dataDir ?? env['ENGRAM_DATA_DIR'];
  const embeddingProvider = overrides.embedding?.provider ?? env['ENGRAM_EMBEDDING_PROVIDER'];
  const explicitDimension = overrides.embedding?.dimension
    ?? (env['ENGRAM_EMBEDDING_DIMENSION'] ? Number(env['ENGRAM_EMBEDDING_DIMENSION']) : undefined);

  const raw = {
    dataDir: explicitDataDir ?? path.join(os.homedir(), '.engram'),
    dbFilename: overrides.dbFilename ?? env['ENGRAM_DB_FILENAME'],
    vecDbFilename: overrides.vecDbFilename ?? env['ENGRAM_VEC_DB_FILENAME'],
    namespace: overrides.namespace ?? env['ENGRAM_NAMESPACE'],
    cache: overrides.cache,
    embedding: {
      provider: embeddingProvider,
      // storage-16: Ollama's default nomic-embed-text produces 768-dim vectors,
      // not OpenAI's 1536-dim default.
      dimension: embeddingProvider === 'local' ? LOCAL_DIMENSION
        : explicitDimension ?? (embeddingProvider === 'ollama' ? 768 : undefined),
      model: embeddingProvider === 'local' ? LOCAL_MODEL : overrides.embedding?.model,
      apiKey: overrides.embedding?.apiKey ?? env['OPENAI_API_KEY'],
      baseUrl: overrides.embedding?.baseUrl ?? env['OPENAI_BASE_URL'],
      shellCmd: overrides.embedding?.shellCmd ?? env['ENGRAM_EMBEDDING_CMD'],
      shellTimeoutMs: overrides.embedding?.shellTimeoutMs
        ?? (env['ENGRAM_EMBEDDING_TIMEOUT_MS'] ? Number(env['ENGRAM_EMBEDDING_TIMEOUT_MS']) : undefined),
      ollamaUrl: overrides.embedding?.ollamaUrl ?? env['OLLAMA_URL'],
      ollamaModel: overrides.embedding?.ollamaModel ?? env['OLLAMA_MODEL'],
      openaiTimeoutMs: overrides.embedding?.openaiTimeoutMs
        ?? (env['ENGRAM_OPENAI_TIMEOUT_MS'] ? Number(env['ENGRAM_OPENAI_TIMEOUT_MS']) : undefined),
      openaiMaxRetries: overrides.embedding?.openaiMaxRetries
        ?? (env['ENGRAM_OPENAI_MAX_RETRIES'] ? Number(env['ENGRAM_OPENAI_MAX_RETRIES']) : undefined),
    },
    maintenance: {
      confidenceDecayFactor: overrides.maintenance?.confidenceDecayFactor,
      archiveConfidenceThreshold: overrides.maintenance?.archiveConfidenceThreshold,
      archiveInactiveDays: overrides.maintenance?.archiveInactiveDays,
      archiveGraceDays: overrides.maintenance?.archiveGraceDays,
      orphanGraceDays: overrides.maintenance?.orphanGraceDays,
      historyKeepVersions: overrides.maintenance?.historyKeepVersions
        ?? (env['ENGRAM_HISTORY_KEEP_VERSIONS'] ? Number(env['ENGRAM_HISTORY_KEEP_VERSIONS']) : undefined),
    },
    dedup: {
      semanticThreshold: overrides.dedup?.semanticThreshold
        ?? (env['ENGRAM_DEDUP_SEMANTIC_THRESHOLD']
          ? Number(env['ENGRAM_DEDUP_SEMANTIC_THRESHOLD'])
          : undefined),
    },
  };

  const parsed = ConfigSchema.parse(raw);
  if (parsed.dbFilename.toLowerCase() === parsed.vecDbFilename.toLowerCase()) {
    throw new Error('Main and vector database filenames must differ');
  }

  return {
    ...parsed,
    dataDir: path.isAbsolute(parsed.dataDir)
      ? parsed.dataDir
      : path.resolve(process.cwd(), parsed.dataDir),
  };
}
