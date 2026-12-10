// `npm run desktop` entry. Run under plain Node, `require('electron')` returns
// the path to the Electron binary; we spawn it on the repo root with
// ELECTRON_RUN_AS_NODE cleared. Some terminals (VS Code tasks, agent
// harnesses) export that variable, and with it set the binary runs main.cjs as
// a bare Node script and dies on `Cannot find module 'electron'`.
'use strict';
const path = require('path');
const { spawn } = require('child_process');

const electronBinary = require('electron');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronBinary, [path.resolve(__dirname, '..'), ...process.argv.slice(2)], {
  stdio: 'inherit',
  env,
  windowsHide: false,
});
child.on('exit', (code) => process.exit(code ?? 0));
