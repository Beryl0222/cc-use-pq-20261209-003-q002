import assert from "node:assert/strict";
import { execFileSync,spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { temp,store,identity } from "./support.js";
import { readFile } from "node:fs/promises";

const cli=fileURLToPath(new URL("../src/cli.js",import.meta.url));
const run=(...args:string[])=>JSON.parse(execFileSync(process.execPath,[cli,...args],{encoding:"utf8"}));
const reg=["--registry","samples/registry.json"];

await temp(async folder=>{
  assert.ok(run("--help").commands.includes("deliver"));
  const subtitle=join(folder,"input.vtt");
  const placed=run("author","--script","samples/script.json","--output",subtitle);
  const track=await store(folder,"track.json",JSON.stringify(placed.asset));
  const assets=["--file",subtitle,"--track",track];
  const compared=run("compare",...assets,"--widths","1,7,231");
  assert.equal(compared.same,true);
  const result=run("inspect",...assets,"--chunk","1");
  assert.equal(result.count,3);
  const view=run("preview",...assets,...reg,"--show","First","--from","106400","--to","108200");
  assert.equal(view.unshown[0].end,108000);
  assert.equal(view.display.length,2);
  const evidence=run("evidence",...assets,"--cue","Opening");
  assert.match(evidence.text,/ខ្មែរ|ភ្លៀង/);
  const quality=run("quality",...assets,...reg,"--show","Second");
  assert.equal(quality.ready,false);
  const exportFile=join(folder,"delivered");
  assert.equal(run("deliver",...assets,...reg,"--show","First","--output",exportFile).proof.count,4);
  assert.equal(run("verify",...assets,...reg,"--show","First","--delivery",exportFile).verified,true);
  const release=join(folder,"release");
  const request=["--request","samples/release.json"];
  assert.equal(run("release",...assets,...reg,...request,"--output",release).published.length,1);
  assert.equal(run("release-check",...assets,...reg,...request,"--receipt",release).verified,true);
  const original=await readFile(subtitle);
  const broken=Buffer.concat([original,Buffer.from("NoTail\n")]);
  const corruptFile=await store(folder,"broken.vtt",broken);
  const corruptTrack=await store(folder,"broken.json",JSON.stringify(identity(broken,placed.asset)));
  const options=["--file",corruptFile,"--track",corruptTrack];
  const check=run("inspect",...options,"--partial","yes","--chunk","1");
  assert.equal(check.fault.code,"truncated_cue");
  assert.equal(check.count,3);
  const denied=spawnSync(process.execPath,[cli,"deliver",...options,...reg,"--show","First"],{encoding:"utf8"});
  assert.equal(denied.status,2);
  assert.equal(JSON.parse(denied.stderr).code,"truncated_cue");

  const points=join(folder,"retime.json");
  await store(folder,"retime.json",JSON.stringify({
    film:"River",confirmed:["Opening"],points:[
      {id:"a1",source:"tour-a",film:"River",at:1000,errorLow:0,errorHigh:0},
      {id:"a2",source:"tour-a",film:"River",at:17000,errorLow:400,errorHigh:400},
      {id:"x1",source:"legacy-deck",film:"Tree",at:2000,errorLow:0,errorHigh:10},
    ],
  }));
  const wide=run("retime",...assets,"--points",points,"--chunk","1");
  const narrow=run("retime",...assets,"--points",points,"--chunk","4096");
  assert.equal(wide.seal,narrow.seal);
  assert.deepEqual(wide.points,{total:3,used:2,excluded:1,anchors:2,conflicts:0});
  assert.equal(wide.excluded[0].reason,"film_mismatch");
  assert.equal(wide.cues.find((row:any)=>row.id==="Opening").legacy,true);
  assert.ok(wide.changes.every((row:any)=>row.sources.includes("tour-a")));
  const blocked=spawnSync(process.execPath,[cli,"retime",...assets,"--points","samples/retime.json",
    "--output",join(folder,"blocked.vtt")],{encoding:"utf8"});
  assert.equal(blocked.status,2);
  assert.equal(JSON.parse(blocked.stderr).code,"retime_review");
  const retimed=join(folder,"retimed.vtt");
  assert.equal(run("retime",...assets,"--points",points,"--output",retimed).counts.aligned,3);
  const text=await readFile(retimed,"utf8");
  assert.match(text,/ខ្មែរ|ភ្លៀង/);
  assert.match(text,/走这条路/);

  console.log("跨块字幕、场次停显、原件回查、正式放映包和坏尾拒绝均通过");
});
