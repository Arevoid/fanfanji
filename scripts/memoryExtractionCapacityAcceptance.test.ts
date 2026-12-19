import assert from "node:assert/strict";
import { MemoryService } from "../src/domain/memory/MemoryService";
import { MEMORY_EXTRACTION_CAPACITY_ERROR } from "../src/domain/memory/memoryExtractionCapacity";
import type { MemoryExtractionContext,MemoryExtractionApi } from "../src/domain/memory/memoryTypes";
import type { Character } from "../src/types";
const scope={characterId:"a",relationId:"r",userIdentityId:"u",conversationId:"c"};let ids=0;
const messages=Array.from({length:30},(_,i)=>({...scope,id:`m-${i}`,sender:"user" as const,content:`我已经把收藏编号${i}的明信片放进独立收藏册。`,timestamp:100+i}));
const context:MemoryExtractionContext={...scope,character:{id:"a",name:"角色"} as Character,recentMessages:messages,existingMemories:[],existingClaims:[],scenario:"chat",apiKey:"synthetic",model:"synthetic",createId:()=>`id-${++ids}`,currentTime:()=>1000,formatContent:items=>items.join("\n")};
const payload=(id:string,text:string)=>({statement:text,kind:"fact" as const,subject:"user" as const,temporalStatus:"past" as const,sourceMessageIds:[id],evidenceQuote:text});
let calls=0;
const full=await MemoryService.extractMemories(context,async params=>{calls++;return {candidates:params.history.slice(0,24).map(item=>payload(item.id,item.text))};});
assert.equal(full.apiError,undefined);assert.equal(calls,3);assert.equal(full.acceptedClaims.length,30);assert.ok(full.acceptedClaims.some(c=>c.source.messageIds?.includes("m-29")),"tail source reaches the accepted result after capacity split");
let singleCalls=0;const single=await MemoryService.extractMemories({...context,recentMessages:[messages[0]]},async()=>{singleCalls++;return {candidates:Array.from({length:24},()=>payload(messages[0].id,messages[0].content))};});
assert.equal(single.apiError,MEMORY_EXTRACTION_CAPACITY_ERROR);assert.equal(singleCalls,1);assert.equal(single.acceptedClaims.length,0,"single saturated source is pending, never reported empty-success");
// Private-chat single-pass must split on capacity instead of failing the
// whole batch when the model returns exactly the 24-candidate cap.
let chatSingleCalls=0;
const chatSingle=await MemoryService.extractMemories({...context,singlePass:true},async params=>{chatSingleCalls++;return {candidates:params.history.slice(0,24).map(item=>payload(item.id,item.text))};});
assert.equal(chatSingle.apiError,undefined,"single-pass chat capacity saturation splits");
assert.equal(chatSingleCalls,3);
assert.equal(chatSingle.acceptedClaims.length,30);
const events=messages.slice(0,13).map((message,i)=>({...message,content:`我们约好明天参观第${i}号展览。`}));const batches:number[]=[];
const eventApi:MemoryExtractionApi=async params=>{if(params.semanticReview){batches.push(params.semanticReview.length);return {semanticReviews:params.semanticReview.map(proposal=>({...proposal,sameEntity:true,sameAttribute:true,supported:true,confidence:.99,previousQuote:proposal.previousText,currentQuote:proposal.currentText,reason:"逐字确认同一新约定"}))};}return {candidates:events.map((message,i)=>({...payload(message.id,message.content),kind:"plan",temporalStatus:"future",event:{activity:`参观第${i}号展览`,state:"confirmed",matchConfidence:.99,matchReason:"明确约好"}}))};};
const reviewed=await MemoryService.extractMemories({...context,recentMessages:events},eventApi);assert.equal(reviewed.apiError,undefined);assert.deepEqual(batches,[12,1]);assert.equal(reviewed.acceptedClaims.length,13);assert.equal(reviewed.acceptedClaims[12].event?.state,"confirmed","13th transition is reviewed, not silently left behind first 12");
const failed=await MemoryService.extractMemories({...context,recentMessages:events},async params=>params.semanticReview?{error:"synthetic timeout"}:eventApi(params));assert.equal(failed.apiError,"semantic_review_unavailable");
console.log("PASS M07/R02: capacity saturation splits exact source ranges, tail covered, single-source saturation stays pending, all review batches covered and review transport failure holds progress");
