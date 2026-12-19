import { resolveCharacterTextSettings } from "../../../domain/character/characterTextApiRouting";
import { Character, Message, UserSettings } from "../../../types";
import { getChatArchiveRoundLimit, splitChatArchiveTurnBatches } from "../../../domain/memory/chatArchiveTurns";
import type { MemoryArchiveStats } from "../../../types";
import type { ConversationSummaryRecord } from "../../../domain/characterKnowledge/characterKnowledgeTypes";
import { useRef,useEffect } from "react";
import {loadCommittedMessages} from "../../../core/storage/repositories/messageRepository";
import {parseCallRecord,isCallRecordMarkup} from "../services/messageParser";
import { prepareMemoryIdentityRegistry } from "../../characterKnowledge/services/memoryIdentityRegistryService";
import { createMemorySettingReviewer } from "../../characterKnowledge/services/memorySettingReviewService";
import { applyArchivedImpressions } from "../../characterKnowledge/services/characterContinuityService";
import type { CharacterRelationship } from "../../../domain/relationship/characterRelationship";
import { findRelationshipForCanonicalCharacter } from "../../../domain/relationship/characterRelationship";
import { createId } from "../../../core/id/createId";
import { evaluateMemoryExtractionCheapFilter } from "../../../domain/memory/memoryExtractionCheapFilter";
import { appendMany as appendKnowledgeClaims, loadKnowledgeClaims } from "../../../core/storage/repositories/characterKnowledgeRepository";
import { conversationSummaryRepository } from "../../../core/storage/repositories/conversationSummaryRepository";
import { createConversationSummaryRecord } from "../../characterKnowledge/services/conversationSummaryService";
import { evaluateKnowledgeWrite } from "../../../domain/characterKnowledge/knowledgeWritePolicy";
import { MemoryService, formatDelicateMemoryDiary, formatExtractedMemorySummary } from "../../../domain/memory/MemoryService";
import { commitMemoryWriteBundle } from "../../../domain/memory/memoryWriteCoordinator";
import { buildCanonicalMemoryCommitSnapshot, type CanonicalMemoryCommitSnapshot } from "../../../domain/memory/canonicalMemoryCommitSnapshot";
import { resolveDirectChatSummaryCutover, type DirectChatSummaryCutoverDecision } from "../../../domain/memory/directChatSummaryCutoverPolicy";
import {
  enqueueConversationSummaryProjection,
  type MemoryProjectionEnqueueResult,
} from "../../../core/memory/memoryProjectionEnqueue";
import { apiChat, apiExtractMemoriesWithModelFallback } from "../../../utils/apiHelper";
import { beginMemoryExtractionTask, finishMemoryExtractionTask, memoryExtractionSourcesStillCurrent,isMemoryExtractionTaskPending } from "../../characterKnowledge/services/memoryExtractionTaskService";
import { filterCancelledPlanClaims } from "../services/directChatCancelledPlanFilter";
import { currentDevDiagnosticMode, isDevDiagnosticRuntime, registerDevModuleTrace } from "../../../core/runtime/devDiagnostics";

registerDevModuleTrace({
  stage: "memory_extraction_module_evaluated",
  timestamp: Date.now(),
  moduleName: "memory_extraction",
  dev: isDevDiagnosticRuntime(),
  mode: currentDevDiagnosticMode(),
  reason: "module_loaded",
});

type DirectScope = { characterId: string; relationId: string; userIdentityId: string; conversationId: string };

interface MemoryExtractionRunOptions {
  preserveArchiveCursor?:boolean;
  /** Internal marker for the normal automatic Direct Chat completion path. */
  automatic?: boolean;
  /** Retry a high-value empty extraction without changing the archive range. */
  retryHighValue?: boolean;
}

/**
 * Selects only the part of a chat that has not crossed the last successful
 * archive marker. An explicit message list is used by the automatic pipeline
 * and is already scoped by its caller, so it bypasses the marker lookup.
 */
export function selectUnarchivedChatMessages(
  messages: readonly Message[],
  lastArchivedMessageId?: string,
  explicitMessages?: readonly Message[],
): Message[] {
  const candidates = Array.from(explicitMessages || messages);
  if (explicitMessages || !lastArchivedMessageId) return candidates;

  const markerIndex = candidates.findIndex((message) => message.id === lastArchivedMessageId);
  // If the marker is not in the loaded scope (for example, after an old
  // cleanup), reprocess the loaded scope. The canonical writer and memory
  // merge policy keep this recoverable and avoid losing unarchived content.
  return markerIndex === -1 ? candidates : candidates.slice(markerIndex + 1);
}

export function splitChatArchiveBatches(messages: readonly Message[], batchSize: number): Message[][] {
  const safeBatchSize = Math.max(1, Math.floor(batchSize));
  const batches: Message[][] = [];
  for (let index = 0; index < messages.length; index += safeBatchSize) {
    batches.push(Array.from(messages.slice(index, index + safeBatchSize)));
  }
  return batches;
}

export function getChatArchiveBatchSize(character:Pick<Character,"historyMemoryLimit"|"summaryTriggerRound">,automatic:boolean):number{
  if(automatic){
    return getChatArchiveRoundLimit(character.summaryTriggerRound);
  }
  const configured=Number.isFinite(character.historyMemoryLimit)?Math.round(character.historyMemoryLimit!):100;
  return Math.min(200,Math.max(10,configured));
}

interface ChatMemoryExtractionOptions {
  activeChatCharId?: string | null;
  activeCharacter?: Character | null;
  activeDirectScope?: DirectScope | null;
  currentChatMessages: Message[];
  memories?: any[] | null;
  settings: UserSettings;
  recallSettings?: any;
  setIsCompressingMemory: (value: boolean) => void;
  onSaveMemories: (memories: any[]) => void;
  onSaveRelationships?: (updater: (previous: CharacterRelationship[]) => CharacterRelationship[]) => void;
  onUpdateCharacter?: (characterId: string, patch: Partial<Character>) => void | Promise<boolean>;
  /** Persist the archive cursor before publishing the updated relationship state. */
  persistArchiveProgress?: (input: {
    activeCharacter: Character;
    activeRelationship?: CharacterRelationship;
    lastMessage: Message;
  }) => boolean | void | Promise<boolean | void>;
  groupMembers?: readonly Character[];
  characters?: readonly Character[];
  relationships?: readonly CharacterRelationship[];
  activeIdentityId?: string;
}

export function useChatMemoryExtraction({
  activeChatCharId,
  activeCharacter,
  activeDirectScope,
  currentChatMessages,
  memories,
  settings: globalSettings,
  recallSettings,
  setIsCompressingMemory,
  onSaveMemories,
  onSaveRelationships,
  onUpdateCharacter,
  persistArchiveProgress,
  groupMembers = [],
  characters = [],
  relationships = [],
  activeIdentityId,
}: ChatMemoryExtractionOptions) {
  const settings = globalSettings;
  const lastArchiveFeedbackRef = useRef<MemoryArchiveStats | null>(null);

  const handleExtractMemories = async (
    manualMessagesOverride?: Message[],
    runOptions: MemoryExtractionRunOptions = {},
  ) => {
    const isAutomaticDirectChat = runOptions.automatic === true;
    if (!activeChatCharId || !activeCharacter) {
      return 0;
    }

    lastArchiveFeedbackRef.current = null;
    setIsCompressingMemory(true);
    const ownedTasks: NonNullable<ReturnType<typeof beginMemoryExtractionTask>>[] = [];
    try {
      const settings=resolveCharacterTextSettings(globalSettings,activeCharacter);
      const activeRelationship = activeDirectScope
        ? relationships.find((relationship) => relationship.id === activeDirectScope.relationId)
        : undefined;
      const lastArchivedMessageId = activeCharacter.isGroupChat
        ? activeCharacter.lastImmediateSummaryMsgId
        : activeRelationship?.lastImmediateSummaryMsgId;
      const unarchivedMessages = selectUnarchivedChatMessages(
        currentChatMessages,
        lastArchivedMessageId,
        manualMessagesOverride,
      );
      if (unarchivedMessages.length === 0) {
        return 0;
      }
      const archiveBatchSize = getChatArchiveBatchSize(activeCharacter,isAutomaticDirectChat);
      const archiveBatches = isAutomaticDirectChat
        ? splitChatArchiveTurnBatches(unarchivedMessages, archiveBatchSize)
        : splitChatArchiveBatches(unarchivedMessages, archiveBatchSize);
      let totalExtracted = 0;
      const archiveStats: MemoryArchiveStats = {
        sourceMessageCount: 0,
        acceptedTruthCount: 0,
        summaryCount: 0,
        ruleCount: 0,
        compatibilityCount: 0,
        rejectedCandidateCount: 0,
      };
      const markArchiveProgress = async (lastMessage: Message): Promise<boolean> => {
        if(runOptions.preserveArchiveCursor)return true;
        if (activeCharacter.isGroupChat) {
          if (onUpdateCharacter) {
            const result = await onUpdateCharacter(activeCharacter.id, { lastImmediateSummaryMsgId: lastMessage.id });
            return result !== false;
          }
          return false;
        }
        if (activeDirectScope && onSaveRelationships) {
          const persistResult = await persistArchiveProgress?.({
            activeCharacter,
            activeRelationship,
            lastMessage,
          });
          if (persistResult === false) return false;
          onSaveRelationships((previous) => previous.map((relation) => relation.id === activeDirectScope.relationId
            ? { ...relation, lastImmediateSummaryMsgId: lastMessage.id, updatedAt: Date.now() }
            : relation));
          return true;
        }
        return false;
      };

      if (activeCharacter.isGroupChat) {
        for (const messagesToCompress of archiveBatches) {
          archiveStats.sourceMessageCount += messagesToCompress.length;
          const transcript = messagesToCompress.map((message) => `${message.sender === "user" ? settings.name : message.senderId || "成员"}：${message.content}`).join("\n");
          const summary = await apiChat({
            message: `请把下面这段群聊整理成一段简短、具体、可长期记忆的摘要。只保留已经发生的事实、重要决定和关系变化，不要逐句复述，不要添加推测，不要输出标题或解释。\n\n${transcript.slice(-12000)}`,
            history: [],
            systemInstruction: "你是群聊记忆整理器。输出 80 到 180 字的中文摘要。",
            apiKey: settings.apiKey,
            model: (settings.selectedModel || "gemini-3.5-flash"),
            apiEndpoint: settings.apiEndpoint,
            purpose: "memory_extract",
            characterId: activeChatCharId,
            conversationId: `group:${activeChatCharId}`,
          });
          const summaryText = summary.text.trim();
          if (!summaryText) return -1;
          const generatedAt = Date.now();
          const sourceMessageIds = messagesToCompress.map((message) => message.id);
          const groupConversationId = `group:${activeChatCharId}`;
          const groupRecords = groupMembers.flatMap((member) => {
            const relation = findRelationshipForCanonicalCharacter(relationships, activeIdentityId || "", member.id, characters);
            if (!relation || !activeIdentityId) return [];
            const recordKey = `${activeChatCharId}:${member.id}:${sourceMessageIds[0]}:${sourceMessageIds[sourceMessageIds.length - 1]}`;
            const scope = {
              characterId: member.id,
              relationId: relation.id,
              userIdentityId: activeIdentityId,
              conversationId: groupConversationId,
            };
            const decision = evaluateKnowledgeWrite({
              id: `group-summary-claim:${recordKey}`,
              ...scope,
              kind: "fact",
              subject: "relationship",
              statement: `群聊「${activeCharacter.name}」中发生：${summaryText}`,
              temporalStatus: "past",
              source: {
                kind: "automatic_summary",
                authorship: "system",
                messageIds: sourceMessageIds,
                producer: "group-chat-summary.v1",
                evidenceKey: `group-summary:${recordKey}`,
              },
              confidence: 0.6,
              importance: 4,
              occurredAt: messagesToCompress[messagesToCompress.length - 1]?.timestamp,
              recordedAt: generatedAt,
            });
            if (decision.accepted === false) {
              console.warn("Group chat summary was rejected by the canonical write policy:", decision.reason);
              return [];
            }
            const summaryRecord = createConversationSummaryRecord({
              scope,
              claims: [decision.claim],
              sourceMessageIds,
              generatedAt,
              generator: "group-chat-summary.v1",
              layer: "episode",
              rangeStartAt: messagesToCompress[0]?.timestamp,
              rangeEndAt: messagesToCompress[messagesToCompress.length - 1]?.timestamp,
            });
            return [{ claim: decision.claim, summary: summaryRecord }];
          });
          const claims = groupRecords.map((record) => record.claim);
          const summaries = groupRecords.flatMap((record) => record.summary ? [record.summary] : []);
          archiveStats.acceptedTruthCount += claims.length;
          archiveStats.summaryCount += summaries.length;
          if (claims.length > 0 || summaries.length > 0) {
            const write = await commitMemoryWriteBundle({
              claims,
              summaries,
              appendClaims: appendKnowledgeClaims,
              appendSummaries: (next) => conversationSummaryRepository.appendMany(next),
            });
            if (!write.canonicalWritten || !write.summaryWritten) {
              console.error("Group chat canonical memory bundle could not be persisted:", write.error || write.summaryError);
              return -1;
            }
          }
          totalExtracted += claims.length;
          const cursorAdvanced = await markArchiveProgress(messagesToCompress[messagesToCompress.length - 1]);
          if (!cursorAdvanced) {
            console.error("Group chat archive cursor could not be persisted.");
            return -1;
          }
        }
        lastArchiveFeedbackRef.current = { ...archiveStats };
        return totalExtracted;
      }

      if (!activeDirectScope) {
        return 0;
      }
      const extractionScope = activeDirectScope;
      for (const messagesToCompress of archiveBatches) {
        const task = beginMemoryExtractionTask(extractionScope, messagesToCompress);
        if (!task) return -1;
        ownedTasks.push(task);
        archiveStats.sourceMessageCount += messagesToCompress.length;
        const isDelicate = activeCharacter.archiveTemplateType === "delicate";
        const headerLabel = isDelicate ? "【心境日记归档 (细腻版)】" : "【精炼归档事件日志 (精炼版)】";
        const result = await MemoryService.extractMemories({
          singlePass: true,
          requireFactResolution: true,
          character: activeCharacter,
          characterId: activeChatCharId,
          relationId: extractionScope.relationId,
          userIdentityId: extractionScope.userIdentityId,
          conversationId: extractionScope.conversationId,
          recentMessages: messagesToCompress,
          existingClaims: loadKnowledgeClaims().value,
          reviewAuthorizedSettings: createMemorySettingReviewer(activeCharacter, {characterId:activeChatCharId,...extractionScope}, activeCharacter.isGroupChat?"group":"chat",{...settings,selectedModel:settings.selectedModel}),
          prepareSemanticRegistry: (query) => prepareMemoryIdentityRegistry({ characterId: activeChatCharId, relationId: extractionScope.relationId,
            userIdentityId: extractionScope.userIdentityId, conversationId: extractionScope.conversationId }, settings, query),
          existingMemories: [],
          scenario: "chat",
          // Always request the slim plan-lifecycle signal so the
          // cancelled-plan brake below can run on every Direct Chat batch.
          enablePlanLifecycleSignal: true,
          apiKey: settings.apiKey,
          model: (settings.selectedModel || "gemini-3.5-flash"),
          apiEndpoint: settings.apiEndpoint,
          templateType: activeCharacter.archiveTemplateType,
          createId: () => createId("moment"),
          currentTime: () => Date.now(),
          formatContent: (items, formatOptions) => isDelicate
            ? formatDelicateMemoryDiary(headerLabel, formatOptions?.displayItems || items)
            : formatExtractedMemorySummary(headerLabel, items),
        }, (params) => apiExtractMemoriesWithModelFallback(params, settings.selectedModel));
        if (result.apiError) {
          console.error("Extract memory API error:", result.apiError);
          return -1;
        }
        // Cancelled-plan brake: the only surviving admission rule. A plan
        // claim the model itself marked cancelled is dropped before the
        // canonical write; every ambiguity fails open to the legacy write.
        const { filteredAcceptedClaims, suppressedCount } = filterCancelledPlanClaims({
          claims: result.acceptedClaims,
          structuredCandidatesV2: result.structuredCandidatesV2,
          scope: extractionScope,
          allowedSourceMessageIds: new Set(messagesToCompress.map((message) => message.id)),
        });
        let finalCanonicalClaims = filteredAcceptedClaims;
        if (task && !memoryExtractionSourcesStillCurrent(task)) return -1;
        let canonicalSnapshotAvailable = false;
        let finalCanonicalSnapshot: CanonicalMemoryCommitSnapshot | undefined;
        let extractedSummary: ConversationSummaryRecord | undefined;
        // A bounded user-facing episode is separate from the rebuildable
        // all-history projection and survives asynchronous projection cutover.
        let archiveEpisode:ConversationSummaryRecord|undefined;
        let enqueueResult: MemoryProjectionEnqueueResult | undefined;
        let cutoverDecision: DirectChatSummaryCutoverDecision | undefined = isAutomaticDirectChat && filteredAcceptedClaims.length === 0
          ? resolveDirectChatSummaryCutover({ automatic: true, canonicalSnapshotAvailable: true, zeroCandidates: true })
          : undefined;
        const write = await commitMemoryWriteBundle({
          claims: filteredAcceptedClaims,
          buildEpisodes:()=>{
            if(!isAutomaticDirectChat)return [];
            const current=loadKnowledgeClaims();if(!current.valid)throw Error("episode_source_unavailable");
            archiveEpisode=createConversationSummaryRecord({
              id:`conversation-episode:${extractionScope.relationId}:${messagesToCompress[0]?.id}:${messagesToCompress[messagesToCompress.length-1]?.id}`,
              scope:extractionScope,claims:current.value,sourceMessageIds:messagesToCompress.map(message=>message.id),
              generatedAt:Date.now(),generator:"conversation-episode.v2",layer:"episode",
              rangeStartAt:messagesToCompress[0]?.timestamp,rangeEndAt:messagesToCompress[messagesToCompress.length-1]?.timestamp,
            });
            return archiveEpisode?[archiveEpisode]:[];
          },
          buildSummary: () => {
            if (isAutomaticDirectChat && (!cutoverDecision || !cutoverDecision.writeSynchronousSummary)) {
              return undefined;
            }
            const canonicalSnapshot = finalCanonicalSnapshot;
            extractedSummary = createConversationSummaryRecord({
              scope: extractionScope,
              // Normal automatic Direct Chat uses the same exact-scope final
              // canonical snapshot as the durable projection. Manual archive
              // remains on its historical batch-local path.
              claims: canonicalSnapshot?.activeClaims || loadKnowledgeClaims().value,
              sourceMessageIds: canonicalSnapshot?.sourceMessageIds || messagesToCompress.map((message) => message.id),
              ...(canonicalSnapshot ? { canonicalRevision: canonicalSnapshot.canonicalRevision } : {}),
              generatedAt: Date.now(),
              layer: canonicalSnapshot?"projection":"episode",
            });
            return extractedSummary;
          },
          appendClaims: appendKnowledgeClaims,
          appendSummaries: (summaries) => conversationSummaryRepository.appendMany(summaries),
          ...(isAutomaticDirectChat ? { afterCanonicalWrite: async () => {
            const loaded = loadKnowledgeClaims();
            if (!loaded.valid) {
              canonicalSnapshotAvailable = false;
              enqueueResult = { kind: "unavailable", error: loaded.error };
              cutoverDecision = resolveDirectChatSummaryCutover({
                automatic: true,
                canonicalSnapshotAvailable: false,
                enqueueKind: enqueueResult.kind,
              });
              return;
            }
            finalCanonicalClaims = loaded.value;
            finalCanonicalSnapshot = buildCanonicalMemoryCommitSnapshot({
              scope: extractionScope,
              claims: finalCanonicalClaims,
            });
            canonicalSnapshotAvailable = true;
            try {
              enqueueResult = await enqueueConversationSummaryProjection({
                scope: extractionScope,
                snapshot: finalCanonicalSnapshot,
                canonicalStateResolved: true,
              });
            } catch (error) {
              enqueueResult = { kind: "unavailable", error };
            }
            cutoverDecision = resolveDirectChatSummaryCutover({
              automatic: true,
              canonicalSnapshotAvailable,
              enqueueKind: enqueueResult.kind,
            });
            if (cutoverDecision.outcome === "DURABLE_PROJECTION_UNAVAILABLE_SYNC_FALLBACK") {
              console.warn("[memory-projection] Durable projection unavailable; using synchronous canonical Summary fallback.");
            }
          } } : {}),
        });
        if (!write.canonicalWritten) {
          console.error("Knowledge claims could not be persisted.", write.error);
          return -1;
        }
        if (result.impressionCandidates?.length) applyArchivedImpressions(extractionScope, result.impressionCandidates);
        const fallbackSummaryWritten = Boolean(
          write.summaryWritten
          && finalCanonicalSnapshot
          && (finalCanonicalSnapshot.activeClaims.length === 0 || extractedSummary),
        );
        const finalCutoverDecision = isAutomaticDirectChat
          ? resolveDirectChatSummaryCutover({
            automatic: true,
            canonicalSnapshotAvailable,
            enqueueKind: enqueueResult?.kind,
            zeroCandidates: filteredAcceptedClaims.length === 0,
            fallbackSummaryWritten,
          })
          : resolveDirectChatSummaryCutover({ automatic: false, canonicalSnapshotAvailable: true });
        if (!write.summaryWritten && (archiveEpisode || !isAutomaticDirectChat || finalCutoverDecision.requiresSynchronousFallback)) {
          // Do not move the archive marker past a batch whose derived summary
          // did not persist. A later retry can safely rebuild the canonical
          // summary without deleting the original chat history.
          console.error("Conversation summary cache could not be persisted:", write.summaryError);
          return -1;
        }
        if (isAutomaticDirectChat && !finalCutoverDecision.canAdvanceCursor) {
          console.error("[memory-projection] Direct Chat archive cursor held:", finalCutoverDecision.outcome);
          return -1;
        }
        archiveStats.acceptedTruthCount += filteredAcceptedClaims.length;
        archiveStats.summaryCount += write.summaryWritten ? 1 : 0;
        archiveStats.rejectedCandidateCount += result.rejectedCandidateCount + suppressedCount;
        totalExtracted += filteredAcceptedClaims.length;
        // A successful empty extraction advances once; failed requests retain the source window.
        const cursorAdvanced = await markArchiveProgress(messagesToCompress[messagesToCompress.length - 1]);
        if (!cursorAdvanced) {
          console.error("Direct chat archive cursor could not be persisted.");
          return -1;
        }
        if (task && !finishMemoryExtractionTask(task, "completed")) return -1;
      }
      lastArchiveFeedbackRef.current = { ...archiveStats };
      if (totalExtracted > 0 && typeof document !== "undefined") {
        document.dispatchEvent(new Event("fanfanji:memory-evidence-updated"));
      }
      return totalExtracted;
    } catch (err: any) {
      console.error("Memory extraction error:", err);
    } finally {
      ownedTasks.forEach((task) => finishMemoryExtractionTask(task, "failed"));
      setIsCompressingMemory(false);
    }
    return -1;
  };

  const callExtractionInFlight=useRef(false);
  useEffect(()=>{
    if(typeof document==="undefined"||!activeDirectScope||activeCharacter?.isGroupChat||activeCharacter?.enableAutoSummary===false||(!settings.apiKey&&!activeCharacter?.characterApi?.enabled))return;
    let stopped=false;
    const resume=async()=>{
      if(stopped||document.visibilityState!=="visible"||callExtractionInFlight.current)return;
      callExtractionInFlight.current=true;
      try{
        const saved=await loadCommittedMessages();if(!saved.valid||stopped)return;
        const record=saved.value.find(message=>message.characterId===activeDirectScope.characterId&&message.relationId===activeDirectScope.relationId
          &&message.conversationId===activeDirectScope.conversationId&&!message.recalledAt&&isCallRecordMarkup(message.content)
          &&parseCallRecord(message.content).status==="completed"&&parseCallRecord(message.content).transcript.some(turn=>turn.content?.trim())
          &&isMemoryExtractionTaskPending(activeDirectScope,[message]));
        if(record)await handleExtractMemories([record],{automatic:true,preserveArchiveCursor:true});
      }catch(error){
        // Persisted extraction tasks retain their failed/running lease and are
        // retried by the bounded queue; never leak a background rejection.
        console.error("Call memory archive retry deferred",error);
      }finally{callExtractionInFlight.current=false;}
    };
    void resume();const timer=setInterval(()=>void resume(),30_000);
    document.addEventListener("visibilitychange",resume);
    return()=>{stopped=true;clearInterval(timer);document.removeEventListener("visibilitychange",resume);};
  },[activeDirectScope?.characterId,activeDirectScope?.userIdentityId,activeDirectScope?.conversationId,activeDirectScope?.relationId,currentChatMessages,settings.apiKey,settings.apiEndpoint,settings.selectedModel]);

  return {
    handleExtractMemories,
    getLastArchiveFeedback: () => lastArchiveFeedbackRef.current,
  };
}
