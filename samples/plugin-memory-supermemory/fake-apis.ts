/**
 * In-process stand-ins for the Supermemory and GitHub APIs, so the demo and the tests
 * run offline. They answer only the calls this sample makes, with the same paths and
 * shapes as the real APIs. Search here is word overlap; the real service searches by meaning.
 */

export interface StoredDocument {
  namespace: string;
  id: string;
  content: string;
  metadata: Record<string, unknown>;
}

type Filter =
  | { field: string; operator: 'eq'; value: unknown }
  | { operator: 'and' | 'or'; operands: Filter[] };

export class FakeSupermemory {
  readonly documents: StoredDocument[] = [];
  /** Every call, as `METHOD /path` with the namespace decoded. */
  readonly calls: string[] = [];
  /** The body of every add request, as sent. */
  readonly addRequests: Array<Record<string, unknown>> = [];
  /** While true, every call waits until the client gives up. */
  hang = false;
  /** While true, every call sends its headers, then never finishes the body. */
  stall = false;
  /** When set, every search answers with this HTTP status. */
  searchStatus: number | undefined = undefined;

  constructor(readonly apiKey = 'demo-supermemory-key') {}

  /** Adds a document directly, as if another team had indexed it. */
  seed(document: StoredDocument): void {
    this.documents.push(document);
  }

  inNamespace(namespace: string): StoredDocument[] {
    return this.documents.filter(document => document.namespace === namespace);
  }

  handle(method: string, path: string, headers: Headers, body: unknown): Response {
    this.calls.push(`${method} ${path}`);
    if (headers.get('authorization') !== `Bearer ${this.apiKey}`) return json(401, { error: 'Unauthorized' });

    const [, ns, namespace, resource, id] = path.split('/');
    if (ns !== 'ns' || !namespace) return json(404, { error: 'Not found' });
    const request = (body ?? {}) as Record<string, unknown>;

    if (method === 'GET' && resource === undefined) {
      return this.inNamespace(namespace).length > 0
        ? json(200, { namespace, supportingContext: null, system: { createdAt: NOW, updatedAt: NOW } })
        : json(404, { error: 'Namespace not found' });
    }
    if (method === 'POST' && resource === 'document' && id === undefined) {
      this.addRequests.push(request);
      const documentId = typeof request['id'] === 'string' ? request['id'] : `doc_${this.documents.length + 1}`;
      const existing = this.documents.findIndex(d => d.namespace === namespace && d.id === documentId);
      const document: StoredDocument = {
        namespace,
        id: documentId,
        content: String(request['content']),
        metadata: (request['metadata'] ?? {}) as Record<string, unknown>,
      };
      if (existing >= 0) this.documents[existing] = document;
      else this.documents.push(document);
      return json(200, { id: documentId, status: 'queued' });
    }
    if (method === 'GET' && resource === 'document' && id !== undefined) {
      const document = this.inNamespace(namespace).find(d => d.id === id);
      return document
        ? json(200, { id, content: document.content, metadata: document.metadata, system: { status: 'done', dreamingStatus: 'done', createdAt: NOW, updatedAt: NOW } })
        : json(404, { error: 'Document not found' });
    }
    if (method === 'DELETE' && resource === 'document') {
      const ids = Array.isArray(request['ids']) ? (request['ids'] as string[]) : [];
      const errors: Array<{ id: string; error: string }> = [];
      let count = 0;
      for (const documentId of ids) {
        const index = this.documents.findIndex(d => d.namespace === namespace && d.id === documentId);
        if (index < 0) {
          errors.push({ id: documentId, error: 'Document not found' });
          continue;
        }
        this.documents.splice(index, 1);
        count++;
      }
      return json(200, { count, errors });
    }
    if (method === 'POST' && resource === 'list' && id === 'memories') {
      // The stand-in derives no memories, like a document stored with taskType 'superrag'.
      const pagination = { currentPage: 1, totalItems: 0, totalPages: 0, hasMore: false, nextCursor: null };
      return json(200, { documents: [], chunks: [], memories: [], pagination });
    }
    if (method === 'POST' && resource === 'search') {
      if (this.searchStatus) return json(this.searchStatus, { error: 'Stand-in error' });
      const query = words(String(request['query'] ?? ''));
      const threshold = typeof request['threshold'] === 'number' ? request['threshold'] : 0.3;
      const limit = typeof request['limit'] === 'number' ? request['limit'] : 10;
      const filter = request['filter'] as Filter | undefined;
      const results = this.inNamespace(namespace)
        .filter(document => !filter || matches(filter, document.metadata))
        .map(document => {
          const content = words(document.content);
          const similarity = query.length === 0 ? 0 : query.filter(word => content.includes(word)).length / query.length;
          return { document, similarity };
        })
        .filter(({ similarity }) => similarity >= threshold && similarity > 0)
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, limit)
        .map(({ document, similarity }) => ({
          id: `chunk_${document.id}`,
          chunk: document.content,
          metadata: document.metadata,
          similarity,
          isLatest: true,
          isInference: false,
          system: { createdAt: NOW, updatedAt: NOW },
        }));
      return json(200, { results, searchTime: 1 });
    }
    return json(404, { error: 'Not found' });
  }
}

export class FakeGitHub {
  /** Every repo asked about, in order. */
  readonly calls: string[] = [];
  /** While true, every call fails as if the network were down. */
  down = false;
  /** While true, every call waits until the client gives up. */
  hang = false;
  /** When set, every call answers with this HTTP status, as GitHub does for a rate limit or an outage. */
  status: number | undefined = undefined;

  /** `readable` holds the `owner/name` repos the token can read. */
  constructor(readonly token: string, readonly readable: Set<string>) {}

  handle(path: string, headers: Headers): Response {
    const repo = path.replace(/^\/repos\//, '');
    this.calls.push(repo);
    if (this.status) return json(this.status, { message: 'Stand-in error' });
    if (headers.get('authorization') !== `Bearer ${this.token}`) return json(401, { message: 'Bad credentials' });
    if (!this.readable.has(repo)) return json(404, { message: 'Not Found' });
    return json(200, { full_name: repo, private: true, permissions: { admin: false, push: false, pull: true } });
  }
}

/** A fetch that sends Supermemory calls to `supermemory` and GitHub calls to `github`. */
export function fakeFetch(supermemory: FakeSupermemory, github: FakeGitHub): typeof fetch {
  return async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const signal = init.signal ?? undefined;
    if (url.hostname === 'api.github.com') {
      if (github.down) throw new TypeError('fetch failed');
      if (github.hang) return waitForAbort(signal);
      return github.handle(url.pathname, new Headers(init.headers));
    }
    if (url.hostname === 'api.supermemory.ai') {
      if (supermemory.hang) return waitForAbort(signal);
      if (supermemory.stall) return stalledBody(signal);
      const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
      return supermemory.handle((init.method ?? 'GET').toUpperCase(), decodeURIComponent(url.pathname), new Headers(init.headers), body);
    }
    throw new TypeError(`No stand-in for ${url.hostname}`);
  };
}

const NOW = '2026-12-18T00:00:00.000Z';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length >= 3);
}

function matches(filter: Filter, metadata: Record<string, unknown>): boolean {
  if ('operands' in filter) {
    return filter.operator === 'and'
      ? filter.operands.every(operand => matches(operand, metadata))
      : filter.operands.some(operand => matches(operand, metadata));
  }
  return metadata[filter.field] === filter.value;
}

function waitForAbort(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/** A 200 whose body never finishes, until the client gives up. */
function stalledBody(signal: AbortSignal | undefined): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}
