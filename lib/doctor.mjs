// `node codexcli-mcp.mjs doctor`: read-only preflight checks. Exit 0 when nothing failed.

import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { MIN_TESTED_CODEX_VERSION, RELEVANT_ENV, missingEnv } from './contracts.mjs';

export function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

function tail(r) {
  return `${r.stderr || ''}\n${r.stdout || ''}`.trim().split(/\r?\n/).slice(-2).join(' | ').slice(0, 300);
}

export async function runDoctor({ config, resolveLaunch, resolveCodexHome, probeCodex, getUsage, platform = process.platform, nodeVersion = process.versions.node, env = process.env }) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });

  const major = Number(String(nodeVersion).split('.')[0]);
  add('node', major >= 18 ? 'ok' : 'fail', major >= 18 ? `Node ${nodeVersion}` : `Node ${nodeVersion}; Node 18 or newer is required`);

  // doctor sees the environment of the shell that runs it, which can be richer than the one an
  // MCP client gives the server (Hermes Agent passes only a filtered set).
  const missing = missingEnv(env, platform);
  const names = RELEVANT_ENV[platform === 'win32' ? 'win32' : 'posix'];
  if (missing.length) {
    add('environment', 'warn', `${missing.join(', ')} not set. Codex may fail to start or to find its sign-in; set them, or pass them in your MCP client's env config.`);
  } else {
    add('environment', 'ok', `${names.join(', ')} set in this shell. An MCP client may pass the server fewer; see the README section for your client.`);
  }

  let launch = null;
  try {
    launch = await resolveLaunch(config);
    add('codex binary', 'ok', `${[launch.file, ...(launch.argsPrefix || [])].join(' ')} (${launch.source})`);
  } catch (err) {
    const searched = Array.isArray(err?.searched) && err.searched.length ? ` Searched: ${err.searched.join(', ')}.` : '';
    add('codex binary', 'fail', `${err?.message || err}.${searched} Install it with \`npm install -g @openai/codex\`, or set CODEXCLI_MCP_CODEX_PATH.`);
  }

  if (launch) {
    const options = { launch, codex_home: config.codex_home, timeout_ms: 20_000 };
    const v = await probeCodex('version', options);
    const version = (String(v.stdout).match(/\d+\.\d+\.\d+/) || [])[0];
    if (v.exit_code !== 0 || !version) {
      add('codex version', 'fail', `could not read the version: ${tail(v) || `exit ${v.exit_code}`}`);
    } else if (compareVersions(version, MIN_TESTED_CODEX_VERSION) < 0) {
      add('codex version', 'warn', `${version}; older than ${MIN_TESTED_CODEX_VERSION}, the version this server was measured against. Update Codex.`);
    } else {
      add('codex version', 'ok', version);
    }

    const login = await probeCodex('login', options);
    if (login.exit_code === 0) {
      add('codex sign-in', 'ok', tail(login) || 'signed in');
      // `login status` only looks at the stored sign-in; this asks the server.
      try {
        const u = await getUsage();
        const tight = u.groups.find((g) => !['ok', 'unknown'].includes(g.level));
        add('codex quota', tight ? 'warn' : 'ok', u.groups.map((g) => `${g.name} ${g.level}${g.remaining_percent === null ? '' : `, ${g.remaining_percent}% left (${g.window})`}`).join('; '));
      } catch (err) {
        add('codex quota', 'warn', `could not be read: ${err?.message || err}. Normal with an API key; otherwise the sign-in may have expired.`);
      }
    }
    else add('codex sign-in', 'fail', `${tail(login) || `exit ${login.exit_code}`}. Run \`codex login\`.`);
  }

  const home = await resolveCodexHome(config);
  if (home.exists) add('codex home', 'ok', `${home.dir} (${home.source})`);
  else add('codex home', 'warn', `${home.dir} does not exist. \`codex login\` creates it; if yours is elsewhere set CODEXCLI_MCP_CODEX_HOME.`);

  if (config.edit_sandbox === 'danger-full-access') add('edit sandbox', 'warn', 'danger-full-access: edit jobs can do anything your user account can do.');
  else add('edit sandbox', 'ok', `${config.edit_sandbox}: edit jobs write only in the workspace and system temp directories; network access and extra writable roots from Codex config are forced off, and git commits are blocked.`);

  try {
    mkdirSync(config.state_dir, { recursive: true, mode: 0o700 });
    const probe = join(config.state_dir, `.doctor-${process.pid}`);
    writeFileSync(probe, 'ok');
    rmSync(probe, { force: true });
    add('state dir', 'ok', config.state_dir);
  } catch (err) {
    add('state dir', 'fail', `${config.state_dir}: ${err?.message || err}`);
  }

  if (platform === 'win32') {
    add('platform', 'warn', 'Windows support is implemented but not yet smoke-tested against a real codex. Please report problems.');
  }

  return { ok: !checks.some((c) => c.status === 'fail'), checks };
}

export function formatDoctor(report) {
  const tag = { ok: '[ OK ]', warn: '[WARN]', fail: '[FAIL]' };
  const lines = report.checks.map((c) => `${tag[c.status] || '[ ?? ]'} ${c.name}: ${c.detail}`);
  lines.push(report.ok ? 'codexcli-mcp doctor: ready' : 'codexcli-mcp doctor: problems found');
  return lines.join('\n');
}
