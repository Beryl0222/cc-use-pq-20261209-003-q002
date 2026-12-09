import { createHash } from "node:crypto";
import { demand } from "./line.js";
import { id,object } from "./registry.js";
import { clock } from "./vtt.js";
import type { Track } from "./assets.js";

export interface RetimePoint {
  id:string;
  source:string;
  film:string;
  at:number;
  errorLow:number;
  errorHigh:number;
}

export interface RetimeInput {
  film:string;
  confirmed:string[];
  points:RetimePoint[];
}

const LIMIT=36_000_000;

function signed(value:unknown,name:string):number{
  demand(typeof value==="number"&&Number.isSafeInteger(value)&&Math.abs(value)<=LIMIT,
    name,0,0,"误差需要允许范围内的整数毫秒");
  return value;
}

export function readRetime(value:unknown):RetimeInput{
  const root=object(value,["film","confirmed","points"],"retime");
  demand(Array.isArray(root.points)&&root.points.length>=1&&root.points.length<=1024,
    "retime",0,0,"请登记一到一千零二十四个校准点");
  demand(Array.isArray(root.confirmed)&&root.confirmed.length<=25000,
    "retime",0,0,"原站确认对话需要编号数组");
  const points=root.points.map((item,index):RetimePoint=>{
    const row=object(item,["id","source","film","at","errorLow","errorHigh"],"retime_point",index);
    demand(typeof row.at==="number"&&Number.isSafeInteger(row.at)&&row.at>=0&&row.at<=35_999_999,
      "at",index,0,"校准时刻需要影片范围内的整数毫秒");
    const at=row.at;
    const errorLow=signed(row.errorLow,"errorLow");
    const errorHigh=signed(row.errorHigh,"errorHigh");
    demand(errorLow<=errorHigh,"retime",index,0,"误差范围下限不能大于上限");
    demand(at-errorHigh>=0,"retime",index,0,"换算后的字幕时刻不能为负");
    return {id:id(row.id,"point"),source:id(row.source,"source"),film:id(row.film,"film"),
      at,errorLow,errorHigh};
  });
  const seen=new Set<string>();
  const marks=new Set<string>();
  for(const point of points){
    demand(!seen.has(point.id),"retime",0,0,"校准点编号重复："+point.id);
    seen.add(point.id);
    const key=point.source+"@"+point.at;
    demand(!marks.has(key),"retime",0,0,"同一来源在同一时刻重复标注："+key);
    marks.add(key);
  }
  const confirmed=root.confirmed.map((item,index)=>{
    demand(typeof item==="string","retime",index,0,"原站确认对话需要字幕编号");
    return id(item,"cue");
  });
  return {film:id(root.film,"film"),confirmed,points};
}

interface Anchor {
  at:number;
  low:number;
  high:number;
  ids:string[];
  sources:string[];
}

interface Reconciliation {
  at:number;
  status:"agreed"|"conflict";
  points:string[];
  sources:string[];
  ranges:{point:string;source:string;low:number;high:number}[];
  usable:{low:number;high:number}|null;
  reason:string|null;
}

interface Bridge {
  from:number;
  to:number;
  valid:boolean;
  sources:string[];
  anchors:[string,string];
}

interface Boundary {
  value:number;
  low:number;
  high:number;
  sources:string[];
  segment:{from:number;to:number};
}

export interface CueRetime {
  id:string;
  original:{start:number;end:number};
  corrected:{start:number;end:number}|null;
  status:"aligned"|"review"|"unknown";
  reasons:string[];
  sources:string[];
  legacy:boolean;
  nudged:boolean;
  segment:{from:number;to:number}|null;
}

export interface RetimeReport {
  film:string;
  version:string;
  track:string;
  points:{total:number;used:number;excluded:number;anchors:number;conflicts:number};
  segments:{from:number;to:number;anchors:[string,string];sources:string[];cues:string[];changed:boolean}[];
  review:({kind:"head"|"tail";from:number;to:number;reason:string}
    |{kind:"conflict";at:number;reason:string}
    |{kind:"bridge";from:number;to:number;reason:string})[];
  excluded:{point:string;source:string;film:string;at:number;reason:string}[];
  reconciliations:Reconciliation[];
  cues:CueRetime[];
  changes:{id:string;original:{start:number;end:number};corrected:{start:number;end:number};
    window:{from:number;to:number};sources:string[]}[];
  counts:{aligned:number;review:number;unknown:number};
  seal:string;
}

const sorted=(values:string[])=>[...new Set(values)].sort((a,b)=>a<b?-1:Number(a>b));

function envelope(anchor:Anchor){
  return {low:anchor.at-anchor.high,high:anchor.at-anchor.low};
}

export function retime(track:Track,input:RetimeInput):RetimeReport{
  demand(track.completed,"retime",0,0,"材料未读完整，不能换算时间表");
  demand(input.film===track.film,"retime_film",0,0,"校准文件的影片与字幕轨道不符");
  const known=new Set(track.cues.map(cue=>cue.id));
  for(const cueId of input.confirmed){
    demand(known.has(cueId),"retime",0,0,"原站确认对话不在字幕内："+cueId);
  }
  const excluded:RetimeReport["excluded"]=[];
  const kept:RetimePoint[]=[];
  for(const point of input.points){
    if(point.film===track.film) kept.push(point);
    else excluded.push({point:point.id,source:point.source,film:point.film,at:point.at,reason:"film_mismatch"});
  }
  const windows=new Map<number,RetimePoint[]>();
  for(const point of kept){
    const list=windows.get(point.at)??[];
    list.push(point);
    windows.set(point.at,list);
  }
  const reconciliations:Reconciliation[]=[];
  const anchors:Anchor[]=[];
  const conflictsAt:number[]=[];
  for(const [at,list] of windows){
    if(list.length>1){
      const low=Math.max(...list.map(point=>point.errorLow));
      const high=Math.min(...list.map(point=>point.errorHigh));
      const ranges=list.map(point=>({point:point.id,source:point.source,low:point.errorLow,high:point.errorHigh}));
      const common={at,points:list.map(point=>point.id),sources:sorted(list.map(point=>point.source)),ranges};
      if(low<=high){
        reconciliations.push({...common,status:"agreed",usable:{low,high},reason:null});
      }else{
        reconciliations.push({...common,status:"conflict",usable:null,reason:"range_conflict"});
        conflictsAt.push(at);
        continue;
      }
    }
    const sole=list.length===1?list[0]:null;
    const low=sole?sole.errorLow:Math.max(...list.map(point=>point.errorLow));
    const high=sole?sole.errorHigh:Math.min(...list.map(point=>point.errorHigh));
    anchors.push({at,low,high,ids:list.map(point=>point.id),sources:sorted(list.map(point=>point.source))});
  }
  anchors.sort((a,b)=>a.at-b.at);
  conflictsAt.sort((a,b)=>a-b);
  const bridges:Bridge[]=[];
  for(let i=0;i+1<anchors.length;i++){
    const left=envelope(anchors[i]);
    const right=envelope(anchors[i+1]);
    bridges.push({from:anchors[i].at,to:anchors[i+1].at,
      valid:right.low>left.low&&right.high>left.high,
      sources:sorted([...anchors[i].sources,...anchors[i+1].sources]),
      anchors:[anchors[i].ids[0],anchors[i+1].ids[0]]});
  }
  const bridgeAt=(at:number)=>bridges.find(bridge=>bridge.from<=at&&at<=bridge.to);
  function mapBoundary(at:number):{boundary:Boundary|null;reason:string|null}{
    const hit=anchors.find(anchor=>anchor.at===at);
    if(hit){
      const range=envelope(hit);
      return {boundary:{value:Math.round((range.low+range.high)/2),low:range.low,high:range.high,
        sources:hit.sources,segment:{from:hit.at,to:hit.at}},reason:null};
    }
    const bridge=bridgeAt(at);
    if(!bridge) return {boundary:null,reason:"outside_calibration"};
    if(!bridge.valid) return {boundary:null,reason:"envelope_inversion"};
    const left=anchors.find(anchor=>anchor.at===bridge.from)!;
    const right=anchors.find(anchor=>anchor.at===bridge.to)!;
    const leftRange=envelope(left);
    const rightRange=envelope(right);
    const ratio=(at-left.at)/(right.at-left.at);
    const low=leftRange.low+(rightRange.low-leftRange.low)*ratio;
    const high=leftRange.high+(rightRange.high-leftRange.high)*ratio;
    return {boundary:{value:Math.round((low+high)/2),low,high,sources:bridge.sources,
      segment:{from:bridge.from,to:bridge.to}},reason:null};
  }
  const horizon=track.cues.reduce((max,cue)=>Math.max(max,cue.end),0);
  const review:RetimeReport["review"]=[];
  if(anchors.length&&anchors[0].at>0)
    review.push({kind:"head",from:0,to:anchors[0].at,reason:"outside_calibration"});
  if(anchors.length&&anchors[anchors.length-1].at<horizon)
    review.push({kind:"tail",from:anchors[anchors.length-1].at,to:horizon,reason:"outside_calibration"});
  for(const at of conflictsAt) review.push({kind:"conflict",at,reason:"range_conflict"});
  for(const bridge of bridges){
    if(!bridge.valid) review.push({kind:"bridge",from:bridge.from,to:bridge.to,reason:"envelope_inversion"});
  }
  const confirmed=new Set(input.confirmed);
  const cues:CueRetime[]=[];
  let previous:{start:number;strict:boolean}|null=null;
  for(const cue of track.cues){
    const reasons:string[]=[];
    const contested=conflictsAt.some(at=>cue.start<=at&&at<cue.end);
    if(contested) reasons.push("range_conflict");
    const startResult=mapBoundary(cue.start);
    const endResult=mapBoundary(cue.end);
    if(startResult.reason) reasons.push(startResult.reason);
    if(endResult.reason&&endResult.reason!==startResult.reason) reasons.push(endResult.reason);
    let corrected:CueRetime["corrected"]=null;
    let sources:string[]=[];
    let segment:CueRetime["segment"]=null;
    let nudged=false;
    if(startResult.boundary&&endResult.boundary){
      const start=startResult.boundary;
      const end=endResult.boundary;
      sources=sorted([...start.sources,...end.sources]);
      segment=start.segment;
      let chosenStart=start.value;
      let chosenEnd=end.value;
      const strict:boolean=previous?cue.start>previous.start:true;
      if(previous&&strict&&chosenStart<=previous.start){
        const candidate=previous.start+1;
        if(candidate<=Math.floor(start.high)){chosenStart=candidate;nudged=true;}
        else reasons.push("rounding_order");
      }
      if(chosenEnd<=chosenStart){
        const candidate=chosenStart+1;
        if(candidate<=Math.floor(end.high)){chosenEnd=candidate;nudged=true;}
        else reasons.push("timing_order");
      }
      corrected={start:chosenStart,end:chosenEnd};
      previous={start:chosenStart,strict};
    }else{
      previous=null;
    }
    const unknown=reasons.includes("outside_calibration");
    const status: CueRetime["status"]=unknown?"unknown":reasons.length?"review":"aligned";
    cues.push({id:cue.id,original:{start:cue.start,end:cue.end},corrected,status,
      reasons:[...new Set(reasons)],sources,legacy:confirmed.has(cue.id),nudged,segment});
  }
  const trusted=bridges.filter(bridge=>bridge.valid);
  const segments=trusted.map(bridge=>{
    const members=track.cues.filter(cue=>cue.start<bridge.to&&bridge.from<cue.end).map(cue=>cue.id);
    return {from:bridge.from,to:bridge.to,anchors:bridge.anchors,sources:bridge.sources,cues:members,
      changed:members.some(id=>{const row=cues.find(cue=>cue.id===id);return row?.status==="aligned"
        &&(row.corrected!.start!==row.original.start||row.corrected!.end!==row.original.end);})};
  });
  const changes:RetimeReport["changes"]=cues
    .filter(row=>row.status==="aligned"&&row.corrected
      &&(row.corrected.start!==row.original.start||row.corrected.end!==row.original.end))
    .map(row=>({id:row.id,original:row.original,corrected:row.corrected!,
      window:row.segment!,sources:row.sources}));
  const counts={aligned:cues.filter(row=>row.status==="aligned").length,
    review:cues.filter(row=>row.status==="review").length,
    unknown:cues.filter(row=>row.status==="unknown").length};
  const header={film:track.film,version:track.version,track:track.digest,
    points:{total:input.points.length,used:kept.length,excluded:excluded.length,
      anchors:anchors.length,conflicts:conflictsAt.length},
    segments,review,excluded,reconciliations,cues,changes,counts};
  return {...header,seal:createHash("sha256").update(JSON.stringify(header)).digest("hex")};
}

function escape(value:string){
  return value.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;")
    .replaceAll(" ","&nbsp;").replaceAll("‎","&lrm;").replaceAll("‏","&rlm;");
}

export function retimeVtt(track:Track,report:RetimeReport):string{
  demand(report.counts.review+report.counts.unknown===0,"retime_review",0,0,
    "仍有 "+(report.counts.review+report.counts.unknown)+" 条字幕未确认对准，不能生成完整新场单");
  const blocks=["WEBVTT",""];
  for(const cue of track.cues){
    const row=report.cues.find(item=>item.id===cue.id)!;
    demand(row.corrected,"retime_review",cue.original.from,cue.lineNumber,"字幕缺少可复算边界");
    const settings=" align:"+cue.align+(cue.line!==null?" line:"+cue.line:"");
    blocks.push(cue.id,clock(row.corrected.start)+" --> "+clock(row.corrected.end)+settings,
      ...cue.rows.map(line=>escape(line.text)),"");
  }
  return blocks.join("\n")+"\n";
}
