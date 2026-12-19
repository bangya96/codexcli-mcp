// JSON-RPC 2.0 over newline-delimited stdio: the subset of MCP this server needs.
// stdout carries protocol frames only; diagnostics go through the injected logger (stderr).

import { StringDecoder } from 'node:string_decoder';
import { ValidationError, envHint } from './contracts.mjs';

export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05']);
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

export const RPC_ERRORS = Object.freeze({
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  BUSY: -32000,
});

const MAX_LINE_CHARS = 16 * 1024 * 1024;

export function negotiateProtocolVersion(requested) {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
}

export function formatToolError(err) {
  const code = err && typeof err === 'object' && err.code ? `${err.code}: ` : '';
  let text = `${code}${err?.message || String(err)}`;
  if (Array.isArray(err?.searched) && err.searched.length) {
    text += `\nSearched:\n${err.searched.map((p) => `  ${p}`).join('\n')}\nSet CODEXCLI_MCP_CODEX_PATH to the codex binary.`;
  }
  if (['codex_not_found', 'auth_required'].includes(err?.code)) {
    const hint = envHint();
    if (hint) text += `\n${hint}`;
  }
  return text;
}

function validateArgs(args, schema) {
  if (!schema || typeof schema !== 'object') return;
  const props = schema.properties || {};
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!Object.hasOwn(props, key)) throw new ValidationError(`unknown field: ${key}`);
    }
  }
  if (Array.isArray(schema.required)) {
    for (const key of schema.required) {
      if (!Object.hasOwn(args, key) || args[key] === undefined) {
        throw new ValidationError(`missing required field: ${key}`);
      }
    }
  }
  for (const [key, prop] of Object.entries(props)) {
    if (!Object.hasOwn(args, key) || args[key] === undefined) continue;
    const val = args[key];
    if (prop.type === 'string' && typeof val !== 'string') {
      throw new ValidationError(`${key} must be a string`);
    }
    if (prop.type === 'number' && (typeof val !== 'number' || !Number.isFinite(val))) {
      throw new ValidationError(`${key} must be a number`);
    }
    if (prop.type === 'boolean' && typeof val !== 'boolean') {
      throw new ValidationError(`${key} must be a boolean`);
    }
    if (prop.type === 'array') {
      if (!Array.isArray(val)) throw new ValidationError(`${key} must be an array`);
      if (prop.items?.type === 'string' && val.some((item) => typeof item !== 'string')) {
        throw new ValidationError(`${key} must be an array of strings`);
      }
    }
  }
}

/**
 * tools: [{definition: {name, description, inputSchema, annotations?}, handler(args, {signal})}]
 * A handler returns an MCP CallToolResult ({content, structuredContent?, isError?}).
 * Thrown errors become isError results so the model can read them.
 */
export function createServer({ name, version, instructions, tools, maxInFlight = 16, maxLineChars = MAX_LINE_CHARS, log = () => {} }) {
  const byName = new Map(tools.map((t) => [t.definition.name, t]));
  const inFlight = new Map(); // JSON(id) -> AbortController

  const error = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  const result = (id, value) => ({ jsonrpc: '2.0', id, result: value });

  async function callTool(id, params) {
    const tool = byName.get(params?.name);
    if (!tool) return error(id, RPC_ERRORS.INVALID_PARAMS, `Unknown tool: ${params?.name}`);
    const args = params.arguments ?? {};
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      return error(id, RPC_ERRORS.INVALID_PARAMS, 'Tool arguments must be an object');
    }
    const key = JSON.stringify(id);
    if (inFlight.has(key)) return error(id, RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: duplicate request id');
    if (inFlight.size >= maxInFlight) return error(id, RPC_ERRORS.BUSY, 'Server busy: too many concurrent tool calls');
    const controller = new AbortController();
    inFlight.set(key, controller);
    try {
      validateArgs(args, tool.definition.inputSchema);
      return result(id, await tool.handler(args, { signal: controller.signal }));
    } catch (err) {
      if (!(err && err.code === 'invalid_params')) log(`tool ${params.name} failed: ${err?.stack || err}`);
      return result(id, { content: [{ type: 'text', text: formatToolError(err) }], isError: true });
    } finally {
      inFlight.delete(key);
    }
  }

  async function handle(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return error(null, RPC_ERRORS.INVALID_REQUEST, 'Invalid Request');
    }
    // Responses to server-initiated requests: we never send any, so ignore.
    if (!('method' in msg) && ('result' in msg || 'error' in msg)) return null;
    const hasId = Object.hasOwn(msg, 'id');
    const validId = typeof msg.id === 'string' || (typeof msg.id === 'number' && Number.isFinite(msg.id));
    if (hasId && !validId) {
      return error(null, RPC_ERRORS.INVALID_REQUEST, 'Invalid Request');
    }
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return error(hasId ? msg.id : null, RPC_ERRORS.INVALID_REQUEST, 'Invalid Request');
    }
    const isNotification = !hasId;
    const { id, method, params } = msg;

    if (isNotification) {
      if (method === 'notifications/cancelled') {
        inFlight.get(JSON.stringify(params?.requestId))?.abort();
      }
      return null;
    }

    switch (method) {
      case 'initialize':
        return result(id, {
          protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name, version },
          ...(instructions ? { instructions } : {}),
        });
      case 'notifications/initialized':
        return null;
      case 'notifications/cancelled': {
        inFlight.get(JSON.stringify(params?.requestId))?.abort();
        return null;
      }
      case 'ping':
        return result(id, {});
      case 'tools/list':
        return result(id, { tools: [...byName.values()].map((t) => t.definition) });
      case 'tools/call':
        return callTool(id, params);
      default:
        return error(id, RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  /** Handle one raw line. Returns a response object/array, or null when nothing is owed. */
  async function handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return error(null, RPC_ERRORS.PARSE, 'Parse error');
    }
    if (Array.isArray(msg)) {
      if (msg.length === 0) return error(null, RPC_ERRORS.INVALID_REQUEST, 'Invalid Request');
      const responses = (await Promise.all(msg.map(handle))).filter(Boolean);
      return responses.length ? responses : null;
    }
    return handle(msg);
  }

  function serveStdio({ stdin = process.stdin, stdout = process.stdout, onClose } = {}) {
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let discarding = false;
    let stdoutBroken = false;
    const pending = new Set();
    // Ignore EPIPE/stream errors when the client closes its end early.
    stdout.on('error', () => { stdoutBroken = true; });
    const write = (response) => {
      if (response && !stdoutBroken && !stdout.destroyed && !stdout.writableEnded) {
        stdout.write(`${JSON.stringify(response)}\n`);
      }
    };
    const dispatch = (line) => {
      const p = handleLine(line)
        .then(write)
        .catch((err) => {
          log(`dispatch failed: ${err?.stack || err}`);
          write(error(null, RPC_ERRORS.INTERNAL, 'Internal error'));
        })
        .finally(() => pending.delete(p));
      pending.add(p);
    };
    stdin.on('data', (chunk) => {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      if (discarding) {
        const nl = text.indexOf('\n');
        if (nl === -1) return;
        discarding = false;
        buffer = text.slice(nl + 1);
      } else {
        buffer += text;
      }
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl !== -1) {
          const line = buffer.slice(0, nl).replace(/\r$/, '');
          buffer = buffer.slice(nl + 1);
          if (line.length > maxLineChars) {
            write(error(null, RPC_ERRORS.PARSE, 'Parse error: message too large'));
          } else if (line.trim()) {
            dispatch(line);
          }
        } else {
          if (buffer.length > maxLineChars) {
            buffer = '';
            discarding = true;
            write(error(null, RPC_ERRORS.PARSE, 'Parse error: message too large'));
          }
          break;
        }
      }
    });
    stdin.on('end', async () => {
      if (!discarding) {
        const rest = (buffer + decoder.end()).replace(/\r$/, '');
        buffer = '';
        if (rest.length > maxLineChars) {
          write(error(null, RPC_ERRORS.PARSE, 'Parse error: message too large'));
        } else if (rest.trim()) {
          dispatch(rest);
        }
      } else {
        buffer = '';
        decoder.end();
      }
      for (const controller of inFlight.values()) controller.abort();
      await Promise.allSettled([...pending]);
      if (!onClose) return;
      if (stdoutBroken || stdout.destroyed || stdout.writableEnded) {
        onClose();
      } else {
        let closed = false;
        const done = () => { if (!closed) { closed = true; onClose(); } };
        stdout.once('error', done);
        stdout.write('', done);
      }
    });
  }

  return { handle, handleLine, serveStdio };
}
