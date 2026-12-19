import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { TERMINAL_STATES, requestKey, pathsOverlap, assertEditPathsSafe } from './contracts.mjs';
import { atomicWriteJson, readJson, isAlive, killTree, readProcessCommand } from './platform.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hash = (s) => createHash('sha256').update(s).digest('hex');
const terminal = (v) => TERMINAL_STATES.includes(v?.state);
const error = (code, message = code) => Object.assign(new Error(message), { code });
const busy = (code, job_id) => error(code, `Job ${job_id} is still running in this ${code === 'busy_workspace' ? 'directory (ask and edit jobs run one at a time)' : 'conversation'}. Wait for it with codex_wait or stop it with codex_cancel.`);
const entries = async (dir) => fs.readdir(dir).catch((e) => { if (e.code === 'ENOENT') return []; throw e; });

async function ensurePrivateStateDir(state) {
  // Prompts, answers and plans live under here: keep other users of the machine out.
  await fs.mkdir(state, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    const stat = await fs.stat(state).catch(() => null);
    if (stat && stat.uid === process.getuid?.() && (stat.mode & 0o077) !== 0) {
      await fs.chmod(state, 0o700).catch(() => {});
    }
  }
}

// Serialize short disk mutations, including stale-lock takeover, across processes.
// The gate is a directory published atomically via rename so stale takeover cannot delete a
// successor's lock.
export async function withStateLock(state, fn, { timeout_ms = 30_000 } = {}) {
  await ensurePrivateStateDir(state);
  const locks = join(state, 'locks');
  await fs.mkdir(locks, { recursive: true, mode: 0o700 });
  const gate = join(locks, '.admission.d');
  const marker = `${process.pid}-${randomUUID()}`;
  const tmpDir = join(locks, `.admission-tmp-${marker}`);
  const deadline = Date.now() + timeout_ms;
  try {
    await fs.mkdir(tmpDir, { mode: 0o700 });
    await fs.writeFile(join(tmpDir, marker), '', { mode: 0o600 });
    for (;;) {
      try {
        await fs.rename(tmpDir, gate);
        break;
      } catch (e) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(e.code)) throw e;
        const names = await fs.readdir(gate).catch((err) => {
          if (['ENOENT', 'EPERM', 'EACCES', 'EBUSY'].includes(err.code)) return null;
          throw err;
        });
        if (names) {
          let cleared = names.length === 0;
          for (const ownerMarker of names) {
            const m = /^(\d+)-/.exec(ownerMarker);
            const ownerPid = m ? Number(m[1]) : NaN;
            if (!Number.isInteger(ownerPid) || !isAlive(ownerPid)) {
              await fs.unlink(join(gate, ownerMarker)).catch(() => {});
              cleared = true;
            }
          }
          if (cleared) await fs.rmdir(gate).catch(() => {});
        }
        if (Date.now() >= deadline) {
          throw error('state_locked', `Could not acquire state lock at ${gate} within ${Math.round(timeout_ms / 1000)} s.`);
        }
        await sleep(20);
      }
    }
  } catch (e) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
  try {
    return await fn();
  } finally {
    await fs.unlink(join(gate, marker)).catch(() => {});
    await fs.rmdir(gate).catch(() => {});
  }
}

export function lockNames(request) {
  const names = [];
  if (request.conversation_id) names.push(`conversation-${hash(request.conversation_id)}.json`);
  // An edit job can write in its extra dirs too.
  const dirs = request.mode === 'plan' ? [] : request.mode === 'edit' ? [request.cwd, ...(request.dirs || [])] : [request.cwd];
  for (const dir of dirs) names.push(`workspace-${hash(process.platform === 'win32' ? dir.toLowerCase() : dir)}.json`);
  return names;
}

export async function releaseLocks(state, request, job_id, token) {
  await withStateLock(state, async () => {
    for (const name of lockNames(request)) {
      const path = join(state, 'locks', name), lock = await readJson(path);
      if (lock?.job_id === job_id && lock.token === token) await fs.unlink(path).catch(() => {});
    }
  });
}

function jobRoots(request) {
  if (!request || request.mode === 'plan') return [];
  return [request.cwd, ...(request.dirs || [])].filter(Boolean);
}

export function createJobStore({ config, launch }) {
  const state = resolve(config.state_dir), jobsDir = join(state, 'jobs');
  const jobPath = (id) => {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(id)) throw error('not_found');
    return join(jobsDir, id);
  };
  const view = (v) => {
    const { pid, codex_pid, token, heartbeat_at, ...publicView } = v;
    publicView.elapsed_ms = Math.max(0, (v.finished_at ?? Date.now()) - (v.started_at ?? v.created_at));
    return publicView;
  };
  async function status(id) {
    const dir = jobPath(id);
    let current = await readJson(join(dir, 'result.json')) || await readJson(join(dir, 'status.json'));
    if (!current) throw error('not_found', `Job not found: ${id}`);
    if (!terminal(current) && Date.now() - (current.heartbeat_at ?? current.created_at) > 30000 && !isAlive(current.pid)) {
      // A terminal file always wins, including one committed during this read.
      let final = await readJson(join(dir, 'result.json'));
      if (!final) {
        if (process.platform !== 'win32' && Number.isInteger(current.codex_pid) && current.codex_pid > 1) {
          const cmd = await readProcessCommand(current.codex_pid);
          if (cmd && cmd.includes('codex') && cmd.includes('exec --json')) {
            await killTree(current.codex_pid).catch(() => {});
          }
        }
        final = await readJson(join(dir, 'result.json')) || {
          ...view(current), state: 'failed', finished_at: Date.now(),
          result: { text: '', partial: true, exit_code: null, denied_actions: [], failure_reason: 'interrupted', error: 'Supervisor disappeared before committing a result.' },
        };
        await atomicWriteJson(join(dir, 'result.json'), final);
        await fs.writeFile(join(dir, 'done'), '', { mode: 0o600 });
      }
      current = final;
    }
    return view(current);
  }
  async function stale(lock) {
    if (!lock) return false;
    const dir = jobPath(lock.job_id);
    const current = await readJson(join(dir, 'result.json')) || await readJson(join(dir, 'status.json'));
    return terminal(current) || (Date.now() - (current?.heartbeat_at ?? lock.created_at) > 30000 && !isAlive(current?.pid ?? lock.pid));
  }
  async function start(request) {
    assertEditPathsSafe(request, config);
    let id;
    await withStateLock(state, async () => {
      await fs.mkdir(jobsDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(join(state, 'idem'), { recursive: true, mode: 0o700 });
      const idemPath = request.idempotency_key ? join(state, 'idem', `${hash(request.idempotency_key)}.json`) : null;
      if (idemPath) {
        const previous = await readJson(idemPath);
        if (previous && await readJson(join(jobPath(previous.job_id), 'meta.json'))) {
          if (previous.request_key !== requestKey(request)) throw error('idempotency_conflict', `This idempotency_key was already used by job ${previous.job_id} with a different request.`);
          id = previous.job_id; return;
        }
      }
      if (!launch) throw error('codex_not_found', 'codex not found; configure CODEXCLI_MCP_CODEX_PATH.');
      const names = lockNames(request);
      for (const name of names) {
        const path = join(state, 'locks', name), lock = await readJson(path);
        if (lock && await stale(lock)) await fs.unlink(path);
        else if (lock) throw busy(name.startsWith('conversation') ? 'busy_conversation' : 'busy_workspace', lock.job_id);
      }
      // Admission is approximate: only jobs observable in this state directory count.
      const reqRoots = jobRoots(request);
      let live = 0;
      for (const existing of await entries(jobsDir)) {
        let current;
        try { current = await status(existing); } catch (e) { if (e.code === 'not_found') continue; throw e; }
        if (terminal(current)) continue;
        live++;
        // A new conversation gets its id mid-run, after its job took its locks.
        if (request.conversation_id && current.conversation_id === request.conversation_id) throw busy('busy_conversation', existing);
        if (reqRoots.length && current.mode !== 'plan') {
          const otherMeta = await readJson(join(jobPath(existing), 'meta.json'));
          const otherRoots = otherMeta?.request ? jobRoots(otherMeta.request) : (current.cwd ? [current.cwd] : []);
          if (reqRoots.some((a) => otherRoots.some((b) => pathsOverlap(a, b)))) {
            throw busy('busy_workspace', existing);
          }
        }
      }
      if (live >= config.max_concurrency) throw error('concurrency_limit', `${live} jobs are already running (limit ${config.max_concurrency}). Wait for one to finish; see codex_jobs.`);
      id = randomUUID(); const token = randomUUID(), created_at = Date.now(), dir = jobPath(id);
      await fs.mkdir(dir, { mode: 0o700 });
      const meta = { schema_version: 1, job_id: id, created_at, request, runtime: { launch, codex_home: config.codex_home, edit_sandbox: config.edit_sandbox, max_output_chars: config.max_output_chars } };
      const initial = { job_id: id, state: 'starting', mode: request.mode, cwd: request.cwd, created_at, elapsed_ms: 0, pid: process.pid, token, heartbeat_at: created_at, ...(request.model && { model: request.model }), ...(request.conversation_id && { conversation_id: request.conversation_id }) };
      const acquired = [];
      let child;
      try {
        await atomicWriteJson(join(dir, 'meta.json'), meta);
        await atomicWriteJson(join(dir, 'status.json'), initial);
        for (const name of names) {
          const path = join(state, 'locks', name);
          await atomicWriteJson(path, { job_id: id, pid: process.pid, token, created_at }); acquired.push(path);
        }
        if (idemPath) await atomicWriteJson(idemPath, { job_id: id, request_key: requestKey(request) });
        child = spawn(process.execPath, [fileURLToPath(new URL('./supervisor.mjs', import.meta.url)), dir], { cwd: state, detached: true, stdio: 'ignore', windowsHide: true });
        await new Promise((done, reject) => { child.once('spawn', done); child.once('error', reject); });
        child.unref();
        // Supervisor waits for admission before writing, so this cannot overwrite its init.
        await atomicWriteJson(join(dir, 'status.json'), { ...initial, pid: child.pid });
        for (const path of acquired) await atomicWriteJson(path, { job_id: id, pid: child.pid, token, created_at });
      } catch (e) {
        if (child?.pid) await killTree(child.pid).catch(() => {});
        for (const path of acquired) await fs.unlink(path).catch(() => {});
        const failed = { ...view(initial), state: 'failed', finished_at: Date.now(), result: { text: '', partial: true, exit_code: null, denied_actions: [], failure_reason: 'spawn_failed', error: e.message } };
        await atomicWriteJson(join(dir, 'result.json'), failed); await fs.writeFile(join(dir, 'done'), '', { mode: 0o600 });
        throw e;
      }
    });
    const until = Date.now() + (request.conversation_id ? 0 : 2000);
    for (;;) {
      const current = await status(id);
      if (current.conversation_id || terminal(current) || Date.now() >= until) return current;
      await sleep(40);
    }
  }
  async function wait(id, { wait_ms = config.sync_wait_ms, signal } = {}) {
    const until = Date.now() + wait_ms;
    for (;;) {
      const current = await status(id);
      if (terminal(current) || signal?.aborted || Date.now() >= until) return current;
      await new Promise((done) => {
        const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); done(); };
        const timer = setTimeout(finish, Math.min(200, Math.max(0, until - Date.now())));
        signal?.addEventListener('abort', finish, { once: true });
        if (signal?.aborted) finish();
      });
    }
  }
  async function cancel(id) {
    const current = await status(id);
    if (!terminal(current)) await fs.writeFile(join(jobPath(id), 'cancel'), '', { mode: 0o600 });
    return status(id);
  }
  async function list({ limit = 100 } = {}) {
    const jobs = [];
    for (const id of await entries(jobsDir)) try { jobs.push(await status(id)); } catch (e) { if (e.code !== 'not_found') throw e; }
    jobs.sort((a, b) => b.created_at - a.created_at || b.job_id.localeCompare(a.job_id));
    return { jobs: jobs.slice(0, Math.max(0, limit)) };
  }
  async function markCollected(id) { await status(id); await fs.writeFile(join(jobPath(id), 'collected'), '', { mode: 0o600 }); }
  async function gc() {
    return withStateLock(state, async () => {
      let removed = 0; const removedIds = new Set();
      for (const id of await entries(jobsDir)) {
        let current; try { current = await status(id); } catch (e) { if (e.code === 'not_found') continue; throw e; }
        if (terminal(current) && Date.now() - current.finished_at > config.job_ttl_ms) { await fs.rm(jobPath(id), { recursive: true, force: true }); removedIds.add(id); removed++; }
      }
      for (const name of await entries(join(state, 'locks'))) {
        if (name === '.admission.d' || name === '.admission' || name.startsWith('.admission-tmp-')) continue;
        const path = join(state, 'locks', name), lock = await readJson(path);
        if (lock && (removedIds.has(lock.job_id) || await stale(lock))) await fs.unlink(path).catch(() => {});
      }
      for (const name of await entries(join(state, 'idem'))) {
        const path = join(state, 'idem', name), idem = await readJson(path);
        if (!idem || !await readJson(join(jobPath(idem.job_id), 'meta.json'))) await fs.unlink(path).catch(() => {});
      }
      return { removed };
    });
  }
  return { start, status, wait, cancel, list, markCollected, gc };
}
