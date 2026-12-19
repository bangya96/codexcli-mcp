import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { devNull } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { resolveGitPath } from './contracts.mjs';

const hash = (data) => createHash('sha256').update(data).digest('hex');
// git is resolved from absolute PATH entries only: on Windows a bare 'git' would first be looked up
// in the (untrusted) project directory.
const GIT = resolveGitPath();
const OID_RE = /^[0-9a-f]{40,64}$/i;
const BASE_OVERRIDES = Object.freeze([
  ['core.hooksPath', devNull],
  ['core.fsmonitor', 'false'],
  ['core.untrackedCache', 'false'],
  ['diff.autoRefreshIndex', 'false'],
]);

// Append after any caller-supplied GIT_CONFIG_COUNT entries so our safety overrides always win
// without dropping the caller's own entries.
export function buildGitEnv(overrides = BASE_OVERRIDES, baseEnv = process.env) {
  const env = {
    ...baseEnv,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: 'none',
  };
  const existing = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10);
  let count = Number.isFinite(existing) && existing > 0 ? existing : 0;
  for (const [key, value] of overrides) {
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count}`] = value;
    count++;
  }
  env.GIT_CONFIG_COUNT = String(count);
  return env;
}

export function isSupportedGitVersion(versionOutput) {
  const m = /(\d+)\.(\d+)/.exec(String(versionOutput || ''));
  if (!m) return false;
  const major = Number(m[1]), minor = Number(m[2]);
  return major > 2 || (major === 2 && minor >= 31);
}

function runGit(gitBin, cwd, args, { overrides = BASE_OVERRIDES, signal, env } = {}) {
  if (!gitBin) {
    return Promise.resolve({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('git not found'), { code: 'ENOENT' }) });
  }
  return new Promise((done) => {
    execFile(
      gitBin,
      ['--no-optional-locks', ...args],
      { cwd, windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', env: buildGitEnv(overrides, env), signal },
      (error, stdout = '', stderr = '') => {
        if (!error) return done({ status: 0, stdout, stderr, error: null });
        const status = typeof error.code === 'number' ? error.code : null;
        done({ status, stdout, stderr, error });
      },
    );
  });
}

const versionCache = new Map();
async function checkGitVersion(gitBin, { signal, env } = {}) {
  if (!gitBin) return { ok: false, reason: 'unavailable' };
  if (versionCache.has(gitBin)) return versionCache.get(gitBin);
  const r = await runGit(gitBin, undefined, ['--version'], { signal, env });
  if (signal?.aborted) return { ok: false, reason: 'aborted' };
  const result = r.error?.code === 'ENOENT'
    ? { ok: false, reason: 'unavailable' }
    : r.status === 0 && isSupportedGitVersion(r.stdout)
      ? { ok: true }
      : { ok: false, reason: 'unsupported' };
  versionCache.set(gitBin, result);
  return result;
}

// Filter names may contain dots, '=' and newlines, so strip the known prefix and final variable
// component rather than splitting on '.' or '='.
export function parseFilterDrivers(nullSeparatedKeys) {
  const drivers = new Set();
  for (const key of String(nullSeparatedKeys || '').split('\0')) {
    if (!key || !/^filter\./i.test(key)) continue;
    const rest = key.slice('filter.'.length);
    const lastDot = rest.lastIndexOf('.');
    if (lastDot > 0) drivers.add(rest.slice(0, lastDot));
  }
  return [...drivers];
}

async function safeOverrides(gitBin, root, { signal, env } = {}) {
  const listed = await runGit(gitBin, root, ['config', '--null', '--name-only', '--get-regexp', '^filter\\.'], { signal, env });
  // git config --get-regexp exits 1 when no keys match.
  if (listed.status !== 0 && listed.status !== 1) return null;
  const overrides = [...BASE_OVERRIDES];
  for (const driver of parseFilterDrivers(listed.stdout)) {
    overrides.push([`filter.${driver}.clean`, '']);
    overrides.push([`filter.${driver}.process`, '']);
    overrides.push([`filter.${driver}.required`, 'false']);
  }
  return overrides;
}

export async function snapshot(dirs, { signal, gitBin = GIT, env } = {}) {
  const limitations = ['Git-ignored files are not checked.'];
  const uniqueDirs = [...new Set(dirs)];
  const version = await checkGitVersion(gitBin, { signal, env });
  if (!version.ok) {
    if (version.reason === 'unavailable') limitations.push('Git is unavailable.');
    else if (version.reason === 'unsupported') limitations.push('Git 2.31 or newer is required for safe snapshots.');
    return { repositories: uniqueDirs.map((dir) => ({ dir, available: false })), limitations: [...new Set(limitations)] };
  }

  const repositories = [];
  for (const dir of uniqueDirs) {
    if (signal?.aborted) break;
    const rootResult = await runGit(gitBin, dir, ['rev-parse', '--show-toplevel'], { signal, env });
    if (signal?.aborted) break;
    if (rootResult.status !== 0) {
      limitations.push(rootResult.error?.code === 'ENOENT' ? 'Git is unavailable.' : `Not a git work tree: ${dir}`);
      repositories.push({ dir, available: false });
      continue;
    }
    const root = rootResult.stdout.trim();
    const overrides = await safeOverrides(gitBin, root, { signal, env });
    if (signal?.aborted) break;
    if (!overrides) {
      limitations.push(`Git snapshot failed: ${dir}`);
      repositories.push({ dir, available: false });
      continue;
    }
    const opts = { overrides, signal, env };
    const status = await runGit(gitBin, root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'], opts);
    if (signal?.aborted) break;
    const diff = await runGit(gitBin, root, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all'], opts);
    if (signal?.aborted) break;
    const cached = await runGit(gitBin, root, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all'], opts);
    if (signal?.aborted) break;
    if ([status, diff, cached].some((r) => r.status !== 0)) {
      limitations.push(`Git snapshot failed: ${dir}`);
      repositories.push({ dir, available: false });
      continue;
    }
    const head = await runGit(gitBin, root, ['rev-parse', 'HEAD'], opts);
    if (signal?.aborted) break;
    if (await fs.lstat(join(root, '.gitmodules')).then(() => true, () => false)) {
      limitations.push('Submodule contents are not checked.');
    }
    const paths = new Set();
    const records = status.stdout.split('\0');
    for (let i = 0; i < records.length; i++) {
      const record = records[i]; if (!record) continue;
      paths.add(record.slice(3));
      if (/[RC]/.test(record.slice(0, 2))) paths.add(records[++i]);
    }
    const files = {};
    if (paths.size > 2000) limitations.push(`File hashing capped at 2000 paths: ${root}`);
    for (const name of [...paths].filter(Boolean).slice(0, 2000)) {
      if (signal?.aborted) break;
      const path = resolve(root, name);
      try {
        const stat = await fs.lstat(path);
        if (stat.size > 5 * 1024 * 1024) { limitations.push(`File larger than 5 MB skipped: ${path}`); files[path] = null; }
        else if (stat.isSymbolicLink()) files[path] = hash(await fs.readlink(path));
        else if (stat.isFile()) files[path] = hash(await fs.readFile(path));
        else { files[path] = null; limitations.push(`Non-regular path not hashed: ${path}`); }
      } catch (e) { files[path] = null; if (e.code !== 'ENOENT') limitations.push(`Could not hash: ${path}`); }
    }
    repositories.push({ dir, root, available: true, head: head.status === 0 ? head.stdout.trim() : null, status: status.stdout, diff: hash(diff.stdout), cached: hash(cached.stdout), files, overrides, gitBin });
  }
  return { repositories, limitations: [...new Set(limitations)] };
}

export async function compare(before, after, { signal, env } = {}) {
  const files = new Set(); let changed = false, available = 0;
  for (const next of after.repositories) {
    const previous = before.repositories.find((r) => r.dir === next.dir);
    if (!previous?.available || !next.available) continue;
    available++;
    if (['head', 'status', 'diff', 'cached'].some((key) => previous[key] !== next[key])) changed = true;
    for (const path of new Set([...Object.keys(previous.files), ...Object.keys(next.files)])) {
      if (previous.files[path] !== next.files[path] || !(path in previous.files) || !(path in next.files)) { changed = true; files.add(path); }
    }
    if (previous.head !== next.head && OID_RE.test(previous.head || '') && OID_RE.test(next.head || '')) {
      const diffHeads = await runGit(
        next.gitBin || GIT,
        next.root,
        ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', previous.head, next.head],
        { overrides: next.overrides || BASE_OVERRIDES, signal, env },
      );
      if (diffHeads.status === 0) {
        for (const name of diffHeads.stdout.split('\0')) {
          if (name) files.add(resolve(next.root, name));
        }
      }
    }
  }
  return { changes_detected: available ? changed : null, files: [...files].sort(), coverage: !available ? 'none' : available === after.repositories.length ? 'git' : 'partial', limitations: [...new Set([...before.limitations, ...after.limitations])] };
}
