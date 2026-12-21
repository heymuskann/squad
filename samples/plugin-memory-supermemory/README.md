# Supermemory memory provider

This sample is a Squad memory provider backed by [Supermemory](https://supermemory.ai). Your team opts individual DECISION entries in, and a Squad in one repo can then search, by meaning, the decisions recorded in the other repos its GitHub token can read. LOCAL entries never leave your machine.

## Prerequisites

- Node.js >= 20
- npm
- The SDK must be built first: `cd ../../ && npm install && npm run build`
- For the live run only: a Supermemory API key in `SUPERMEMORY_API_KEY`

## Quick start

1. Install dependencies: `npm install`
2. Run the demo: `npm start`. It runs offline against in-process stand-ins for the Supermemory and GitHub APIs, so it needs no keys and sends nothing over the network.
3. Run the tests: `npm test`
4. Optional: with `SUPERMEMORY_API_KEY` set in your shell, run `npm start -- --live`. The demo then uses the real Supermemory API with synthetic data, in three namespaces it creates and deletes again. GitHub stays a stand-in, because the repos are made up. Live searches also return weaker matches than the stand-ins do; see [Search and repo access](#search-and-repo-access).

## What you'll learn

- How to write a `MemoryProvider` and register it with the `registeredProviders` option of `LocalMemoryStore`
- How a team chooses, per entry, which DECISION entries leave the machine
- How to limit search to the repos a GitHub token can read, and fail closed when GitHub doesn't answer
- How to keep every provider call inside Squad's 5-second provider timeout
- How to remove a decision from Supermemory with `delete(id)`, leaving nothing behind

## How it works

`supermemory-memory-provider.ts` exports `SupermemoryMemoryProvider`. Register it like any provider:

```typescript
import { FSStorageProvider, LocalMemoryStore } from '@bradygaster/squad-sdk';
import { INDEX_FLAG, SupermemoryMemoryProvider } from './supermemory-memory-provider.js';

const provider = new SupermemoryMemoryProvider({
  repo: 'octo-org/payments-api',
  searchRepos: ['octo-org/web-app', 'octo-org/platform'],
  // apiKey defaults to SUPERMEMORY_API_KEY, githubToken to GITHUB_TOKEN
  // taskType defaults to 'superrag', so delete(id) leaves nothing behind
});
const store = new LocalMemoryStore(new FSStorageProvider(), process.cwd(), {
  registeredProviders: [provider],
});

await store.write({
  title: 'Postgres for the job queue',
  content: 'Background jobs use a Postgres queue with SKIP LOCKED.',
  requestedClass: 'DECISION',
  metadata: { [INDEX_FLAG.key]: INDEX_FLAG.value }, // { supermemory: 'index' }
});
```

### Which entries leave your machine

Squad classifies every write before any provider sees it, so FORBIDDEN and TRANSIENT entries never reach this provider. The provider declares `supportedClasses: ['DECISION']`, so Squad doesn't send it LOCAL or POLICY entries either.

A DECISION goes to Supermemory only when its write carries `metadata: { supermemory: 'index' }`. To use a different rule, pass `shouldIndex`. Any other entry makes `write()` throw `NotOptedInError` before a network call, and Squad's audit log records `Supermemory provider write failed (NotOptedIn)`. The local write still succeeds.

For an opted-in decision, the provider sends its title and content, plus metadata: the document id, the class, the repo, the title, the load guidance and the author. Squad scans an entry's content for secrets, but not its title or metadata, so keep secrets out of both. Every search also sends its query text to Supermemory, for the current repo and each readable repo in `searchRepos`, whether or not anything was opted in. Squad drops a query it classifies as FORBIDDEN before any provider sees it.

### Namespaces

Each repo gets one namespace, `squad:<owner>:<name>:<hash>`. The hash is the first 16 hex characters of the SHA-256 of the lowercase `owner/name`, so two repos never share a namespace, and long names still fit Supermemory's 100-character limit. New decisions go only to the current repo's namespace.

### Search and repo access

A search covers the current repo, plus each repo in `searchRepos` that the GitHub token can read at that moment. The provider asks `GET /repos/{owner}/{repo}` and counts a repo as readable only when GitHub answers 200 for that exact name, with pull access.

- An answer is reused for 5 minutes (`accessCacheTtlMs`). A 401 or 404 is cached as "no".
- A 403, a 5xx, a timeout or a network error counts as "no" and isn't cached, so the next search asks again.
- Without a GitHub token, only the current repo is searched.
- A renamed repo answers under its new name, so its old namespace stays closed. Listing the new name searches a new namespace; decisions stored under the old name stay there.

The repos are searched in parallel. A decision from another repo comes back with `ON-DEMAND` load guidance; one from the current repo keeps its own.

Squad's local search matches the exact query text. Supermemory matches by meaning, so "which queue should background jobs use" finds the decision titled "Postgres for the job queue". It also returns weaker matches above the default `threshold` of 0.3, so a query with no good match still gets the closest decisions. Raise `threshold` to drop them.

### Who can read what

The GitHub access check runs in this provider, on the machine that holds the Supermemory API key. Supermemory doesn't see GitHub permissions, so whoever holds the API key can read every namespace, whatever their GitHub access. That's fine for the synthetic demo, and for one team that already shares every repo involved. Before you store real team data, keep the API key in a service that checks each caller's GitHub token and makes the Supermemory calls itself, so people hold only their own GitHub token.

### Removing a decision

`provider.delete(id)` deletes the document from the current repo's namespace. The provider stores decisions with `taskType: 'superrag'`, which indexes a document for search without deriving memories from it, so the delete leaves nothing behind: the document is gone, search no longer finds it, and no memory of it remains, forgotten or otherwise. `delete(id)` returns `false` for an id the namespace doesn't hold, and throws when Supermemory reports a failure. The id is in Squad's audit log, on the `write` record whose `provider` is `supermemory`.

Squad's `store.delete()` and `promote()` don't call registered providers yet, and a write request doesn't carry Squad's entry id. Until they do:

- A decision you delete or supersede in Squad stays in Supermemory until you call `provider.delete(id)`.
- When the local search and Supermemory both match an entry, it shows up twice, with two different ids.

When a write request does carry Squad's entry id as `entryId`, the provider uses it as the document id, so both of those go away with a small SDK change.

### Memory mode

Pass `taskType: 'memory'` to have Supermemory also derive memories from each decision: short, rewritten facts that search matches too, and that Supermemory updates and versions as decisions change. The tradeoff shows up when you delete. `delete(id)` still deletes the document, but Supermemory marks the memories it derived from it as forgotten: they drop out of search right away and stay as history that anyone with the API key can still read, by id or by asking a list or a search to include forgotten memories. Only deleting the repo's namespace (`provider.namespace`) erases them, along with every other decision stored for that repo. In memory mode, `dreaming: 'instant'` forms memories sooner and bills one extra operation per document.

### Time budget

Every call finishes or fails within `timeoutMs` (default 4500 ms), under Squad's default `providerTimeoutMs` of 5000 ms. The GitHub check gets a third of the budget, at most 1.5 seconds, and the Supermemory client makes no retries. The budget covers reading each answer too, and a Supermemory call it cuts off fails as `TimeBudgetSpent`, the name Squad's audit log shows. If you lower `providerTimeoutMs`, lower `timeoutMs` below it too: Squad doesn't cancel a call it stops waiting for.

New decisions take a little while to become searchable while Supermemory processes them.

### Limits today

- Agents can't opt entries in yet. Squad's memory write tool doesn't pass metadata, so opting in happens where your code calls `store.write()`.
- `promote()` writes the promoted entry without the original metadata, so a promoted decision isn't sent unless your `shouldIndex` sends it.

## Expected output

`npm start` prints this (document ids change on every run):

```text
Supermemory memory provider for Squad (offline stand-ins)

── 1. Three Squad projects ──────────────────────────────
  payments-api searches octo-org/web-app and octo-org/platform-secrets too
  its GitHub token can read octo-org/payments-api and octo-org/web-app, not octo-org/platform-secrets

── 2. Each team records decisions ───────────────────────
  payments-api wrote a LOCAL note, a DECISION without the flag and a flagged DECISION
  only the flagged DECISION went to Supermemory; Squad audited 1 entry as NotOptedIn
  Supermemory holds 1 payments-api document: Postgres for the job queue

── 3. payments-api searches by meaning, across repos ────
  "which queue should background jobs use"
     Postgres for the job queue  [supermemory, supermemory:octo-org/payments-api:squad-cc353c7f-5219-4bdb-85bd-da15aab3d332, load ALWAYS]
  "how do we roll out risky changes"
     Feature flags for risky rollouts  [supermemory, supermemory:octo-org/web-app:squad-fcaf952f-13c5-4eea-863c-95b4b7f6a02a, load ON-DEMAND]
  "how often do deploy keys rotate"
     no results
  GitHub read checks: octo-org/web-app, octo-org/platform-secrets
  octo-org/platform-secrets answered 404, so its namespace was never searched

── 4. Remove a decision ─────────────────────────────────
  provider.delete(squad-cc353c7f-5219-4bdb-85bd-da15aab3d332) -> true
  searching again no longer finds "Postgres for the job queue" in Supermemory
  memories left in payments-api's namespace, forgotten ones included: 0
  Squad's store.delete() and promote() do not call providers yet, so this call is yours to make for now
```

The offline stand-in matches words, not meaning. For the calls this sample makes, it answers with the same paths and response shapes as the real APIs.

## Key files

| File | Purpose |
| --- | --- |
| `supermemory-memory-provider.ts` | The provider: opt-in check, namespaces, GitHub read check, search, delete and status |
| `index.ts` | The demo: three synthetic Squad projects, offline by default, `--live` for the real API |
| `fake-apis.ts` | In-process stand-ins for the Supermemory and GitHub APIs, used by the demo and the tests |
| `tests/supermemory-memory-provider.test.ts` | Tests that run the provider through Squad's real `LocalMemoryStore` |
| `plugin.manifest.json` | Plugin metadata, plus a static provider doc that `squad plugin` installs under `.squad/memory/providers/` |

## Next steps

- Read the provider contract, `MemoryProvider` and `LocalMemoryStoreOptions`, in [`packages/squad-sdk/src/memory/index.ts`](../../packages/squad-sdk/src/memory/index.ts).
- Read the [Supermemory docs](https://supermemory.ai/docs) for namespaces, search modes and filters.
