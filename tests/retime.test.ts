import assert from "node:assert/strict";
import test from "node:test";
import { readRetime,retime,retimeVtt } from "../src/retime.js";
import { loadTrack } from "../src/assets.js";
import { cue,identity,read,sample,store,temp,vtt } from "./support.js";

async function makeTrack(folder:string,data:string,name="drift.vtt",width=13){
  const bytes=Buffer.from(data);
  const path=await store(folder,name,bytes);
  return loadTrack(path,identity(bytes),width);
}

const head="WEBVTT\n\n";

test("线性漂移按可信锚点分段换算，同刻两源取交集、错版点只保留不入算",async()=>{
  const {draft}=await sample();
  await temp(async folder=>{
    const bytes=Buffer.from(draft.vtt);
    const path=await store(folder,"river.vtt",bytes);
    const parsed=await loadTrack(path,{...draft.asset,version:"test"},1);
    const plan=readRetime(await read("retime.json"));
    const report=retime(parsed,plan);
    assert.deepEqual(report.points,{total:8,used:6,excluded:2,anchors:3,conflicts:1});
    assert.deepEqual(report.excluded.map(row=>row.point),["p7","p8"]);
    assert.equal(report.reconciliations.find(row=>row.at===6000)?.status,"agreed");
    assert.deepEqual(report.reconciliations.find(row=>row.at===6000)?.usable,{low:200,high:300});
    assert.equal(report.reconciliations.find(row=>row.at===14000)?.status,"conflict");
    const byId=new Map(report.cues.map(row=>[row.id,row]));
    assert.deepEqual(byId.get("Opening")?.corrected,{start:1000,end:3850});
    assert.equal(byId.get("Opening")?.status,"aligned");
    assert.equal(byId.get("Opening")?.legacy,true);
    assert.deepEqual(byId.get("Lantern")?.corrected,{start:4800,end:8884});
    assert.equal(byId.get("Lantern")?.status,"aligned");
    const road=byId.get("Road")!;
    assert.equal(road.status,"review");
    assert.deepEqual(road.reasons,["range_conflict"]);
    assert.ok(road.corrected);
    assert.deepEqual(report.counts,{aligned:2,review:1,unknown:0});
    assert.equal(report.changes.length,2);
    assert.deepEqual(report.changes.find(row=>row.id==="Lantern")?.window,{from:1000,to:6000});
    assert.throws(()=>retimeVtt(parsed,report),/未确认对准/);
  });
});

test("毫秒取整导致对白起点并列时在误差信封内推让，信封不够则标复核",async()=>{
  await temp(async folder=>{
    const data=head+cue("a","00:01.000","00:01.200","第一句")+cue("b","00:01.050","00:02.500","第二句");
    const parsed=await makeTrack(folder,data);
    const plan=readRetime({film:"River",confirmed:[],points:[
      {id:"m1",source:"s",film:"River",at:1000,errorLow:-2,errorHigh:2},
      {id:"m2",source:"s",film:"River",at:1200,errorLow:196,errorHigh:201},
      {id:"m3",source:"s",film:"River",at:2500,errorLow:400,errorHigh:400},
    ]});
    const report=retime(parsed,plan);
    const a=report.cues.find(row=>row.id==="a")!;
    const b=report.cues.find(row=>row.id==="b")!;
    assert.equal(a.corrected?.start,1000);
    assert.equal(b.corrected?.start,1001);
    assert.equal(b.nudged,true);
    assert.ok(b.corrected!.start>a.corrected!.start);
    assert.equal(b.corrected!.end>b.corrected!.start,true);
    const tight=readRetime({film:"River",confirmed:[],points:[
      {id:"n1",source:"s",film:"River",at:1000,errorLow:-200,errorHigh:-200},
      {id:"n2",source:"s",film:"River",at:1200,errorLow:200,errorHigh:200},
      {id:"n3",source:"s",film:"River",at:2500,errorLow:0,errorHigh:0},
    ]});
    const flat=retime(parsed,tight);
    assert.equal(flat.review.some(row=>row.kind==="bridge"&&row.reason==="envelope_inversion"),true);
    assert.equal(flat.cues.find(row=>row.id==="b")?.status,"review");
  });
});

test("资料不足的片头片尾标 unknown，绝不冒充已对准，且旧时间表仍可复算原对话",async()=>{
  await temp(async folder=>{
    const data=head+cue("a","00:00.500","00:01.000","头")+cue("b","00:02.000","00:03.000","中")+
      cue("c","00:04.000","00:05.000","尾");
    const parsed=await makeTrack(folder,data);
    const plan=readRetime({film:"River",confirmed:["a"],points:[
      {id:"k1",source:"s",film:"River",at:2000,errorLow:10,errorHigh:20},
      {id:"k2",source:"s",film:"River",at:4000,errorLow:30,errorHigh:40},
    ]});
    const report=retime(parsed,plan);
    assert.deepEqual(report.review.map(row=>row.kind),["head","tail"]);
    const [a,b,c]=report.cues;
    assert.equal(a.status,"unknown");
    assert.equal(a.corrected,null);
    assert.equal(a.legacy,true);
    assert.deepEqual(a.original,{start:500,end:1000});
    assert.equal(b.status,"aligned");
    assert.equal(c.status,"unknown");
    assert.equal(c.corrected,null);
    assert.deepEqual(report.counts,{aligned:1,review:0,unknown:2});
    assert.throws(()=>retimeVtt(parsed,report),/未确认对准/);
  });
});

test("同一时间窗口范围不相交时保留理由，仅辨认可用部分",async()=>{
  await temp(async folder=>{
    const data=head+cue("a","00:01.000","00:02.000","甲")+cue("b","00:03.000","00:04.000","乙");
    const parsed=await makeTrack(folder,data);
    const plan=readRetime({film:"River",confirmed:[],points:[
      {id:"q1",source:"left",film:"River",at:1000,errorLow:0,errorHigh:0},
      {id:"q2",source:"left",film:"River",at:3500,errorLow:100,errorHigh:200},
      {id:"q3",source:"right",film:"River",at:3500,errorLow:400,errorHigh:500},
      {id:"q4",source:"left",film:"River",at:4000,errorLow:300,errorHigh:400},
    ]});
    const report=retime(parsed,plan);
    const clash=report.reconciliations.find(row=>row.at===3500)!;
    assert.equal(clash.status,"conflict");
    assert.equal(clash.usable,null);
    assert.deepEqual(clash.sources,["left","right"]);
    assert.equal(report.cues.find(row=>row.id==="b")?.status,"review");
    assert.ok(report.cues.find(row=>row.id==="b")?.reasons.includes("range_conflict"));
    assert.equal(report.cues.find(row=>row.id==="a")?.status,"aligned");
  });
});

test("完全对准时可生成新场单，输出按毫秒边界排序并保留 UTF-8 正文与来源字段",async()=>{
  const {draft}=await sample();
  await temp(async folder=>{
    const bytes=Buffer.from(draft.vtt);
    const path=await store(folder,"river.vtt",bytes);
    const parsed=await loadTrack(path,{...draft.asset,version:"test"},7);
    const plan=readRetime({film:"River",confirmed:[],points:[
      {id:"z1",source:"tour-a",film:"River",at:1000,errorLow:0,errorHigh:0},
      {id:"z2",source:"tour-a",film:"River",at:17000,errorLow:400,errorHigh:400},
    ]});
    const report=retime(parsed,plan);
    assert.equal(report.counts.review+report.counts.unknown,0);
    const output=retimeVtt(parsed,report);
    const reparsed=vtt(output,1);
    assert.deepEqual(reparsed.cues.map(row=>row.id),["Opening","Lantern","Road"]);
    assert.ok(reparsed.cues.every((row,index,all)=>index===0||all[index-1].start<=row.start));
    assert.match(output,/ខ្មែរ|ភ្លៀង/);
    assert.match(output,/等一会/);
    assert.ok(report.cues.every(row=>row.sources.includes("tour-a")));
    const again=retime(parsed,plan);
    assert.equal(again.seal,report.seal);
  });
});

test("换算结果与读取分块宽度无关，并拒绝越界、重复和错影片输入",async()=>{
  const {draft}=await sample();
  await temp(async folder=>{
    const bytes=Buffer.from(draft.vtt);
    const plan=readRetime({film:"River",confirmed:[],points:[
      {id:"w1",source:"s",film:"River",at:1000,errorLow:0,errorHigh:0},
      {id:"w2",source:"s",film:"River",at:17000,errorLow:300,errorHigh:600},
    ]});
    const seals=new Set<string>();
    for(const width of [1,3,17,4096]){
      const parsed=await loadTrack(await store(folder,"w"+width+".vtt",bytes),
        {...draft.asset,version:"test"},width);
      seals.add(retime(parsed,plan).seal);
    }
    assert.equal(seals.size,1);
    assert.throws(()=>readRetime({film:"River",confirmed:[],points:[
      {id:"bad-range",source:"s",film:"River",at:1000,errorLow:5,errorHigh:0},
    ]}),/下限不能大于上限/);
    assert.throws(()=>readRetime({film:"River",confirmed:[],points:[
      {id:"dup-1",source:"s",film:"River",at:1000,errorLow:0,errorHigh:0},
      {id:"dup-2",source:"s",film:"River",at:1000,errorLow:1,errorHigh:1},
    ]}),/同一来源在同一时刻/);
    const ghost=readRetime({film:"River",confirmed:["Ghost"],points:[
      {id:"ghost-p",source:"s",film:"River",at:1000,errorLow:0,errorHigh:0},
    ]});
    const any=await loadTrack(await store(folder,"ghost.vtt",bytes),{...draft.asset,version:"test"},1);
    assert.throws(()=>retime(any,ghost),/原站确认对话不在字幕内/);
  });
});
