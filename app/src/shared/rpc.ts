// Minimal typed RPC over a MessagePort-like endpoint.
//
// Used between the renderer and the utility process (backend). The main process only
// hands out the ports; afterwards traffic flows directly. Requests carry an id and can
// be cancelled; the server ignores results of cancelled requests.

export interface Endpoint {
  post(message: unknown): void;
  onMessage(handler: (message: unknown) => void): void;
}

type Request = { t: 'req'; id: number; method: string; args: unknown[] };
type Cancel = { t: 'cancel'; id: number };
type Response = { t: 'res'; id: number; ok: true; value: unknown } | { t: 'res'; id: number; ok: false; error: string };
type Message = Request | Cancel | Response;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => unknown;
export type Api = { [K: string]: AnyFn };

export type Client<T extends Api> = {
  [K in keyof T]: (...args: [...Parameters<T[K]>, options?: { signal?: AbortSignal }]) => Promise<Awaited<ReturnType<T[K]>>>;
};

export function createClient<T extends Api>(endpoint: Endpoint): Client<T> {
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  endpoint.onMessage((raw) => {
    const msg = raw as Message;
    if (msg.t !== 'res') return;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.value);
    else p.reject(new Error(msg.error));
  });

  const call = (method: string, args: unknown[]) => {
    const last = args.at(-1) as { signal?: AbortSignal } | undefined;
    const signal = last && typeof last === 'object' && 'signal' in last ? last.signal : undefined;
    if (signal) args = args.slice(0, -1);
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      signal?.addEventListener('abort', () => {
        if (!pending.delete(id)) return;
        endpoint.post({ t: 'cancel', id } satisfies Cancel);
        reject(new DOMException('Aborted', 'AbortError'));
      });
      endpoint.post({ t: 'req', id, method, args } satisfies Request);
    });
  };

  return new Proxy({} as Client<T>, {
    // `then` must stay undefined, otherwise `await client` treats the proxy as a thenable.
    get: (_, method) => (typeof method !== 'string' || method === 'then' ? undefined : (...args: unknown[]) => call(method, args)),
  });
}

export function serve<T extends Api>(endpoint: Endpoint, impl: T): void {
  const cancelled = new Set<number>();
  endpoint.onMessage(async (raw) => {
    const msg = raw as Message;
    if (msg.t === 'cancel') {
      cancelled.add(msg.id);
      return;
    }
    if (msg.t !== 'req') return;
    const fn = impl[msg.method];
    let res: Response;
    try {
      if (!fn) throw new Error(`unknown method: ${msg.method}`);
      res = { t: 'res', id: msg.id, ok: true, value: await fn(...msg.args) };
    } catch (e) {
      res = { t: 'res', id: msg.id, ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    if (cancelled.delete(msg.id)) return;
    endpoint.post(res);
  });
}
