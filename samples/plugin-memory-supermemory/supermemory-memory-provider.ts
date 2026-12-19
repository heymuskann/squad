/**
 * A Squad memory provider backed by Supermemory (https://supermemory.ai).
 *
 * - Stores DECISION entries only, and only the ones a team opts in. LOCAL stays local.
 * - Uses one Supermemory namespace per GitHub repo. New decisions go to the current repo's namespace.
 * - Searches the current repo, plus each listed repo the caller's GitHub token can read right now.
 * - Stores decisions for search only (taskType 'superrag'), with no memories derived, so delete(id) leaves nothing behind.
 *   taskType 'memory' also derives memories; a delete leaves those as forgotten history until the namespace is deleted.
 *
 * Register it through LocalMemoryStore's `registeredProviders` option. See README.md.
 */

import { createHash, randomUUID } from 'node:crypto';
import { Supermemory, SupermemoryError, SupermemoryTimeoutError } from 'supermemory';
import type { RequestOptions, SearchResponseResultsItem } from 'supermemory';
import type {
  CopilotMemoryProviderWriteRequest,
  CopilotMemoryProviderWriteResult,
  MemoryClass,
  MemoryLoadGuidance,
  MemoryProvider,
  MemoryProviderSearchResult,
  MemoryProviderStatus,
} from '@bradygaster/squad-sdk';

/** The write metadata that opts a DECISION entry in: `metadata: { supermemory: 'index' }`. */
export const INDEX_FLAG = { key: 'supermemory', value: 'index' } as const;

export interface SupermemoryMemoryProviderOptions {
  /** The GitHub repo this Squad works in, as `owner/name`. New decisions go to its namespace. */
  repo: string;
  /**
   * Other repos to search, as `owner/name`. Each one is searched only while the
   * GitHub token can read it. The current repo is always searched.
   */
  searchRepos?: string[];
  /** Supermemory API key. Defaults to `SUPERMEMORY_API_KEY`. */
  apiKey?: string;
  /** GitHub token for the read check. Defaults to `GITHUB_TOKEN`. Without one, only the current repo is searched. */
  githubToken?: string;
  /** Decides which DECISION writes get indexed. Defaults to the `INDEX_FLAG` metadata. */
  shouldIndex?: (request: CopilotMemoryProviderWriteRequest) => boolean;
  /** Most results one search returns. Default 10. */
  limit?: number;
  /** Lowest similarity a result needs, from 0 to 1. Default 0.3. */
  threshold?: number;
  /**
   * How Supermemory processes a new decision. Default `superrag`: indexed for search, with no memories
   * derived, so `delete(id)` leaves nothing behind. `memory` also derives memories from each decision,
   * and a delete leaves those as forgotten history, readable with the API key, until the repo's namespace is deleted.
   */
  taskType?: 'superrag' | 'memory';
  /** Memory mode only: how Supermemory forms memories. Default `dynamic`. `instant` shows up sooner and bills one extra operation. */
  dreaming?: 'dynamic' | 'instant';
  /** Every call finishes or fails within this many milliseconds. Default 4500, under Squad's 5000 ms provider timeout. */
  timeoutMs?: number;
  /** How long one answer from the GitHub read check is reused, in milliseconds. Default 300000 (5 minutes). */
  accessCacheTtlMs?: number;
  /** First part of every namespace this provider uses. Default `squad`. */
  namespacePrefix?: string;
  /** Supermemory API base URL, for a self-hosted server. */
  baseUrl?: string;
  /** The fetch used for Supermemory and GitHub calls. The demo and tests pass a stand-in. */
  fetch?: typeof fetch;
}

/** Thrown by write() for an entry that wasn't opted in. Squad audits it under this name and sends nothing on. */
export class NotOptedInError extends Error {
  override readonly name = 'NotOptedIn';
  constructor() {
    super('Not sent to Supermemory: the entry is not an opted-in DECISION');
  }
}

/** Thrown when the provider has no Supermemory API key. */
export class MissingApiKeyError extends Error {
  override readonly name = 'SupermemoryKeyMissing';
  constructor() {
    super('No Supermemory API key: pass apiKey or set SUPERMEMORY_API_KEY');
  }
}

/** Thrown when a call ran out of its time budget before its next request. */
export class TimeBudgetError extends Error {
  override readonly name = 'TimeBudgetSpent';
  constructor() {
    super('The provider call ran out of time');
  }
}

/** Thrown when Supermemory still has a document after deleting it. */
export class DeleteFailedError extends Error {
  override readonly name = 'SupermemoryDeleteFailed';
  constructor() {
    super('Supermemory did not delete the document');
  }
}

const REPO_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9._-]{1,100}$/;
const PREFIX_PATTERN = /^[a-zA-Z0-9_-]{1,20}$/;
const DOCUMENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,255}$/;
const NAMESPACE_MAX = 100;
const GITHUB_CHECK_MS = 1500;
const LOAD_GUIDANCE: ReadonlyArray<MemoryLoadGuidance> = ['ALWAYS', 'ON-DEMAND', 'ARCHIVE', 'NEVER'];

/** Normalizes `owner/name` (GitHub names ignore case) and rejects anything else. */
export function normalizeRepo(repo: string): string {
  const normalized = repo.trim().toLowerCase();
  const name = normalized.split('/')[1];
  if (!REPO_PATTERN.test(normalized) || name === '.' || name === '..') {
    throw new Error(`Not a GitHub repo in owner/name form: ${JSON.stringify(repo)}`);
  }
  return normalized;
}

/**
 * The namespace for one repo: `<prefix>:<readable name>:<hash>`. The hash covers the whole
 * normalized name, so two repos never share a namespace, even when the readable part is cut short.
 */
export function namespaceForRepo(repo: string, prefix = 'squad'): string {
  if (!PREFIX_PATTERN.test(prefix)) {
    throw new Error(`namespacePrefix must be 1 to 20 letters, digits, _ or -: ${JSON.stringify(prefix)}`);
  }
  const full = normalizeRepo(repo);
  const hash = createHash('sha256').update(full).digest('hex').slice(0, 16);
  const readable = full.replace('/', ':').replace(/[^a-z0-9_:-]/g, '-');
  const room = NAMESPACE_MAX - prefix.length - hash.length - 2;
  return `${prefix}:${readable.slice(0, room)}:${hash}`;
}

export class SupermemoryMemoryProvider implements MemoryProvider {
  readonly id = 'supermemory';
  readonly name = 'Supermemory';
  readonly supportedClasses: ReadonlyArray<MemoryClass> = ['DECISION'];

  private readonly repo: string;
  private readonly searchRepos: string[];
  private readonly client: Supermemory | undefined;
  private readonly githubToken: string | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly shouldIndex: (request: CopilotMemoryProviderWriteRequest) => boolean;
  private readonly limit: number;
  private readonly threshold: number;
  private readonly taskType: 'superrag' | 'memory';
  private readonly dreaming: 'dynamic' | 'instant';
  private readonly timeoutMs: number;
  private readonly accessCacheTtlMs: number;
  private readonly prefix: string;
  private readonly access = new Map<string, { readable: boolean; expiresAt: number }>();
  private readonly pendingChecks = new Map<string, Promise<boolean>>();

  constructor(options: SupermemoryMemoryProviderOptions) {
    this.repo = normalizeRepo(options.repo);
    this.searchRepos = [...new Set((options.searchRepos ?? []).map(normalizeRepo))].filter(repo => repo !== this.repo);
    this.prefix = options.namespacePrefix ?? 'squad';
    namespaceForRepo(this.repo, this.prefix);
    this.limit = boundedNumber('limit', options.limit ?? 10, 1, 100);
    if (!Number.isInteger(this.limit)) throw new Error('limit must be a whole number from 1 to 100');
    this.threshold = boundedNumber('threshold', options.threshold ?? 0.3, 0, 1);
    this.timeoutMs = boundedNumber('timeoutMs', options.timeoutMs ?? 4500, 1, 60_000);
    this.accessCacheTtlMs = boundedNumber('accessCacheTtlMs', options.accessCacheTtlMs ?? 300_000, 0, 3_600_000);
    // Anything but an explicit 'memory' stays in superrag mode, so a typo never brings back forgotten memories.
    this.taskType = options.taskType === 'memory' ? 'memory' : 'superrag';
    this.dreaming = options.dreaming ?? 'dynamic';
    this.shouldIndex = options.shouldIndex
      ?? (request => request.metadata?.[INDEX_FLAG.key] === INDEX_FLAG.value);
    this.fetchFn = options.fetch ?? fetch;
    this.githubToken = options.githubToken ?? process.env['GITHUB_TOKEN'] ?? undefined;
    const apiKey = options.apiKey ?? process.env['SUPERMEMORY_API_KEY'];
    this.client = apiKey
      ? new Supermemory({ apiKey, baseUrl: options.baseUrl, fetch: options.fetch, maxRetries: 0 })
      : undefined;
  }

  /** The namespace that holds this repo's decisions. */
  get namespace(): string {
    return namespaceForRepo(this.repo, this.prefix);
  }

  async status(): Promise<MemoryProviderStatus> {
    const base = { id: this.id, name: this.name };
    const client = this.client;
    if (!client) return { ...base, available: false, reason: new MissingApiKeyError().message };
    try {
      await this.send(deadline(this.timeoutMs), options => client.namespaces.get(this.namespace, undefined, options));
      return { ...base, available: true };
    } catch (error) {
      // A namespace is created by its first document, so a new team's namespace is missing until then.
      if (hasStatus(error, 404)) return { ...base, available: true };
      return { ...base, available: false, reason: describeFailure(error) };
    }
  }

  async write(request: CopilotMemoryProviderWriteRequest): Promise<CopilotMemoryProviderWriteResult> {
    // Squad's provider contract has no "skipped" result, so a write that isn't opted in throws.
    // Squad then audits a provider error that names NotOptedIn, and nothing leaves the machine.
    if (request.classification.class !== 'DECISION' || !this.shouldIndex(request)) {
      throw new NotOptedInError();
    }
    const client = this.requireClient();
    const id = documentIdFor(request);
    const title = request.title.trim().slice(0, 200) || 'Untitled decision';
    const metadata: Record<string, string> = {
      squadId: id,
      squadClass: 'DECISION',
      repo: this.repo,
      title,
      loadGuidance: request.classification.loadGuidance,
    };
    if (request.author) metadata['author'] = request.author.slice(0, 100);
    const content = request.content.startsWith(title) ? request.content : `${title}\n\n${request.content}`;

    // supportingContext and dreaming guide memory formation, so only memory mode sends them.
    const processing = this.taskType === 'memory'
      ? {
        taskType: 'memory' as const,
        supportingContext: `An engineering decision a Squad agent team recorded for the GitHub repository ${this.repo}.`,
        dreaming: this.dreaming,
      }
      : { taskType: 'superrag' as const };
    await this.send(deadline(this.timeoutMs), options => client.add(this.namespace, { id, content, metadata, ...processing }, options));
    return { id, path: pathFor(this.repo, id) };
  }

  async search(query: string): Promise<MemoryProviderSearchResult[]> {
    const text = query.trim();
    if (!text) return [];
    const client = this.requireClient();
    const budget = deadline(this.timeoutMs);
    const repos = await this.readableRepos(budget);
    const searches = await Promise.allSettled(repos.map(async repo => {
      const response = await this.send(budget, options => client.search(namespaceForRepo(repo, this.prefix), {
        query: text,
        limit: this.limit,
        threshold: this.threshold,
        filter: { field: 'squadClass', operator: 'eq', value: 'DECISION' },
      }, options)).catch((error: unknown): { results: SearchResponseResultsItem[] } => {
        // Supermemory answers an empty list for a namespace with no documents yet. Read a 404 the same way.
        if (hasStatus(error, 404)) return { results: [] };
        throw error;
      });
      return response.results.flatMap(item => this.toResult(item, repo) ?? []);
    }));

    const failed = searches.filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
    if (failed.length === searches.length) throw failed[0]!.reason;

    // Several memories and chunks can come from one decision. Keep its best match.
    const best = new Map<string, MemoryProviderSearchResult>();
    for (const outcome of searches) {
      if (outcome.status !== 'fulfilled') continue;
      for (const hit of outcome.value) {
        const seen = best.get(hit.id);
        if (!seen || (hit.score ?? 0) > (seen.score ?? 0)) best.set(hit.id, hit);
      }
    }
    return [...best.values()].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, this.limit);
  }

  async delete(id: string): Promise<boolean> {
    if (!DOCUMENT_ID_PATTERN.test(id)) return false;
    const client = this.requireClient();
    const budget = deadline(this.timeoutMs);
    let outcome: { count: number; errors: unknown[] };
    try {
      outcome = await this.send(budget, options => client.documents.delete(this.namespace, { ids: [id] }, options));
    } catch (error) {
      if (hasStatus(error, 404)) return false;
      throw error;
    }
    if (outcome.count > 0) return true;
    if (outcome.errors.length === 0) return false;
    // A per-id error can mean "no such document" or a real failure, so ask which one it was.
    try {
      await this.send(budget, options => client.documents.get(this.namespace, id, undefined, options));
    } catch (error) {
      if (hasStatus(error, 404)) return false;
      throw error;
    }
    throw new DeleteFailedError();
  }

  /** The current repo, plus each listed repo the GitHub token can read. Anything unclear counts as no. */
  private async readableRepos(budget: Deadline): Promise<string[]> {
    if (this.searchRepos.length === 0) return [this.repo];
    // A third of the budget at most, in whole milliseconds: AbortSignal.timeout() rejects fractions.
    const checkMs = Math.max(1, Math.floor(Math.min(GITHUB_CHECK_MS, budget.left() / 3)));
    const readable = await Promise.all(this.searchRepos.map(repo => this.canRead(repo, checkMs)));
    return [this.repo, ...this.searchRepos.filter((_, index) => readable[index])];
  }

  private canRead(repo: string, checkMs: number): Promise<boolean> {
    if (!this.githubToken) return Promise.resolve(false);
    const cached = this.access.get(repo);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.readable);
    let pending = this.pendingChecks.get(repo);
    if (!pending) {
      pending = this.checkRepo(repo, checkMs).finally(() => this.pendingChecks.delete(repo));
      this.pendingChecks.set(repo, pending);
    }
    return pending;
  }

  private async checkRepo(repo: string, checkMs: number): Promise<boolean> {
    let response: Response;
    try {
      response = await this.fetchFn(`https://api.github.com/repos/${repo}`, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.githubToken}`,
          'User-Agent': 'squad-supermemory-sample',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(checkMs),
      });
    } catch {
      return false; // Offline or too slow. Not cached, so the next search asks again.
    }
    if (response.status === 200) {
      const body = await response.json().catch(() => null) as { full_name?: unknown; permissions?: { pull?: unknown } } | null;
      if (!body) return false; // A cut-off or unreadable answer isn't cached, so the next search asks again.
      // A renamed repo answers under its new name, so its old namespace stays closed. The new name has a namespace of its own.
      const readable = typeof body.full_name === 'string'
        && body.full_name.toLowerCase() === repo
        && body.permissions?.pull !== false;
      this.remember(repo, readable);
      return readable;
    }
    await response.body?.cancel();
    if (response.status === 401 || response.status === 404) this.remember(repo, false);
    return false; // 403 (rate limit, SSO) and 5xx are not cached either.
  }

  private remember(repo: string, readable: boolean): void {
    if (this.accessCacheTtlMs > 0) this.access.set(repo, { readable, expiresAt: Date.now() + this.accessCacheTtlMs });
  }

  private toResult(item: SearchResponseResultsItem, repo: string): MemoryProviderSearchResult | undefined {
    const metadata: Record<string, unknown> = item.metadata ?? {};
    const { squadId, squadClass, title, loadGuidance } = metadata;
    const text = (item.memory ?? item.chunk ?? '').trim();
    // Skip anything this provider didn't write, and memories a later version replaced.
    if (typeof squadId !== 'string' || squadClass !== 'DECISION' || !text || item.isLatest === false) return undefined;
    return {
      id: squadId,
      title: typeof title === 'string' && title.trim() ? title.trim() : text.split('\n')[0]!.slice(0, 80),
      snippet: text.slice(0, 240),
      path: pathFor(repo, squadId),
      class: 'DECISION',
      // A decision from another repo is reference material, so it loads on demand.
      loadGuidance: repo === this.repo ? asLoadGuidance(loadGuidance) ?? 'ALWAYS' : 'ON-DEMAND',
      score: item.similarity,
    };
  }

  private requireClient(): Supermemory {
    if (!this.client) throw new MissingApiKeyError();
    return this.client;
  }

  /**
   * Makes one Supermemory call inside the budget. The SDK's own timeout stops once headers
   * arrive, so an abort signal bounds the whole call, reading the answer included.
   */
  private async send<T>(budget: Deadline, call: (options: RequestOptions) => Promise<T>): Promise<T> {
    const left = budget.left();
    if (left <= 0) throw new TimeBudgetError();
    const abortSignal = AbortSignal.timeout(Math.ceil(left));
    try {
      return await call({ maxRetries: 0, abortSignal });
    } catch (error) {
      if (abortSignal.aborted) throw new TimeBudgetError();
      throw error;
    }
  }
}

interface Deadline {
  left(): number;
}

function deadline(ms: number): Deadline {
  const end = Date.now() + ms;
  return { left: () => end - Date.now() };
}

/**
 * Squad doesn't pass its entry id to providers yet. When a write carries one (as `entryId`),
 * the document uses it, so a Squad delete can name the document and search results line up
 * with local entries. Until then every write gets a new id, which Squad records in its audit log.
 */
function documentIdFor(request: CopilotMemoryProviderWriteRequest): string {
  const entryId = (request as { entryId?: unknown }).entryId;
  return typeof entryId === 'string' && DOCUMENT_ID_PATTERN.test(entryId) ? entryId : `squad-${randomUUID()}`;
}

function pathFor(repo: string, id: string): string {
  return `supermemory:${repo}:${id}`;
}

function asLoadGuidance(value: unknown): MemoryLoadGuidance | undefined {
  return LOAD_GUIDANCE.find(guidance => guidance === value);
}

function boundedNumber(name: string, value: number, min: number, max: number): number {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be a number from ${min} to ${max}`);
  }
  return value;
}

function hasStatus(error: unknown, status: number): boolean {
  return error instanceof SupermemoryError && error.statusCode === status;
}

/** A failure reason without the raw error text, in the style of Squad's provider audit. */
function describeFailure(error: unknown): string {
  if (error instanceof SupermemoryTimeoutError || error instanceof TimeBudgetError) return 'Supermemory did not answer in time';
  if (error instanceof SupermemoryError && error.statusCode) return `Supermemory answered ${error.statusCode}`;
  return 'Supermemory could not be reached';
}
