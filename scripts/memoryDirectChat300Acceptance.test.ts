import assert from "node:assert/strict";
import {resolveChatLongTermMemoryLimit} from "../src/features/chat/services/chatMemoryRetrievalSettings";
import {retrieveTruthForPrivatePrompt,formatTruthRetrievalForPrompt} from "../src/features/characterKnowledge/services/truthRetrievalService";
import {MAX_MEMORY_RECALL_CHARACTERS,MAX_MEMORY_RECALL_TOKENS} from "../src/domain/memory/memoryRecallPolicy";
import type {KnowledgeClaim} from "../src/domain/characterKnowledge/characterKnowledgeTypes";
assert.equal(resolveChatLongTermMemoryLimit(300),300);assert.equal(resolveChatLongTermMemoryLimit(900),300);assert.equal(resolveChatLongTermMemoryLimit(50),50);assert.equal(resolveChatLongTermMemoryLimit(),50);
const scope={characterId:"a",relationId:"r",userIdentityId:"u",conversationId:"c"};
const claims=Array.from({length:310},(_,i):KnowledgeClaim=>({...scope,id:`fact-${i}`,statement:`关于天文馆的第${i}件经历：${"那天一起研究星图和观察行星。".repeat(20)}完整结尾${i}`,kind:"fact",subject:"relationship",temporalStatus:"past",truthStatus:"asserted",confidence:.9,userConfirmed:false,recordedAt:i+1,status:"active",visibility:"relation_private",schemaVersion:1,source:{kind:"user_message",authorship:"user",producer:"synthetic",evidenceKey:`m-${i}`,messageIds:[`m-${i}`]}}));
// Selection still honours the 300-record setting, but formatting is hard-budgeted:
// whole records that would overflow are skipped, never injected unbounded.
const result=retrieveTruthForPrivatePrompt({scope,queryText:"天文馆",claims,summaries:[],corrections:[],limit:900,unboundedMemory:true});
assert.equal(result.orderedClaims?.length,300,"limit is clamped to 300 records");
const text=formatTruthRetrievalForPrompt(result);
assert.ok(text.length<=MAX_MEMORY_RECALL_CHARACTERS,`formatted recall ${text.length} chars exceeds hard budget`);
assert.ok(new TextEncoder().encode(text).length<=MAX_MEMORY_RECALL_TOKENS,"formatted recall exceeds byte-token hard budget");
assert.ok(text.includes("天文馆"));
assert.ok(!result.orderedClaims!.every(claim=>text.includes(claim.statement)),"oversized tail records are skipped whole");
// Caller-supplied excerpts are used so long records can fit the budget.
const excerpted=retrieveTruthForPrivatePrompt({scope,queryText:"天文馆",claims,summaries:[],corrections:[],limit:300,unboundedMemory:true,claimExcerpts:new Map(claims.map(c=>[c.id,"仅片段"]))});
const excerptText=formatTruthRetrievalForPrompt(excerpted);
assert.match(excerptText,/仅片段/);
assert.ok(new TextEncoder().encode(excerptText).length<=MAX_MEMORY_RECALL_TOKENS);
const few=retrieveTruthForPrivatePrompt({scope,queryText:"天文馆",claims:claims.slice(0,3),summaries:[],corrections:[],limit:300,unboundedMemory:true});assert.equal(few.orderedClaims?.length,3);
assert.equal(retrieveTruthForPrivatePrompt({scope:{...scope,userIdentityId:"foreign"},queryText:"天文馆",claims,summaries:[],corrections:[],limit:300,unboundedMemory:true}).orderedClaims?.length,0);
console.log("PASS direct chat 300: selection capped at 300, formatted recall hard-budgeted, excerpts fit, exact identity boundaries");
