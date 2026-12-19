#!/usr/bin/env node
// codexcli-mcp: dependency-free MCP server for the OpenAI Codex CLI (codex).
//
//   node codexcli-mcp.mjs              MCP server over stdio (what MCP clients launch)
//   node codexcli-mcp.mjs doctor       preflight checks
//   node codexcli-mcp.mjs hook-wait    Claude Code async PostToolUse hook (completion wake)
//   node codexcli-mcp.mjs --version
//
// Configuration is by environment variables; see README.md.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './lib/contracts.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
})();

const INSTRUCTIONS = [
  'codexcli-mcp runs the OpenAI Codex CLI (codex) as background jobs.',
  'Modes: plan = read-only sandbox, returns an implementation plan; ask = read-only sandbox, answers a question; edit = may change files in cwd and run commands.',
  'Plan-first workflow: run mode plan, show the plan to the user, and only after approval call codex_run with mode edit and the same conversation_id.',
  'Short tasks: codex_run_sync (waits about 90 s). Longer tasks: codex_run, then codex_wait or codex_status.',
  'Always pass an absolute cwd. Codex has no memory of this conversation, so put all needed context in the prompt.',
].join('\n');

const USAGE = `codexcli-mcp ${VERSION}
Usage:
  node codexcli-mcp.mjs              start the MCP server on stdio
  node codexcli-mcp.mjs doctor       check codex, sign-in, directories
  node codexcli-mcp.mjs hook-wait [--timeout-ms N]
                                   Claude Code async PostToolUse hook (reads the payload on stdin)
  node codexcli-mcp.mjs --version`;

function makeLog(config) {
  return (msg) => {
    if (config.debug) process.stderr.write(`[codexcli-mcp] ${msg}\n`);
  };
}

function makeQuota(createQuota, codex, config, getLaunch) {
  return createQuota({
    getLaunch,
    query: (method, params, options) => codex.queryCodex(method, params, { ...options, codex_home: config.codex_home }),
  });
}

async function serve() {
  const config = loadConfig();
  const log = makeLog(config);
  const [{ createServer }, { createTools }, { createQuota }, platform, codex, jobs] = await Promise.all([
    import('./lib/mcp.mjs'),
    import('./lib/tools.mjs'),
    import('./lib/quota.mjs'),
    import('./lib/platform.mjs'),
    import('./lib/codex.mjs'),
    import('./lib/jobs.mjs'),
  ]);

  let cachedLaunch = null;
  const getLaunch = async () => {
    if (!cachedLaunch) cachedLaunch = await platform.resolveLaunch(config);
    return cachedLaunch;
  };
  // The store is cheap and disk-backed. Without codex it still serves status/wait/cancel/list;
  // it is rebuilt once codex can be resolved, so installing codex later needs no restart.
  let store = null;
  let storeHasLaunch = false;
  const getStore = async ({ need_launch = false } = {}) => {
    if (store && (storeHasLaunch || !need_launch)) return store;
    let launch = null;
    try {
      launch = await getLaunch();
    } catch (err) {
      if (need_launch) throw err;
    }
    store = jobs.createJobStore({ config, launch });
    storeHasLaunch = Boolean(launch);
    return store;
  };

  const quota = makeQuota(createQuota, codex, config, getLaunch);
  const tools = createTools({ config, getStore, quota });
  const server = createServer({ name: 'codexcli-mcp', version: VERSION, instructions: INSTRUCTIONS, tools, log });

  const gc = () => {
    Promise.resolve()
      .then(async () => (await getStore()).gc())
      .catch((err) => log(`gc failed: ${err?.message || err}`));
  };
  setTimeout(gc, 5_000).unref();
  setInterval(gc, 60 * 60_000).unref();

  process.on('uncaughtException', (err) => log(`uncaught: ${err?.stack || err}`));
  process.on('unhandledRejection', (err) => log(`unhandled rejection: ${err?.stack || err}`));

  // Jobs run in detached supervisors, so the client going away never cancels them.
  server.serveStdio({ onClose: () => process.exit(0) });
  log(`codexcli-mcp ${VERSION} ready (state dir ${config.state_dir})`);
}

async function doctor() {
  const config = loadConfig();
  const [{ runDoctor, formatDoctor }, { createQuota }, platform, codex] = await Promise.all([
    import('./lib/doctor.mjs'),
    import('./lib/quota.mjs'),
    import('./lib/platform.mjs'),
    import('./lib/codex.mjs'),
  ]);
  const report = await runDoctor({
    config,
    resolveLaunch: platform.resolveLaunch,
    resolveCodexHome: platform.resolveCodexHome,
    probeCodex: codex.probeCodex,
    getUsage: makeQuota(createQuota, codex, config, () => platform.resolveLaunch(config)).getUsage,
  });
  process.stdout.write(`${formatDoctor(report)}\n`);
  process.exitCode = report.ok ? 0 : 1;
}

async function hookWaitCommand(args) {
  // Never disrupt the observed tool call: any failure here exits 0 silently.
  try {
    const config = loadConfig();
    const { hookWait } = await import('./lib/hook.mjs');
    const i = args.indexOf('--timeout-ms');
    const timeout_ms = Number(i !== -1 ? args[i + 1] : process.env.CODEXCLI_MCP_HOOK_TIMEOUT_MS) || 3_600_000;

    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) input += chunk;
    let payload = null;
    try {
      payload = JSON.parse(input);
    } catch {
      process.exit(0);
    }

    const controller = new AbortController();
    process.on('SIGINT', () => controller.abort());
    process.on('SIGTERM', () => controller.abort());
    const { exit_code, stderr } = await hookWait(payload, { state_dir: config.state_dir, timeout_ms, signal: controller.signal });
    if (stderr) process.stderr.write(`${stderr}\n`);
    process.exit(exit_code);
  } catch {
    process.exit(0);
  }
}

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd) await serve();
else if (cmd === 'doctor') await doctor();
else if (cmd === 'hook-wait') await hookWaitCommand(rest);
else if (cmd === '--version' || cmd === '-v') process.stdout.write(`${VERSION}\n`);
else if (cmd === '--help' || cmd === '-h' || cmd === 'help') process.stdout.write(`${USAGE}\n`);
else {
  process.stderr.write(`unknown command: ${cmd}\n${USAGE}\n`);
  process.exitCode = 2;
}
