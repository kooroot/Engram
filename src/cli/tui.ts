import React from 'react';
import { render } from 'ink';
import type { EngramCore } from '../service.js';
import { App } from '../tui/index.js';

export async function runTui(core: EngramCore): Promise<void> {
  if (!process.stdout.isTTY) {
    console.error('Interactive usage requires a TTY. Use `engram usage --plain` in scripts and pipes.');
    process.exit(1);
  }
  const app = render(React.createElement(App, { core }), {
    exitOnCtrlC: false, // App handles ctrl-c
  });
  await app.waitUntilExit();
}
