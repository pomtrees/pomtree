// Fake for a workflow handler's `ctx.workflow` (WorkflowRunOps). Mirrors the host's buildRunOps (packages/pomtreed/src/workflow-capabilities.ts)
// where a handler test could tell the difference: an undeclared capability is refused with status 403 and the host's message, every
// mutation key is scoped to workflow + instance so a replay returns the first result and applies nothing (a replay with another value
// is refused), and reports, fetches and keyed state obey the declared caps. Fetch answers are scripted; every call is recorded.
// Not mirrored: the fence against a repaired task's generation (use `cancel()` for a dead task), journaling, redaction, redirects.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type {
  AgentRecord,
  JsonValue,
  Report,
  StateDoc,
  StateListOptions,
  StateMeta,
  StateStore,
  WorkflowCapabilities,
  WorkflowFetchResult,
  WorkflowRunContext,
  WorkflowRunOps,
} from "@pomtree/core";
import { canonical, checkStateKey, isJsonValue, STATE_KEY_MAX_LENGTH } from "@pomtree/core";
import { FakeRegistry, FakeStateStore, fakeDeterministicContext } from "./fakes.ts";

// The host throws LifecycleError (packages/pomtreed) with an HTTP-style `status`; the fake has the same shape and cannot import pomtreed.
// TODO(testing-shared-errors): current behavior: the fake defines its own error carrying the host's status and message, because LifecycleError lives in pomtreed and testing cannot import it.
export class WorkflowOpsError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "WorkflowOpsError";
    this.status = status;
  }
}

const INSTANCE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const STATE_MAX_BYTES = 128 * 1024;
const SHARED_SCOPE = "ext/s/";
const json = (v: unknown): string => JSON.stringify(canonical(v));

export interface FakeWorkflowOpsOptions {
  workflow?: string; // qualified `<extension>/<name>`; default "my-ext/hello"
  capabilities?: WorkflowCapabilities; // default {}: every capability undeclared
  input?: JsonValue; // the run input; `instance` is read from it as the host does
  agent?: string; // runKey; default "wf-1"
  now?: () => number;
}

export type WorkflowOpCall = { method: string; args: unknown[] };

// A scripted fetch answer: a full result, a { status, body } shorthand, or an error the call rejects with.
export type ScriptedFetch = (Partial<WorkflowFetchResult> & { body: string }) | Error;

export class FakeWorkflowOps implements WorkflowRunOps {
  readonly instance: string;
  readonly runKey: string;
  readonly calls: WorkflowOpCall[] = [];
  readonly reports: { report: Report; content: string; key: string }[] = [];
  readonly sent: { body: string; key: string }[] = [];
  readonly asks: { question: string; key: string; escalation: string }[] = [];
  readonly fetched: string[] = []; // every URL sent, in order
  private readonly q: string;
  private readonly caps: WorkflowCapabilities;
  private readonly now: () => number;
  private readonly keys = new Map<string, unknown>(); // scoped mutation key -> first result
  private readonly scripts = new Map<string, ScriptedFetch>();
  private cell: { key: string; value: JsonValue }[] = [];
  private readonly stateStore: StateStore;
  private cancelled: string | null = null;

  constructor(o: FakeWorkflowOpsOptions = {}) {
    this.q = o.workflow ?? "my-ext/hello";
    this.caps = o.capabilities ?? {};
    this.now = o.now ?? (() => 1_000);
    this.runKey = o.agent ?? "wf-1";
    this.instance = FakeWorkflowOps.instanceOf(this.q, this.caps, o.input ?? null);
    // The store fences every workflow write against the registry; the fake's task is a live agent at generation 0.
    const registry = new FakeRegistry(this.now);
    registry.agents.set(this.runKey, { id: this.runKey, generation: 0, state: "running" } as unknown as AgentRecord);
    this.stateStore = new FakeStateStore(this.now, registry);
    this.store = this.keyed("store", "store", () => `${this.wf}/${this.instance === "" ? "g/" : `i/${this.instance}/`}`, "this workflow and instance leave");
    this.shared = this.keyed("shared", "sharedStore", () => SHARED_SCOPE, "the extension-wide shared scope leaves");
  }

  // Test control: script the answer for a URL (every request for it, until replaced). An Error rejects the call.
  scriptFetch(url: string, answer: ScriptedFetch): this {
    this.scripts.set(url, answer);
    return this;
  }
  // Test control: the task was cancelled; every later effect rejects 409 as the host's live fence does, even a replay.
  cancel(reason = "cancelled"): void {
    this.cancelled ??= reason;
  }

  private static instanceOf(q: string, caps: WorkflowCapabilities, input: JsonValue): string {
    const inst = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>).instance : undefined;
    if (inst === undefined) {
      if (caps.state) throw new Error(`workflow ${q}: input.instance must match ${INSTANCE_RE}`);
      return "";
    }
    if (typeof inst !== "string" || !INSTANCE_RE.test(inst)) throw new Error(`workflow ${q}: input.instance must match ${INSTANCE_RE}`);
    return inst;
  }
  private get owner(): string {
    return this.q.split("/")[0] as string;
  }
  private get wf(): string {
    return this.q.slice(this.owner.length + 1);
  }
  private record(method: string, args: unknown[]): void {
    this.calls.push({ method, args: structuredClone(args) });
  }
  private need<K extends keyof WorkflowCapabilities>(k: K): NonNullable<WorkflowCapabilities[K]> {
    const v = this.caps[k];
    if (v === undefined || v === false) throw new WorkflowOpsError(403, `workflow capability not declared: ${k}`);
    return v as NonNullable<WorkflowCapabilities[K]>;
  }
  private scopedKey(effect: string, key: string): string {
    if (typeof key !== "string" || key === "" || key.length > 200) throw new WorkflowOpsError(400, "effect idempotency key must be 1-200 characters");
    return `wf:${this.q}:${this.instance}:${effect}:${key}`;
  }
  private live(): void {
    if (this.cancelled !== null) throw new WorkflowOpsError(409, `workflow task is ${this.cancelled}`);
  }
  // First answer wins: a replay of a scoped key returns the first result and runs nothing; `fp` is the request, and a replay with
  // another request is refused when `strict`.
  private once<T>(sk: string, fp: string, strict: boolean, fn: () => T): T {
    const hit = this.keys.get(sk) as { fp: string; r: T } | undefined;
    if (hit) {
      if (strict && hit.fp !== fp) throw new WorkflowOpsError(409, "state key is already bound to a different value");
      return structuredClone(hit.r);
    }
    const r = fn();
    this.keys.set(sk, { fp, r: structuredClone(r) });
    return structuredClone(r);
  }

  async getState(): Promise<JsonValue | null> {
    this.record("getState", []);
    this.need("state");
    this.live();
    const last = this.cell.at(-1);
    return last === undefined ? null : structuredClone(last.value);
  }
  async setState(value: JsonValue, key: string): Promise<void> {
    this.record("setState", [value, key]);
    this.need("state");
    if (!isJsonValue(value)) throw new WorkflowOpsError(400, "state must be JSON data");
    if (Buffer.byteLength(json(value)) > STATE_MAX_BYTES) throw new WorkflowOpsError(400, "state exceeds the 128 KiB cap");
    const sk = this.scopedKey("state", key);
    this.live();
    const prior = this.cell.filter((e) => e.key === key);
    if (prior.some((e) => json(e.value) !== json(value))) throw new WorkflowOpsError(409, "state key is already bound to a different value");
    if (prior.length > 0) return;
    this.keys.set(sk, true);
    this.cell.push({ key, value: structuredClone(value) });
  }

  async fetch(url: string): Promise<WorkflowFetchResult> {
    this.record("fetch", [url]);
    const policy = this.need("fetch");
    this.live();
    if (this.fetched.length >= policy.maxRequests) throw new WorkflowOpsError(409, "fetch request budget exhausted");
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new WorkflowOpsError(502, "invalid URL");
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new WorkflowOpsError(502, `unsupported scheme ${u.protocol.replace(":", "")}`);
    if (u.username !== "" || u.password !== "" || url.includes("#")) throw new WorkflowOpsError(403, "credentials and fragments are refused");
    if (u.protocol !== "https:" || (u.port !== "" && u.port !== "443")) throw new WorkflowOpsError(403, `${u.host} is not allowlisted (https port 443 only)`);
    const host = u.hostname.toLowerCase();
    if (!policy.hosts.some((h) => h.toLowerCase() === host)) throw new WorkflowOpsError(403, `${host} is not in the egress allowlist`);
    this.fetched.push(url);
    const answer = this.scripts.get(url);
    if (answer === undefined) throw new WorkflowOpsError(502, `no scripted fetch answer for ${url}: call scriptFetch(url, { status, body }) first`);
    if (answer instanceof Error) throw answer;
    const body = answer.body;
    if (Buffer.byteLength(body) > policy.maxBytes) throw new WorkflowOpsError(502, `response body exceeds ${policy.maxBytes} bytes`);
    return {
      url,
      status: 200,
      fetchedAt: this.now(),
      sha256: createHash("sha256").update(body).digest("hex"),
      ...answer,
      body,
    };
  }

  async publishReport(req: { name: string; content: string; mediaType?: string }, key: string): Promise<Report> {
    this.record("publishReport", [req, key]);
    const policy = this.need("reports");
    if (typeof req.name !== "string" || req.name === "" || typeof req.content !== "string")
      throw new WorkflowOpsError(400, "report needs a name and text content");
    const bytes = Buffer.from(req.content);
    if (bytes.byteLength > policy.maxBytes) throw new WorkflowOpsError(400, "report exceeds its declared size");
    const sk = this.scopedKey("report", key);
    this.live();
    return this.once(sk, "", false, () => {
      const report: Report = {
        id: `rpt-${this.reports.length + 1}`,
        agent: "root",
        generation: 0,
        host: "h",
        name: req.name,
        mediaType: req.mediaType ?? "text/plain",
        sizeBytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        createdAt: this.now(),
      };
      this.reports.push({ report, content: req.content, key });
      return report;
    });
  }

  async sendToUser(body: string, key: string): Promise<void> {
    this.record("sendToUser", [body, key]);
    if (typeof body !== "string" || body === "") throw new WorkflowOpsError(400, "message body is required");
    const sk = this.scopedKey("send", key);
    this.live();
    this.once(sk, "", false, () => this.sent.push({ body, key }));
  }

  async ask(question: string, key: string): Promise<{ escalation: string }> {
    this.record("ask", [question, key]);
    this.need("ask");
    const sk = this.scopedKey("ask", key);
    this.live();
    return this.once(sk, "", false, () => {
      const escalation = `esc-${this.asks.length + 1}`;
      this.asks.push({ question, key, escalation });
      return { escalation };
    });
  }

  // Keyed state over a FakeStateStore, scoped and unscoped as the host does (see `keyed` in buildRunOps): store is per workflow +
  // instance, shared is extension-wide (reads under mode "r", writes need "rw").
  readonly store: WorkflowRunOps["store"];
  readonly shared: WorkflowRunOps["shared"];
  private keyed(effect: "store" | "shared", cap: "store" | "sharedStore", scopeOf: () => string, scopeName: string): WorkflowRunOps["store"] {
    const scoped = (key: string, what: string): string => {
      const scope = scopeOf();
      const budget = STATE_KEY_MAX_LENGTH - scope.length;
      if (key.length > budget) {
        throw new WorkflowOpsError(
          400,
          `state ${what} is ${key.length} characters; ${scopeName} a budget of ${budget} (${STATE_KEY_MAX_LENGTH} minus the ${scope.length}-character scope)`,
        );
      }
      return scope + key;
    };
    const unscope = <T extends { key: string } | null>(d: T): T => (d === null ? d : { ...d, key: d.key.slice(scopeOf().length) });
    const mutable = (): void => {
      this.need(cap);
      if (cap === "sharedStore" && this.need("sharedStore").mode !== "rw")
        throw new WorkflowOpsError(403, 'workflow capability sharedStore is read-only (mode "r"): writes are refused');
    };
    const writer = () => ({ workflow: this.q, instance: this.instance });
    const fence = () => ({ agent: this.runKey, generation: 0 });
    return {
      get: async (key) => {
        this.record(`${effect}.get`, [key]);
        this.need(cap);
        checkStateKey(key);
        const sk = scoped(key, "key");
        this.live();
        return unscope(await this.stateStore.get(this.owner, sk)) as StateDoc | null;
      },
      put: async (req, idem) => {
        this.record(`${effect}.put`, [req, idem]);
        mutable();
        checkStateKey(req.key);
        const full = scoped(req.key, "key");
        const sk = this.scopedKey(effect, idem);
        this.live();
        const res = await this.stateStore.put(
          {
            owner: this.owner,
            key: full,
            value: req.value,
            ...(req.expectRev !== undefined && { expectRev: req.expectRev }),
            writer: writer(),
            fence: fence(),
          },
          sk,
        );
        return res.ok ? { ok: true as const, doc: unscope(res.doc) } : res;
      },
      list: async (opts?: StateListOptions): Promise<StateMeta[]> => {
        this.record(`${effect}.list`, [opts]);
        this.need(cap);
        const prefix = scoped(opts?.prefix ?? "", "prefix");
        const after = opts?.after === undefined ? undefined : scoped(opts.after, "cursor");
        this.live();
        const rows = await this.stateStore.list(this.owner, {
          prefix,
          ...(after !== undefined && { after }),
          ...(opts?.limit !== undefined && { limit: opts.limit }),
        });
        return rows.map((r) => unscope(r));
      },
      rm: async (req, idem) => {
        this.record(`${effect}.rm`, [req, idem]);
        mutable();
        const key = req.key === undefined ? undefined : scoped(req.key, "key");
        const prefix = req.prefix === undefined ? undefined : scoped(req.prefix, "prefix");
        const sk = this.scopedKey(effect, idem);
        this.live();
        const res = await this.stateStore.remove(
          {
            owner: this.owner,
            ...(key !== undefined && { key }),
            ...(prefix !== undefined && { prefix }),
            ...(req.olderThanMs !== undefined && { olderThanMs: req.olderThanMs }),
            ...(req.expectRev !== undefined && { expectRev: req.expectRev }),
            writer: writer(),
            fence: fence(),
          },
          sk,
        );
        return res.ok ? { ok: true as const, removed: res.removed, keys: res.keys.map((x) => x.slice(scopeOf().length)) } : res;
      },
    };
  }
}

// A WorkflowRunContext whose `workflow` is a FakeWorkflowOps (read it back from `ctx.workflow`; it is `ops`, typed). Deterministic ops and
// identity come from fakeDeterministicContext; `input` feeds both the handler and the instance the ops derive.
export function fakeWorkflowContext(
  o: Parameters<typeof fakeDeterministicContext>[0] & { workflow?: FakeWorkflowOps | FakeWorkflowOpsOptions } = {},
): WorkflowRunContext & { workflow: FakeWorkflowOps } {
  const { workflow, ...rest } = o;
  const ops =
    workflow instanceof FakeWorkflowOps ? workflow : new FakeWorkflowOps({ ...workflow, input: workflow?.input ?? ((rest.input ?? null) as JsonValue) });
  return { ...fakeDeterministicContext(rest), workflow: ops };
}

// What a `ctx.workflow` must do for a handler test to trust it. `build` returns ops for the declared capabilities and input.
export interface WorkflowRunOpsContractWorld {
  build(caps: WorkflowCapabilities, input?: JsonValue): WorkflowRunOps;
}

const refused = (status: number, re: RegExp) => (e: unknown) => {
  assert.ok(e instanceof Error, "an Error");
  assert.equal((e as { status?: number }).status, status, `status of ${(e as Error).message}`);
  assert.match((e as Error).message, re);
  return true;
};

export async function workflowRunOpsContractBody(w: WorkflowRunOpsContractWorld): Promise<void> {
  // Undeclared capabilities are refused with 403 and name the capability; nothing else is reachable.
  const none = w.build({}, null);
  await assert.rejects(none.publishReport({ name: "r.md", content: "x" }, "k"), refused(403, /capability not declared: reports/));
  await assert.rejects(none.getState(), refused(403, /capability not declared: state/));
  await assert.rejects(none.fetch("https://example.com/"), refused(403, /capability not declared: fetch/));
  await assert.rejects(none.ask("q?", "k"), refused(403, /capability not declared: ask/));
  await assert.rejects(none.store.get("a"), refused(403, /capability not declared: store/));
  await assert.rejects(none.shared.get("a"), refused(403, /capability not declared: sharedStore/));

  // Reports: a replay of a key returns the first report and makes no second; another key makes another; the cap and the key are enforced.
  const rep = w.build({ reports: { maxBytes: 8 } }, null);
  const first = await rep.publishReport({ name: "r.md", content: "one" }, "k1");
  assert.deepEqual(await rep.publishReport({ name: "r.md", content: "one" }, "k1"), first, "replay returns the first result");
  const second = await rep.publishReport({ name: "r.md", content: "two" }, "k2");
  assert.notEqual(second.id, first.id, "another key is another report");
  await assert.rejects(rep.publishReport({ name: "r.md", content: "123456789" }, "k3"), refused(400, /exceeds its declared size/));
  await assert.rejects(rep.publishReport({ name: "r.md", content: "x" }, ""), refused(400, /idempotency key must be 1-200 characters/));

  // State is one cell per instance: the latest write wins, a key replay is idempotent, and a key reused with another value is refused.
  await assert.rejects(async () => w.build({ state: true }, null), /input\.instance must match/);
  const st = w.build({ state: true }, { instance: "i1" });
  assert.equal(st.instance, "i1");
  assert.equal(await st.getState(), null);
  await st.setState({ n: 1 }, "s1");
  await st.setState({ n: 1 }, "s1");
  await assert.rejects(st.setState({ n: 2 }, "s1"), refused(409, /already bound to a different value/));
  await st.setState({ n: 2 }, "s2");
  assert.deepEqual(await st.getState(), { n: 2 });

  // Keyed state: scoped round trip with the scope stripped from keys, keyed replay, and expectRev compare-and-set.
  const kv = w.build({ store: {} }, null);
  const put = await kv.store.put({ key: "a", value: 1 }, "p1");
  assert.ok(put.ok && put.doc.key === "a" && put.doc.rev === 1);
  assert.deepEqual(await kv.store.put({ key: "a", value: 1 }, "p1"), put, "replay returns the first result");
  assert.equal((await kv.store.get("a"))?.value, 1);
  assert.deepEqual(
    (await kv.store.list()).map((m) => m.key),
    ["a"],
  );
  const stale = await kv.store.put({ key: "a", value: 2, expectRev: 5 }, "p2");
  assert.ok(!stale.ok && stale.reason === "conflict");
  const rm = await kv.store.rm({ key: "a" }, "r1");
  assert.ok(rm.ok && rm.removed === 1 && rm.keys[0] === "a");
  assert.equal(await kv.store.get("a"), null);

  // Shared state: mode "r" reads but never writes.
  const ro = w.build({ sharedStore: { mode: "r" } }, null);
  assert.equal(await ro.shared.get("a"), null);
  await assert.rejects(ro.shared.put({ key: "a", value: 1 }, "p"), refused(403, /read-only/));
  await assert.rejects(ro.shared.rm({ key: "a" }, "p"), refused(403, /read-only/));
  const rw = w.build({ sharedStore: { mode: "rw" } }, null);
  assert.ok((await rw.shared.put({ key: "a", value: 1 }, "p")).ok);
}
