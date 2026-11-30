import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runCli } from "../../src/v2/cli.js";
import { digest, type WorkContext } from "../../src/v2/contracts.js";
import { DECIDER, PLACEMENT } from "../../src/v2/epic-placement.js";
import { PROGRESS_START, PROGRESS_END } from "../../src/v2/state-projection.js";
import type { RouterConfiguration } from "../../src/v2/routing.js";

const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const sPath = "ops/PROJECT_STATE.md";
const allowed = { permission:"*", pattern:"*", action:"deny" };
const command = { name:PLACEMENT, agent:DECIDER, template:"Review the placement. $ARGUMENTS" };
const preC = "\uFEFF# Combined\r\n| Previous | Done |\r\n";
const preS = "# State\n## Current\n\n" + PROGRESS_START + "\nold\n" + PROGRESS_END + "\n";
type Output = Record<string, any>;

async function fixture(t: TestContext, epic: string, projected: boolean) {
  const cPath = projected ? "ops/Combined-Execution-Plan.md" : "docs/plans/Combined-Execution-Sequencing-Plan.md";
  const temporary = mkdtempSync(path.join(tmpdir(), "fal-placement-fixture-"));
  let root = temporary;
  if (projected && process.platform === "win32") {
    // GitHub Windows runners use a DOS short username in TEMP. Exercise that spelling
    // on filesystems that generate 8.3 names, while preserving its ordinary identity checks.
    const short = spawnSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",
      "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); (New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:FAL_FIXTURE_PATH).ShortPath"],
      {encoding:"utf8",windowsHide:true,env:{...process.env,FAL_FIXTURE_PATH:temporary}});
    assert.equal(short.status,0); root = short.stdout.trim() || temporary;
  }
  const project = path.join(root,"project"), state = path.join(root,"private");
  mkdirSync(path.join(project,"ops"),{recursive:true}); mkdirSync(state);
  const combined = path.join(project,cPath), status = path.join(project,sPath), other = path.join(project,"other.md");
  mkdirSync(path.dirname(combined),{recursive:true});
  writeFileSync(combined,preC); writeFileSync(status,preS); writeFileSync(other,"unchanged");
  writeFileSync(path.join(project,"approved.md"),"An approved fixture Epic with a named consumer and trial.");
  const sid = "ses_placement", calls: Output[] = [];
  const controls = { permissions:[allowed], sessionRules:[] as typeof allowed[], verdict:"PLACE", uncertain:false, command:{...command}, responseAgent:DECIDER };
  const server = createServer(async (req,res) => {
    const url = new URL(req.url!,"http://127.0.0.1");
    const send = (data: unknown, code = 200) => { res.writeHead(code,{"content-type":"application/json",connection:"close"}); res.end(JSON.stringify(data)); };
    if (req.method === "GET") {
      if (url.pathname === "/agent") return send([{name:DECIDER, mode:"primary", permission:controls.permissions}]);
      if (url.pathname === "/command") return send([controls.command]);
      if (url.pathname === "/session/status") return send({[sid]:{type:"idle"}});
      if (url.pathname === "/session/"+sid) return send({id:sid, directory:project,projectID:"fixture",permission:controls.sessionRules});
      if (url.pathname.endsWith("/message") || ["/question","/permission"].includes(url.pathname)) return send([]);
      return send({},404);
    }
    if (req.method === "POST" && url.pathname === "/session/"+sid+"/command") {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw), proposal = JSON.parse(body.arguments);
      calls.push(body);
      if (controls.uncertain) { req.socket.destroy(); return; }
      const decisionText = JSON.stringify({decision:controls.verdict,placementDigest:proposal.placementDigest});
      const text = controls.verdict === "DUPLICATE" ? decisionText.replace('"DUPLICATE"','"HOLD","decision":"PLACE"') : decisionText;
      return send({info:{id:"msg_result_"+calls.length,sessionID:sid,parentID:body.messageID,role:"assistant",agent:controls.responseAgent,
        time:{created:1,completed:2},finish:"stop"},parts:[{type:"text",text}]});
    }
    return send({},404);
  });
  await new Promise<void>(done=>server.listen(0,"127.0.0.1",done));
  const addr = server.address(); assert.ok(addr && typeof addr !== "string");
  const work: WorkContext = {workId:"place-"+epic, target:"pilot",directory:project,instructionReference:"fixture-owner-"+epic,
    scope:"Place approved "+epic,allowedEffects:["READ_ONLY","WORKSPACE_WRITE"],stoppingPoint:"Return receipt",
    epicPlacement:{recipientRole:"Meta",epic,evidence:{path:"approved.md",sha256:sha(readFileSync(path.join(project,"approved.md")))},combined:{path:cPath,beforeSha256:sha(preC),after:"| Previous | Done |",line:"| "+epic+" | Approved |"},
      state:{path:sPath,beforeSha256:sha(preS),after:"## Current",line:"- "+epic+" is approved"}}};
  const target = {namespace:"local", project:"fixture",directory:project,origin:"http://127.0.0.1:"+addr.port,
    roles:{Meta:{session:sid,profile:"meta",capability:"META" as const,allowedCommands:[PLACEMENT,"wave-start"]}},
    commands:{[PLACEMENT]:{capability:"META" as const,effect:"READ_ONLY" as const}},
    epicPlacementPaths:{combined:cPath,state:sPath},
    epicPlacementGrants:{[work.workId]:{instructionReference:work.instructionReference,authorizationRevision:digest(work)}},
    ...(projected?{stateProjection:{path:sPath,instructionReference:"fixture-project"}}:{})};
  const config: RouterConfiguration = {schemaVersion:2,targets:{pilot:target}};
  const saveConfig = () => writeFileSync(path.join(state,"router-config.json"),JSON.stringify(config));
  saveConfig();
  const originalPassword = process.env.OPENCODE_SERVER_PASSWORD;
  process.env.OPENCODE_SERVER_PASSWORD = "synthetic-local";
  t.after(async () => {
    if (originalPassword === undefined) delete process.env.OPENCODE_SERVER_PASSWORD; else process.env.OPENCODE_SERVER_PASSWORD = originalPassword;
    await new Promise<void>(done=>server.close(()=>done()));
    rmSync(temporary,{recursive:true,force:true,maxRetries:15,retryDelay:40});
  });
  let seq = 0;
  async function cli(action: string, request?: unknown, options: string[] = []): Promise<Output> {
    if (request !== undefined) {
      const filename = path.join(state,"request-"+ (++seq) +".json");
      writeFileSync(filename,JSON.stringify(request)); options = ["--request",filename];
    }
    return await runCli([action,"--state-root",state,...options]) as Output;
  }
  const submit = {workId:work.workId,recipientRole:"Meta",actionKey:"first",command:PLACEMENT};
  async function decision() {
    await cli("open-work",work);
    const sent = await cli("submit",submit);
    for (let tries=0;tries<200;tries++) {
      const op = await cli("inspect",undefined,["--operation-id",sent.operationId]);
      if (op.execution === "COMPLETED") return {workId:work.workId,operationId:sent.operationId,expectedResultDigest:op.resultDigest,expectedAuthorizationRevision:digest(work)};
      assert.notEqual(op.execution,"FAILED",JSON.stringify(op)); await delay(40);
    }
    throw Error("Synthetic Meta command did not finish");
  }
  return {root,project,state,combined,status,other,calls,controls,work,target,saveConfig,cli,submit,decision};
}

for (const projected of [false,true]) test("normal CLI places two exact lines and preserves projection boundary (enrolled="+projected+")",{skip:process.platform!=="win32"},async t=>{
  const epic = projected ? "EPIC-B" : "EPIC-A", f = await fixture(t,epic,projected);
  const req = await f.decision();
  assert.equal(f.calls.length,1);
  const proposal=JSON.parse(f.calls[0]!.arguments); assert.ok(proposal.surrounding[0].includes("| Previous | Done |")); assert.match(proposal.evidence.content,/named consumer/);
  assert.equal(f.calls[0]!.command,PLACEMENT); assert.equal(f.calls[0]!.agent,DECIDER);
  assert.equal(readFileSync(f.combined,"utf8"),preC); assert.equal(readFileSync(f.status,"utf8"),preS);
  const applied = await f.cli("apply-epic-placement",req);
  assert.equal(applied.status,"APPLIED",JSON.stringify(applied)); assert.equal(applied.confirmedFiles,2);
  const afterC=preC+"| "+epic+" | Approved |\r\n", afterS=preS.replace("## Current\n","## Current\n- "+epic+" is approved\n");
  assert.equal(readFileSync(f.combined,"utf8"),afterC); assert.equal(readFileSync(f.status,"utf8"),afterS);
  assert.deepEqual(applied.observedSha256,[sha(afterC),sha(afterS)]);
  assert.equal((await f.cli("apply-epic-placement",req)).status,"ALREADY_APPLIED");
  const duplicate=await f.cli("submit",{...f.submit,actionKey:"different-key"});
  assert.equal(duplicate.operationId,req.operationId); assert.equal(duplicate.created,false); assert.equal(f.calls.length,1);
  if (projected) {
    const projection=await f.cli("refresh-state",undefined,["--work-id",f.work.workId]);
    assert.equal(projection.status,"UPDATED"); assert.equal(projection.beforeSha256,sha(afterS));
    assert.equal(projection.afterSha256,sha(readFileSync(f.status))); assert.ok(readFileSync(f.status,"utf8").includes("- "+epic+" is approved"));
  }
  assert.equal(readFileSync(f.other,"utf8"),"unchanged");
});

test("placement grant rejects alternate access paths, edits, decision identities and stale authority",async t=>{
  const f=await fixture(t,"EPIC-C",false);
  const pin=(work:WorkContext)=>{f.target.epicPlacementGrants[work.workId]={instructionReference:work.instructionReference,authorizationRevision:digest(work)};f.saveConfig()};
  for (const change of [
    {directory:f.root}, {allowedEffects:["READ_ONLY"]}, {epicPlacement:{...f.work.epicPlacement!,third:{path:"other.md"}}},
    {epicPlacement:{...f.work.epicPlacement!,state:{...f.work.epicPlacement!.state,path:"other.md"}}},
    {epicPlacement:{...f.work.epicPlacement!,combined:{...f.work.epicPlacement!.combined,line:"| EPIC-C |\n| surprise |"}}},
  ]) {
    const invalid={...f.work,...change} as WorkContext; pin(invalid);
    await assert.rejects(f.cli("open-work",invalid));
  }
  await assert.rejects(f.cli("open-work",f.work)); pin(f.work); await f.cli("open-work",f.work);
  for (const request of [{...f.submit,recipientRole:"Delivery"},{...f.submit,kind:"CLARIFICATION",arguments:"Write other.md"},
    {...f.submit,command:"wave-start"},{...f.submit,arguments:"Mark placed"},{...f.submit,sources:[{path:"other.md"}]}]) await assert.rejects(f.cli("submit",request));
  f.controls.permissions.push({permission:"edit",pattern:"*",action:"allow"});
  await assert.rejects(f.cli("submit",f.submit)); f.controls.permissions.pop();
  f.controls.sessionRules.push({permission:"bash",pattern:"*",action:"allow"});
  await assert.rejects(f.cli("submit",f.submit)); f.controls.sessionRules.pop();
  f.controls.command.agent="build"; await assert.rejects(f.cli("submit",f.submit)); f.controls.command.agent=DECIDER;
  f.controls.command.template="$ARGUMENTS @other.md"; await assert.rejects(f.cli("submit",f.submit)); f.controls.command.template=command.template;
  assert.equal(f.calls.length,0);
  const req = await f.decision();
  const alternate=path.join(f.project,"config.json"), applyFile=path.join(f.state,"apply.json");
  writeFileSync(alternate,readFileSync(path.join(f.state,"router-config.json"))); writeFileSync(applyFile,JSON.stringify(req));
  await assert.rejects(f.cli("apply-epic-placement",undefined,["--request",applyFile,"--config",alternate]));
  writeFileSync(path.join(f.project,"approved.md"),"Changed evidence"); await assert.rejects(f.cli("apply-epic-placement",req));
  writeFileSync(path.join(f.project,"approved.md"),"An approved fixture Epic with a named consumer and trial.");
  for (const changed of [{expectedAuthorizationRevision:"stale"}, {expectedResultDigest:"stale"}, {workId:"other"}, {path:"other.md"}]) await assert.rejects(f.cli("apply-epic-placement",{...req,...changed}));
  await f.cli("record-pause",{workId:f.work.workId,paused:true,instructionReference:"fixture-pause"});
  await assert.rejects(f.cli("apply-epic-placement",req)); await f.cli("record-pause",{workId:f.work.workId,paused:false,instructionReference:"fixture-resume"});
  if (process.platform === "win32") {
    writeFileSync(f.status,preS+"foreign");
    assert.equal((await f.cli("apply-epic-placement",req)).status,"BLOCKED");
  }
  await f.cli("amend-work",{workId:f.work.workId,amendmentKey:"change",expectedAuthorizationRevision:digest(f.work),
    instructionReference:"fixture-owner-amendment",constraints:"Finish only after reapproval",addEffects:[],stoppingPoint:"Different stop"});
  await assert.rejects(f.cli("apply-epic-placement",req));
  assert.equal(readFileSync(f.combined,"utf8"),preC); assert.equal(readFileSync(f.other,"utf8"),"unchanged");
});

for (const failure of ["HOLD","DUPLICATE","wrong-agent"]) test("only earned Meta PLACE can apply ("+failure+")",async t=>{
  const f=await fixture(t,"EPIC-D",false);
  if (failure === "wrong-agent") f.controls.responseAgent="build"; else f.controls.verdict=failure;
  const req=await f.decision(); await assert.rejects(f.cli("apply-epic-placement",req));
  assert.equal(readFileSync(f.combined,"utf8"),preC); assert.equal(readFileSync(f.status,"utf8"),preS);
});

test("Owner pause during worker startup precedes admission and both file writes",{skip:process.platform!=="win32"},async t=>{
  const f=await fixture(t,"EPIC-W",false), req=await f.decision();
  const applying=f.cli("apply-epic-placement",req);
  await f.cli("record-pause",{workId:f.work.workId,paused:true,instructionReference:"during-startup"});
  await assert.rejects(applying,/WORK_PAUSED/);
  assert.equal(readFileSync(f.combined,"utf8"),preC); assert.equal(readFileSync(f.status,"utf8"),preS);
});

test("short path compatibility preserves hardlink and directory junction rejection",{skip:process.platform!=="win32"},async t=>{
  const f=await fixture(t,"EPIC-J",false), req=await f.decision();
  const shared=path.join(f.project,"alias.md"); linkSync(f.combined,shared);
  assert.equal((await f.cli("apply-epic-placement",req)).reason,"PLACEMENT_FILES_BUSY_OR_UNSAFE");
  unlinkSync(shared);
  const foreign=path.join(f.root,"unenrolled"); mkdirSync(foreign);
  const other=path.join(foreign,path.basename(f.combined));
  renameSync(f.combined,other); rmdirSync(path.dirname(f.combined));
  symlinkSync(foreign,path.dirname(f.combined),"junction");
  assert.equal((await f.cli("apply-epic-placement",req)).reason,"PLACEMENT_FILES_BUSY_OR_UNSAFE");
  assert.equal(readFileSync(other,"utf8"),preC); assert.equal(readFileSync(f.status,"utf8"),preS);
});

test("possibly sent decision cannot be replayed with a new action key", async t=>{
  const f=await fixture(t,"EPIC-U",false); f.controls.uncertain=true; await f.cli("open-work",f.work);
  const first=await f.cli("submit",f.submit);
  for (let attempt=0; !f.calls.length && attempt<200; attempt++) await delay(30);
  assert.equal(f.calls.length,1);
  const dup=await f.cli("submit",{...f.submit,actionKey:"new-key"});
  assert.equal(dup.operationId,first.operationId); assert.equal(dup.delivery,"POSSIBLE"); assert.equal(dup.created,false);
  await assert.rejects(f.cli("apply-epic-placement",{workId:f.work.workId,operationId:first.operationId,expectedAuthorizationRevision:digest(f.work),expectedResultDigest:"unearned"}));
  await delay(150); assert.equal(f.calls.length,1); assert.equal(readFileSync(f.combined,"utf8"),preC); assert.equal(readFileSync(f.status,"utf8"),preS);
});

test("an in-flight projection holding its final Replace cannot race the pair",{skip:process.platform!=="win32"},async t=>{
  const f=await fixture(t,"EPIC-R",true), req=await f.decision();
  const source=fileURLToPath(new URL("../../../scripts/write-observed-progress.ps1",import.meta.url));
  const original=readFileSync(source,"utf8"), gate="  [IO.File]::Replace($temporary,$file,$backup)";
  assert.equal(original.split(gate).length,2);
  const helper=path.join(f.state,"held-projection.ps1"), ready=path.join(f.state,"ready"), release=path.join(f.state,"release");
  writeFileSync(helper, original.replace(gate,
    "  [IO.File]::WriteAllText($env:FAL_TEST_READY,'ready')\n  while (-not [IO.File]::Exists($env:FAL_TEST_RELEASE)) { Start-Sleep -Milliseconds 20 }\n" +gate));
  const child=spawn("powershell.exe",["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",helper],{
    windowsHide:true,env:{...process.env,FAL_TEST_READY:ready,FAL_TEST_RELEASE:release},stdio:["pipe","pipe","pipe"]});
  const exited=new Promise<number|null>((done,reject)=>{child.once("close",done);child.once("error",reject)});
  child.stdin.end(JSON.stringify({root:realpathSync.native(f.project),relativePath:sPath,expectedSha256:sha(preS),body:"Generated view"}));
  try {
    for (let attempt=0; !existsSync(ready) && attempt<200; attempt++) await delay(30);
    assert.ok(existsSync(ready));
    const blocked=await f.cli("apply-epic-placement",req); assert.equal(blocked.reason,"PLACEMENT_STATE_WRITER_BUSY");
    assert.equal(readFileSync(f.combined,"utf8"),preC); assert.equal(readFileSync(f.status,"utf8"),preS);
  } finally { writeFileSync(release,"release"); assert.equal(await exited,0); }
  assert.ok(readFileSync(f.status,"utf8").includes("Generated view"));
  assert.equal((await f.cli("apply-epic-placement",req)).reason,"PLACEMENT_PREIMAGE_CHANGED");
  assert.equal(readFileSync(f.combined,"utf8"),preC);
});

for (const afterReceipt of [false,true]) test("interrupted after first-file flush, durable marker="+afterReceipt,{skip:process.platform!=="win32"},async t=>{
  const f=await fixture(t,"EPIC-E",false), req=await f.decision();
  const proposal=JSON.parse(f.calls[0]!.arguments), after=[preC+"| EPIC-E | Approved |\r\n",preS.replace("## Current\n","## Current\n- EPIC-E is approved\n")];
  const files=proposal.files.map((file:Output)=>({path:file.path,before:file.beforeSha256,after:file.afterSha256,anchor:file.after,line:file.line}));
  // Inject a process exit into a disposable copy of the exact shipped writer, after its durable first-file receipt.
  const source=fileURLToPath(new URL("../../../scripts/apply-epic-placement.ps1",import.meta.url)), helper=path.join(f.state,"interrupted.ps1");
  const original=readFileSync(source,"utf8"), anchor="      Mark ($base + $part) $binding";
  assert.equal(original.split(anchor).length,2);
  const exitAfterFlush="      if ($i -eq 0) { exit 73 }";
  writeFileSync(helper,original.replace(anchor,afterReceipt ? anchor+"\n"+exitAfterFlush : exitAfterFlush+"\n"+anchor));
  const crashed=spawnSync("powershell.exe",["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",helper],{input:JSON.stringify({root:f.project,privateDirectory:f.state,configSha256:sha(readFileSync(path.join(f.state,"router-config.json"))),evidence:f.work.epicPlacement!.evidence,placementDigest:proposal.placementDigest,operationId:req.operationId,files}),windowsHide:true});
  const backups=path.join(f.state,"epic-placement-receipts",proposal.placementDigest);
  assert.equal(readFileSync(backups+".original-0","utf8"),preC); assert.equal(readFileSync(backups+".original-1","utf8"),preS);
  assert.equal(crashed.status,73); assert.equal(readFileSync(f.combined,"utf8"),after[0]); assert.equal(readFileSync(f.status,"utf8"),preS);
  if (!afterReceipt) {
    const uncertain=await f.cli("apply-epic-placement",req);
    assert.equal(uncertain.status,"UNCERTAIN"); assert.equal(uncertain.confirmedFiles,0);
    assert.deepEqual(uncertain.observedSha256,[sha(after[0]!),sha(preS)]);
    assert.equal(readFileSync(f.combined,"utf8"),after[0]); assert.equal(readFileSync(f.status,"utf8"),preS);
    return;
  }
  writeFileSync(f.status,preS+"foreign"); const partial=await f.cli("apply-epic-placement",req);
  assert.equal(partial.status,"PARTIAL"); assert.equal(partial.confirmedFiles,1); assert.equal(readFileSync(f.status,"utf8"),preS+"foreign");
  writeFileSync(f.status,preS); assert.equal((await f.cli("apply-epic-placement",req)).status,"APPLIED");
  assert.equal(readFileSync(f.combined,"utf8"),after[0]); assert.equal(readFileSync(f.status,"utf8"),after[1]);
});
