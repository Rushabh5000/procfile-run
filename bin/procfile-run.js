#!/usr/bin/env node
'use strict';

const fs           = require('fs');
const path         = require('path');
const child_process = require('child_process');

const VERSION = '1.0.0';

// ─── ANSI palette (16 distinct colors for process labels) ─────────────────────
const isTTY    = process.stdout.isTTY;
const c        = (code, t) => isTTY ? `\x1b[${code}m${t}\x1b[0m` : t;
const bold     = t => c('1', t);
const dim      = t => c('2', t);
const red      = t => c('31', t);
const green    = t => c('32', t);
const yellow   = t => c('33', t);

const PROC_COLORS = [
  '36', '35', '33', '32', '34', '31', '96', '95', '93', '92', '94', '91',
  '36;1', '35;1', '33;1', '32;1'
];

function procColor(idx, t) {
  return isTTY ? `\x1b[${PROC_COLORS[idx % PROC_COLORS.length]}m${t}\x1b[0m` : t;
}

// ─── Procfile parser ───────────────────────────────────────────────────────────
function parseProcfile(content) {
  const procs = [];
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colon = trimmed.indexOf(':');
    if (colon === -1) continue;
    const name = trimmed.slice(0, colon).trim();
    const cmd  = trimmed.slice(colon + 1).trim();
    if (name && cmd) procs.push({ name, cmd });
  }
  return procs;
}

// ─── .env file loader ─────────────────────────────────────────────────────────
function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const env = {};
  for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let   val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    env[key] = val;
  }
  return env;
}

// ─── Shell-split a command string ─────────────────────────────────────────────
// Very basic: handles quoted args and space separation
function shellSplit(cmd) {
  const parts = [];
  let cur = '', inSingle = false, inDouble = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === "'" && !inDouble) { inSingle = !inSingle; }
    else if (ch === '"' && !inSingle) { inDouble = !inDouble; }
    else if (ch === ' ' && !inSingle && !inDouble) {
      if (cur) { parts.push(cur); cur = ''; }
    } else { cur += ch; }
  }
  if (cur) parts.push(cur);
  return parts;
}

// ─── CLI ──────────────────────────────────────────────────────────────────────
const args        = process.argv.slice(2);
const VALUE_FLAGS  = new Set(['--env', '--only']);
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('-')) { if (VALUE_FLAGS.has(args[i])) i++; }
  else positional.push(args[i]);
}

function getFlag(f) {
  const i = args.indexOf(f);
  return i !== -1 ? args[i + 1] : null;
}
function hasFlag(f) { return args.includes(f); }

if (hasFlag('--version') || hasFlag('-v')) {
  console.log(`procfile-run v${VERSION}`); process.exit(0);
}

if (hasFlag('--help') || hasFlag('-h')) {
  console.log(`
${bold('procfile-run')} — Run all processes defined in a Procfile

${bold('USAGE')}
  procfile-run [Procfile] [options]

${bold('OPTIONS')}
  --only <names>    Comma-separated list of process names to run
  --env <file>      Load additional env vars from a file (default: .env)
  --no-env          Don't load .env file
  --restart         Restart crashed processes automatically
  --timestamp       Prefix log lines with timestamp
  --version         Show version

${bold('EXAMPLES')}
  procfile-run                     # Run all processes in ./Procfile
  procfile-run Procfile.dev        # Use a different Procfile
  procfile-run --only web,worker   # Run only web and worker
  procfile-run --restart           # Auto-restart on crash

${bold('PROCFILE FORMAT')}
  # comment
  web:    node server.js
  worker: node worker.js
  redis:  redis-server --port 6379
`);
  process.exit(0);
}

// Locate Procfile
const procfilePath = positional[0]
  ? path.resolve(positional[0])
  : (() => {
    for (const name of ['Procfile', 'procfile', 'PROCFILE', 'Procfile.dev']) {
      const p = path.join(process.cwd(), name);
      if (fs.existsSync(p)) return p;
    }
    return null;
  })();

if (!procfilePath || !fs.existsSync(procfilePath)) {
  console.error(red(`\nNo Procfile found. Create a Procfile or specify one:\n  procfile-run ./Procfile\n`));
  process.exit(1);
}

const onlyFilter    = getFlag('--only') ? new Set(getFlag('--only').split(',').map(s => s.trim())) : null;
const envFile       = hasFlag('--no-env') ? null : (getFlag('--env') || path.join(path.dirname(procfilePath), '.env'));
const autoRestart   = hasFlag('--restart');
const showTimestamp = hasFlag('--timestamp');

// Load env
const extraEnv = envFile ? loadEnvFile(envFile) : {};
const procEnv  = { ...process.env, ...extraEnv };

// Parse Procfile
const allProcs = parseProcfile(fs.readFileSync(procfilePath, 'utf8'));
const procs    = onlyFilter ? allProcs.filter(p => onlyFilter.has(p.name)) : allProcs;

if (!procs.length) {
  console.error(yellow(`\nNo processes found in ${path.basename(procfilePath)}\n`));
  process.exit(1);
}

// Compute label width for aligned output
const labelWidth = Math.max(...procs.map(p => p.name.length));

function log(procIdx, procName, line) {
  const label     = procColor(procIdx, procName.padEnd(labelWidth));
  const separator = dim('│');
  const ts        = showTimestamp ? dim(new Date().toLocaleTimeString() + ' ') : '';
  process.stdout.write(`${label} ${separator} ${ts}${line}\n`);
}

function logSystem(msg) {
  console.log(dim(`${''.padEnd(labelWidth)} │ ${msg}`));
}

console.log(`\n${bold('procfile-run')}  ${dim(path.basename(procfilePath))}`);
console.log(dim(`  Starting ${procs.length} process(es)...\n`));

// ─── Process management ───────────────────────────────────────────────────────
const children = new Map();  // name → ChildProcess
let   shuttingDown = false;

const isWin = process.platform === 'win32';

// On Windows, npm/npx/yarn/pnpm ship as .cmd wrappers — resolve them explicitly
// so we can avoid shell:true (which triggers a deprecation warning).
const WIN_CMD_SHIMS = new Set(['npm', 'npx', 'yarn', 'pnpm', 'tsc', 'ts-node', 'vite', 'next', 'jest', 'eslint', 'prettier']);

function resolveWinBin(bin) {
  if (!isWin) return { bin, useShell: false };
  const base = path.basename(bin, path.extname(bin)).toLowerCase();
  if (WIN_CMD_SHIMS.has(base)) {
    // Try to find the .cmd in node_modules/.bin or PATH
    for (const dir of (process.env.PATH || '').split(';')) {
      const candidate = path.join(dir, bin + '.cmd');
      if (fs.existsSync(candidate)) return { bin: candidate, useShell: false };
    }
    // Fallback: cmd.exe /c handles .cmd resolution safely
    return { bin: 'cmd.exe', useShell: false, prefix: ['/c', bin] };
  }
  return { bin, useShell: false };
}

function spawnProc(proc, idx) {
  const parts = shellSplit(proc.cmd);
  let   bin   = parts[0];
  let   argv  = parts.slice(1);

  if (isWin) {
    const { bin: resolvedBin, prefix } = resolveWinBin(bin);
    bin  = resolvedBin;
    if (prefix) argv = [...prefix, ...argv];
  }

  const child = child_process.spawn(bin, argv, {
    env: procEnv,
    cwd: path.dirname(procfilePath),
    stdio: ['ignore', 'pipe', 'pipe'],
    // On non-Windows, make each child its own process-group leader so that
    // `process.kill(-child.pid, ...)` in shutdown() actually reaches it (and any
    // further subprocesses it spawns). Without this, child.pid is never a valid
    // process-group id and the negative-pid kill silently fails, leaking processes.
    detached: !isWin,
  });

  children.set(proc.name, child);
  logSystem(`${procColor(idx, proc.name)} started  (pid ${child.pid})  ${dim(proc.cmd)}`);

  child.stdout.on('data', data => {
    for (const line of data.toString().split(/\r?\n/).filter(Boolean)) {
      log(idx, proc.name, line);
    }
  });

  child.stderr.on('data', data => {
    for (const line of data.toString().split(/\r?\n/).filter(Boolean)) {
      log(idx, proc.name, red(line));
    }
  });

  child.on('exit', (code, signal) => {
    children.delete(proc.name);
    if (shuttingDown) return;
    const reason = signal ? `signal ${signal}` : `exit code ${code}`;
    if (code === 0) {
      logSystem(`${procColor(idx, proc.name)} exited  (${reason})`);
    } else {
      logSystem(red(`${proc.name} crashed  (${reason})`));
    }
    if (autoRestart && !shuttingDown && code !== 0) {
      logSystem(yellow(`${proc.name} restarting in 1s...`));
      setTimeout(() => spawnProc(proc, idx), 1000);
    } else if (!autoRestart && !shuttingDown) {
      // If any process exits, kill the rest
      logSystem(yellow(`${proc.name} exited — stopping all processes`));
      shutdown(1);
    }
  });

  child.on('error', err => {
    logSystem(red(`${proc.name} error: ${err.message}`));
    if (!autoRestart) shutdown(1);
  });
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log();
  logSystem('Stopping all processes...');
  for (const [name, child] of children) {
    try {
      if (isWin) {
        child_process.spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F']);
      } else {
        process.kill(-child.pid, 'SIGTERM');
      }
    } catch { /* process may already be gone */ }
  }
  setTimeout(() => process.exit(exitCode), 500);
}

// Catch CTRL+C
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

// Start all processes
procs.forEach((proc, idx) => spawnProc(proc, idx));

console.log();
logSystem(dim(`Press Ctrl+C to stop all processes`));
console.log();
