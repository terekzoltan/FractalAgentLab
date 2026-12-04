import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runCli } from "../../src/v2/cli.js";
import { digest, type WorkContext } from "../../src/v2/contracts.js";
import { PLACEMENT } from "../../src/v2/epic-placement.js";
import { OperationStore } from "../../src/v2/state-store.js";

test("the retired placement route cannot edit a project or send to an enrolled Meta", async t => {
  const root = mkdtempSync(path.join(tmpdir(), "fal-placement-retired-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 }));
  const project = path.join(root, "project"), state = path.join(root, "private");
  mkdirSync(project);
  mkdirSync(state);
  const files = ["Combined-Execution-Plan.md", "PROJECT_STATE.md"].map(name => path.join(project, name));
  const originals = ["| Previous | Done |\r\n", "## Current\n"];
  files.forEach((file, i) => writeFileSync(file, originals[i]!));
  const participant = { namespace: "fixture", project: "fixture", session: "ses_fixture" };
  const insertion = { path: "Combined-Execution-Plan.md", after: "anchor", line: "| EP-1 |", beforeSha256: "a".repeat(64) };
  const ordinary: WorkContext = { workId: "ordinary", target: "fixture", directory: project,
    instructionReference: "test", scope: "test", stoppingPoint: "test", allowedEffects: ["READ_ONLY", "WORKSPACE_WRITE"] };
  const legacy: WorkContext = { ...ordinary, workId: "legacy", epicPlacement: { epic: "EP-1", recipientRole: "Meta",
    combined: insertion, state: { ...insertion, path: "PROJECT_STATE.md", line: "- EP-1" } } };
  const target = { namespace: participant.namespace, project: participant.project, directory: project, origin: "http://127.0.0.1:1",
    roles: { Meta: { capability: "META", profile: "meta", session: participant.session, allowedCommands: [PLACEMENT] } },
    commands: { [PLACEMENT]: { capability: "META", effect: "READ_ONLY" } },
    epicPlacementPaths: { combined: insertion.path, state: "PROJECT_STATE.md" },
    epicPlacementGrants: { legacy: { instructionReference: legacy.instructionReference, authorizationRevision: digest(legacy) } } };
  writeFileSync(path.join(state, "router-config.json"), JSON.stringify({ schemaVersion: 2, targets: { fixture: target } }));
  const request = path.join(state, "request.json");
  const invoke = (action: string, value: unknown) => {
    writeFileSync(request, JSON.stringify(value));
    return runCli([action, "--state-root", state, "--request", request]);
  };
  const help = await runCli(["help"]) as {actions: string[]};
  assert.ok(!help.actions.includes("apply-epic-placement"));
  await assert.rejects(runCli(["apply-epic-placement", "--state-root", state]), /EPIC_PLACEMENT_DISABLED/);
  assert.deepEqual(readdirSync(state), ["router-config.json"]);
  await assert.rejects(invoke("open-work", legacy), /EPIC_PLACEMENT_DISABLED/);

  // Seed the durable format of a pre-upgrade, acknowledged decision.
  const store = new OperationStore(path.join(state, "router.sqlite"));
  let operationId: string;
  let resultDigest: string | null;
  try {
    store.openWork(ordinary);
    store.openWork(legacy);
    const prepared = store.prepareAction({ workId: legacy.workId, actionKey: "existing", predecessor: null,
      recipientRole: "Meta", participant, kind: "LIFECYCLE", command: PLACEMENT, effect: "READ_ONLY",
      input: { placementRevision: digest(legacy) } }).operation;
    operationId = prepared.operationId;
    store.startDispatch(operationId);
    resultDigest = store.finish(operationId, { execution: "COMPLETED", evidenceReferences: ["fixture"],
      response: { messageId: "msg_decision", rootMessageId: prepared.messageId, text: "retained decision" } }).resultDigest;
  } finally { store.close(); }
  const receiptDir = path.join(state, "epic-placement-receipts");
  mkdirSync(receiptDir);
  const receipt = path.join(receiptDir, "held.complete");
  writeFileSync(receipt, operationId);
  const oldPassword = process.env.OPENCODE_SERVER_PASSWORD;
  process.env.OPENCODE_SERVER_PASSWORD = "offline-fixture";
  try {
    for (const work of [legacy, ordinary]) {
      await assert.rejects(invoke("submit", { workId: work.workId, actionKey: "new", recipientRole: "Meta", command: PLACEMENT }), /EPIC_PLACEMENT_DISABLED/);
    }
    await assert.rejects(invoke("apply-epic-placement", { workId: legacy.workId, operationId, expectedResultDigest: resultDigest,
      expectedAuthorizationRevision: digest(legacy) }), /EPIC_PLACEMENT_DISABLED/);
  } finally {
    if (oldPassword === undefined) delete process.env.OPENCODE_SERVER_PASSWORD;
    else process.env.OPENCODE_SERVER_PASSWORD = oldPassword;
  }
  const inspect = (id: string) => runCli(["inspect", "--state-root", state, "--work-id", id]) as Promise<{ operations: unknown[] }>;
  assert.equal((await inspect(legacy.workId)).operations.length, 1);
  assert.equal((await inspect(ordinary.workId)).operations.length, 0);
  assert.deepEqual(await runCli(["read-result", "--state-root", state, "--operation-id", operationId]), {
    operationId, resultDigest, text: "retained decision",
  });
  assert.equal(readFileSync(receipt, "utf8"), operationId);
  assert.deepEqual(files.map(file => readFileSync(file, "utf8")), originals);
});
