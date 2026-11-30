import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type { Operation, OwnerAmendmentRequest, WorkContext } from "./contracts.js";
import { StoreError, text } from "./contracts.js";
import { RouterEngine, type CompactRequest, type SubmitRequest } from "./engine.js";
import { OperationStore } from "./state-store.js";
import { RouterError, type RouterConfiguration } from "./routing.js";
import { importLegacyOperation, type LegacyImportRequest } from "./legacy-import.js";
import { continuitySummary, type SessionObservation } from "./session-observation.js";
import { readFrozenSource, type Selection } from "./context-packet.js";
import { refreshState } from "./state-projection.js";
import { PreparationDiagnostics, PreparationFailure } from "./preparation-diagnostics.js";
import type { ManualContinuationRequest } from "./manual-continuation.js";
import type { OwnerStoppedRequest } from "./owner-resolution.js";
import type { OwnerFilingRequest } from "./owner-filing.js";
import type { LateResultRequest } from "./late-result.js";
import { PLACEMENT, applyPlacement, type PlacementApply } from "./epic-placement.js";
import { waitingForOwner } from "./owner-attention.js";

const here = fileURLToPath(import.meta.url);
function jsonFile<T>(file: string): T {
  try { return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as T; }
  catch { throw new RouterError("INPUT_FILE_UNREADABLE"); }
}
function options(argv: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index], value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined || Object.hasOwn(values, key)) throw new RouterError("INVALID_ARGUMENTS");
    values[key] = value;
  }
  return values;
}
function required(values: Record<string, string>, key: string): string {
  const value = values[key]; text(value); return value;
}

/** Normal status contains no origin, credential, session/root message IDs or transcript. */
export function operationView(operation: Operation, store?: OperationStore) {
  const snapshot = store?.getWork(operation.action.workId).observations[operation.action.recipientRole] as unknown as SessionObservation | undefined;
  const continuity = continuitySummary(snapshot);
  if (operation.completedAt && (!snapshot || Date.parse(snapshot.observedAt) < Date.parse(operation.completedAt))) {
    continuity.recommendation = "OBSERVE_BEFORE_WORK"; // Stored pre-result pressure is not post-result advice.
  }
  return {
    operationId: operation.operationId, workId: operation.action.workId,
    inputDigest: operation.inputDigest,
    timeline: {
      preparedAt: operation.createdAt, dispatchStartedAt: operation.dispatchStartedAt,
      acknowledgedAt: operation.acknowledgedAt, completedAt: operation.completedAt,
    },
    authorizationRevision: operation.authorizationRevision ?? null,
    actionKey: operation.action.actionKey, recipientRole: operation.action.recipientRole,
    kind: operation.action.kind, command: operation.action.command,
    delivery: operation.acknowledgedAt ? "DELIVERED" : operation.dispatchStartedAt || operation.action.kind === "LEGACY" ? "POSSIBLE" : "NOT_SENT",
    execution: operation.outcome?.execution ?? (operation.dispatchStartedAt || operation.action.kind === "LEGACY" ? "PENDING" : "PREPARED"),
    outputAvailable: Boolean(operation.outcome?.response?.text ?? operation.outcome?.artifact?.text), resultDigest: operation.resultDigest,
    interpretation: operation.interpretation ? { responsibleRole: operation.interpretation.responsibleRole, decision: operation.interpretation.decision } : null,
    observedAt: operation.observation?.observedAt ?? null,
    // Finished operation facts outrank stale pending diagnostics. Current session
    // activity remains separately available in the work's session observations.
    activity: operation.completedAt ? operation.outcome?.execution ?? "UNKNOWN" : operation.observation?.activity ?? "UNKNOWN",
    reason: operation.completedAt ? operation.outcome?.reason ?? null : operation.observation?.context?.reason ?? null,
    ...(store ? { continuity, ownerAttention: snapshot?.ownerAttention ?? null } : {}),
    ...(operation.action.input.packet ? { packet: operation.action.input.packet } : {}),
    ...(operation.action.input.trackEffort ? { trackEffort: operation.action.input.trackEffort, effectiveVariant: operation.action.input.variant } : {}),
    autoAdvance: false,
    ...(operation.action.kind === "RECOVERED_RESULT" ? { evidenceOnly: true, originalOperationId: operation.action.input.originalOperationId,
      nativeLineageRestored: false, productAcceptance: false } : {}),
    ownerResolution: operation.outcome?.ownerResolution ? { disposition: "STOPPED_BEFORE_IMPLEMENTATION", nativeLineageRestored: false, implementationAccepted: false } : null,
    ...(operation.outcome?.ownerFiling ? { ownerFiling: { disposition: "ACCEPT_DOCUMENTATION_FILING", nativeLineageRestored: false, productAcceptance: false, filingAcceptedByOwner: true } } : {}),
    recovery: operation.outcome?.manualRecovery ? { kind: "MANUAL_CONTINUATION", instructionReference: operation.outcome.manualRecovery.request && typeof operation.outcome.manualRecovery.request === "object" && !Array.isArray(operation.outcome.manualRecovery.request) ? operation.outcome.manualRecovery.request.instructionReference : null } : null,
  };
}

export async function retainExecutor(stateRoot: string, configurationPath: string, operationId: string): Promise<void> {
  // A transport waiter, not a daemon or scheduler. It exits after this one request.
  const environment: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "LOCALAPPDATA", "USERPROFILE", "OPENCODE_SERVER_USERNAME", "OPENCODE_SERVER_PASSWORD"]) {
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  }
  const child = spawn(process.execPath, ["--experimental-sqlite", here, "execute-operation", "--state-root", stateRoot, "--config", configurationPath, "--operation-id", operationId], {
    detached: true, windowsHide: true, stdio: "ignore", env: environment,
    cwd: path.resolve(path.dirname(here), "../../.."),
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", () => reject(new RouterError("EXECUTOR_START_FAILED")));
    child.once("spawn", resolve);
  });
  child.unref();
}

/** Control-session maintenance must never refresh an enrolled project file. */
export function operationMutationView(operation: Operation, store: OperationStore | undefined, project: (workId: string) => unknown) {
  return { ...operationView(operation, store), stateProjection:
    operation.action.command === PLACEMENT || operation.action.kind === "ORCHESTRATOR_HANDOFF" || operation.action.kind === "RECOVERED_RESULT" || operation.action.input.orchestratorMaintenance === true
      ? { status: "NOT_APPLICABLE" } : project(operation.action.workId) };
}

export async function runCli(argv: string[]): Promise<unknown> {
  const diagnostics = ["submit", "restore", "compact"].includes(argv[0] ?? "") ? new PreparationDiagnostics() : undefined;
  try { return await runCliAction(argv, diagnostics); }
  catch (error) { throw diagnostics ? diagnostics.failure(error) : error; }
}

async function runCliAction(argv: string[], diagnostics?: PreparationDiagnostics): Promise<unknown> {
  const [action, ...rest] = argv;
  if (!action || action === "help" || action === "--help") return {
    interface: "fal-router/v2", actions: ["open-work", "apply-epic-placement", "amend-work", "adopt-manual-continuation", "resolve-owner-stopped", "check-owner-filing", "resolve-owner-filing", "check-late-result", "attach-late-result", "submit", "compact", "restore", "inspect", "read-result", "read-source", "refresh-state", "wait", "reconcile", "interpret", "observe-session", "record-pause", "import-legacy"],
    configuration: "Private router-config.json; credentials are process environment only.",
  };
  if (!["open-work", "apply-epic-placement", "amend-work", "adopt-manual-continuation", "resolve-owner-stopped", "check-owner-filing", "resolve-owner-filing", "check-late-result", "attach-late-result", "submit", "compact", "restore", "inspect", "read-result", "read-source", "refresh-state", "wait", "reconcile", "interpret", "observe-session", "record-pause", "import-legacy", "execute-operation"].includes(action)) throw new RouterError("ACTION_UNSUPPORTED");
  const values = options(rest);
  const actionOptions: Record<string, string[]> = {
    "apply-epic-placement": ["--request"], "open-work": ["--request"], "amend-work": ["--request"], submit: ["--request"], compact: ["--request"], restore: ["--request"],
    inspect: ["--operation-id", "--work-id"], "read-result": ["--operation-id"], wait: ["--operation-id", "--wait-ms"],
    reconcile: ["--operation-id"], interpret: ["--request"], "observe-session": ["--work-id", "--role"],
    "record-pause": ["--request"], "import-legacy": ["--request"], "execute-operation": ["--operation-id", "--idle-wait-ms"],
    "read-source": ["--request", "--work-id", "--source-id", "--heading", "--start-line", "--end-line"],
    "refresh-state": ["--work-id"],
    "adopt-manual-continuation": ["--request"],
    "resolve-owner-stopped": ["--request"],
    "check-owner-filing": ["--request"], "resolve-owner-filing": ["--request"],
    "check-late-result": ["--request"], "attach-late-result": ["--request"],
  };
  const accepted = new Set(["--state-root", "--config", ...actionOptions[action]!]);
  if (Object.keys(values).some(key => !accepted.has(key))) throw new RouterError("INVALID_ARGUMENTS");
  const stateRoot = required(values, "--state-root");
  if (!path.isAbsolute(stateRoot)) throw new RouterError("STATE_ROOT_MUST_BE_ABSOLUTE");
  const configurationPath = values["--config"] ?? path.join(stateRoot, "router-config.json");
  const database = path.join(stateRoot, "router.sqlite");
  diagnostics?.at("STORE_OPEN");
  if (action !== "open-work" && !existsSync(database)) throw new RouterError("WORK_STORE_NOT_FOUND");
  const store = new OperationStore(database, { readOnly: action === "check-owner-filing" || action === "check-late-result" });
  diagnostics?.useStore(store);
  const engine = () => {
    const password = process.env.OPENCODE_SERVER_PASSWORD;
    if (!password) throw new RouterError("CREDENTIALS_UNAVAILABLE");
    return new RouterEngine(store, jsonFile<RouterConfiguration>(configurationPath), {
      username: process.env.OPENCODE_SERVER_USERNAME || "opencode", password,
    });
  };
  const readRequest = <T>() => jsonFile<T>(required(values, "--request"));
  const project = (workId: string) => {
    try { return refreshState(store, jsonFile<RouterConfiguration>(configurationPath), workId); }
    catch { return { status: "DEFERRED", reason: "PROJECTION_CONFIG_UNAVAILABLE" }; }
  };
  const mutationView = (operation: Operation) => operationMutationView(operation, store, project);
  try {
    if (action === "apply-epic-placement") return await applyPlacement(store, configurationPath, readRequest<PlacementApply>());
    if (action === "check-late-result" || action === "attach-late-result") {
      const result = await engine().attachLate(readRequest<LateResultRequest>(), action === "attach-late-result");
      return { ...operationView(result.operation, store), verifiedOnly: result.verifiedOnly,
        attached: result.attached, verificationPerformed: result.verificationPerformed, lifecycleSend: false, originalResultReplaced: false };
    }
    if (action === "check-owner-filing" || action === "resolve-owner-filing") return { ...operationView(await engine().resolveFiling(readRequest<OwnerFilingRequest>(), action === "resolve-owner-filing"), store), verifiedOnly: action === "check-owner-filing", lifecycleSend: false };
    if (action === "resolve-owner-stopped") return { ...operationView(await engine().resolveStopped(readRequest<OwnerStoppedRequest>()), store), lifecycleSend: false };
    if (action === "adopt-manual-continuation") return { ...operationView(await engine().adoptManual(readRequest<ManualContinuationRequest>()), store), lifecycleSend: false };
    if (action === "read-source") {
      const direct = ["--work-id", "--source-id", "--heading", "--start-line", "--end-line"];
      if (values["--request"] && direct.some(key => values[key] !== undefined)) throw new RouterError("INVALID_ARGUMENTS");
      const request = values["--request"] ? readRequest<{ workId: string; sourceId: string } & Selection>() : {
        workId: required(values, "--work-id"), sourceId: required(values, "--source-id"),
        ...(values["--heading"] === undefined ? {} : { heading: values["--heading"] }),
        ...(values["--start-line"] !== undefined || values["--end-line"] !== undefined ? { lines: { start: Number(required(values, "--start-line")), end: Number(required(values, "--end-line")) } } : {}),
      };
      return readFrozenSource(store, request);
    }
    if (action === "refresh-state") return { ...project(required(values, "--work-id")), lifecycleSend: false };
    if (action === "open-work") {
      const context = readRequest<WorkContext>();
      const configuration = jsonFile<RouterConfiguration>(configurationPath);
      // Opening local intent does not need a server or credentials.
      const localEngine = new RouterEngine(store, configuration, { username: "", password: "" });
      const work = localEngine.openWork(context);
      return { workId: work.context.workId, target: work.context.target, paused: work.paused, operationCount: work.operations.length, autoAdvance: false, stateProjection: context.epicPlacement ? {status:"NOT_APPLICABLE"} : project(work.context.workId) };
    }
    if (action === "amend-work") {
      const amended = store.amendWork(readRequest<OwnerAmendmentRequest>());
      return { workId: amended.work.context.workId, created: amended.created, authorization: amended.work.authorization,
        paused: amended.work.paused, lifecycleSend: false, autoAdvance: false };
    }
    if (action === "inspect") {
      if (values["--operation-id"]) return operationView(store.getOperation(values["--operation-id"]), store);
      const work = store.getWork(required(values, "--work-id"));
      return { workId: work.context.workId, target: work.context.target, instructionReference: work.context.instructionReference, stoppingPoint: work.authorization.stoppingPoint,
        authorization: work.authorization,
        paused: work.paused, pauseReference: work.pauseReference, observations: work.observations, operations: work.operations.map(operation => operationView(operation, store)), autoAdvance: false };
    }
    if (action === "read-result") {
      const operation = store.getOperation(required(values, "--operation-id"));
      // Explicit private artifact read, not normal status or a full history export.
      return { operationId: operation.operationId, resultDigest: operation.resultDigest, text: operation.outcome?.response?.text ?? operation.outcome?.artifact?.text ?? null,
        ...(operation.action.kind === "RECOVERED_RESULT" ? { evidenceOnly: true, originalOperationId: operation.action.input.originalOperationId,
          originalInputDigest: operation.action.input.originalInputDigest, originalResultDigest: operation.action.input.originalResultDigest,
          nativeLineageRestored: false, productAcceptance: false } : {}) };
    }
    if (action === "import-legacy") {
      const imported = importLegacyOperation(store, jsonFile<RouterConfiguration>(configurationPath), readRequest<LegacyImportRequest>());
      return { ...operationView(imported.operation, store), created: imported.created, imported: true, workPaused: store.getWork(imported.operation.action.workId).paused, lifecycleSend: false };
    }
    if (action === "record-pause") {
      const request = readRequest<{ workId: string; paused: boolean; instructionReference: string }>();
      store.recordOwnerPause(request.workId, request.paused, request.instructionReference);
      return { workId: request.workId, paused: request.paused, sessionInterrupted: false, stateProjection: store.getWork(request.workId).context.epicPlacement ? {status:"NOT_APPLICABLE"} : project(request.workId) };
    }
    if (action === "interpret") {
      const request = readRequest<{ operationId: string; responsibleRole: string; decision: string; evidenceReferences: string[]; resultDigest?: string }>();
      const operation = store.getOperation(request.operationId);
      if (request.responsibleRole !== operation.action.recipientRole) throw new RouterError("INTERPRETATION_ROLE_MISMATCH");
      if (!operation.resultDigest) throw new RouterError("RESULT_UNAVAILABLE");
      return mutationView(store.interpret(request.operationId, {
        resultDigest: request.resultDigest ?? operation.resultDigest, responsibleRole: request.responsibleRole,
        decision: request.decision, evidenceReferences: request.evidenceReferences,
      }));
    }
    if (action === "submit" || action === "restore") {
      diagnostics!.at("REQUEST_READ");
      const request = readRequest<SubmitRequest>();
      diagnostics!.identify(request);
      diagnostics!.at("CONFIGURATION");
      const currentEngine = engine();
      const prepared = await currentEngine.prepare(action === "restore" && request && typeof request === "object" && !Array.isArray(request) ? { ...request, kind: "RESTORE" } : request, diagnostics!.at);
      diagnostics!.prepared(prepared);
      if (!prepared.operation.dispatchStartedAt && !prepared.operation.completedAt) {
        diagnostics!.at("EXECUTOR_START");
        await retainExecutor(stateRoot, configurationPath, prepared.operation.operationId);
      }
      diagnostics!.at("RESULT_VIEW");
      return { ...mutationView(store.getOperation(prepared.operation.operationId)), created: prepared.created };
    }
    if (action === "compact") {
      diagnostics!.at("REQUEST_READ");
      const request = readRequest<CompactRequest>();
      diagnostics!.identify(request);
      diagnostics!.at("CONFIGURATION");
      const prepared = await engine().prepareCompact(request, diagnostics!.at);
      if (!prepared.operation) return { disposition: prepared.disposition, created: false, delivery: "NOT_SENT", autoAdvance: false };
      diagnostics!.prepared(prepared);
      if (!prepared.operation.dispatchStartedAt && !prepared.operation.completedAt) {
        diagnostics!.at("EXECUTOR_START");
        await retainExecutor(stateRoot, configurationPath, prepared.operation.operationId);
      }
      diagnostics!.at("RESULT_VIEW");
      return { ...mutationView(store.getOperation(prepared.operation.operationId)), created: prepared.created };
    }
    if (action === "observe-session") return await engine().observe(required(values, "--work-id"), required(values, "--role"));
    const operationId = required(values, "--operation-id");
    if (action === "execute-operation") {
      const idleWaitMs = Number(values["--idle-wait-ms"] ?? 3_600_000);
      if (!Number.isSafeInteger(idleWaitMs) || idleWaitMs < 0 || idleWaitMs > 3_600_000) throw new RouterError("WAIT_RANGE_INVALID");
      const idleDeadline = performance.now() + idleWaitMs;
      let cadence = 1000;
      while (true) {
        try { return mutationView(await engine().execute(operationId)); }
        catch (error) {
          const code = error instanceof RouterError || error instanceof StoreError ? error.code : "EXECUTOR_FAILED";
          const operation = store.getOperation(operationId);
          const previous = operation.observation;
          store.observe(operationId, { observedAt: new Date().toISOString(), activity: code === "PARTICIPANT_BUSY" ? "BUSY" : "UNKNOWN",
            context: { ...previous?.context, reason: code } });
          const mayObserveAgain = !operation.dispatchStartedAt && !operation.completedAt &&
            operation.action.kind !== "ORCHESTRATOR_HANDOFF" && operation.action.input.orchestratorMaintenance !== true &&
            ["PARTICIPANT_BUSY", "SESSION_ACTIVITY_UNAVAILABLE"].includes(code) && performance.now() < idleDeadline;
          if (mayObserveAgain) {
            await delay(Math.min(cadence, Math.max(0, idleDeadline - performance.now())));
            cadence = Math.min(15_000, cadence * 2);
            continue; // Pre-send GET observation only; no POST has been attempted.
          }
          const permanentPreparationFailure = ["SOURCE_CHANGED", "SOURCE_UNAVAILABLE", "COMMAND_CHANGED_BEFORE_SEND", "COMMAND_EFFECT_CHANGED", "PARTICIPANT_BINDING_CHANGED", "PARTICIPANT_IDENTITY_MISMATCH", "ROLE_COMMAND_NOT_ALLOWED", "MODEL_CONFIGURATION_INVALID", "MAINTENANCE_BASELINE_CHANGED", "ORCHESTRATOR_COMPACT_IS_MANUAL"].includes(code);
          if (!operation.dispatchStartedAt && !operation.completedAt &&
              (permanentPreparationFailure || operation.action.command === PLACEMENT || operation.action.kind === "ORCHESTRATOR_HANDOFF" || operation.action.input.orchestratorMaintenance === true)) store.abandonPrepared(operationId, code);
          return mutationView(store.getOperation(operationId));
        }
      }
    }
    if (action === "reconcile") return { ...operationView((await engine().reconcile(operationId)).operation, store) };
    const waitMs = Number(values["--wait-ms"] ?? 3_600_000);
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 3_600_000) throw new RouterError("WAIT_RANGE_INVALID");
    const deadline = performance.now() + waitMs;
    let cadence = 1000;
    while (true) {
      const stored = store.getOperation(operationId);
      if (stored.completedAt || performance.now() >= deadline || store.getWork(stored.action.workId).paused) return {
        ...operationView(stored, store), disposition: stored.completedAt ? "STORED" : "PENDING", observationEnded: true, sessionInterrupted: false,
      };
      const currentEngine = engine();
      const result = await currentEngine.reconcile(operationId);
      if (result.operation.completedAt || performance.now() >= deadline || result.disposition === "AMBIGUOUS" || store.getWork(result.operation.action.workId).paused) return {
        ...operationView(result.operation, store), disposition: result.disposition, observationEnded: true, sessionInterrupted: false,
      };
      await currentEngine.observeOptional(result.operation.action.workId, result.operation.action.recipientRole, Math.min(15_000, Math.max(0, deadline - performance.now())));
      const latest = store.getOperation(operationId);
      const snapshot = store.getWork(latest.action.workId).observations[latest.action.recipientRole] as unknown as SessionObservation | undefined;
      if (!latest.completedAt && snapshot?.identity?.verified && waitingForOwner(snapshot.ownerAttention)) return {
        ...operationView(latest, store), disposition: "OWNER_ATTENTION_REQUIRED",
        observationEnded: true, sessionInterrupted: false,
      };
      await delay(Math.min(cadence, Math.max(0, deadline - performance.now())));
      cadence = Math.min(15_000, cadence * 2);
    }
  } catch (error) { throw diagnostics ? diagnostics.failure(error) : error; }
  finally { store.close(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === here) {
  runCli(process.argv.slice(2)).then(value => process.stdout.write(`${JSON.stringify(value)}\n`)).catch(error => {
    const code = error instanceof RouterError || error instanceof StoreError ? error.code : "ROUTER_ERROR";
    process.stdout.write(`${JSON.stringify(error instanceof PreparationFailure ? error.view : { error_code: code })}\n`);
    process.exitCode = 1;
  });
}
