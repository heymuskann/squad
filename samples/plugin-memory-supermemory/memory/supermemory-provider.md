# Supermemory memory provider

Supermemory is a memory API. This provider stores the DECISION entries a team opts in, so a Squad working in one repo can find a decision recorded in another repo by what it means, without knowing which repo holds it.

## What this plugin contributes

- A `memory` role declaration for the Supermemory provider.
- This contract: what the provider stores, where it stores it, and who can find it.
- Upstream metadata for the `supermemory` npm package.

The provider itself is TypeScript code in the Squad repository, under `samples/plugin-memory-supermemory/`. Installing this plugin doesn't run any code. To use the provider, register it with `LocalMemoryStore` through the `registeredProviders` option.

## What it stores

| Entry | Where it goes |
| --- | --- |
| LOCAL | Stays in `.squad/`. Never sent. |
| DECISION written with `metadata: { supermemory: "index" }` | `.squad/`, plus the current repo's Supermemory namespace, indexed for search |
| DECISION without that flag | Stays in `.squad/`. Squad's audit log records it as `NotOptedIn`. |
| POLICY, COPILOT_MEMORY, TRANSIENT, FORBIDDEN | Never sent |

Squad scans an entry's content for secrets before any provider sees it. It doesn't scan the title or metadata, so keep secrets out of both.

## Namespaces and search

- Each repo has one namespace: `squad:<owner>:<name>:<hash>`.
- A search covers the current repo, plus each listed repo that the caller's GitHub token can read at that moment. Anything unclear, such as GitHub not answering, counts as no.
- Decisions from other repos load on demand.

## Removing a decision

- `delete(id)` deletes the document and leaves nothing behind. Decisions are stored with `taskType: "superrag"`, so Supermemory indexes them for search and derives no memories from them.
- With `taskType: "memory"`, Supermemory also derives memories. A delete leaves those as forgotten history, readable with the API key, until the repo's namespace is deleted.
- Squad's `delete()` and `promote()` don't call providers yet, so removing a decision from Supermemory is a separate call for now.

## Access boundary

The GitHub access check runs inside the provider. Supermemory doesn't see GitHub permissions, so whoever holds the Supermemory API key can read every namespace. Before you store real team data, keep the key behind a service that checks each caller's GitHub token.
