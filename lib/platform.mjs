import { promises as fs, constants } from 'node:fs';
import { basename, join, resolve, delimiter, dirname, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';

export function envGet(name, env = process.env, platform = process.platform) {
  const key = Object.hasOwn(env, name) ? name : platform === 'win32' ? Object.keys(env).find((key) => key.toUpperCase() === name.toUpperCase()) : undefined;
  const value = key === undefined ? undefined : env[key];
  return value === '' ? undefined : value;
}

// npm installs `codex` as a symlink to codex.js (POSIX) or as a codex.cmd shim next to
// node_modules (Windows). Run the script with this Node: it needs no `node` on PATH and no shell.
const NPM_ENTRY = ['node_modules', '@openai', 'codex', 'bin', 'codex.js'];

export async function resolveLaunch(config, { env = process.env, platform = process.platform } = {}) {
  const win = platform === 'win32';
  const searched = [];
  const isFile = async (file, mode) => {
    try { await fs.access(file, mode); return (await fs.stat(file)).isFile(); } catch { return false; }
  };
  const inspect = async (file, source) => {
    searched.push(file);
    if (!await isFile(file, win ? constants.F_OK : constants.X_OK)) return null;
    const real = await fs.realpath(file);
    if (/\.(mjs|cjs|js)$/i.test(real)) return { file: process.execPath, argsPrefix: [real], source };
    return { file, argsPrefix: [], source };
  };
  const runScript = async (script, source) => {
    searched.push(script);
    return await isFile(script, constants.F_OK) ? { file: process.execPath, argsPrefix: [script], source } : null;
  };
  // Beside node_modules (global install) or inside node_modules/.bin (project install).
  const shim = async (dir, source) => await runScript(join(dir, ...NPM_ENTRY), source)
    || (basename(dir) === '.bin' ? await runScript(join(dir, '..', ...NPM_ENTRY.slice(1)), source) : null);
  const missing = (message) => Object.assign(new Error(message), { code: 'codex_not_found', searched });

  if (config.codex_path) {
    const file = resolve(config.codex_path);
    const batch = /\.(cmd|bat)$/i.test(file);
    const found = /\.(mjs|cjs|js)$/i.test(file) ? await runScript(file, 'env') : batch ? await shim(dirname(file), 'env') : await inspect(file, 'env');
    if (found) return found;
    throw missing(batch ? `cannot run ${file} without a shell, and found no npm install next to it; point CODEXCLI_MCP_CODEX_PATH at codex.exe or codex.js` : `codex not found or not executable: ${file}`);
  }

  const inDir = async (dir, source) => await inspect(join(dir, win ? 'codex.exe' : 'codex'), source) || (win ? await shim(dir, source) : null);
  for (const dir of (envGet('PATH', env, platform) || '').split(delimiter).map((d) => d.replace(/^"|"$/g, '')).filter((d) => d && isAbsolute(d))) {
    const found = await inDir(dir, 'path');
    if (found) return found;
  }
  // Clients started from a desktop often lack the shell's PATH. Codex installed with npm sits next
  // to the node that runs this server.
  const known = win ? [dirname(process.execPath), join(envGet('APPDATA', env, platform) || join(homedir(), 'AppData', 'Roaming'), 'npm')]
    : [dirname(process.execPath), join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const dir of known) {
    const found = await inDir(dir, 'known');
    if (found) return found;
  }
  throw missing('codex not found; set CODEXCLI_MCP_CODEX_PATH to its executable.');
}

export async function resolveCodexHome(config, env = process.env) {
  const inherited = envGet('CODEX_HOME', env);
  const dir = resolve(config.codex_home || inherited || join(homedir(), '.codex'));
  let exists = false;
  try { exists = (await fs.stat(dir)).isDirectory(); } catch {}
  return { dir, exists, source: config.codex_home || inherited ? 'env' : 'default' };
}

export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

async function runPs(args) {
  for (const bin of ['/bin/ps', '/usr/bin/ps']) {
    try {
      const stdout = await new Promise((resolveOut, reject) => {
        execFile(bin, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
          if (err) reject(err);
          else resolveOut(out);
        });
      });
      return stdout;
    } catch {
      // try next path or give up
    }
  }
  return null;
}

export async function readProcessCommand(pid) {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 1) return null;
  const out = await runPs(['-p', String(pid), '-o', 'command=']);
  const trimmed = out?.trim();
  return trimmed || null;
}

async function collectDescendants(rootPid) {
  const pgid = new Map();
  const out = await runPs(['-axo', 'pid=,ppid=,pgid=']);
  if (!out) return { descendants: [], pgid, selfPgid: undefined };
  const children = new Map();
  for (const line of out.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number(parts[0]), ppid = Number(parts[1]), g = Number(parts[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isInteger(g)) continue;
    pgid.set(pid, g);
    let list = children.get(ppid);
    if (!list) children.set(ppid, (list = []));
    list.push(pid);
  }
  const descendants = [];
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length) {
    const cur = queue.shift();
    for (const child of children.get(cur) || []) {
      if (seen.has(child)) continue;
      seen.add(child);
      if (child > 1 && child !== process.pid) descendants.push(child);
      queue.push(child);
    }
  }
  return { descendants, pgid, selfPgid: pgid.get(process.pid) };
}

export async function killTree(pid, { grace_ms = 500, platform = process.platform, taskkill } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (platform === 'win32') {
    const code = await new Promise((done) => {
      // Absolute path: never a taskkill.exe planted in the current directory.
      const bin = taskkill || join(envGet('SystemRoot') || envGet('windir') || 'C:\\Windows', 'System32', 'taskkill.exe');
      const child = spawn(bin, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      child.once('error', () => done(-1));
      child.once('close', (c) => done(c ?? -1));
    });
    if (code !== 0 && isAlive(pid)) {
      try { process.kill(pid); } catch (e) { if (e.code !== 'ESRCH') throw e; }
    }
    return;
  }
  if (pid <= 1 || pid === process.pid) return;
  const { descendants, pgid, selfPgid } = await collectDescendants(pid);
  const signalTarget = (target, sig) => {
    if (target === 0 || target === 1 || target === -1 || target === process.pid) return false;
    if (selfPgid !== undefined && target === -selfPgid) return false;
    // EPERM too: macOS reports it for a group of zombies, and the descendants still need killing.
    try { process.kill(target, sig); return true; } catch (e) { if (e.code === 'ESRCH' || e.code === 'EPERM') return false; throw e; }
  };
  const signalledGroup = signalTarget(-pid, 'SIGTERM');
  const signalledSelf = !signalledGroup && isAlive(pid) && signalTarget(pid, 'SIGTERM');
  if (signalledGroup || signalledSelf || descendants.some((d) => isAlive(d))) {
    if (grace_ms > 0) await new Promise((r) => setTimeout(r, grace_ms));
  }
  signalTarget(-pid, 'SIGKILL');
  if (isAlive(pid)) signalTarget(pid, 'SIGKILL');
  // Codex runs shell commands in their own process group, so killing only codex's group misses them.
  for (const d of descendants) {
    if (d <= 1 || d === process.pid || !isAlive(d)) continue;
    const leader = pgid.get(d) === d;
    if (!leader || !signalTarget(-d, 'SIGKILL')) {
      if (isAlive(d)) signalTarget(d, 'SIGKILL');
    }
  }
}

export async function atomicWriteJson(path, value) {
  const temp = join(dirname(path), `.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await fs.open(temp, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(value)); await handle.sync(); await handle.close(); handle = null;
    // Windows refuses to replace a file another process has open (EPERM/EACCES/EBUSY);
    // readers only hold it briefly, so retry for a short while.
    for (let attempt = 0; ; attempt++) {
      try { await fs.rename(temp, path); break; } catch (e) {
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || attempt >= 40) throw e;
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  } finally { await handle?.close(); await fs.unlink(temp).catch(() => {}); }
}

// On Windows a file another process is replacing or deleting fails briefly with EPERM/EACCES/EBUSY;
// retry for about 1 s, then surface the error instead of pretending the file is missing.
export async function readJson(path, { platform = process.platform, readFile = fs.readFile, maxAttempts = 40, retryMs = 25 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return JSON.parse(await readFile(path, 'utf8')); } catch (e) {
      if (e.code === 'ENOENT' || e instanceof SyntaxError) return null;
      if (platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(e.code) && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, retryMs));
        continue;
      }
      throw e;
    }
  }
}
