#!/usr/bin/env node

import { Command } from 'commander';
import { ENGRAM_VERSION } from './version.js';
import { autoLoadEngramEnv } from './config/load-env-file.js';

const program = new Command('engram')
  .version(ENGRAM_VERSION)
  .description('AI-native persistent memory system');

// H3: Shared MCP startup function — single source of truth
async function startMcpServer() {
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { loadConfig } = await import('./config/index.js');
  const { createEngramServer } = await import('./server.js');

  const config = loadConfig();
  const engram = createEngramServer(config);
  const transport = new StdioServerTransport();
  await engram.mcpServer.connect(transport);

  console.error(`Engram MCP server running (data: ${config.dataDir})`);

  const shutdown = async () => {
    await engram.mcpServer.close();
    engram.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function handleFatal(err: unknown): never {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`engram error: ${msg}\n`);
  if (process.env['DEBUG'] && err instanceof Error && err.stack) {
    process.stderr.write(`${err.stack}\n`);
  }
  process.exit(1);
}

// Detect: piped stdin with no args → MCP server, otherwise CLI
const isMcpMode = !process.stdin.isTTY && process.argv.length <= 2;

if (isMcpMode) {
  autoLoadEngramEnv();
  startMcpServer().catch(handleFatal);
} else {
  // The wizard may configure a different directory. Loading the old file into
  // process.env here would override the user's choice with the previous values.
  program.hook('preAction', (_, command) => {
    if (command.name() !== 'onboard') autoLoadEngramEnv();
  });
  const { registerCLICommands } = await import('./cli/index.js');
  registerCLICommands(program);

  program
    .command('mcp')
    .description('Start MCP server on stdio (for MCP client configs)')
    .action(startMcpServer);

  await program.parseAsync().catch(handleFatal);
}
