import { promises as fs, existsSync, appendFileSync, realpathSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson, readJson } from './platform.mjs';
import { releaseLocks, withStateLock, lockNames } from './jobs.mjs';
import { runCodex } from './codex.mjs';
import { snapshot, compare } from './change-detection.mjs';

export async function supervise(jobDir) {
  const stateDir = dirname(dirname(jobDir));
  let meta, current, heartbeat, poll, finishing = false, cancelled = false;
  const controller = new AbortController();
  let writes = Promise.resolve();
  const persist = () => {
    const copy = { ...current, heartbeat_at: Date.now(), elapsed_ms: Date.now() - current.started_at };
    writes = writes.catch(() => {}).then(() => atomicWriteJson(join(jobDir, 'status.json'), copy));
    return writes;
  };
  const stopTimers = () => { clearInterval(heartbeat); clearInterval(poll); };
  async function finish(result) {
    if (finishing) return;
    finishing = true; stopTimers(); await writes.catch(() => {});
    if (await readJson(join(jobDir, 'result.json'))) return;
    const finished_at = Date.now();
    const { pid, codex_pid, token, heartbeat_at, ...view } = current;
    // The first cause of termination wins: a cancel arriving while a timed-out run is being killed
    // must still report failed (timeout), not cancelled.
    const isCancelled = cancelled && result.failure_reason !== 'timeout';
    // Whatever Codex logged while being killed is noise, not the reason the job ended.
    if (isCancelled) { delete result.failure_reason; delete result.error; result.partial = true; }
    const final = { ...view, state: isCancelled ? 'cancelled' : result.failure_reason ? 'failed' : 'done', finished_at, elapsed_ms: finished_at - current.started_at, result, ...(result.conversation_id && { conversation_id: result.conversation_id }) };
    await atomicWriteJson(join(jobDir, 'result.json'), final);
    await fs.writeFile(join(jobDir, 'done'), '', { mode: 0o600 });
  }
  try {
    meta = await readJson(join(jobDir, 'meta.json'));
    if (!meta) throw new Error('Missing meta.json');
    let alreadyDone = false;
    await withStateLock(stateDir, async () => {
      if (await readJson(join(jobDir, 'result.json'))) { alreadyDone = true; return; }
      current = await readJson(join(jobDir, 'status.json'));
      if (!current) throw new Error('Missing status.json');
      current = { ...current, state: 'running', started_at: Date.now(), pid: process.pid };
      for (const name of lockNames(meta.request)) {
        const path = join(stateDir, 'locks', name), lock = await readJson(path);
        if (lock?.job_id !== meta.job_id || lock.token !== current.token) throw new Error('Job lock ownership lost');
      }
      await persist();
    });
    if (alreadyDone) return;
    const checkCancel = () => { if (!finishing && existsSync(join(jobDir, 'cancel'))) { cancelled = true; controller.abort(); } };
    heartbeat = setInterval(() => { persist().catch(() => {}); }, 5000); // the next beat retries
    poll = setInterval(checkCancel, 250); checkCancel();
    const dirs = [meta.request.cwd, ...meta.request.dirs];
    const before = meta.request.mode !== 'plan' ? await snapshot(dirs, { scratch_dir: jobDir, signal: controller.signal }) : null;
    checkCancel();
    if (cancelled) return await finish({ text: '', partial: true, exit_code: null, denied_actions: [] }); // before spending quota
    let eventBytes = 0, stderrBytes = 0;
    const boundedAppend = (name, text, kind) => {
      const buffer = Buffer.from(text), used = kind === 'events' ? eventBytes : stderrBytes;
      const part = buffer.subarray(0, Math.max(0, 1024 * 1024 - used));
      if (part.length) appendFileSync(join(jobDir, name), part, { mode: 0o600 });
      if (kind === 'events') eventBytes += part.length; else stderrBytes += part.length;
    };
    await fs.writeFile(join(jobDir, 'events.jsonl'), '', { mode: 0o600 });
    await fs.writeFile(join(jobDir, 'stderr.log'), '', { mode: 0o600 });
    const result = await runCodex(meta.request, {
      ...meta.runtime, signal: controller.signal, plan_path: join(jobDir, 'implementation_plan.md'),
      on_spawn: (pid) => { current.codex_pid = pid; persist().catch(() => {}); },
      on_stdout: (s) => boundedAppend('events.jsonl', s, 'events'),
      on_stderr: (s) => boundedAppend('stderr.log', s, 'stderr'),
      on_event: (event) => {
        const cid = event.thread_id;
        if (cid && current.conversation_id !== cid) { current.conversation_id = cid; persist().catch(() => {}); }
      },
    });
    clearInterval(poll); // the run is over: a cancel from here on is too late to change the outcome
    if (before) result.changes = await compare(before, await snapshot(dirs, { scratch_dir: jobDir }));
    await finish(result);
  } catch (e) {
    controller.abort();
    if (!current && meta) current = { job_id: meta.job_id, mode: meta.request.mode, cwd: meta.request.cwd, created_at: meta.created_at, started_at: Date.now() };
    if (current) { finishing = false; await finish({ text: '', partial: true, exit_code: null, denied_actions: [], failure_reason: 'unknown', error: e.message }).catch(() => {}); }
  } finally {
    stopTimers();
    if (meta && current) await releaseLocks(stateDir, meta.request, meta.job_id, current.token).catch(() => {});
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();
if (isMain) {
  await supervise(resolve(process.argv[2]));
}
