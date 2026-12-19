/**
 * Supermemory memory provider demo, with synthetic data.
 *
 * Three Squad projects in one org each record decisions. The payments team opts one
 * decision in, then searches across repos. Run:
 *
 *   npm start                 offline, against in-process stand-ins for Supermemory and GitHub
 *   npm start -- --live       real Supermemory API (needs SUPERMEMORY_API_KEY); GitHub stays a
 *                             stand-in because the repos are made up. Cleans up after itself.
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { FSStorageProvider, LocalMemoryStore } from '@bradygaster/squad-sdk';
import { Supermemory, SupermemoryError } from 'supermemory';
import { FakeGitHub, FakeSupermemory, fakeFetch } from './fake-apis.js';
import { INDEX_FLAG, SupermemoryMemoryProvider, namespaceForRepo } from './supermemory-memory-provider.js';

const live = process.argv.includes('--live');
const PAYMENTS = 'octo-org/payments-api';
const WEB = 'octo-org/web-app';
const PLATFORM = 'octo-org/platform-secrets';

const github = new FakeGitHub('demo-github-token', new Set([PAYMENTS, WEB]));
const supermemory = new FakeSupermemory();
const standIns = fakeFetch(supermemory, github);
// Live: Supermemory calls go to the real API; GitHub calls still go to the stand-in.
const routedFetch: typeof fetch = live
  ? (input, init) => (String(input instanceof Request ? input.url : input).startsWith('https://api.github.com/') ? standIns(input, init) : fetch(input, init))
  : standIns;
const apiKey = live ? process.env['SUPERMEMORY_API_KEY'] : supermemory.apiKey;
const prefix = live ? `squad-demo-${randomUUID().slice(0, 8)}` : 'squad';
const roots: string[] = [];

function section(n: number, title: string): void {
  console.log(`\n── ${n}. ${title} ${'─'.repeat(Math.max(0, 50 - title.length))}`);
}

async function openSquad(repo: string, searchRepos: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'squad-supermemory-'));
  roots.push(root);
  mkdirSync(join(root, '.squad'), { recursive: true });
  const provider = new SupermemoryMemoryProvider({
    repo,
    searchRepos,
    apiKey,
    githubToken: github.token,
    namespacePrefix: prefix,
    fetch: routedFetch,
  });
  const store = new LocalMemoryStore(new FSStorageProvider(), root, { registeredProviders: [provider] });
  return { repo, provider, store };
}

async function supermemoryIdOf(store: LocalMemoryStore, title: string): Promise<string | undefined> {
  const record = (await store.auditLog()).find(r => r.action === 'write' && r.provider === 'supermemory' && r.title === title);
  return record?.id;
}

async function waitUntilSearchable(repo: string, id: string): Promise<void> {
  const client = new Supermemory({ apiKey });
  for (let attempt = 0; attempt < 60; attempt++) {
    const document = await client.documents.get(namespaceForRepo(repo, prefix), id);
    if (document.system.status === 'done') return;
    if (document.system.status === 'failed') throw new Error(`Supermemory could not process ${id}`);
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error(`${id} was still processing after two minutes`);
}

async function main(): Promise<void> {
  if (live && !apiKey) throw new Error('Set SUPERMEMORY_API_KEY for --live. The demo never prints it.');
  console.log(`Supermemory memory provider for Squad (${live ? 'live Supermemory, stand-in GitHub' : 'offline stand-ins'})`);

  section(1, 'Three Squad projects');
  const payments = await openSquad(PAYMENTS, [WEB, PLATFORM]);
  const web = await openSquad(WEB);
  const platform = await openSquad(PLATFORM);
  console.log(`  payments-api searches ${WEB} and ${PLATFORM} too`);
  console.log(`  its GitHub token can read ${PAYMENTS} and ${WEB}, not ${PLATFORM}`);

  section(2, 'Each team records decisions');
  const flagged = { [INDEX_FLAG.key]: INDEX_FLAG.value };
  await web.store.write({
    title: 'Feature flags for risky rollouts',
    content: 'Roll out risky changes behind a feature flag, and remove the flag within two sprints.',
    author: 'web-lead',
    requestedClass: 'DECISION',
    metadata: flagged,
  });
  await platform.store.write({
    title: 'Deploy key rotation',
    content: 'Rotate deploy keys every 30 days through the platform runbook.',
    author: 'platform-lead',
    requestedClass: 'DECISION',
    metadata: flagged,
  });
  await payments.store.write({
    title: 'Staging database is slow on Mondays',
    content: 'The staging database is slow on Monday mornings while the weekly restore runs.',
    author: 'payments-dev',
    requestedClass: 'LOCAL',
  });
  await payments.store.write({
    title: 'Pin Node 22 in CI images',
    content: 'Pin Node 22 in our CI images until the queue worker supports Node 24.',
    author: 'payments-dev',
    requestedClass: 'DECISION',
  });
  const queueTitle = 'Postgres for the job queue';
  await payments.store.write({
    title: queueTitle,
    content: 'Background jobs use a Postgres queue with SKIP LOCKED instead of a separate Redis queue.',
    author: 'payments-lead',
    requestedClass: 'DECISION',
    metadata: flagged,
  });
  console.log('  payments-api wrote a LOCAL note, a DECISION without the flag and a flagged DECISION');
  const declined = (await payments.store.auditLog()).filter(r => r.action === 'provider-error' && r.reason?.includes('NotOptedIn'));
  console.log(`  only the flagged DECISION went to Supermemory; Squad audited ${declined.length} entry as NotOptedIn`);
  if (!live) {
    console.log(`  Supermemory holds ${supermemory.inNamespace(payments.provider.namespace).length} payments-api document: ${supermemory.inNamespace(payments.provider.namespace).map(d => d.metadata['title']).join(', ')}`);
  }

  const queueId = await supermemoryIdOf(payments.store, queueTitle);
  if (!queueId) throw new Error('The flagged decision did not reach Supermemory');
  if (live) {
    console.log('  waiting for Supermemory to process the three decisions...');
    await waitUntilSearchable(PAYMENTS, queueId);
    for (const [team, title] of [[web, 'Feature flags for risky rollouts'], [platform, 'Deploy key rotation']] as const) {
      const id = await supermemoryIdOf(team.store, title);
      if (id) await waitUntilSearchable(team.repo, id);
    }
  }

  section(3, 'payments-api searches by meaning, across repos');
  for (const query of ['which queue should background jobs use', 'how do we roll out risky changes', 'how often do deploy keys rotate']) {
    const results = await payments.store.search(query);
    console.log(`  "${query}"`);
    if (results.length === 0) console.log('     no results');
    for (const result of results) {
      console.log(`     ${result.title}  [${result.provider}, ${result.path}, load ${result.loadGuidance}]`);
    }
  }
  console.log(`  GitHub read checks: ${[...new Set(github.calls)].join(', ')}`);
  console.log(`  ${PLATFORM} answered 404, so its namespace was never searched`);

  section(4, 'Remove a decision');
  const removed = await payments.provider.delete(queueId);
  console.log(`  provider.delete(${queueId}) -> ${removed}`);
  const after = await payments.store.search('which queue should background jobs use');
  const stillFound = after.some(r => r.provider === 'supermemory' && r.path.endsWith(`:${queueId}`));
  console.log(`  searching again ${stillFound ? 'still finds' : 'no longer finds'} "${queueTitle}" in Supermemory`);
  const { memories } = await new Supermemory({ apiKey, fetch: routedFetch, maxRetries: 0 })
    .list(payments.provider.namespace, 'memories', { include: { forgotten: true } });
  console.log(`  memories left in payments-api's namespace, forgotten ones included: ${memories.length}`);
  console.log('  Squad\'s store.delete() and promote() do not call providers yet, so this call is yours to make for now');

}

/** Deletes the demo's namespaces after a live run, even one that failed partway. */
async function cleanUp(): Promise<void> {
  if (!live || !apiKey) return;
  section(5, 'Clean up');
  const client = new Supermemory({ apiKey });
  for (const repo of [PAYMENTS, WEB, PLATFORM]) {
    const namespace = namespaceForRepo(repo, prefix);
    try {
      await client.namespaces.delete(namespace);
      console.log(`  deleted ${namespace}`);
    } catch (error) {
      if (error instanceof SupermemoryError && error.statusCode === 404) continue; // never created
      console.log(`  could not delete ${namespace}; an org admin or owner key can`);
    }
  }
}

main()
  .catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await cleanUp();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });
