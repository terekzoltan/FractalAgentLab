import { DECIDER, PLACEMENT, grantFor, placementProposal, verifyDecider } from "./epic-placement.js";
import { speedModel } from "./speed-mode.js";
import type { ActionInput, Effect, Json, Operation, WorkContext, WorkView } from "./contracts.js";
import { digest, participantKey, StoreError, text } from "./contracts.js";
import { OpenCodeAdapter, type Acknowledgement, type AdapterOptions, type AdapterReply, type OpenCodeCredentials, type OpenCodeMessage, type OpenCodeTarget } from "./opencode-adapter.js";
import { isTerminalMessage, outcomeForMessage, reconcileOperation } from "./reconcile.js";
import { OperationStore } from "./state-store.js";
import { commandRule, readContainedSource, resolveRole, RouterError, sameDirectory, sessionDirectory, type RouterConfiguration } from "./routing.js";
import { adoptManualContinuation, type ManualContinuationRequest } from "./manual-continuation.js";
import { resolveOwnerStopped, type OwnerStoppedRequest } from "./owner-resolution.js";
import { resolveOwnerFiling, type OwnerFilingRequest } from "./owner-filing.js";
import { attachLateResult, type LateResultRequest } from "./late-result.js";
import { observeSession, continuitySummary, type SessionObservationOptions } from "./session-observation.js";
import { alreadyCompacted, captureCompactBaseline, observeCompactCompletion, type CompactBaseline } from "./session-maintenance.js";
import { reconcileLegacyOperation } from "./legacy-import.js";
import { freezeSources, renderSources, packetSummary, type SourceSnapshot, type SourceReference } from "./context-packet.js";
import { stateAuthorityDigest } from "./state-projection.js";
import type { PreparationReporter } from "./preparation-diagnostics.js";
import { assertPreviewCurrent, handoffBinding, inspectHandoffBoundary, renderHandoff, validatePreview, type HandoffPreview } from "./orchestrator-handoff.js";
import { assertMaintenanceSnapshot, assertMaintenanceEnabled, validateMaintenancePreview, type MaintenancePreview } from "./orchestrator-maintenance.js";
export type { SourceReference } from "./context-packet.js";

export type Adapter = Pick<OpenCodeAdapter, "getSession" | "getStatus" | "listCommands" | "getMessage" | "getHistory" | "submitCommand" | "submitMessage" | "summarize"> & Partial<Pick<OpenCodeAdapter, "getModelInfo" | "getPendingInteractions" | "placementPermissions">>;
export type AdapterFactory = (target: OpenCodeTarget, credentials: OpenCodeCredentials, options?: AdapterOptions) => Adapter;
export interface SubmitRequest {
  workId: string;
  actionKey: string;
  recipientRole: string;
  command?: string;
  kind?: "LIFECYCLE" | "CLARIFICATION" | "RESTORE";
  arguments?: string;
  predecessor?: string;
  sources?: SourceReference[];
  trackEffort?: { variant: "medium" | "high" | "xhigh"; reason: string };
}

export interface CompactRequest {
  workId: string;
  actionKey: string;
  recipientRole: string;
  predecessor?: string;
  model?: { providerID: string; modelID: string };
}

function validateRequest(request: unknown, fields: string[]): void {
  if (!request || typeof request !== "object" || Array.isArray(request) || Object.keys(request).some(key => !fields.includes(key))) throw new StoreError("INVALID_INPUT");
}

function authorizationContext(work: WorkView): string {
  if (!work.authorization.amendments.length) return "";
  return `\n\nCurrent Owner authorization (within the original scope):\nOriginal scope: ${work.context.scope}\nAuthorization revision: ${work.authorization.revision}\nAllowed effects: ${work.authorization.allowedEffects.join(", ")}\nStopping point: ${work.authorization.stoppingPoint}\nOwner amendments and binding constraints: ${JSON.stringify(work.authorization.amendments.map(item => ({ instructionReference: item.request.instructionReference, constraints: item.request.constraints, addEffects: item.request.addEffects })))}`;
}


/** The orchestrator chooses stages. This class never computes or sends a successor. */
export class RouterEngine {
  constructor(
    readonly store: OperationStore,
    private readonly configuration: RouterConfiguration,
    private readonly credentials: OpenCodeCredentials,
    private readonly adapterFactory: AdapterFactory = (target, credentials, options) => new OpenCodeAdapter(target, credentials, options),
  ) {
    if (!configuration || configuration.schemaVersion !== 2 || !configuration.targets || typeof configuration.targets !== "object" || Array.isArray(configuration.targets)) {
      throw new RouterError("CONFIGURATION_UNSUPPORTED");
    }
  }

  openWork(context: WorkContext) {
    const target = this.configuration.targets[context.target];
    if (!target || !sameDirectory(target.directory, context.directory)) throw new RouterError("TARGET_DIRECTORY_MISMATCH");
    if (context.epicPlacement !== undefined) grantFor(context, target, digest(context));
    return this.store.openWork(context);
  }

  /** The frozen handoff is a separate control work, not a product-scope amendment. */
  async prepareHandoff(preview: HandoffPreview): Promise<{ operation: Operation; created: boolean }> {
    validatePreview(preview);
    const workId = preview.handoffId;
    // Duplicate lookup precedes activation, stale/idle checks and all remote GETs.
    // A prior POSSIBLE send can never be reported as a fresh no-send refusal.
    try {
      const existing = this.store.getWork(workId).operations.find(operation => operation.action.actionKey === "handoff");
      if (existing) {
        if (existing.action.kind !== "ORCHESTRATOR_HANDOFF" || existing.action.input.previewDigest !== preview.previewDigest) throw new StoreError("INPUT_CONFLICT");
        return { operation: existing, created: false };
      }
    } catch (error) { if (!(error instanceof StoreError && error.code === "NOT_FOUND")) throw error; }
    const binding = handoffBinding(this.configuration, preview.request.project, true);
    const adapter = this.adapterFactory({ origin: binding.target.origin, directory: binding.home, session: binding.role.session }, this.credentials, { getBudgetMs: 20_000 });
    if (!adapter.getPendingInteractions) throw new RouterError("HANDOFF_ATTENTION_UNAVAILABLE");
    const boundary = await inspectHandoffBoundary(adapter as Required<Pick<Adapter, "getSession" | "getStatus" | "getHistory" | "getMessage" | "getPendingInteractions">>,
      { session: binding.role.session, project: binding.target.project, directory: binding.home });
    assertPreviewCurrent(preview, binding.bindingDigest, boundary);
    const work = this.openWork({ workId, target: binding.enrollment.controlTarget, directory: binding.target.directory,
      instructionReference: preview.request.instructionReference,
      scope: `Single orchestrator handoff for ${preview.request.project}. Downstream scope: ${preview.request.scope}\nExclusions: ${preview.request.exclusions}`,
      allowedEffects: ["ORCHESTRATOR_HANDOFF"], stoppingPoint: "Retain the addressed response; no automatic successor or downstream grant." });
    return this.store.prepareAction({
      workId, actionKey: "handoff", participant: binding.participant, recipientRole: binding.enrollment.recipientRole,
      kind: "ORCHESTRATOR_HANDOFF", effect: "ORCHESTRATOR_HANDOFF", command: "orchestrator-handoff", predecessor: null,
      input: { preview: preview as unknown as Json, previewDigest: preview.previewDigest,
        executionDirectory: binding.target.directory, address: { origin: binding.target.origin, directory: binding.home, session: binding.role.session },
        profile: binding.role.profile, sources: [], arguments: renderHandoff(preview.request),
        agent: boundary.selection.agent, model: preview.effectiveModel ?? (preview.request.speedMode === undefined ? `${boundary.selection.providerID}/${boundary.selection.modelID}` : speedModel(`${boundary.selection.providerID}/${boundary.selection.modelID}`, preview.request.speedMode)),
        ...(boundary.selection.variant === null ? {} : { variant: boundary.selection.variant }) },
    }, work.authorization.revision);
  }

  async observe(workId: string, roleName: string, budgetMs?: number) {
    const work = this.store.getWork(workId);
    const { adapter, role, home } = this.binding(work.context, roleName, budgetMs);
    const options: SessionObservationOptions = { criticalRatio: this.configuration.compactThresholdRatio ?? 0.60, compactTokenCap: this.configuration.compactTokenCap ?? 275_000 };
    if (role.model) {
      const slash = role.model.indexOf("/");
      if (slash > 0 && slash < role.model.length - 1) {
        options.model = { providerID: role.model.slice(0, slash), modelID: role.model.slice(slash + 1) };
        if (role.contextLimit) options.modelOverride = { ...options.model, contextLimit: role.contextLimit };
      }
    }
    const snapshot = await observeSession(adapter, { session: role.session, directory: home }, options);
    const { nextCursor, ...coverage } = snapshot.history;
    const visible = { ...snapshot, history: { ...coverage, hasMore: nextCursor !== undefined }, continuity: continuitySummary(snapshot) };
    this.store.recordSessionObservation(workId, roleName, visible as unknown as Record<string, Json>);
    return visible;
  }

  /** Explicit Owner-approved bridge maintenance; never an automatic successor. */
  async prepareOrchestratorMaintenance(preview: MaintenancePreview, phase: "compact" | "restore") {
    validateMaintenancePreview(preview);
    if (!["compact", "restore"].includes(phase) || (phase === "compact" && preview.request.mode !== "compact_restore")) throw new StoreError("INVALID_INPUT");
    let prior: WorkView | undefined;
    try { prior = this.store.getWork(preview.maintenanceId); } catch (e) { if (!(e instanceof StoreError && e.code === "NOT_FOUND")) throw e; }
    const old = prior?.operations.find(o => o.action.actionKey === phase);
    if (old) {
      if (old.action.input.maintenancePreviewDigest !== preview.previewDigest) throw new StoreError("INPUT_CONFLICT");
      return { operation: old, created: false };
    }
    assertMaintenanceSnapshot(this.store, this.configuration, preview);
    const binding = assertMaintenanceEnabled(this.configuration, preview.request.project);
    const adapter = this.adapterFactory({ origin: binding.target.origin, directory: binding.home, session: binding.role.session }, this.credentials, { getBudgetMs: 20_000 });
    if (!adapter.getPendingInteractions) throw new RouterError("HANDOFF_ATTENTION_UNAVAILABLE");
    const boundary = await inspectHandoffBoundary(adapter as Required<Pick<Adapter, "getSession" | "getStatus" | "getHistory" | "getMessage" | "getPendingInteractions">>,
      { session: binding.role.session, project: binding.target.project, directory: binding.home });
    const baseline = await captureCompactBaseline(adapter);
    let predecessor: string | null = null;
    if (phase === "restore" && preview.request.mode === "compact_restore") {
      const compact = prior?.operations.find(o => o.action.actionKey === "compact");
      if (!compact || compact.outcome?.execution !== "COMPLETED" || !compact.correlation?.responseMessageId ||
          baseline.headMessageId !== compact.correlation.responseMessageId || !boundary.manualCompactCompleted ||
          digest(boundary.selection) !== digest(preview.boundary.selection)) throw new RouterError("ORCHESTRATOR_COMPACT_NOT_CONFIRMED");
      predecessor = compact.operationId;
    } else if (digest(boundary) !== digest(preview.boundary)) throw new RouterError("MAINTENANCE_STALE_PREVIEW");
    if (phase === "compact" && boundary.manualCompactCompleted) throw new RouterError("ORCHESTRATOR_ALREADY_COMPACTED_USE_RESTORE");
    // Another caller may have prepared this same phase while GETs were awaited.
    // Return that immutable identity, not a new timestamped compact baseline.
    try {
      const concurrent = this.store.getWork(preview.maintenanceId).operations.find(o => o.action.actionKey === phase);
      if (concurrent) {
        if (concurrent.action.input.maintenancePreviewDigest !== preview.previewDigest) throw new StoreError("INPUT_CONFLICT");
        return { operation: concurrent, created: false };
      }
    } catch (e) { if (!(e instanceof StoreError && e.code === "NOT_FOUND")) throw e; }
    const work = this.openWork({ workId: preview.maintenanceId, target: binding.enrollment.controlTarget, directory: binding.target.directory,
      instructionReference: preview.request.instructionReference, scope: `Explicit ${preview.request.mode} context maintenance for ${preview.request.project}; no lifecycle effects.`,
      allowedEffects: ["SESSION_MAINTENANCE"], stoppingPoint: "Restore context and stop. No automatic continuation or product grant." });
    const selection = preview.boundary.selection;
    return this.store.prepareAction({ workId: preview.maintenanceId, actionKey: phase, participant: binding.participant,
      recipientRole: binding.enrollment.recipientRole, kind: phase === "compact" ? "COMPACT" : "RESTORE", effect: "SESSION_MAINTENANCE",
      command: phase === "compact" ? "compact" : "orchestrator-after-compact", predecessor,
      input: { orchestratorMaintenance: true, maintenancePreview: preview as unknown as Json, maintenancePreviewDigest: preview.previewDigest,
        maintenanceBoundary: boundary as unknown as Json, executionDirectory: binding.target.directory,
        address: { origin: binding.target.origin, directory: binding.home, session: binding.role.session }, profile: binding.role.profile,
        sources: [], arguments: phase === "restore" ? preview.exactRestoreMessage : "",
        compactBaseline: baseline as unknown as Json, summarize: { providerID: selection.providerID, modelID: selection.modelID, auto: false },
        agent: selection.agent, model: `${selection.providerID}/${selection.modelID}`,
        ...(selection.variant === null ? {} : { variant: selection.variant }) },
    }, work.authorization.revision);
  }

  async observeOptional(workId: string, roleName: string, budgetMs = 15_000): Promise<void> {
    try { await this.observe(workId, roleName, Math.max(0, budgetMs)); }
    catch {
      try { this.store.recordSessionObservation(workId, roleName, { observedAt: new Date().toISOString(), available: false, reason: "OBSERVATION_UNAVAILABLE" }); }
      catch { /* Optional presentation cannot revoke an already-recorded result. */ }
    }
  }

  async prepareCompact(request: CompactRequest, phase?: PreparationReporter) {
    phase?.("REQUEST_VALIDATION");
    validateRequest(request, ["workId", "actionKey", "recipientRole", "predecessor", "model"]);
    text(request.workId); text(request.actionKey); text(request.recipientRole);
    const normalized = { workId: request.workId, actionKey: request.actionKey, recipientRole: request.recipientRole,
      predecessor: request.predecessor ?? null, model: request.model ?? null };
    const requestDigest = digest(normalized);
    phase?.("WORK_CONTEXT");
    const work = this.store.getWork(request.workId);
    const existing = work.operations.find(operation => operation.action.actionKey === request.actionKey);
    if (existing) {
      if (existing.action.kind !== "COMPACT" || existing.action.input.requestDigest !== requestDigest) throw new StoreError("INPUT_CONFLICT");
      return { operation: existing, created: false, disposition: "EXISTING" };
    }
    if (work.paused) throw new StoreError("WORK_PAUSED");
    phase?.("PARTICIPANT_BINDING");
    const { role, target, participant, adapter, home } = this.binding(work.context, request.recipientRole);
    if (role.capability === "ORCHESTRATOR") throw new RouterError("ORCHESTRATOR_COMPACT_IS_MANUAL");
    if (!work.authorization.allowedEffects.includes("SESSION_MAINTENANCE")) throw new StoreError("EFFECT_NOT_ALLOWED");
    phase?.("PARTICIPANT_VERIFICATION");
    await this.verifyParticipant(adapter, home, target.project, role.session, true);
    // Observe after freezing the head: a native compact either becomes visible
    // here or changes the head checked immediately before submission.
    phase?.("COMPACT_BASELINE");
    const baseline = await captureCompactBaseline(adapter);
    const observation = await this.observe(request.workId, request.recipientRole);
    if (alreadyCompacted(observation)) return { operation: null, created: false, disposition: "ALREADY_COMPACTED", compactionReference: observation.lastCompaction!.messageReference };
    if (baseline.headMessageId === null) return { operation: null, created: false, disposition: "EMPTY_SESSION" };
    const model = request.model ?? observation.model ?? (observation.latestCompletedCall?.providerID && observation.latestCompletedCall.modelID
      ? { providerID: observation.latestCompletedCall.providerID, modelID: observation.latestCompletedCall.modelID } : null);
    if (!model?.providerID || !model.modelID) throw new RouterError("COMPACT_MODEL_UNAVAILABLE");
    if (work.authorization.speedMode !== undefined) model.modelID = speedModel(`${model.providerID}/${model.modelID}`, work.authorization.speedMode).split("/")[1]!;
    phase?.("PERSISTENCE");
    const prepared = this.store.prepareAction({
      workId: request.workId, actionKey: request.actionKey, participant, recipientRole: request.recipientRole,
      kind: "COMPACT", effect: "SESSION_MAINTENANCE", command: "compact", predecessor: normalized.predecessor,
      input: { requestDigest, executionDirectory: work.context.directory, address: { origin: target.origin, directory: home, session: role.session },
        profile: role.profile, sources: [], compactBaseline: baseline as unknown as Json,
        summarize: { providerID: model.providerID, modelID: model.modelID, auto: false } },
    }, work.authorization.revision);
    return { ...prepared, disposition: "PREPARED" };
  }

  private binding(work: WorkContext, roleName: string, getBudgetMs?: number) {
    const resolved = resolveRole(this.configuration, work.target, roleName);
    if (!sameDirectory(resolved.target.directory, work.directory)) throw new RouterError("TARGET_DIRECTORY_MISMATCH");
    const home = sessionDirectory(resolved.target, resolved.role);
    const adapter = this.adapterFactory({ origin: resolved.target.origin, directory: home, session: resolved.role.session }, this.credentials,
      getBudgetMs === undefined ? undefined : { getBudgetMs });
    return { ...resolved, adapter, home };
  }

  private async verifyParticipant(adapter: Adapter, directory: string, project: string, sessionId: string, requireIdle: boolean): Promise<void> {
    const session = await adapter.getSession();
    if (session.problem || !session.value || session.value.id !== sessionId || !sameDirectory(session.value.directory, directory) || session.value.projectID !== project) {
      throw new RouterError("PARTICIPANT_IDENTITY_MISMATCH");
    }
    if (!requireIdle) return;
    const activity = await adapter.getStatus();
    if (activity.problem || !activity.value || activity.value === "UNKNOWN") throw new RouterError("SESSION_ACTIVITY_UNAVAILABLE");
    if (activity.value !== "IDLE") throw new RouterError("PARTICIPANT_BUSY");
    // Optional context/token telemetry is not a dispatch admission condition.
  }

  async prepare(request: SubmitRequest, phase?: PreparationReporter): Promise<{ operation: Operation; created: boolean }> {
    phase?.("REQUEST_VALIDATION");
    validateRequest(request, ["workId", "actionKey", "recipientRole", "command", "kind", "arguments", "predecessor", "sources", "trackEffort"]);
    text(request.workId); text(request.actionKey); text(request.recipientRole);
    if (request.command !== undefined && typeof request.command !== "string") throw new StoreError("INVALID_INPUT");
    if (request.arguments !== undefined && typeof request.arguments !== "string") throw new StoreError("INVALID_INPUT");
    const kind = request.kind ?? "LIFECYCLE";
    const effort = request.trackEffort;
    if (effort !== undefined) {
      if (!effort || !["medium", "high", "xhigh"].includes(effort.variant) ||
          typeof effort.reason !== "string" || !effort.reason.trim() || effort.reason.length > 240 ||
          Object.keys(effort).some(key => key !== "variant" && key !== "reason")) {
        throw new RouterError("INVALID_TRACK_EFFORT");
      }
      if (kind !== "LIFECYCLE" && kind !== "CLARIFICATION") throw new RouterError("TRACK_EFFORT_ACTION_NOT_ALLOWED");
    }
    const command = kind === "RESTORE" ? "after-compact" : kind === "CLARIFICATION" ? "clarification" : (request.command ?? "").replace(/^\//, "");
    text(command);
    const normalized = {
      workId: request.workId, actionKey: request.actionKey, recipientRole: request.recipientRole,
      kind, command, arguments: request.arguments ?? "", predecessor: request.predecessor ?? null, sources: request.sources ?? [],
      ...(effort ? { trackEffort: effort } : {}),
    };
    const requestDigest = digest(normalized);
    phase?.("WORK_CONTEXT");
    const work = this.store.getWork(request.workId);
    const existing = work.operations.find(operation => operation.action.actionKey === request.actionKey);
    if (work.context.epicPlacement) {
      if (command !== PLACEMENT || kind !== "LIFECYCLE" || normalized.arguments || normalized.sources.length ||
          normalized.predecessor || effort || request.recipientRole !== work.context.epicPlacement.recipientRole) throw new StoreError("EFFECT_NOT_ALLOWED");
      const old = work.operations.find(operation => operation.action.command === PLACEMENT);
      if (old && !existing) return { operation: old, created: false };
    }
    if (existing) {
      if (existing.action.input.requestDigest !== requestDigest) throw new StoreError("INPUT_CONFLICT");
      return { operation: existing, created: false };
    }
    if (work.paused) throw new StoreError("WORK_PAUSED");
    phase?.("PARTICIPANT_BINDING");
    const { role, target, participant, adapter, home } = this.binding(work.context, request.recipientRole);
    if (effort && (role.capability !== "DELIVERY" || !/^Track [A-Z]$/.test(request.recipientRole))) {
      throw new RouterError("TRACK_EFFORT_ROLE_NOT_ALLOWED");
    }
    const effect: Effect = kind === "LIFECYCLE" ? commandRule(command, role, target) : kind === "RESTORE" ? "SESSION_MAINTENANCE" : "READ_ONLY";
    const placement = command === PLACEMENT ? placementProposal(work, target, request.recipientRole) : undefined;
    if (kind === "RESTORE" && role.capability === "ORCHESTRATOR") throw new RouterError("ORCHESTRATOR_RESTORE_REQUIRES_PREVIEW");
    if (!work.authorization.allowedEffects.includes(effect)) throw new StoreError("EFFECT_NOT_ALLOWED");
    if (!["LIFECYCLE", "CLARIFICATION", "RESTORE"].includes(kind)) throw new RouterError("ACTION_KIND_UNSUPPORTED");
    phase?.("PARTICIPANT_VERIFICATION");
    await this.verifyParticipant(adapter, home, target.project, role.session, true);
    await this.observeOptional(request.workId, request.recipientRole);
    phase?.("SOURCE_PACKET");
    const projectionPath = target.stateProjection?.instructionReference?.trim() && /(^|[\\/])PROJECT_STATE\.md$/.test(target.stateProjection.path) ? target.stateProjection.path : undefined;
    const sources = freezeSources(this.store, work.context, normalized.sources, kind === "RESTORE", projectionPath);
    let argument = kind === "RESTORE" ? `${work.context.target} ${role.profile}` : normalized.arguments;
    if (kind === "RESTORE") {
      const recent = work.operations.slice(-3).map(operation => ({ operationId: operation.operationId, role: operation.action.recipientRole,
        command: operation.action.command, completed: operation.completedAt !== null, decision: operation.interpretation?.decision ?? null }));
      argument += `\n\nRestore context only; do not start or repeat lifecycle work.\nCurrent work reference: ${work.context.workId}\nOwner scope: ${work.context.scope}\nStopping point: ${work.authorization.stoppingPoint}\nRecent observed operations (not new authority): ${JSON.stringify(recent)}`;
    }
    if (kind === "CLARIFICATION") {
      text(argument);
      argument = `Clarify the existing work only. Do not implement again, change acceptance, commit, or expand scope.\nOwner scope: ${work.context.scope}\nQuestion: ${argument}`;
    }
    argument += authorizationContext(work);
    if (!sameDirectory(home, work.context.directory)) {
      argument += `\n\nExecution worktree: ${work.context.directory}\nSession home: ${home} (transport only, NOT the execution directory).\nRead AGENTS.md, project authority and all files from the execution worktree. Use absolute paths or explicit cwd for every tool/Git command. Never switch branches in the session home. Prior session context from other work is not authority for this work.\nOwner scope: ${work.context.scope}\nStopping point: ${work.authorization.stoppingPoint}`;
    }
    argument += renderSources(request.workId, sources, this.store.databasePath);
    const input: ActionInput["input"] = {
      requestDigest, arguments: argument, sources: sources as unknown as Json,
      executionDirectory: work.context.directory,
      address: { origin: target.origin, directory: home, session: role.session },
      profile: role.profile, packet: packetSummary(argument, sources) as unknown as Json,
    };
    for (const key of ["agent", "model", "variant"] as const) if (role[key]) input[key] = role[key]!;
    if (role.model && work.authorization.speedMode !== undefined) input.model = speedModel(role.model, work.authorization.speedMode);
    input.speedMode = work.authorization.speedMode ?? "standard";
    if (effort) {
      if (input.model !== "openai/gpt-6.2-sol" && input.model !== "openai/gpt-6.2-sol-fast") {
        throw new RouterError("TRACK_EFFORT_MODEL_UNSUPPORTED");
      }
      const catalog = await adapter.getModelInfo?.("openai", input.model.slice("openai/".length));
      if (catalog && !catalog.problem && catalog.value === null) throw new RouterError("TRACK_EFFORT_MODEL_UNSUPPORTED");
      if (!catalog || catalog.problem || !catalog.value?.variants) throw new RouterError("TRACK_EFFORT_CATALOG_UNAVAILABLE");
      if (!catalog.value.variants.includes(effort.variant)) throw new RouterError("TRACK_EFFORT_VARIANT_UNSUPPORTED");
      input.trackEffort = { variant: effort.variant, reason: effort.reason };
      input.variant = effort.variant;
    }
    if (work.authorization.speedMode !== undefined) input.arguments += `\n\nWork speed mode: ${input.speedMode}. Preserve reasoning and use matching reviewer speed profiles; no new authority follows.`;
    if (kind !== "CLARIFICATION") {
      phase?.("COMMAND_RESOLUTION");
      const registry = await adapter.listCommands();
      const matches = registry.value?.filter(item => item.name === command) ?? [];
      if (registry.problem || matches.length !== 1) throw new RouterError("COMMAND_UNAVAILABLE");
      // Freeze selected command semantics only, never the entire live registry.
      const selected = matches[0]!;
      if (placement) {
        await verifyDecider(adapter, selected);
        input.agent = DECIDER;
        input.arguments = placement.args;
        input.packet = packetSummary(placement.args, []) as unknown as Json;
        input.placementDigest = placement.placementDigest;
        input.placementFiles = placement.files as unknown as Json;
        input.placementRevision = work.authorization.revision;
      }
      input.commandDefinition = { name: selected.name, template: selected.template };
      for (const key of ["agent", "model", "subtask"] as const) {
        if (selected[key] !== undefined) (input.commandDefinition as Record<string, Json>)[key] = selected[key]!;
      }
    }
    phase?.("PERSISTENCE");
    return this.store.prepareAction({
      workId: request.workId, actionKey: request.actionKey, participant,
      recipientRole: request.recipientRole, kind, effect, command,
      predecessor: normalized.predecessor, input,
    }, work.authorization.revision);
  }

  private adapterForOperation(operation: Operation, sending: boolean): Adapter {
    const work = this.store.getWork(operation.action.workId).context;
    try {
      const configured = this.binding(work, operation.action.recipientRole);
      if (participantKey(configured.participant) !== operation.participantKey) throw new RouterError("PARTICIPANT_BINDING_CHANGED");
      const frozen = operation.action.input.address as unknown as OpenCodeTarget;
      if (!sameDirectory(frozen.directory, configured.home)) throw new RouterError("PARTICIPANT_BINDING_CHANGED");
      if (sending && operation.action.kind === "LIFECYCLE" && commandRule(operation.action.command, configured.role, configured.target) !== operation.action.effect) {
        throw new RouterError("COMMAND_EFFECT_CHANGED");
      }
      return configured.adapter;
    } catch (error) {
      if (sending) throw error;
      // Historical reads may use the frozen address; no new send authority follows.
      const address = operation.action.input.address as unknown as OpenCodeTarget;
      if (!address || !sameDirectory(String(operation.action.input.executionDirectory ?? address.directory), work.directory) || address.session !== operation.action.participant.session) throw new RouterError("RECOVERY_ADDRESS_UNAVAILABLE");
      return this.adapterFactory(address, this.credentials);
    }
  }

  private recordHttpFact(operation: Operation, fact: Acknowledgement): void {
    const previous = this.store.getOperation(operation.operationId).observation;
    this.store.observe(operation.operationId, {
      observedAt: fact.observedAt, activity: previous?.activity ?? "UNKNOWN",
      ...(previous?.cursor === undefined ? {} : { cursor: previous.cursor }),
      context: { ...previous?.context, httpStatus: fact.status },
    });
    if (fact.rootMessageId === operation.messageId) {
      const correlation: { rootMessageId: string; responseMessageId?: string } = { rootMessageId: fact.rootMessageId };
      if (fact.responseMessageId) correlation.responseMessageId = fact.responseMessageId;
      this.store.acknowledge(operation.operationId, correlation);
    }
  }

  /** Runs in the retaining transport process, never under an observation deadline. */
  async execute(operationId: string): Promise<Operation> {
    const operation = this.store.getOperation(operationId);
    if (operation.action.kind === "LEGACY" || operation.action.kind === "RECOVERED_RESULT") return operation; // Local evidence is never executable.
    if (operation.completedAt || operation.dispatchStartedAt) return operation;
    const work = this.store.getWork(operation.action.workId);
    if (work.paused) throw new StoreError("WORK_PAUSED");
    if (operation.action.kind === "ORCHESTRATOR_HANDOFF") {
      handoffBinding(this.configuration, (operation.action.input.preview as unknown as HandoffPreview).request.project, true);
    }
    const adapter = this.adapterForOperation(operation, true);
    await this.verifyParticipant(adapter, (operation.action.input.address as unknown as OpenCodeTarget).directory, operation.action.participant.project, operation.action.participant.session, true);
    if (operation.action.input.orchestratorMaintenance === true) {
      if (!["COMPACT", "RESTORE"].includes(operation.action.kind) || operation.action.effect !== "SESSION_MAINTENANCE") throw new StoreError("INVALID_INPUT");
      const preview = operation.action.input.maintenancePreview as unknown as MaintenancePreview;
      assertMaintenanceSnapshot(this.store, this.configuration, preview);
      if (operation.action.input.maintenancePreviewDigest !== preview.previewDigest || operation.action.workId !== preview.maintenanceId) throw new StoreError("INPUT_CONFLICT");
      const binding = assertMaintenanceEnabled(this.configuration, preview.request.project);
      if (participantKey(binding.participant) !== operation.participantKey || !adapter.getPendingInteractions) throw new RouterError("PARTICIPANT_BINDING_CHANGED");
      const boundary = await inspectHandoffBoundary(adapter as Required<Pick<Adapter, "getSession" | "getStatus" | "getHistory" | "getMessage" | "getPendingInteractions">>,
        { session: binding.role.session, project: binding.target.project, directory: binding.home });
      if (digest(boundary) !== digest(operation.action.input.maintenanceBoundary)) throw new RouterError("MAINTENANCE_STALE_PREVIEW");
    }
    if (operation.action.kind === "ORCHESTRATOR_HANDOFF") {
      const preview = operation.action.input.preview as unknown as HandoffPreview;
      const binding = handoffBinding(this.configuration, preview.request.project, true);
      if (!adapter.getPendingInteractions) throw new RouterError("HANDOFF_ATTENTION_UNAVAILABLE");
      const boundary = await inspectHandoffBoundary(adapter as Required<Pick<Adapter, "getSession" | "getStatus" | "getHistory" | "getMessage" | "getPendingInteractions">>,
        { session: binding.role.session, project: binding.target.project, directory: binding.home });
      assertPreviewCurrent(preview, binding.bindingDigest, boundary);
    }
    for (const source of operation.action.input.sources as unknown as SourceSnapshot[]) {
      if (source.sourceClass === "FILE") {
        const current = readContainedSource(work.context.directory, source.reference);
        let currentDigest = current.sha256;
        if (source.authoritySha256) {
          try { currentDigest = stateAuthorityDigest(current.content); }
          catch { throw new RouterError("SOURCE_CHANGED"); }
        }
        if (currentDigest !== (source.authoritySha256 ?? source.sha256)) throw new RouterError("SOURCE_CHANGED");
      }
    }
    if (operation.action.kind === "COMPACT") {
      const configured = this.binding(work.context, operation.action.recipientRole);
      if (configured.role.capability === "ORCHESTRATOR" && operation.action.input.orchestratorMaintenance !== true) throw new RouterError("ORCHESTRATOR_COMPACT_IS_MANUAL");
      const baseline = operation.action.input.compactBaseline as unknown as CompactBaseline;
      const current = await captureCompactBaseline(adapter);
      if (!baseline || current.session !== baseline.session || !sameDirectory(current.directory, baseline.directory) || current.headMessageId !== baseline.headMessageId) {
        throw new RouterError("MAINTENANCE_BASELINE_CHANGED");
      }
      const payload = operation.action.input.summarize as unknown as Parameters<Adapter["summarize"]>[0];
      if (!payload?.providerID || !payload.modelID || payload.auto !== false) throw new RouterError("MODEL_CONFIGURATION_INVALID");
      if (operation.action.input.orchestratorMaintenance === true) assertMaintenanceSnapshot(this.store, this.configuration, operation.action.input.maintenancePreview as unknown as MaintenancePreview);
      if (!this.store.startDispatch(operationId)) return this.store.getOperation(operationId);
      try {
        const reply = await adapter.summarize(payload, fact => this.recordHttpFact(operation, fact));
        this.store.observe(operationId, { observedAt: new Date().toISOString(), activity: "UNKNOWN",
          context: { httpStatus: reply.status, reason: reply.problem ?? "COMPACT_RESPONSE_RECEIVED", bodySha256: reply.bodySha256 } });
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "COMPACT_TRANSPORT_UNCERTAIN";
        this.store.observe(operationId, { observedAt: new Date().toISOString(), activity: "UNKNOWN", context: { reason: code } });
      }
      const result = await this.reconcileCompact(operationId, adapter);
      await this.observeOptional(operation.action.workId, operation.action.recipientRole);
      return result.operation;
    }
    if (operation.action.kind !== "CLARIFICATION" && operation.action.kind !== "ORCHESTRATOR_HANDOFF" && operation.action.input.orchestratorMaintenance !== true) {
      const registry = await adapter.listCommands();
      const matches = registry.value?.filter(command => command.name === operation.action.command) ?? [];
      if (registry.problem || matches.length !== 1) throw new RouterError("COMMAND_UNAVAILABLE");
      const selected = matches[0]!;
      const actual: Record<string, Json> = { name: selected.name, template: selected.template };
      for (const key of ["agent", "model", "subtask"] as const) if (selected[key] !== undefined) actual[key] = selected[key]!;
      if (operation.action.command === PLACEMENT) {
        const target = this.configuration.targets[work.context.target]!;
        const proposal = placementProposal(work, target, operation.action.recipientRole);
        if (operation.action.input.placementDigest !== proposal.placementDigest || operation.action.input.agent !== DECIDER) throw new RouterError("PLACEMENT_GRANT_UNAVAILABLE");
        await verifyDecider(adapter, selected);
      }
      if (digest(actual) !== digest(operation.action.input.commandDefinition)) throw new RouterError("COMMAND_CHANGED_BEFORE_SEND");
    }
    const input = operation.action.input;
    const common: { messageID: string; agent?: string; variant?: string } = { messageID: operation.messageId };
    if (typeof input.agent === "string") common.agent = input.agent;
    if (typeof input.variant === "string") common.variant = input.variant;
    const onAcknowledgement = (fact: Acknowledgement) => this.recordHttpFact(operation, fact);
    let submit: () => Promise<AdapterReply<OpenCodeMessage>>;
    if (operation.action.kind === "CLARIFICATION" || operation.action.kind === "ORCHESTRATOR_HANDOFF" || operation.action.input.orchestratorMaintenance === true) {
      const message: Parameters<Adapter["submitMessage"]>[0] = { ...common, text: String(input.arguments) };
      if (typeof input.model === "string") {
        const slash = input.model.indexOf("/");
        if (slash <= 0 || slash === input.model.length - 1) throw new RouterError("MODEL_CONFIGURATION_INVALID");
        message.model = { providerID: input.model.slice(0, slash), modelID: input.model.slice(slash + 1) };
      }
      submit = () => adapter.submitMessage(message, onAcknowledgement);
    } else {
      const command: Parameters<Adapter["submitCommand"]>[0] = { ...common, command: operation.action.command, arguments: String(input.arguments) };
      if (typeof input.model === "string") command.model = input.model;
      submit = () => adapter.submitCommand(command, onAcknowledgement);
    }
    if (operation.action.input.orchestratorMaintenance === true) assertMaintenanceSnapshot(this.store, this.configuration, operation.action.input.maintenancePreview as unknown as MaintenancePreview);
    if (!this.store.startDispatch(operationId)) return this.store.getOperation(operationId);
    try {
      const reply = await submit();
      if (reply.value && !reply.problem) this.acceptReturnedMessage(operation, reply.value);
      else this.store.observe(operationId, { observedAt: new Date().toISOString(), activity: "UNKNOWN", context: { httpStatus: reply.status, reason: reply.problem ?? "RESPONSE_REQUIRES_OBSERVATION", bodySha256: reply.bodySha256 } });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "TRANSPORT_UNCERTAIN";
      this.store.observe(operationId, { observedAt: new Date().toISOString(), activity: "UNKNOWN", context: { reason: code } });
    }
    await this.observeOptional(operation.action.workId, operation.action.recipientRole);
    return this.store.getOperation(operationId);
  }

  private acceptReturnedMessage(operation: Operation, message: OpenCodeMessage): void {
    if (message.role !== "assistant" || message.session !== operation.action.participant.session || message.parentId !== operation.messageId) throw new RouterError("RESPONSE_IDENTITY_MISMATCH");
    this.store.acknowledge(operation.operationId, { rootMessageId: operation.messageId, responseMessageId: message.id });
    // A synchronous installed-command response is attributable; interpretation stays separate.
    if (isTerminalMessage(message)) this.store.finish(operation.operationId, outcomeForMessage(message, operation.action.command === PLACEMENT));
  }

  async reconcile(operationId: string) {
    const operation = this.store.getOperation(operationId);
    if (operation.completedAt || (!operation.dispatchStartedAt && operation.action.kind !== "LEGACY")) return { operation, disposition: operation.completedAt ? "STORED" : "PREPARED" };
    const adapter = this.adapterForOperation(operation, false);
    if (operation.action.kind === "LEGACY") return reconcileLegacyOperation(this.store, operationId, adapter);
    if (operation.action.kind === "COMPACT") return this.reconcileCompact(operationId, adapter);
    return reconcileOperation(this.store, operationId, adapter);
  }

  async adoptManual(request: ManualContinuationRequest) {
    const operation = this.store.getOperation(request.operationId);
    return adoptManualContinuation(this.store, request, this.adapterForOperation(operation, false));
  }

  async resolveStopped(request: OwnerStoppedRequest) {
    const operation = this.store.getOperation(request.operationId);
    return resolveOwnerStopped(this.store, request, this.adapterForOperation(operation, false));
  }

  async resolveFiling(request: OwnerFilingRequest, apply = true) {
    const operation = this.store.getOperation(request.operationId);
    return resolveOwnerFiling(this.store, request, this.adapterForOperation(operation, false), apply);
  }

  async attachLate(request: LateResultRequest, apply = true) {
    const operation = this.store.getOperation(request.operationId);
    return attachLateResult(this.store, request, this.adapterForOperation(operation, false), apply);
  }

  private async reconcileCompact(operationId: string, adapter: Adapter) {
    const operation = this.store.getOperation(operationId);
    if (operation.completedAt) return { operation, disposition: "STORED" };
    const model = operation.action.input.summarize as unknown as { providerID: string; modelID: string };
    const result = await observeCompactCompletion(adapter, operation.action.input.compactBaseline as unknown as CompactBaseline,
      { session: operation.action.participant.session, directory: (operation.action.input.address as unknown as OpenCodeTarget).directory, providerID: model.providerID, modelID: model.modelID });
    const latest = this.store.getOperation(operationId);
    if (latest.completedAt) return { operation: latest, disposition: "STORED" };
    this.store.observe(operationId, { observedAt: new Date().toISOString(), activity: result.activity,
      ...(result.coverage.nextCursor === undefined ? {} : { cursor: result.coverage.nextCursor }),
      context: { ...latest.observation?.context, reason: result.reason, compactProvenance: result.provenance,
        model: result.model as unknown as Json, limitations: result.limitations } });
    if ((result.state === "COMPLETE" || result.state === "FAILED") && result.markerMessageId && result.summaryMessageId && result.evidenceReferences) {
      this.store.acknowledge(operationId, { rootMessageId: result.markerMessageId, responseMessageId: result.summaryMessageId });
      return { operation: this.store.finish(operationId, { execution: result.state === "COMPLETE" ? "COMPLETED" : "FAILED",
        evidenceReferences: result.evidenceReferences, reason: result.reason }), disposition: result.state };
    }
    return { operation: this.store.getOperation(operationId), disposition: result.state };
  }
}
