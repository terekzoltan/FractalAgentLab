import { createHash, randomBytes } from "node:crypto";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Effect = "READ_ONLY" | "WORKSPACE_WRITE" | "LOCAL_COMMIT" | "SESSION_MAINTENANCE" | "ORCHESTRATOR_HANDOFF";

export interface WorkContext {
  /** One exact operator-pinned placement. Other lifecycle commands require separate work. */
  epicPlacement?: import("./epic-placement.js").EpicPlacement;
  /** Owner-selected mode frozen with the work; omitted means Standard. */
  speedMode?: "standard" | "fast";
  workId: string;
  target: string;
  directory: string;
  instructionReference: string;
  scope: string;
  allowedEffects: Effect[];
  stoppingPoint: string;
}

/** A later, explicit Owner decision within the original target and scope. */
export interface OwnerAmendmentRequest {
  speedMode?: "standard" | "fast";
  workId: string;
  amendmentKey: string;
  expectedAuthorizationRevision: string;
  instructionReference: string;
  constraints: string;
  addEffects: Effect[];
  stoppingPoint?: string;
}

export interface OwnerAmendment {
  request: OwnerAmendmentRequest;
  revision: string;
  recordedAt: string;
}

export interface WorkAuthorization {
  speedMode?: "standard" | "fast" | undefined;
  revision: string;
  allowedEffects: Effect[];
  stoppingPoint: string;
  amendments: OwnerAmendment[];
}

/** Private addressing. Aliases of one session must use the same verified tuple. */
export interface Participant {
  namespace: string;
  project: string;
  session: string;
}

export interface ActionInput {
  workId: string;
  actionKey: string;
  participant: Participant;
  recipientRole: string;
  kind: "LIFECYCLE" | "CLARIFICATION" | "COMPACT" | "RESTORE" | "LEGACY" | "ORCHESTRATOR_HANDOFF" | "RECOVERED_RESULT";
  effect: Effect;
  command: string;
  predecessor: string | null;
  /** Frozen expanded command and source provenance; never credentials. */
  input: { [key: string]: Json };
}

export interface Correlation {
  rootMessageId?: string;
  responseMessageId?: string;
}

export interface Observation {
  observedAt: string;
  activity: "BUSY" | "IDLE" | "UNKNOWN" | "COMPLETED" | "FAILED";
  cursor?: string;
  context?: { [key: string]: Json };
}

export interface TerminalOutcome {
  execution: "COMPLETED" | "FAILED";
  /** Actual terminal evidence, not inference from idle, timeout or process death. */
  evidenceReferences: string[];
  response?: { messageId: string; agent?: string; rootMessageId?: string; parentMessageId?: string; text: string };
  /** Historical accepted artifact; never fabricated as an OpenCode message. */
  artifact?: { text: string; sha256: string };
  /** Explicit manual adoption, never fabricated as native command correlation. */
  manualRecovery?: { [key: string]: Json };
  /** Negative Owner disposition, not successful implementation or native lineage. */
  ownerResolution?: { [key: string]: Json };
  /** Explicit documentation acceptance with unverified native ancestry. */
  ownerFiling?: { [key: string]: Json };
  /** Separate late evidence receipt; never replaces the original result or proves native lineage. */
  lateRecovery?: { [key: string]: Json };
  reason?: string;
}

export interface Interpretation {
  resultDigest: string;
  responsibleRole: string;
  decision: string;
  evidenceReferences: string[];
}

export interface Operation {
  operationId: string;
  /** Chosen once inside action creation; correlation, not remote idempotency. */
  messageId: string;
  action: ActionInput;
  participantKey: string;
  inputDigest: string;
  createdAt: string;
  /** Absent means the original immutable work context, including imported history. */
  authorizationRevision?: string;
  dispatchStartedAt: string | null;
  acknowledgedAt: string | null;
  correlation: Correlation;
  observation: Observation | null;
  completedAt: string | null;
  outcome: TerminalOutcome | null;
  resultDigest: string | null;
  interpretation: Interpretation | null;
}

export interface WorkView {
  context: WorkContext;
  authorization: WorkAuthorization;
  paused: boolean;
  pauseReference: string | null;
  observations: { [role: string]: Json };
  operations: Operation[];
}

export type StoreErrorCode = "STORE_UNAVAILABLE" | "SCHEMA_UNSUPPORTED" |
  "INVALID_INPUT" | "NOT_FOUND" | "INPUT_CONFLICT" | "PARTICIPANT_BUSY" |
  "WORK_PAUSED" | "EFFECT_NOT_ALLOWED" | "DISPATCH_NOT_STARTED" |
  "RESULT_CONFLICT" | "CORRELATION_CONFLICT" | "AUTHORIZATION_CHANGED" | "WORK_HAS_PENDING_OPERATIONS";

export class StoreError extends Error {
  constructor(readonly code: StoreErrorCode) { super(code); this.name = "StoreError"; }
}

export function text(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new StoreError("INVALID_INPUT");
}

/** Reject lossy JSON inputs; stable digests must not silently omit undefined. */
export function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${Array.from(value, canonical).join(",")}]`;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  throw new StoreError("INVALID_INPUT");
}

export function digest(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

export function participantKey(participant: Participant): string {
  text(participant.namespace); text(participant.project); text(participant.session);
  return digest([participant.namespace, participant.project, participant.session]);
}

let lastTimestamp = 0;
let counter = 0;
/** OpenCode-compatible six-byte ID layout; chronology uses server timestamps. */
export function generateMessageId(): string {
  const now = Date.now();
  if (now !== lastTimestamp) { lastTimestamp = now; counter = 0; }
  counter += 1;
  const encoded = BigInt(now) * 0x1000n + BigInt(counter);
  const bytes = Buffer.alloc(6);
  for (let i = 0; i < 6; i += 1) bytes[i] = Number((encoded >> BigInt(40 - 8 * i)) & 0xffn);
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const suffix = Array.from(randomBytes(14), byte => alphabet[byte % 62]).join("");
  return `msg_${bytes.toString("hex")}${suffix}`;
}
