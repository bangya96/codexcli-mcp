import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { createServer, negotiateProtocolVersion, LATEST_PROTOCOL_VERSION, RPC_ERRORS } from '../lib/mcp.mjs';
import { createTools, formatJobView } from '../lib/tools.mjs';
import { loadConfig, ValidationError } from '../lib/contracts.mjs';

function makeServer() {
  return createServer({
    name: 'test',
    version: '1.2.3',
    instructions: 'hello',
    tools: [
      {
        definition: { name: 'echo', description: 'echo', inputSchema: { type: 'object' } },
        handler: async (args) => ({ content: [{ type: 'text', text: JSON.stringify(args) }] }),
      },
      {
        definition: { name: 'boom', description: 'fails', inputSchema: { type: 'object' } },
        handler: async () => {
          throw new ValidationError('bad input');
        },
      },
      {
        definition: { name: 'slow', description: 'waits for cancel', inputSchema: { type: 'object' } },
        handler: (_args, { signal }) =>
          new Promise((resolve) => signal.addEventListener('abort', () => resolve({ content: [{ type: 'text', text: 'aborted' }] }))),
      },
    ],
  });
}

test('protocol version negotiation', () => {
  assert.equal(negotiateProtocolVersion('2025-03-26'), '2025-03-26');
  assert.equal(negotiateProtocolVersion('1999-01-01'), LATEST_PROTOCOL_VERSION);
});

test('initialize, tools/list, ping', async () => {
  const s = makeServer();
  const init = await s.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  assert.equal(init.result.protocolVersion, '2024-11-05');
  assert.equal(init.result.serverInfo.version, '1.2.3');
  assert.equal(init.result.instructions, 'hello');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  const list = await s.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name), ['echo', 'boom', 'slow']);
  assert.deepEqual((await s.handle({ jsonrpc: '2.0', id: 3, method: 'ping' })).result, {});
});

test('tools/call success, in-band tool errors, unknown tool and method', async () => {
  const s = makeServer();
  const ok = await s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { a: 1 } } });
  assert.equal(ok.result.content[0].text, '{"a":1}');
  const bad = await s.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'boom', arguments: {} } });
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /^invalid_params: bad input/);
  const unknownTool = await s.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'nope' } });
  assert.equal(unknownTool.error.code, RPC_ERRORS.INVALID_PARAMS);
  const unknownMethod = await s.handle({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
  assert.equal(unknownMethod.error.code, RPC_ERRORS.METHOD_NOT_FOUND);
});

test('notifications get no response; cancellation aborts the in-flight call', async () => {
  const s = makeServer();
  assert.equal(await s.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const pending = s.handle({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'slow', arguments: {} } });
  await new Promise((r) => setImmediate(r));
  await s.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9 } });
  assert.equal((await pending).result.content[0].text, 'aborted');
});

test('serveStdio frames: parse errors, batches, split chunks, CRLF', async () => {
  const s = makeServer();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let out = '';
  stdout.on('data', (c) => (out += c));
  const closed = new Promise((resolve) => s.serveStdio({ stdin, stdout, onClose: resolve }));

  stdin.write('{"jsonrpc":"2.0","id":1,"method":"pi');
  stdin.write('ng"}\r\n');
  stdin.write('not json\n');
  stdin.write('[{"jsonrpc":"2.0","id":2,"method":"ping"},{"jsonrpc":"2.0","method":"notifications/initialized"}]\n');
  // A multi-byte character split across two chunks must survive decoding.
  const msg = Buffer.from('{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{"s":"✓é"}}}\n');
  stdin.write(msg.subarray(0, 80));
  stdin.write(msg.subarray(80));
  stdin.end();
  await closed;

  const frames = out.trim().split('\n').map((l) => JSON.parse(l));
  const byId = (id) => frames.find((f) => !Array.isArray(f) && f.id === id);
  assert.deepEqual(byId(1).result, {});
  assert.ok(frames.some((f) => f.error?.code === RPC_ERRORS.PARSE));
  const batch = frames.find(Array.isArray);
  assert.equal(batch.length, 1);
  assert.equal(batch[0].id, 2);
  assert.equal(byId(3).result.content[0].text, '{"s":"✓é"}');
});

test('E1: stdin end aborts in-flight calls, flushes stdout before onClose, and ignores stdout EPIPE', async () => {
  const s = makeServer();
  const stdin = new PassThrough();
  const chunks = [];
  let flushed = false;
  const stdout = new Writable({
    write(chunk, _enc, cb) {
      setTimeout(() => {
        chunks.push(chunk.toString());
        if (chunk.length === 0) flushed = true;
        cb();
      }, 25);
    },
  });
  let sawFlushedAtClose = false;
  const closed = new Promise((resolve) => {
    s.serveStdio({
      stdin,
      stdout,
      onClose: () => {
        sawFlushedAtClose = chunks.join('').includes('"aborted"');
        resolve();
      },
    });
  });
  stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"slow","arguments":{}}}\n');
  await new Promise((r) => setTimeout(r, 15));
  stdin.end();
  await closed;
  assert.equal(sawFlushedAtClose, true, 'onClose must wait for stdout flush');
  assert.equal(flushed, true);

  // EPIPE on stdout must not throw an uncaught error and must still invoke onClose.
  const stdin2 = new PassThrough();
  const stdout2 = new PassThrough();
  const closed2 = new Promise((resolve) => s.serveStdio({ stdin: stdin2, stdout: stdout2, onClose: resolve }));
  stdout2.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  stdin2.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
  stdin2.end();
  await closed2;
});

test('E2 & A4: collectIfTerminal respects aborted signal and swallows marker errors; empty changed file list wording', async () => {
  const jobId = '00000000-0000-7000-8000-000000000001';
  const doneView = {
    job_id: jobId, state: 'done', mode: 'edit', cwd: '/w', elapsed_ms: 100,
    result: { text: 'ok', partial: false, exit_code: 0, denied_actions: [], changes: { changes_detected: true, files: [], coverage: 'git', limitations: [] } },
  };
  assert.match(formatJobView(doneView), /changes: changes detected; file list unavailable \(git\)/);
  assert.doesNotMatch(formatJobView(doneView), /0 file\(s\) changed/);

  let markCalls = 0;
  let shouldFailMark = false;
  const store = {
    start: async () => doneView,
    status: async () => doneView,
    wait: async () => doneView,
    markCollected: async () => {
      markCalls++;
      if (shouldFailMark) throw new Error('disk full');
    },
  };
  const tools = Object.fromEntries(createTools({ config: loadConfig({}), getStore: async () => store, quota: {} }).map((t) => [t.definition.name, t]));
  const aborted = new AbortController();
  aborted.abort();

  await tools.codex_status.handler({ job_id: jobId }, { signal: aborted.signal });
  await tools.codex_wait.handler({ job_id: jobId }, { signal: aborted.signal });
  await tools.codex_run.handler({ prompt: 'hi', cwd: process.cwd() }, { signal: aborted.signal });
  await tools.codex_run_sync.handler({ prompt: 'hi', cwd: process.cwd() }, { signal: aborted.signal });
  assert.equal(markCalls, 0, 'aborted calls must not mark job collected');

  shouldFailMark = true;
  const ok = await tools.codex_status.handler({ job_id: jobId }, { signal: new AbortController().signal });
  assert.equal(markCalls, 1);
  assert.equal(ok.isError, undefined);
  assert.equal(ok.structuredContent.state, 'done');
});

test('E3: notifications never get responses; invalid ids and duplicate in-flight tools/call ids get Invalid Request', async () => {
  const s = makeServer();
  for (const method of ['initialize', 'tools/list', 'tools/call', 'ping', 'no/such/method']) {
    assert.equal(await s.handle({ jsonrpc: '2.0', method, params: {} }), null, `notification ${method}`);
  }
  for (const badId of [null, true, false, {}, []]) {
    const res = await s.handle({ jsonrpc: '2.0', id: badId, method: 'ping' });
    assert.equal(res.id, null);
    assert.equal(res.error.code, RPC_ERRORS.INVALID_REQUEST);
  }
  // Duplicate in-flight tools/call id gets Invalid Request without clobbering the first call.
  const first = s.handle({ jsonrpc: '2.0', id: 'dup', method: 'tools/call', params: { name: 'slow', arguments: {} } });
  await new Promise((r) => setImmediate(r));
  const dup = await s.handle({ jsonrpc: '2.0', id: 'dup', method: 'tools/call', params: { name: 'echo', arguments: {} } });
  assert.equal(dup.id, 'dup');
  assert.equal(dup.error.code, RPC_ERRORS.INVALID_REQUEST);
  await s.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'dup' } });
  assert.equal((await first).result.content[0].text, 'aborted');
});

test('E4: oversized lines report one error and discard until newline, including complete lines', async () => {
  const s = createServer({ name: 'test', version: '1', tools: [], maxLineChars: 64 });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let out = '';
  stdout.on('data', (c) => (out += c));
  const closed = new Promise((resolve) => s.serveStdio({ stdin, stdout, onClose: resolve }));

  // Complete oversized line in one chunk followed by a valid request.
  stdin.write(`${'a'.repeat(100)}\n{"jsonrpc":"2.0","id":1,"method":"ping"}\n`);
  // Multi-chunk oversized line: must emit only one error, discard tail, then process next line.
  stdin.write('b'.repeat(80));
  stdin.write('c'.repeat(40));
  stdin.write('tail-discarded\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
  stdin.end();
  await closed;

  const frames = out.trim().split('\n').map((l) => JSON.parse(l));
  const parseErrors = frames.filter((f) => f.error?.code === RPC_ERRORS.PARSE);
  assert.equal(parseErrors.length, 2, JSON.stringify(frames));
  assert.deepEqual(frames.filter((f) => f.result).map((f) => f.id), [1, 2]);
});

test('E5: tools/call validates inputSchema (unknown, required, primitive types) in-band as invalid_params', async () => {
  let called = 0;
  const s = createServer({
    name: 'test',
    version: '1',
    tools: [
      {
        definition: {
          name: 'strict',
          description: 'strict',
          inputSchema: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              count: { type: 'number' },
              tags: { type: 'array', items: { type: 'string' } },
            },
            required: ['name'],
            additionalProperties: false,
          },
        },
        handler: async (args) => {
          called++;
          return { content: [{ type: 'text', text: JSON.stringify(args) }] };
        },
      },
    ],
  });

  const call = (args) => s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'strict', arguments: args } });
  for (const [args, pattern] of [
    [{}, /invalid_params:.*name/],
    [{ name: 'ok', extra: 1 }, /invalid_params:.*extra/],
    [{ name: 123 }, /invalid_params:.*string/],
    [{ name: 'ok', count: '5' }, /invalid_params:.*number/],
    [{ name: 'ok', tags: 'a' }, /invalid_params:.*array/],
    [{ name: 'ok', tags: ['a', 2] }, /invalid_params:.*array of strings/],
  ]) {
    const res = await call(args);
    assert.equal(res.result.isError, true, JSON.stringify(res));
    assert.match(res.result.content[0].text, pattern);
  }
  assert.equal(called, 0, 'handler must not run on invalid schema arguments');

  const ok = await call({ name: 'ok', count: 3, tags: ['x', 'y'] });
  assert.equal(ok.result.isError, undefined);
  assert.equal(called, 1);
});
