import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkflowCapabilities, WorkflowRunContext, WorkflowRunOps } from "@pomtree/core";
import { contract } from "./fakes.ts";
import { FakeWorkflowOps, fakeWorkflowContext, WorkflowOpsError, workflowRunOpsContractBody, type WorkflowRunOpsContractWorld } from "./workflow-fakes.ts";

const fakeWorld = (): WorkflowRunOpsContractWorld => ({ build: (capabilities, input = null) => new FakeWorkflowOps({ capabilities, input }) });

// TODO(testing-workflow-contract): the contract runs against the fake only; the host's buildRunOps (packages/pomtreed/src/workflow-capabilities.ts)
// needs WorkflowCapabilityServices (root journal, report store, state store) wired in memory before it can run as the `real` adapter.
const wfOps = contract<WorkflowRunOpsContractWorld>("WorkflowRunOps", { fake: fakeWorld });
wfOps("capability refusals, keyed replay, state cell, keyed state", workflowRunOpsContractBody);

// Negative control: a stub that mirrors a bug (a replayed report key makes a second report) must fail the contract.
test("WorkflowRunOps contract rejects a stub whose publishReport replay makes a new report", async () => {
  const bad: WorkflowRunOpsContractWorld = {
    build: (capabilities, input = null) => {
      const ops = new FakeWorkflowOps({ capabilities, input });
      let n = 0;
      const publishReport = ops.publishReport.bind(ops);
      ops.publishReport = (req, key) => publishReport(req, `${key}#${n++}`);
      return ops;
    },
  };
  await assert.rejects(workflowRunOpsContractBody(bad), /replay returns the first result/);
});

test("WorkflowRunOps contract rejects a stub that does not refuse an undeclared capability", async () => {
  const bad: WorkflowRunOpsContractWorld = {
    build: (_c, input = null) =>
      new FakeWorkflowOps({
        capabilities: {
          reports: { maxBytes: 8 },
          state: true,
          fetch: { hosts: ["example.com"], maxRequests: 1, maxBytes: 9, timeoutMs: 1 },
          ask: true,
          store: {},
          sharedStore: { mode: "rw" },
        },
        input: { instance: "i1", ...(input as object | null) },
      }),
  };
  await assert.rejects(workflowRunOpsContractBody(bad));
});

// A hello-world handler: publishes one report.
const hello = async (ctx: WorkflowRunContext) => ctx.workflow.publishReport({ name: "hello.md", content: "# hello" }, "run-1");

test("fakeWorkflowContext: a handler publishes a report and the fake records it; a replay is not a second report", async () => {
  const ctx = fakeWorkflowContext({ workflow: { capabilities: { reports: { maxBytes: 100 } } } });
  const a = await hello(ctx);
  assert.deepEqual(await hello(ctx), a);
  assert.equal(ctx.workflow.reports.length, 1);
  assert.deepEqual(
    ctx.workflow.calls.map((c) => c.method),
    ["publishReport", "publishReport"],
  );
});

test("fakeWorkflowContext: an undeclared reports capability rejects with status 403", async () => {
  const ctx = fakeWorkflowContext();
  await assert.rejects(hello(ctx), (e) => e instanceof WorkflowOpsError && e.status === 403 && /capability not declared: reports/.test(e.message));
  assert.equal(ctx.workflow.reports.length, 0);
});

test("fakeWorkflowContext: input.instance feeds the ops, and state without an instance is refused", () => {
  assert.equal(fakeWorkflowContext({ input: { instance: "a" }, workflow: { capabilities: { state: true } } }).workflow.instance, "a");
  assert.throws(() => fakeWorkflowContext({ workflow: { capabilities: { state: true } } }), /input\.instance must match/);
});

test("FakeWorkflowOps: scripted fetch answers, host allowlist, request budget, and unscripted URL", async () => {
  const caps: WorkflowCapabilities = { fetch: { hosts: ["example.com"], maxRequests: 2, maxBytes: 10, timeoutMs: 1000 } };
  const ops = new FakeWorkflowOps({ capabilities: caps });
  ops.scriptFetch("https://example.com/a", { body: "hi", status: 201 }).scriptFetch("https://example.com/big", { body: "x".repeat(11) });
  const r = await ops.fetch("https://example.com/a");
  assert.equal(r.status, 201);
  assert.equal(r.body, "hi");
  await assert.rejects(ops.fetch("https://other.com/"), /not in the egress allowlist/);
  await assert.rejects(ops.fetch("http://example.com/a"), /https port 443 only/);
  await assert.rejects(ops.fetch("https://example.com/big"), /exceeds 10 bytes/);
  await assert.rejects(ops.fetch("https://example.com/a"), (e) => (e as WorkflowOpsError).status === 409);
  assert.deepEqual(ops.fetched, ["https://example.com/a", "https://example.com/big"]);
});

test("FakeWorkflowOps: ask and sendToUser replay by key, and cancel rejects even a replay", async () => {
  const ops = new FakeWorkflowOps({ capabilities: { ask: true } });
  const e1 = await ops.ask("ok?", "q1");
  assert.deepEqual(await ops.ask("ok?", "q1"), e1);
  await ops.sendToUser("hi", "m1");
  await ops.sendToUser("hi", "m1");
  assert.equal(ops.asks.length, 1);
  assert.equal(ops.sent.length, 1);
  ops.cancel();
  await assert.rejects(ops.ask("ok?", "q1"), (e) => (e as WorkflowOpsError).status === 409);
  await assert.rejects(ops.sendToUser("", "m2"), (e) => (e as WorkflowOpsError).status === 400);
});

test("FakeWorkflowOps satisfies WorkflowRunOps", () => {
  const ops: WorkflowRunOps = new FakeWorkflowOps();
  assert.equal(ops.instance, "");
});
