import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { canonical, digest, participantKey, StoreError, type Json, type WorkContext, type WorkView } from "./contracts.js";
import { readContainedSource, resolveRole, RouterError, sameDirectory, sessionDirectory, type RouterConfiguration, type TargetBinding } from "./routing.js";
import type { OperationStore } from "./state-store.js";
import type { OpenCodeAdapter, OpenCodeCommand } from "./opencode-adapter.js";
import { PROGRESS_START, PROGRESS_END, progressBounds } from "./state-projection.js";

export const PLACEMENT = "meta-place-epic";
export const DECIDER = "meta-placement-decision";
const safeSegment = /^(?!\.{1,2}$)(?!.*[. ]$)(?!(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$))[A-Za-z0-9_. -]+$/i;
interface Insertion { path: string; beforeSha256: string; after: string; line: string }
export interface EpicPlacement { evidence?: {path: string; sha256: string}; epic: string; recipientRole: string; combined: Insertion; state: Insertion }
export interface PlacementApply { workId: string; operationId: string; expectedAuthorizationRevision: string; expectedResultDigest: string }
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function fail(code: string): never { throw new RouterError(code); }

function exact(value: unknown, keys: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join("|") !== keys.sort().join("|")) fail("PLACEMENT_INPUT_INVALID");
}

export function grantFor(context: WorkContext, target: TargetBinding, revision: string) {
  const grant = context.epicPlacement;
  const pin = target.epicPlacementGrants && Object.hasOwn(target.epicPlacementGrants, context.workId) && target.epicPlacementGrants[context.workId];
  if (!grant || !pin || pin.instructionReference !== context.instructionReference || pin.authorizationRevision !== revision ||
      revision !== digest(context)) throw new RouterError("PLACEMENT_GRANT_UNAVAILABLE");
  exact(grant, ["epic", "recipientRole", "combined", "state", ...(grant.evidence === undefined ? [] : ["evidence"])]);
  if (!context.allowedEffects.includes("READ_ONLY") || !context.allowedEffects.includes("WORKSPACE_WRITE")) throw new StoreError("EFFECT_NOT_ALLOWED");
  if (!sameDirectory(context.directory, target.directory) || typeof grant.epic !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(grant.epic)) fail("PLACEMENT_INPUT_INVALID");
  const rule = target.commands?.[PLACEMENT], role = target.roles[grant.recipientRole];
  if (rule?.capability !== "META" || rule.effect !== "READ_ONLY" || role?.capability !== "META" || !role.allowedCommands?.includes(PLACEMENT)) fail("PLACEMENT_NOT_ENROLLED");
  const layout = target.epicPlacementPaths;
  if (!layout || !/^Combined-Execution-(?:Sequencing-)?Plan\.md$/.test(path.posix.basename(layout.combined)) ||
      path.posix.basename(layout.state) !== "PROJECT_STATE.md" ||
      [layout.combined, layout.state].some(file => file.length > 240 || !file.split("/").every(segment => safeSegment.test(segment)))) fail("PLACEMENT_NOT_ENROLLED");
  if (grant.evidence !== undefined) {
    exact(grant.evidence, ["path","sha256"]);
    if (typeof grant.evidence.path !== "string" || !grant.evidence.path.split("/").every(segment => safeSegment.test(segment)) ||
        !grant.evidence.path.endsWith(".md") || !/^[a-f0-9]{64}$/.test(grant.evidence.sha256)) fail("PLACEMENT_INPUT_INVALID");
  }
  for (const [insertion, expected] of [[grant.combined, layout.combined], [grant.state, layout.state]] as const) {
    exact(insertion, ["path", "beforeSha256", "after", "line"]);
    if (insertion.path !== expected || !/^[a-f0-9]{64}$/.test(insertion.beforeSha256) ||
        [insertion.after, insertion.line].some(line => typeof line !== "string" || !line.trim() || line.length > 4096 || /[\x00-\x1f\x7f\u0085\u2028\u2029]/u.test(line) || line.includes("<!-- FAL-OBSERVED-PROGRESS:"))) fail("PLACEMENT_INPUT_INVALID");
    const ids = insertion.line.match(/[A-Za-z0-9][A-Za-z0-9._-]*/g);
    if (!ids?.includes(grant.epic)) fail("PLACEMENT_EPIC_REFERENCE_MISSING");
  }
  if (!/^\|.+\|$/.test(grant.combined.line) || !/^- \S/.test(grant.state.line)) fail("PLACEMENT_INPUT_INVALID");
  return grant;
}

function snapshot(root: string, insertion: Insertion) {
  const file = readContainedSource(root, insertion.path);
  if (lstatSync(path.join(root, insertion.path)).nlink !== 1 || hash(Buffer.from(file.content)) !== file.sha256) fail("PLACEMENT_FILE_UNSAFE");
  return file;
}

function inserted(content: string, insertion: Insertion, epic: string) {
  const rows = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let offset = 0, index = -1, count = 0;
  for (const row of rows) {
    if (row.replace(/\r?\n$/, "") === insertion.after) { index = offset + row.length; count++; }
    offset += row.length;
  }
  if (count !== 1) fail("PLACEMENT_ANCHOR_AMBIGUOUS");
  let human = content;
  if (path.posix.basename(insertion.path) === "PROJECT_STATE.md" && (content.includes(PROGRESS_START) || content.includes(PROGRESS_END))) {
    const bounds = progressBounds(content);
    if (index > bounds.start && index <= bounds.end) fail("PLACEMENT_IN_GENERATED_STATE");
    human = content.slice(0, bounds.start) + content.slice(bounds.end);
  }
  if (human.match(/[A-Za-z0-9][A-Za-z0-9._-]*/g)?.includes(epic)) fail("PLACEMENT_EPIC_ALREADY_PRESENT");
  const prefix = content.slice(0, index), suffix = content.slice(index);
  const newline = prefix.endsWith("\r\n") || (!prefix.endsWith("\n") && content.includes("\r\n")) ? "\r\n" : "\n";
  return Buffer.from(prefix + (prefix.endsWith("\n") ? insertion.line + newline : newline + insertion.line) + suffix);
}

function evidenceText(root: string, grant: EpicPlacement) {
  if (!grant.evidence) return undefined;
  const file = readContainedSource(root, grant.evidence.path);
  if (file.sha256 !== grant.evidence.sha256 || Buffer.byteLength(file.content) > 16384) fail("PLACEMENT_EVIDENCE_CHANGED_OR_TOO_LARGE");
  return { path:file.path, sha256:file.sha256, content:file.content };
}

function neighbors(content: string, anchor: string) {
  const lines = content.split(/\r?\n/), index = lines.indexOf(anchor);
  return lines.slice(Math.max(0, index - 4), index + 5).map(line => line.slice(0, 512));
}

export function placementProposal(work: WorkView, target: TargetBinding, recipient: string) {
  const grant = grantFor(work.context, target, work.authorization.revision);
  if (grant.recipientRole !== recipient) fail("PLACEMENT_RECIPIENT_MISMATCH");
  const surrounding: string[][] = [];
  const files = [grant.combined, grant.state].map(insertion => {
    const file = snapshot(work.context.directory, insertion);
    if (file.sha256 !== insertion.beforeSha256) fail("PLACEMENT_PREIMAGE_CHANGED");
    surrounding.push(neighbors(file.content, insertion.after));
    return { ...insertion, afterSha256: hash(inserted(file.content, insertion, grant.epic)) };
  });
  const evidence = evidenceText(work.context.directory, grant);
  const proposal = { surrounding, ...(evidence ? {evidence} : {}), workId: work.context.workId, target: work.context.target, directory: work.context.directory,
    instructionReference: work.context.instructionReference, authorizationRevision: work.authorization.revision,
    recipientRole: recipient, epic: grant.epic, scope: work.context.scope, stoppingPoint: work.authorization.stoppingPoint, files };
  const placementDigest = digest(proposal);
  // OpenCode expands command arguments. Preserve literal text as JSON Unicode escapes.
  const args = JSON.stringify({ placementDigest, ...proposal }).replace(/[@!`$]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4,"0"));
  return { placementDigest, args, files };
}

export async function verifyDecider(adapter: Partial<Pick<OpenCodeAdapter,"placementPermissions">>, command: OpenCodeCommand) {
  if (command.agent !== DECIDER || command.subtask === true || !command.template.includes("$ARGUMENTS") ||
      /!\s*`|@|\{file:/i.test(command.template)) fail("PLACEMENT_COMMAND_UNSAFE");
  const verified = await adapter.placementPermissions?.();
  if (verified?.value !== true || verified.problem) fail("PLACEMENT_AGENT_UNVERIFIED");
}

/** Only the grant written on stdin can start project I/O. Startup runs outside the authority lock. */
async function runWriter(helper: string, payload: string, store: OperationStore, request: PlacementApply) {
  const child = spawn("powershell.exe", ["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",helper,"-WaitForGrant"],
    {windowsHide:true,stdio:["pipe","pipe","ignore"]});
  const lines = createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
  const closed = new Promise<void>(resolve => {
    child.once("error", () => resolve()); child.once("close", () => resolve());
  });
  child.stdin.on("error", () => { /* termination is observed through stdout/close */ });
  let deadline = setTimeout(() => child.kill(), 30_000);
  try {
    const ready = await lines.next();
    if (ready.done || ready.value !== "READY") return {status:"BLOCKED", reason:"PLACEMENT_WRITER_START_FAILED", confirmedFiles:0};
    clearTimeout(deadline);
    return await store.withPlacementAuthority(request.workId,request.expectedAuthorizationRevision,async () => {
      deadline = setTimeout(() => child.kill(), 4_000);
      child.stdin.end(payload,"utf8");
      const receipt = await lines.next();
      if (receipt.done) return {status:"UNCERTAIN",reason:"PLACEMENT_WRITER_UNAVAILABLE",confirmedFiles:null};
      return JSON.parse(receipt.value);
    });
  } finally {
    clearTimeout(deadline);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

export async function applyPlacement(store: OperationStore, configurationPath: string, request: PlacementApply) {
  exact(request, ["workId", "operationId", "expectedAuthorizationRevision", "expectedResultDigest"]);
  const work = store.getWork(request.workId), op = store.getOperation(request.operationId);
  if (work.paused) throw new StoreError("WORK_PAUSED");
  if (work.authorization.revision !== request.expectedAuthorizationRevision) throw new StoreError("AUTHORIZATION_CHANGED");
  if (!work.context.epicPlacement) fail("PLACEMENT_GRANT_UNAVAILABLE");
  const privateDirectory = path.dirname(store.databasePath);
  if (!sameDirectory(configurationPath,path.join(privateDirectory,"router-config.json"))) fail("PLACEMENT_PRIVATE_CONFIG_REQUIRED");
  const protectedConfig = readContainedSource(privateDirectory,"router-config.json");
  const config = JSON.parse(protectedConfig.content.replace(/^\uFEFF/, "")) as RouterConfiguration;
  const binding = resolveRole(config, work.context.target, work.context.epicPlacement.recipientRole);
  const grant = grantFor(work.context, binding.target, work.authorization.revision);
  const response = op.outcome?.response, input = op.action.input, address = input.address as Record<string, Json>;
  if (op.action.workId !== request.workId || op.action.kind !== "LIFECYCLE" || op.action.effect !== "READ_ONLY" || op.action.command !== PLACEMENT ||
      op.action.recipientRole !== grant.recipientRole || op.participantKey !== participantKey(binding.participant) || address?.origin !== binding.target.origin ||
      typeof address?.directory !== "string" || !sameDirectory(address.directory, sessionDirectory(binding.target, binding.role)) ||
      typeof input.executionDirectory !== "string" || !sameDirectory(input.executionDirectory, work.context.directory) ||
      input.profile !== binding.role.profile || input.agent !== DECIDER || input.placementRevision !== work.authorization.revision ||
      !op.acknowledgedAt || !op.completedAt || op.resultDigest !== request.expectedResultDigest || op.outcome?.execution !== "COMPLETED" ||
      !response || response.agent !== DECIDER || response.rootMessageId !== op.messageId || op.correlation.rootMessageId !== op.messageId ||
      op.correlation.responseMessageId !== response.messageId || op.outcome.manualRecovery || op.outcome.ownerFiling || op.outcome.ownerResolution) fail("PLACEMENT_DECISION_UNVERIFIED");
  evidenceText(work.context.directory, grant);
  const verdict = response!.text.trim();
  // Match exactly two unambiguous JSON members, in either order, without duplicate-key coercion.
  const decision = '"decision"\\s*:\\s*"PLACE"';
  const fingerprint = '"placementDigest"\\s*:\\s*"([a-f0-9]{64})"';
  const accepted = new RegExp("^\\{\\s*(?:" + decision + "\\s*,\\s*" + fingerprint + "|" + fingerprint + "\\s*,\\s*" + decision + ")\\s*\\}$").exec(verdict);
  if (!accepted || (accepted[1] ?? accepted[2]) !== input.placementDigest) fail("PLACEMENT_DECISION_UNVERIFIED");
  if (process.platform !== "win32") fail("PLACEMENT_WINDOWS_WRITER_REQUIRED");
  const retained = input.placementFiles as unknown as Array<Insertion & {afterSha256: string}>;
  const relative = path.relative(work.context.directory, privateDirectory);
  if (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)) fail("PLACEMENT_STORE_INSIDE_PROJECT");
  const files = [grant.combined, grant.state].map((insertion, i) => {
    const expected = retained[i]!;
    const {afterSha256, ...frozen} = expected;
    if (canonical(frozen) !== canonical(insertion) || !/^[a-f0-9]{64}$/.test(afterSha256)) fail("PLACEMENT_INPUT_INVALID");
    return { path: insertion.path, before: insertion.beforeSha256, after: afterSha256, anchor: insertion.after, line: insertion.line };
  });
  const helper = fileURLToPath(new URL("../../../scripts/apply-epic-placement.ps1", import.meta.url));
  const payload = JSON.stringify({root:work.context.directory, privateDirectory, configSha256:protectedConfig.sha256, evidence:grant.evidence,
    placementDigest:input.placementDigest, operationId:op.operationId, files});
  const receipt = await runWriter(helper,payload,store,request);
  return { files:files.map(file=>({path:file.path,beforeSha256:file.before,afterSha256:file.after})),
    ...receipt, workId:request.workId, operationId:op.operationId, placementDigest:input.placementDigest,
    lifecycleSend:false, autoAdvance:false, stateProjection:{status:"NOT_APPLICABLE"} };
}
