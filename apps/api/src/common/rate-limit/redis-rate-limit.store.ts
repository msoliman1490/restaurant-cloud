import * as net from 'net';
import * as tls from 'tls';
import { RateLimitConsumeResult, RateLimitStore } from './rate-limit.store';

export interface RedisStoreConfig {
  url: string;
  keyPrefix?: string;
  timeoutMs?: number;
  /** Optional command executor override for unit testing in network-isolated sandboxes. */
  commandExecutor?: (command: string[]) => Promise<unknown>;
}

const ATOMIC_WINDOW_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local pttl = redis.call('PTTL', KEYS[1])
if pttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  pttl = tonumber(ARGV[1])
end
return {current, pttl}
`.trim();

export function encodeRespCommand(args: string[]): Buffer {
  const parts: string[] = [`*${args.length}\r\n`];
  for (const arg of args) {
    const byteLen = Buffer.byteLength(arg, 'utf8');
    parts.push(`$${byteLen}\r\n${arg}\r\n`);
  }
  return Buffer.from(parts.join(''), 'utf8');
}

interface ParsedResp {
  value: unknown;
  nextOffset: number;
}

export function tryParseResp(buf: Buffer, offset = 0): ParsedResp | null {
  if (offset >= buf.length) return null;
  const prefix = String.fromCharCode(buf[offset]!);
  const lineEnd = buf.indexOf('\r\n', offset);
  if (lineEnd === -1) return null;

  if (prefix === '+') {
    return {
      value: buf.subarray(offset + 1, lineEnd).toString('utf8'),
      nextOffset: lineEnd + 2,
    };
  }
  if (prefix === '-') {
    const msg = buf.subarray(offset + 1, lineEnd).toString('utf8');
    return {
      value: new Error(`Redis error: ${msg}`),
      nextOffset: lineEnd + 2,
    };
  }
  if (prefix === ':') {
    return {
      value: Number.parseInt(buf.subarray(offset + 1, lineEnd).toString('utf8'), 10),
      nextOffset: lineEnd + 2,
    };
  }
  if (prefix === '$') {
    const len = Number.parseInt(buf.subarray(offset + 1, lineEnd).toString('utf8'), 10);
    if (len < 0) {
      return { value: null, nextOffset: lineEnd + 2 };
    }
    const bodyStart = lineEnd + 2;
    const bodyEnd = bodyStart + len;
    if (buf.length < bodyEnd + 2) return null;
    return {
      value: buf.subarray(bodyStart, bodyEnd).toString('utf8'),
      nextOffset: bodyEnd + 2,
    };
  }
  if (prefix === '*') {
    const count = Number.parseInt(buf.subarray(offset + 1, lineEnd).toString('utf8'), 10);
    if (count < 0) {
      return { value: null, nextOffset: lineEnd + 2 };
    }
    const items: unknown[] = [];
    let cursor = lineEnd + 2;
    for (let i = 0; i < count; i++) {
      const parsed = tryParseResp(buf, cursor);
      if (!parsed) return null;
      items.push(parsed.value);
      cursor = parsed.nextOffset;
    }
    return { value: items, nextOffset: cursor };
  }
  throw new Error(`Unsupported RESP prefix: ${prefix}`);
}

/**
 * Zero-dependency distributed atomic Redis RateLimitStore (RESP2 over TCP/TLS).
 * Executes a single atomic Lua EVAL script (INCR + PEXPIRE + PTTL) so multiple
 * API instances share one exact rate-limit counter with strict TTL expiry.
 */
export class RedisRateLimitStore implements RateLimitStore {
  readonly isDistributed = true;
  private readonly host: string;
  private readonly port: number;
  private readonly useTls: boolean;
  private readonly username?: string;
  private readonly password?: string;
  private readonly dbIndex: number;
  private readonly keyPrefix: string;
  private readonly timeoutMs: number;
  private readonly commandExecutor?: (command: string[]) => Promise<unknown>;

  constructor(config: RedisStoreConfig) {
    let parsed: URL;
    try {
      parsed = new URL(config.url);
    } catch {
      throw new Error('Invalid REDIS_URL format. Expected redis:// or rediss:// URL.');
    }
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      throw new Error(`Unsupported Redis protocol '${parsed.protocol}'. Use redis:// or rediss://.`);
    }
    this.host = parsed.hostname || '127.0.0.1';
    this.port = parsed.port ? Number.parseInt(parsed.port, 10) : 6379;
    this.useTls = parsed.protocol === 'rediss:';
    this.username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
    this.password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
    const rawDb = parsed.pathname.replace(/^\//, '');
    this.dbIndex = rawDb ? Number.parseInt(rawDb, 10) : 0;
    this.keyPrefix = config.keyPrefix ?? 'rc:rl:';
    this.timeoutMs = Math.max(200, config.timeoutMs ?? 1500);
    this.commandExecutor = config.commandExecutor;
  }

  async ping(): Promise<boolean> {
    const res = await this.executeCommand(['PING']);
    return res === 'PONG';
  }

  async consume(
    key: string,
    limit: number,
    windowMs: number,
    nowMs = Date.now()
  ): Promise<RateLimitConsumeResult> {
    const safeLimit = Math.max(1, Math.floor(limit));
    const safeWindow = Math.max(1_000, Math.floor(windowMs));
    const redisKey = `${this.keyPrefix}${key}`;

    const result = await this.executeCommand([
      'EVAL',
      ATOMIC_WINDOW_LUA,
      '1',
      redisKey,
      String(safeWindow),
    ]);

    if (!Array.isArray(result) || result.length < 2) {
      throw new Error('Unexpected Redis EVAL response for rate-limit counter');
    }

    const current = Number(result[0]);
    const pttl = Math.max(1, Number(result[1]));
    const resetAtMs = nowMs + pttl;
    const allowed = current <= safeLimit;

    return {
      allowed,
      limit: safeLimit,
      remaining: allowed ? Math.max(0, safeLimit - current) : 0,
      resetAtMs,
      retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(pttl / 1000)),
    };
  }

  private executeCommand(command: string[]): Promise<unknown> {
    if (this.commandExecutor) {
      return this.commandExecutor(command);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket: net.Socket = this.useTls
        ? tls.connect({ host: this.host, port: this.port, servername: this.host })
        : net.createConnection({ host: this.host, port: this.port });

      const finish = (err?: Error, val?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (err) reject(err);
        else resolve(val);
      };

      const timer = setTimeout(() => {
        finish(new Error(`Redis command timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

      const pipeline: string[][] = [];
      if (this.password) {
        pipeline.push(
          this.username ? ['AUTH', this.username, this.password] : ['AUTH', this.password]
        );
      }
      if (Number.isInteger(this.dbIndex) && this.dbIndex > 0) {
        pipeline.push(['SELECT', String(this.dbIndex)]);
      }
      pipeline.push(command);

      let responseBuf = Buffer.alloc(0);
      const responses: unknown[] = [];

      const connectEvent = this.useTls ? 'secureConnect' : 'connect';
      socket.on(connectEvent, () => {
        const payload = Buffer.concat(pipeline.map(encodeRespCommand));
        socket.write(payload);
      });

      socket.on('data', (chunk: Buffer) => {
        responseBuf = Buffer.concat([responseBuf, chunk]);
        try {
          let offset = 0;
          while (responses.length < pipeline.length) {
            const parsed = tryParseResp(responseBuf, offset);
            if (!parsed) break;
            if (parsed.value instanceof Error) {
              finish(parsed.value);
              return;
            }
            responses.push(parsed.value);
            offset = parsed.nextOffset;
          }
          if (offset > 0) {
            responseBuf = responseBuf.subarray(offset);
          }
          if (responses.length === pipeline.length) {
            finish(undefined, responses[responses.length - 1]);
          }
        } catch (err) {
          finish(err as Error);
        }
      });

      socket.on('error', (err) => finish(err));
      socket.on('close', () => {
        if (!settled) {
          finish(new Error('Redis connection closed unexpectedly'));
        }
      });
    });
  }
}
