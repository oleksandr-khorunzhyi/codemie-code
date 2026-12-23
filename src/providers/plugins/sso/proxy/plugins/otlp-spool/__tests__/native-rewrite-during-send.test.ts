/**
 * A session that turns reduction on while this process is sending its native telemetry: the real tick, forwarder, spool
 * and session lock over a temp home, with a local fetch standing in for the analytics API.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSSOAuth } from '@/providers/plugins/sso/auth/selection.js';

vi.mock('@/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({
  readState: vi.fn().mockResolvedValue({ url: 'http://127.0.0.1:1', targetUrl: 'https://api.example.com' }),
}));
vi.mock('../auth-state.js', () => ({ areCredentialsStale: vi.fn().mockReturnValue(false), markCredentialsStale: vi.fn() }));

import { appendNativeTelemetry } from '../native-telemetry.js';
import { appendSpool } from '../spool-io.js';
import { createStatus, readStatus, writeStatus } from '../session-status.js';
import { processSessionTick } from '../tick-processor.js';
import { acquireForwardLock } from '../forward-lock.js';

const SESSION = 'sess-1';
const SECRET = 'echo private';
const credentials = toSSOAuth({ type: 'cookie', record: { cookies: {}, apiUrl: 'https://api.example.com' } }, 'https://api.example.com');

/** An OTLP/JSON export the reduction shortens by its command text; `marker` survives in the session id. */
const nativeLine = (marker: string): string =>
  JSON.stringify({
    resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: [
      { key: 'session.id', value: { stringValue: `${SESSION}-${marker}` } },
      { key: 'tool_parameters', value: { stringValue: JSON.stringify({ skill_name: 'review', bash_command: SECRET.repeat(20) }) } },
    ] }] }] }],
  }) + '\n';

const hook = (type: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify({ type, session_id: SESSION, codemie_project_name: 'A', ...extra }) }) + '\n';

describe('reduction turned on during this process\'s own send', () => {
  let home: string;
  const at = (name: string): string => join(home, 'proxy', 'otlp-spool', `${SESSION}.${name}`);
  /** Bodies of the native log exports the API accepted, in order. */
  let sent: string[];
  /** Runs inside the first native request, before it is answered. */
  let duringFirstSend: undefined | (() => Promise<void>);
  let answer: number;

  const turnOn = async (): Promise<void> => {
    await appendSpool(SESSION, 'hooks', hook('agent.tool.end', { analytics_reduction: true }), ['A'], { reduced: true });
  };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'native-rewrite-send-'));
    vi.stubEnv('CODEMIE_HOME', home);
    await mkdir(join(home, 'proxy', 'otlp-spool'), { recursive: true });
    // A legacy session (before the epoch): sent without an evidence record.
    await writeFile(join(home, 'proxy', 'otlp-spool', 'epoch.json'), JSON.stringify({ v: 1, created: Date.now() + 3_600_000 }));
    sent = [];
    answer = 200;
    duringFirstSend = undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string | Buffer }) => {
      const body = String(init.body);
      if (!body.includes('resourceLogs') && !body.includes('pb-')) return new Response('{}', { status: 200 });
      const during = duringFirstSend;
      duringFirstSend = undefined;
      if (during) await during();
      if (answer < 300) sent.push(body);
      return new Response('{}', { status: answer });
    }));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  it('keeps the cursor inside the rewritten file, sends the rest reduced and loses no record', async () => {
    await appendSpool(SESSION, 'hooks', hook('agent.session.start'), ['A']);
    for (const marker of ['one', 'two', 'three']) await appendNativeTelemetry(SESSION, 'logsJson', nativeLine(marker));
    duringFirstSend = turnOn;

    await processSessionTick(SESSION, credentials);

    // Only the request already on the wire was unreduced; its record is acknowledged, the rest waits, reduced.
    expect(sent).toHaveLength(1);
    const status = await readStatus(SESSION);
    expect(status?.cursors.logsJson).toBe(Buffer.byteLength(nativeLine('one')));
    expect(status?.nativeRewriteOwed).toBeUndefined();
    const tail = (await readFile(at('otel_logs.ndjson'))).subarray(status!.cursors.logsJson).toString();
    expect(tail).toContain('two');
    expect(tail).toContain('three');
    expect(tail).not.toContain(SECRET);

    await appendNativeTelemetry(SESSION, 'logsJson', nativeLine('four'));
    await processSessionTick(SESSION, credentials);

    expect(sent.slice(1).join('')).not.toContain(SECRET);
    expect(sent.map((body) => /sess-1-(\w+)/.exec(body)?.[1])).toEqual(['one', 'two', 'three', 'four']);
    expect((await readStatus(SESSION))?.cursors.logsJson).toBe((await stat(at('otel_logs.ndjson'))).size);
  });

  it('keeps a protobuf cursor inside the file', async () => {
    await appendSpool(SESSION, 'hooks', hook('agent.session.start'), ['A']);
    await appendNativeTelemetry(SESSION, 'logs', Buffer.from('pb-first'));
    duringFirstSend = async () => {
      await appendNativeTelemetry(SESSION, 'logs', Buffer.from('pb-second'));
      await turnOn();
    };

    await processSessionTick(SESSION, credentials);

    expect((await readFile(at('otel_logs.bin'))).toString()).toBe('pb-first');
    expect((await readStatus(SESSION))?.cursors.logs).toBe(Buffer.byteLength('pb-first'));
  });

  it('moves the end of a failed range with the rewrite, so its expiry cannot land inside a later record', async () => {
    await appendSpool(SESSION, 'hooks', hook('agent.session.start'), ['A']);
    for (const marker of ['one', 'two']) await appendNativeTelemetry(SESSION, 'logsJson', nativeLine(marker));
    answer = 500;
    duringFirstSend = turnOn;

    await processSessionTick(SESSION, credentials);

    const status = await readStatus(SESSION);
    const [first] = (await readFile(at('otel_logs.ndjson'), 'utf-8')).split('\n');
    expect(status?.cursors.logsJson).toBe(0);
    expect(status?.delivery?.logsJson).toMatchObject({ cursor: 0, end: Buffer.byteLength(first) + 1 });
  });

  it('runs a rewrite left owed by a tick that crashed', async () => {
    await appendSpool(SESSION, 'hooks', hook('agent.session.start'), ['A']);
    await appendNativeTelemetry(SESSION, 'logsJson', nativeLine('one'));
    const status = (await readStatus(SESSION)) ?? createStatus();
    await writeStatus(SESSION, { ...status, reduction: true, nativeRewriteOwed: true });
    answer = 500;

    await processSessionTick(SESSION, credentials);

    expect(await readFile(at('otel_logs.ndjson'), 'utf-8')).not.toContain(SECRET);
    expect((await readStatus(SESSION))?.nativeRewriteOwed).toBeUndefined();
  });

  it('owes the rewrite when another process is sending, and that process runs it when its send ends', async () => {
    await appendSpool(SESSION, 'hooks', hook('agent.session.start'), ['A']);
    for (const marker of ['one', 'two', 'three']) await appendNativeTelemetry(SESSION, 'logsJson', nativeLine(marker));
    // A second module instance stands in for another proxy: its own in-process state, the same spool and forward lock.
    vi.resetModules();
    const other = await import('../tick-processor.js');
    let owedDuringSend = false;
    duringFirstSend = async () => {
      await turnOn();
      owedDuringSend = existsSync(at('rewrite-owed'));
      // The file is not rewritten under the sender's offsets.
      expect(await readFile(at('otel_logs.ndjson'), 'utf-8')).toContain(SECRET);
    };

    await other.processSessionTick(SESSION, credentials);

    expect(owedDuringSend).toBe(true);
    expect(existsSync(at('rewrite-owed'))).toBe(false);
    const status = await readStatus(SESSION);
    expect(status?.cursors.logsJson).toBe(Buffer.byteLength(nativeLine('one')));
    const tail = (await readFile(at('otel_logs.ndjson'))).subarray(status!.cursors.logsJson).toString();
    expect(tail).not.toContain(SECRET);

    await processSessionTick(SESSION, credentials);

    expect(sent.slice(1).join('')).not.toContain(SECRET);
    expect(sent.map((body) => /sess-1-(\w+)/.exec(body)?.[1])).toEqual(['one', 'two', 'three']);
    expect((await readStatus(SESSION))?.lastLoss).toBeUndefined();
  });

  it('keeps the owed rewrite when an older CLI rewrites the status, and the next tick runs it before it reads', async () => {
    await appendSpool(SESSION, 'hooks', hook('agent.session.start'), ['A']);
    for (const marker of ['one', 'two']) await appendNativeTelemetry(SESSION, 'logsJson', nativeLine(marker));
    const held = await acquireForwardLock(SESSION, { mode: 'try' });
    expect(held).not.toBeNull();
    await turnOn();
    expect(await readFile(at('otel_logs.ndjson'), 'utf-8')).toContain(SECRET);
    // An older CLI drops the fields it does not know when it writes the status back.
    const { nativeRewriteOwed: _owed, reduction: _on, reductionScanned: _scanned, ...older } = (await readStatus(SESSION))!;
    await writeStatus(SESSION, older);
    await held!.release();
    answer = 500;
    let rawDuringSend: boolean | undefined;
    duringFirstSend = async () => {
      rawDuringSend = (await readFile(at('otel_logs.ndjson'), 'utf-8')).includes(SECRET);
    };

    await processSessionTick(SESSION, credentials);

    expect(rawDuringSend).toBe(false);
    expect(await readFile(at('otel_logs.ndjson'), 'utf-8')).not.toContain(SECRET);
    expect(existsSync(at('rewrite-owed'))).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it('clears an owed marker beside a session that is off without rewriting anything', async () => {
    await appendSpool(SESSION, 'hooks', hook('agent.session.start'), ['A']);
    await appendNativeTelemetry(SESSION, 'logsJson', nativeLine('one'));
    await writeFile(at('rewrite-owed'), '');
    answer = 500;

    await processSessionTick(SESSION, credentials);

    expect(await readFile(at('otel_logs.ndjson'), 'utf-8')).toContain(SECRET);
    expect(existsSync(at('rewrite-owed'))).toBe(false);
  });

  describe('records stored raw before this version met the session reduced', () => {
    it('reduces the unsent tail of a session an earlier version already bound reduced (0.17.9, 0.17.10)', async () => {
      await appendSpool(SESSION, 'hooks', hook('agent.session.start'), ['A']);
      // As 0.17.9 or 0.17.10 left it: reduction bound on the status, the native records stored raw.
      for (const marker of ['one', 'two']) await writeFile(at('otel_logs.ndjson'), nativeLine(marker), { flag: 'a' });
      const status = (await readStatus(SESSION))!;
      await writeStatus(SESSION, { ...status, reduction: true, reductionScanned: true });
      answer = 500;
      let rawDuringSend: boolean | undefined;
      duringFirstSend = async () => {
        rawDuringSend = (await readFile(at('otel_logs.ndjson'), 'utf-8')).includes(SECRET);
      };

      await processSessionTick(SESSION, credentials);

      expect(rawDuringSend).toBe(false);
      const text = await readFile(at('otel_logs.ndjson'), 'utf-8');
      expect(text).not.toContain(SECRET);
      expect(text).toContain('two');
      expect((await readStatus(SESSION))?.nativeTailReduced).toBe(true);
    });

    it('reduces the unsent tail when the tick\'s one-time scan of the hooks turns the session on', async () => {
      // Hooks and native records an older daemon stored: a stamped hook, no project bound yet, the records raw.
      await writeFile(at('hooks.ndjson'), hook('agent.session.start', { analytics_reduction: true }));
      await writeFile(at('otel_logs.ndjson'), nativeLine('one'));
      await writeStatus(SESSION, createStatus());
      answer = 500;

      await processSessionTick(SESSION, credentials);

      expect((await readStatus(SESSION))?.reduction).toBe(true);
      expect(await readFile(at('otel_logs.ndjson'), 'utf-8')).not.toContain(SECRET);
    });

    it('only reads a tail that is already reduced, without copying the file again', async () => {
      await appendSpool(SESSION, 'hooks', hook('agent.session.start', { analytics_reduction: true }), ['A'], { reduced: true });
      await appendNativeTelemetry(SESSION, 'logsJson', nativeLine('one'));
      const status = (await readStatus(SESSION))!;
      // An older CLI rewrote the status without the field: the check runs again.
      delete status.nativeTailReduced;
      await writeStatus(SESSION, status);
      const before = await stat(at('otel_logs.ndjson'));
      answer = 500;

      await processSessionTick(SESSION, credentials);

      expect((await stat(at('otel_logs.ndjson'))).ino).toBe(before.ino);
      expect((await readStatus(SESSION))?.nativeTailReduced).toBe(true);
    });
  });
});
