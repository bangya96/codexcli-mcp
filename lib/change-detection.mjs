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

// Repository config can name programs for git to run (filters, hooks, fsmonitor), and an edit job can
// plant such config in a subfolder. So only commands that never run them (rev-parse, config) use the
// real git directory. status and diff use a private one written by this server, which borrows the
// repository's index and objects and knows none of its config except the harmless values below.
const SAFE_SETTINGS = {
  'core.autocrlf': /^(true|false|input)$/i,
  'core.eol': /^(lf|crlf|native)$/i,
  'core.filemode': /^(true|false)$/i,
  'core.longpaths': /^(true|false)$/i,
  'core.ignorecase': /^(true|false)$/i,
  'core.precomposeunicode': /^(true|false)$/i,
  'core.symlinks': /^(true|false)$/i,
  'core.excludesfile': /^[^\0]+$/,
};
const FIXED_SETTINGS = Object.freeze([
  ['core.hooksPath', devNull],
  ['core.fsmonitor', 'false'],
  ['core.untrackedCache', 'false'],
  ['diff.autoRefreshIndex', 'false'],
]);
const NO_NETWORK = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none' };
const LOCATION_RE = /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX)$/i;
const without = (env, re) => Object.fromEntries(Object.entries(env).filter(([key]) => !re.test(key)));

/** Environment for status and diff: no GIT_* from the caller and no system, global or repository config. */
export function isolatedEnv({ git_dir, work_tree, index, objects, settings = [] }, base = process.env) {
  const empty = join(git_dir, 'empty-config');
  const env = {
    ...without(base, /^GIT_/i), ...NO_NETWORK,
    GIT_DIR: git_dir, GIT_WORK_TREE: work_tree, GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: objects,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: empty, GIT_CONFIG_GLOBAL: empty,
  };
  const all = [...settings, ...FIXED_SETTINGS];
  all.forEach(([key, value], n) => { env[`GIT_CONFIG_KEY_${n}`] = key; env[`GIT_CONFIG_VALUE_${n}`] = value; });
  env.GIT_CONFIG_COUNT = String(all.length);
  return env;
}

/** Parse `git config --null --get-regexp` output, keeping only known settings with expected values. */
export function parseSafeSettings(output) {
  const found = new Map();
  for (const record of String(output || '').split('\0')) {
    const nl = record.indexOf('\n');
    if (nl === -1) continue;
    const key = record.slice(0, nl).toLowerCase(), value = record.slice(nl + 1);
    if (Object.hasOwn(SAFE_SETTINGS, key) && SAFE_SETTINGS[key].test(value)) found.set(key, value);
  }
  return [...found];
}

// GIT_CONFIG_GLOBAL, which keeps global filters out, needs git 2.32.
export function isSupportedGitVersion(versionOutput) {
  const m = /(\d+)\.(\d+)/.exec(String(versionOutput || ''));
  if (!m) return false;
  const major = Number(m[1]), minor = Number(m[2]);
  return major > 2 || (major === 2 && minor >= 32);
}

function runGit(gitBin, cwd, args, { signal, env } = {}) {
  if (!gitBin) {
    return Promise.resolve({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('git not found'), { code: 'ENOENT' }) });
  }
  return new Promise((done) => {
    execFile(
      gitBin,
      ['--no-optional-locks', ...args],
      { cwd, windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', env: env || { ...without(process.env, LOCATION_RE), ...NO_NETWORK }, signal },
      (error, stdout = '', stderr = '') => {
        if (!error) return done({ status: 0, stdout, stderr, error: null });
        const status = typeof error.code === 'number' ? error.code : null;
        done({ status, stdout, stderr, error });
      },
    );
  });
}

/**
 * Open the work tree at `root` through a private git directory under scratch_dir, which must be a
 * place jobs cannot write. Returns {head, git(args), close()}, or null when the repository cannot be read.
 */
async function openIsolated(gitBin, root, { scratch_dir, signal }) {
  const ask = (args) => runGit(gitBin, root, args, { signal });
  const where = await ask(['rev-parse', '--path-format=absolute', '--show-object-format', '--git-path', 'index', '--git-path', 'objects', '--git-path', 'info/exclude']);
  const [format, index, objects, exclude, ...rest] = where.stdout.replace(/\r?\n$/, '').split(/\r?\n/);
  if (where.status !== 0 || !/^sha(1|256)$/.test(format) || !exclude || rest.length) return null;
  const config = await ask(['config', '--null', '--get-regexp', '^core\\.']);
  if (config.status !== 0 && config.status !== 1) return null; // 1 = nothing matched
  const resolved = await ask(['rev-parse', '--verify', '--quiet', 'HEAD']);
  const head = OID_RE.test(resolved.stdout.trim()) ? resolved.stdout.trim() : null; // null: no commit yet
  if (signal?.aborted) return null;

  await fs.mkdir(scratch_dir, { recursive: true, mode: 0o700 });
  const git_dir = await fs.mkdtemp(join(scratch_dir, 'git-'));
  const close = () => fs.rm(git_dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  try {
    await fs.mkdir(join(git_dir, 'refs'));
    await fs.mkdir(join(git_dir, 'info'));
    await fs.writeFile(join(git_dir, 'empty-config'), '');
    await fs.writeFile(join(git_dir, 'HEAD'), head ? `${head}\n` : 'ref: refs/heads/unborn\n');
    await fs.writeFile(join(git_dir, 'config'), `[core]\n\trepositoryformatversion = 1\n\tbare = false\n[extensions]\n\tobjectformat = ${format}\n`);
    const ignored = await fs.lstat(exclude).catch(() => null);
    if (ignored?.isFile() && ignored.size < 1024 * 1024) await fs.writeFile(join(git_dir, 'info', 'exclude'), await fs.readFile(exclude));
  } catch (e) { await close(); throw e; }
  const env = isolatedEnv({ git_dir, work_tree: root, index, objects, settings: parseSafeSettings(config.stdout) });
  return { head, close, git: (args) => runGit(gitBin, root, args, { signal, env }) };
}

const versionCache = new Map();
async function checkGitVersion(gitBin, { signal } = {}) {
  if (!gitBin) return { ok: false, reason: 'unavailable' };
  if (versionCache.has(gitBin)) return versionCache.get(gitBin);
  const r = await runGit(gitBin, undefined, ['--version'], { signal });
  if (signal?.aborted) return { ok: false, reason: 'aborted' };
  const result = r.error?.code === 'ENOENT'
    ? { ok: false, reason: 'unavailable' }
    : r.status === 0 && isSupportedGitVersion(r.stdout)
      ? { ok: true }
      : { ok: false, reason: 'unsupported' };
  versionCache.set(gitBin, result);
  return result;
}

const DIFF = ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all'];

/** scratch_dir (required) holds short-lived private git directories; jobs must not be able to write there. */
export async function snapshot(dirs, { scratch_dir, signal, gitBin = GIT } = {}) {
  if (!scratch_dir) throw new TypeError('snapshot needs a scratch_dir');
  const limitations = ['Git-ignored files are not checked.'];
  const uniqueDirs = [...new Set(dirs)];
  const version = await checkGitVersion(gitBin, { signal });
  if (!version.ok) {
    if (version.reason === 'unavailable') limitations.push('Git is unavailable.');
    else if (version.reason === 'unsupported') limitations.push('Git 2.32 or newer is required for safe snapshots.');
    return { repositories: uniqueDirs.map((dir) => ({ dir, available: false })), limitations: [...new Set(limitations)] };
  }

  const repositories = [];
  for (const dir of uniqueDirs) {
    if (signal?.aborted) break;
    const rootResult = await runGit(gitBin, dir, ['rev-parse', '--show-toplevel'], { signal });
    if (signal?.aborted) break;
    if (rootResult.status !== 0) {
      limitations.push(rootResult.error?.code === 'ENOENT' ? 'Git is unavailable.' : `Not a git work tree: ${dir}`);
      repositories.push({ dir, available: false });
      continue;
    }
    const root = rootResult.stdout.trim();
    const repo = await openIsolated(gitBin, root, { scratch_dir, signal });
    if (signal?.aborted) { await repo?.close(); break; }
    let results = null;
    if (repo) {
      try {
        results = [];
        for (const args of [['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'], DIFF, [...DIFF, '--cached']]) {
          results.push(await repo.git(args));
          if (signal?.aborted) break;
        }
      } finally { await repo.close(); }
    }
    if (signal?.aborted) break;
    if (!results || results.some((r) => r.status !== 0)) {
      limitations.push(`Git snapshot failed: ${dir}`);
      repositories.push({ dir, available: false });
      continue;
    }
    const [status, diff, cached] = results;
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
    repositories.push({ dir, root, available: true, head: repo.head, status: status.stdout, diff: hash(diff.stdout), cached: hash(cached.stdout), files });
  }
  return { repositories, limitations: [...new Set(limitations)], scratch_dir, gitBin };
}

export async function compare(before, after) {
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
      const repo = await openIsolated(after.gitBin, next.root, { scratch_dir: after.scratch_dir });
      if (repo) {
        try {
          const committed = await repo.git([...DIFF, '--name-only', '-z', '--no-renames', previous.head, next.head]);
          if (committed.status === 0) for (const name of committed.stdout.split('\0')) if (name) files.add(resolve(next.root, name));
        } finally { await repo.close(); }
      }
    }
  }
  return { changes_detected: available ? changed : null, files: [...files].sort(), coverage: !available ? 'none' : available === after.repositories.length ? 'git' : 'partial', limitations: [...new Set([...before.limitations, ...after.limitations])] };
}
