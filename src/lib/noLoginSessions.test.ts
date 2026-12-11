/**
 * GET-242: 0.2.0 polled `claude-code:check-login`, whose host handler starts a
 * full agent session with an empty prompt and never stops it. With the panel
 * loaded that was an unattended session roughly every two minutes, all day.
 *
 * These run the real Claude and Codex adapters under the real monitor against a
 * fake host that records every channel, so a reintroduced call fails here rather
 * than in someone's transcript folder.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountAdapter } from './providerAdapters';
import type { AccountUsage, Reading } from './statusModel';

const CLAUDE_LOGIN = 'claude-code:check-login';
const CODEX_LOGIN = 'openai-codex:check-login';
const MINUTE = 60_000;

const fixture = JSON.parse(readFileSync(new URL('./fixtures/status-host-0.83.0.json', import.meta.url), 'utf8')) as {
  observations: Array<{ channel: string; payload: unknown }>;
};
const payload = (channel: string) => fixture.observations.find((row) => row.channel === channel)!.payload;

const host = vi.hoisted(() => ({
  channels: [] as string[],
  files: {} as Record<string, string>,
  fetch: vi.fn(),
}));

async function fakeInvoke(channel: string, ...args: unknown[]): Promise<unknown> {
  host.channels.push(channel);
  if (channel === 'read-global-claude-file') {
    const relative = args[0] as string;
    return relative in host.files
      ? { success: true, content: host.files[relative], filePath: `/claude/${relative}` }
      : { success: false };
  }
  if (channel === 'write-global-claude-file') {
    host.files[args[0] as string] = args[1] as string;
    return { success: true, filePath: `/claude/${args[0] as string}` };
  }
  if (channel === 'move-file') {
    const from = (args[0] as string).slice('/claude/'.length);
    host.files[(args[1] as string).slice('/claude/'.length)] = host.files[from];
    delete host.files[from];
    return { success: true };
  }
  if (channel === CODEX_LOGIN || channel === 'codex-usage:refresh') return structuredClone(payload(channel));
  return null;
}

vi.mock('./ipc', () => ({
  invoke: (channel: string, ...args: unknown[]) => fakeInvoke(channel, ...args),
  invokeQuiet: (channel: string, ...args: unknown[]) => fakeInvoke(channel, ...args),
  getUsage: () => fakeInvoke('claude-usage:get'),
  on: () => () => {},
}));

const usageBody = {
  five_hour: { utilization: 12, resets_at: '2026-12-11T23:00:00+00:00' },
  seven_day: { utilization: 34, resets_at: '2026-12-17T09:00:00+00:00' },
  limits: [],
};

async function load() {
  vi.resetModules();
  const { AccountMonitor } = await import('./accountMonitor');
  const { AccountUsageCache } = await import('./accountUsageCache');
  const { claudeAccountAdapter } = await import('./providers/claude');
  const { createCodexAccountAdapter, newCodexReadBudget, CODEX_READ_INTERVAL_MS } = await import('./providers/codex');
  return { AccountMonitor, AccountUsageCache, claudeAccountAdapter, CODEX_READ_INTERVAL_MS,
    codexAdapter: () => createCodexAccountAdapter({ invoke: (channel) => fakeInvoke(channel),
      on: () => () => {}, budget: newCodexReadBudget() }) };
}

const count = (channel: string) => host.channels.filter((name) => name === channel).length;
const signIn = () => { host.files['.credentials.json'] = JSON.stringify({ claudeAiOauth: { accessToken: 'oauth-token' } }); };
const signOut = () => { host.files['.credentials.json'] = JSON.stringify({}); };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 11, 12, 0, 0));
  host.channels.length = 0;
  host.files = {};
  host.fetch.mockReset();
  host.fetch.mockImplementation(async () => ({ ok: true, status: 200, json: async () => usageBody }));
  (globalThis as unknown as { window: unknown }).window = globalThis;
  (globalThis as unknown as { fetch: unknown }).fetch = host.fetch;
  vi.spyOn(console, 'debug').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('no unattended agent sessions (GET-242)', () => {
  it('never invokes claude-code:check-login across many intervals, restarts and usage events', async () => {
    signIn();
    const { AccountMonitor, AccountUsageCache, claudeAccountAdapter } = await load();
    const cache = new AccountUsageCache();
    const monitor = new AccountMonitor(claudeAccountAdapter, cache);
    const published: Reading<AccountUsage>[] = [];
    monitor.start('/workspace', 'lease-1', (reading) => published.push(reading));
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    // A selection boundary restarts the monitor, which used to force a login check.
    for (let restart = 2; restart <= 6; restart += 1) {
      monitor.start('/workspace', `lease-${restart}`, (reading) => published.push(reading));
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      await monitor.refresh(true);
    }
    monitor.stop();
    cache.clear();

    expect(count(CLAUDE_LOGIN)).toBe(0);
    expect(count(CODEX_LOGIN)).toBe(0);
    expect(published.some((reading) => reading.state === 'available')).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps usage cards current through sign-out and sign-in using only local reads', async () => {
    signIn();
    const { AccountMonitor, AccountUsageCache, claudeAccountAdapter } = await load();
    const cache = new AccountUsageCache();
    const monitor = new AccountMonitor(claudeAccountAdapter, cache);
    let latest: Reading<AccountUsage> | undefined;
    monitor.start('/workspace', 'lease', (reading) => { latest = reading; });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(latest?.state).toBe('available');

    signOut();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(latest).toMatchObject({ state: 'unauthenticated', value: null });

    signIn();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(latest?.state).toBe('available');
    expect(latest?.value).not.toBeNull();

    monitor.stop();
    cache.clear();
    expect(count(CLAUDE_LOGIN)).toBe(0);
  });

  it('keeps showing readings when the credentials file is absent, as on a Keychain-only login', async () => {
    const { AccountMonitor, AccountUsageCache, claudeAccountAdapter } = await load();
    const cache = new AccountUsageCache();
    const monitor = new AccountMonitor(claudeAccountAdapter, cache);
    let latest: Reading<AccountUsage> | undefined;
    monitor.start('/workspace', 'lease', (reading) => { latest = reading; });
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(latest?.state).not.toBe('unauthenticated');
    monitor.stop();
    cache.clear();
    expect(count(CLAUDE_LOGIN)).toBe(0);
  });

  it('checks Codex login at most once per read interval, a call that starts no model session', async () => {
    const { AccountMonitor, AccountUsageCache, codexAdapter, CODEX_READ_INTERVAL_MS } = await load();
    const adapter: AccountAdapter = codexAdapter();
    const cache = new AccountUsageCache();
    const monitor = new AccountMonitor(adapter, cache);
    monitor.start('/workspace', 'lease', () => {});
    const span = 6 * CODEX_READ_INTERVAL_MS;
    await vi.advanceTimersByTimeAsync(span);
    monitor.stop();
    cache.clear();

    expect(count(CODEX_LOGIN)).toBeGreaterThan(0);
    expect(count(CODEX_LOGIN)).toBeLessThanOrEqual(span / CODEX_READ_INTERVAL_MS + 1);
    expect(count(CLAUDE_LOGIN)).toBe(0);
  });
});

describe('source guard (GET-242)', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const sources = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && !path.includes(`${join('test', '')}`) ? [path] : [];
  });

  it('never names claude-code:check-login as a channel to call', () => {
    const offenders = sources(root).filter((file) =>
      /['"]claude-code:check-login['"]/.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
