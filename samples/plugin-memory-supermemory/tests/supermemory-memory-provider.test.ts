/**
 * Tests for SupermemoryMemoryProvider, against in-process stand-ins for the Supermemory
 * and GitHub APIs (../fake-apis.ts), with Squad's real LocalMemoryStore in front.
 *
 * They prove:
 * - LOCAL entries and decisions without the flag never leave the machine
 * - an opted-in decision lands in its repo's namespace
 * - decisions are stored for search only unless memory mode is chosen
 * - search covers only repos the GitHub token can read, and fails closed
 * - delete removes the document; unknown ids report false
 * - every call gives up inside its time budget, and Squad keeps the local write
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FSStorageProvider, LocalMemoryStore } from '@bradygaster/squad-sdk';
import type { CopilotMemoryProviderWriteRequest } from '@bradygaster/squad-sdk';
import { FakeGitHub, FakeSupermemory, fakeFetch } from '../fake-apis.js';
import {
  INDEX_FLAG,
  SupermemoryMemoryProvider,
  TimeBudgetError,
  namespaceForRepo,
  type SupermemoryMemoryProviderOptions,
} from '../supermemory-memory-provider.js';

const PAYMENTS = 'octo-org/payments-api';
const WEB = 'octo-org/web-app';
const PLATFORM = 'octo-org/platform-secrets';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(options: Partial<SupermemoryMemoryProviderOptions> = {}) {
  const supermemory = new FakeSupermemory();
  const github = new FakeGitHub('test-github-token', new Set([PAYMENTS, WEB]));
  const provider = new SupermemoryMemoryProvider({
    repo: PAYMENTS,
    searchRepos: [WEB, PLATFORM],
    apiKey: supermemory.apiKey,
    githubToken: github.token,
    fetch: fakeFetch(supermemory, github),
    ...options,
  });
  const root = mkdtempSync(join(tmpdir(), 'squad-supermemory-test-'));
  roots.push(root);
  mkdirSync(join(root, '.squad'), { recursive: true });
  const store = new LocalMemoryStore(new FSStorageProvider(), root, { registeredProviders: [provider] });
  return { supermemory, github, provider, store };
}

/** A decision another team's Squad indexed in its own repo's namespace. */
function seedDecision(supermemory: FakeSupermemory, repo: string, title: string, content: string): void {
  const id = `seed-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  supermemory.seed({
    namespace: namespaceForRepo(repo),
    id,
    content: `${title}\n\n${content}`,
    metadata: { squadId: id, squadClass: 'DECISION', repo, title, loadGuidance: 'ALWAYS' },
  });
}

function decision(overrides: Partial<CopilotMemoryProviderWriteRequest> = {}): CopilotMemoryProviderWriteRequest {
  return {
    title: 'Postgres for the job queue',
    content: 'Background jobs use a Postgres queue with SKIP LOCKED.',
    metadata: { [INDEX_FLAG.key]: INDEX_FLAG.value },
    classification: { class: 'DECISION', allowed: true, reason: 'test', destination: 'decision-inbox', loadGuidance: 'ALWAYS' },
    ...overrides,
  };
}

const searchedNamespaces = (supermemory: FakeSupermemory) =>
  supermemory.calls.filter(call => call.endsWith('/search')).map(call => call.split('/')[2]);

describe('namespaceForRepo', () => {
  it('gives each repo one namespace, whatever the letter case', () => {
    expect(namespaceForRepo('Octo-Org/Payments-API')).toBe(namespaceForRepo(PAYMENTS));
    expect(namespaceForRepo('octo-org/a.b')).not.toBe(namespaceForRepo('octo-org/a-b'));
    const longest = namespaceForRepo(`${'o'.repeat(39)}/${'r'.repeat(100)}`);
    expect(longest.length).toBeLessThanOrEqual(100);
    expect(longest).toMatch(/^[a-zA-Z0-9_:-]+$/);
  });

  it('rejects anything that is not owner/name', () => {
    for (const repo of ['payments-api', 'octo-org/', 'octo-org/..', 'octo org/x', 'https://github.com/octo-org/x']) {
      expect(() => namespaceForRepo(repo), repo).toThrow('owner/name');
    }
  });
});

describe('SupermemoryMemoryProvider with LocalMemoryStore', () => {
  it('keeps LOCAL entries and decisions without the flag on this machine', async () => {
    const { supermemory, store } = setup();

    const local = await store.write({ content: 'The staging database is slow on Mondays.', title: 'Slow staging', requestedClass: 'LOCAL' });
    const unflagged = await store.write({ content: 'Pin Node 22 in our CI images.', title: 'Pin Node 22', requestedClass: 'DECISION' });

    expect(local.stored && unflagged.stored).toBe(true);
    expect(supermemory.calls).toEqual([]);
    const declined = (await store.auditLog()).filter(r => r.action === 'provider-error' && r.provider === 'supermemory');
    expect(declined.map(r => r.reason)).toEqual(['Supermemory provider write failed (NotOptedIn); raw provider error text omitted']);
  });

  it('indexes an opted-in decision in the current repo\'s namespace', async () => {
    const { supermemory, provider, store } = setup();

    const result = await store.write({
      content: 'Background jobs use a Postgres queue with SKIP LOCKED.',
      title: 'Postgres for the job queue',
      author: 'payments-lead',
      requestedClass: 'DECISION',
      metadata: { [INDEX_FLAG.key]: INDEX_FLAG.value },
    });

    expect(result.stored).toBe(true);
    const [document] = supermemory.inNamespace(provider.namespace);
    expect(supermemory.documents).toHaveLength(1);
    expect(document?.content).toBe('Postgres for the job queue\n\nBackground jobs use a Postgres queue with SKIP LOCKED.');
    expect(document?.metadata).toEqual({
      squadId: document?.id,
      squadClass: 'DECISION',
      repo: PAYMENTS,
      title: 'Postgres for the job queue',
      loadGuidance: 'ALWAYS',
      author: 'payments-lead',
    });
    const replicated = (await store.auditLog()).find(r => r.action === 'write' && r.provider === 'supermemory');
    expect(replicated).toMatchObject({ id: document?.id, path: `supermemory:${PAYMENTS}:${document?.id}` });
  });

  it('stores decisions for search only, and asks for memories only in memory mode', async () => {
    const searchOnly = setup();
    await searchOnly.provider.write(decision());
    const [request] = searchOnly.supermemory.addRequests;
    expect(request).toMatchObject({ taskType: 'superrag' });
    expect(request).not.toHaveProperty('dreaming');
    expect(request).not.toHaveProperty('supportingContext');

    const memoryMode = setup({ taskType: 'memory', dreaming: 'instant' });
    await memoryMode.provider.write(decision());
    expect(memoryMode.supermemory.addRequests).toEqual([expect.objectContaining({
      taskType: 'memory',
      dreaming: 'instant',
      supportingContext: expect.stringContaining(PAYMENTS),
    })]);
  });

  it('searches the repos the token can read and never queries the others', async () => {
    const { supermemory, github, store } = setup();
    seedDecision(supermemory, WEB, 'Feature flags for risky rollouts', 'Roll out risky changes behind a feature flag.');
    seedDecision(supermemory, PLATFORM, 'Deploy key rotation', 'Rotate deploy keys every 30 days.');

    const rollout = await store.search('how do we roll out risky changes');
    const keys = await store.search('how often do deploy keys rotate');

    expect(rollout).toEqual([expect.objectContaining({
      title: 'Feature flags for risky rollouts',
      provider: 'supermemory',
      path: expect.stringContaining(`supermemory:${WEB}:`),
      loadGuidance: 'ON-DEMAND',
    })]);
    expect(keys).toEqual([]);
    expect(new Set(searchedNamespaces(supermemory))).toEqual(new Set([namespaceForRepo(PAYMENTS), namespaceForRepo(WEB)]));
    expect(github.calls).toEqual([WEB, PLATFORM]);
  });

  it('searches only the current repo without a GitHub token', async () => {
    const { supermemory, github, store } = setup({ githubToken: '' });
    seedDecision(supermemory, WEB, 'Feature flags for risky rollouts', 'Roll out risky changes behind a feature flag.');

    expect(await store.search('how do we roll out risky changes')).toEqual([]);
    expect(github.calls).toEqual([]);
    expect(searchedNamespaces(supermemory)).toEqual([namespaceForRepo(PAYMENTS)]);
  });

  it('fails closed when GitHub is down or too slow', async () => {
    for (const outage of ['down', 'hang'] as const) {
      const { supermemory, github, provider } = setup({ timeoutMs: 600 });
      seedDecision(supermemory, WEB, 'Feature flags for risky rollouts', 'Roll out risky changes behind a feature flag.');
      github[outage] = true;

      const started = Date.now();
      expect(await provider.search('how do we roll out risky changes')).toEqual([]);
      expect(Date.now() - started, outage).toBeLessThan(600);
      expect(searchedNamespaces(supermemory), outage).toEqual([namespaceForRepo(PAYMENTS)]);
    }
  });

  it('skips a repo GitHub answers 403 or 5xx for, and asks again next time', async () => {
    for (const status of [403, 502]) {
      const { supermemory, github, provider } = setup();
      seedDecision(supermemory, WEB, 'Feature flags for risky rollouts', 'Roll out risky changes behind a feature flag.');
      github.status = status;
      expect(await provider.search('roll out risky changes'), String(status)).toEqual([]);
      github.status = undefined;
      expect(await provider.search('roll out risky changes'), String(status)).toHaveLength(1);
    }
  });

  it('reuses an access answer for a while and sees a revoked repo once it expires', async () => {
    const cached = setup();
    await cached.provider.search('risky changes');
    await cached.provider.search('risky changes');
    expect(cached.github.calls).toEqual([WEB, PLATFORM]);

    const uncached = setup({ accessCacheTtlMs: 0 });
    seedDecision(uncached.supermemory, WEB, 'Feature flags for risky rollouts', 'Roll out risky changes behind a feature flag.');
    expect(await uncached.provider.search('roll out risky changes')).toHaveLength(1);
    uncached.github.readable.delete(WEB);
    expect(await uncached.provider.search('roll out risky changes')).toEqual([]);
  });

  it('deletes the document, and reports an id it doesn\'t hold as not deleted', async () => {
    const { supermemory, provider } = setup();
    const { id } = await provider.write(decision());

    expect(await provider.delete(id)).toBe(true);
    expect(supermemory.documents).toEqual([]);
    expect(await provider.delete(id)).toBe(false);
    expect(await provider.delete('not a document id')).toBe(false);
  });

  it('uses Squad\'s entry id when a write carries one', async () => {
    const { supermemory, provider } = setup();
    const request = { ...decision(), entryId: 'b6f1c2d4-entry' } as CopilotMemoryProviderWriteRequest;

    expect(await provider.write(request)).toEqual({ id: 'b6f1c2d4-entry', path: `supermemory:${PAYMENTS}:b6f1c2d4-entry` });
    expect((await provider.search('Postgres job queue')).map(hit => hit.id)).toEqual(['b6f1c2d4-entry']);
    expect(await provider.delete('b6f1c2d4-entry')).toBe(true);
    expect(supermemory.documents).toEqual([]);
  });

  it('ignores results it did not write', async () => {
    const { supermemory, provider } = setup();
    supermemory.seed({
      namespace: provider.namespace,
      id: 'someone-else',
      content: 'Postgres job queue notes from another tool.',
      metadata: { squadClass: 'DECISION' },
    });

    expect(await provider.search('Postgres job queue')).toEqual([]);
  });

  it('reads a namespace Supermemory answers 404 for as empty, and fails on other errors', async () => {
    const { supermemory, provider } = setup({ githubToken: '' });
    supermemory.searchStatus = 404;
    expect(await provider.search('which queue should background jobs use')).toEqual([]);
    supermemory.searchStatus = 500;
    await expect(provider.search('which queue should background jobs use')).rejects.toThrow();
  });

  it('reports status for a missing key, a new namespace and a rejected key', async () => {
    const supermemory = new FakeSupermemory();
    const fetch = fakeFetch(supermemory, new FakeGitHub('t', new Set()));
    const status = (apiKey: string) => new SupermemoryMemoryProvider({ repo: PAYMENTS, apiKey, githubToken: '', fetch }).status();

    expect(await status('')).toMatchObject({ id: 'supermemory', available: false, reason: expect.stringContaining('SUPERMEMORY_API_KEY') });
    expect(await status(supermemory.apiKey)).toEqual({ id: 'supermemory', name: 'Supermemory', available: true });
    expect(await status('wrong-key')).toEqual({ id: 'supermemory', name: 'Supermemory', available: false, reason: 'Supermemory answered 401' });
  });

  it('gives up inside its time budget, even mid-answer, while Squad keeps the local write', async () => {
    for (const outage of ['hang', 'stall'] as const) {
      const { supermemory, provider, store } = setup({ timeoutMs: 200 });
      supermemory[outage] = true;

      const started = Date.now();
      const result = await store.write({
        content: 'Background jobs use a Postgres queue with SKIP LOCKED.',
        title: 'Postgres for the job queue',
        requestedClass: 'DECISION',
        metadata: { [INDEX_FLAG.key]: INDEX_FLAG.value },
      });

      expect(result.stored, outage).toBe(true);
      expect(Date.now() - started, outage).toBeLessThan(1500);
      expect(JSON.stringify(await store.auditLog()), outage).toContain('Supermemory provider write failed (TimeBudgetSpent)');
      await expect(provider.search('Postgres job queue'), outage).rejects.toThrow(TimeBudgetError);
    }
  });
});
