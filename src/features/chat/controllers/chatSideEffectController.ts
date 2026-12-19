import type { Character, Message, OfflineStory } from "../../../types";
import type { CharacterRelationship } from "../../../domain/relationship/characterRelationship";
import { evaluateMemoryExtractionCheapFilter } from "../../../domain/memory/memoryExtractionCheapFilter";
import { getChatArchiveRoundLimit, requestsPriorityMemory, splitCompletedChatTurns } from "../../../domain/memory/chatArchiveTurns";

export interface ChatReplySideEffectInput {
  userMsg: Message | null;
  currentChatMessages: Message[];
  createdMessages: Message[];
  activeCharacter: Character;
  activeRelationship?: CharacterRelationship;
  relationships: CharacterRelationship[];
  isOffline: boolean;
  activeOfflineStoryId?: string | null;
}

interface AutomaticMemoryExtractionOptions {
  automatic?: boolean;
  /** A second pass for a high-value batch whose first pass returned no facts. */
  retryHighValue?: boolean;
}

interface ArchiveProgressInput {
  activeCharacter: Character;
  activeRelationship?: CharacterRelationship;
  lastMessage: Message;
}

interface ChatSideEffectControllerDependencies {
  offlineStories: OfflineStory[];
  onSaveOfflineStory?: (story: OfflineStory) => void;
  extractMemories: (messages: Message[], options?: AutomaticMemoryExtractionOptions) => Promise<number>;
  onSaveRelationships: (relationships: CharacterRelationship[]) => void;
  updateRelationships?: (update: (previous: CharacterRelationship[]) => CharacterRelationship[]) => void;
  onSaveCharacter: (character: Character) => void;
  /** Prefer a field patch for delayed side effects so stale full snapshots cannot overwrite settings. */
  updateCharacter?: (characterId: string, patch: Partial<Character>) => void | Promise<boolean>;
  /** Persist an archive cursor before the in-memory relationship snapshot is updated. */
  persistArchiveProgress?: (input: ArchiveProgressInput) => boolean | void | Promise<boolean | void>;
  schedule?: (task: () => void | Promise<void>, delayMs: number) => void;
  now?: () => number;
}

type LastReadTimestamps = Record<string, number>;

const AUTO_SUMMARY_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;
const AUTO_SUMMARY_MAX_FAILURE_COOLDOWN_MS = 60 * 60 * 1000;
const autoSummaryInFlight = new Set<string>();
const autoSummaryCooldownUntil = new Map<string, number>();
const autoSummaryFailureCounts = new Map<string, number>();

/** Consecutive automatic-summary failures back off exponentially (5m → 60m cap) instead of retrying at a fixed cadence forever. */
function noteAutoSummaryFailure(scopeKey: string, at: number): void {
  const failures = (autoSummaryFailureCounts.get(scopeKey) || 0) + 1;
  autoSummaryFailureCounts.set(scopeKey, failures);
  const cooldown = Math.min(
    AUTO_SUMMARY_MAX_FAILURE_COOLDOWN_MS,
    AUTO_SUMMARY_FAILURE_COOLDOWN_MS * 2 ** (failures - 1),
  );
  autoSummaryCooldownUntil.set(scopeKey, at + cooldown);
}

function clearAutoSummaryFailure(scopeKey: string): void {
  autoSummaryCooldownUntil.delete(scopeKey);
  autoSummaryFailureCounts.delete(scopeKey);
}

/**
 * Reply-completion side effects. The controller deliberately receives the
 * existing Memory extraction entry point so the algorithm and persistence
 * format remain unchanged.
 */
export function createChatSideEffectController(dependencies: ChatSideEffectControllerDependencies) {
  const schedule = dependencies.schedule || ((task, delayMs) => {
    setTimeout(() => {
      void task();
    }, delayMs);
  });
  const now = dependencies.now || (() => Date.now());
  const saveRelationships = (
    base: CharacterRelationship[],
    update: (previous: CharacterRelationship[]) => CharacterRelationship[],
  ) => {
    if (dependencies.updateRelationships) {
      dependencies.updateRelationships(update);
      return;
    }
    dependencies.onSaveRelationships(update(base));
  };

  return {
    afterReplySuccess(input: ChatReplySideEffectInput): void {
      if (input.isOffline) {
        if (input.activeOfflineStoryId && dependencies.onSaveOfflineStory) {
          const targetStory = dependencies.offlineStories.find((story) => story.id === input.activeOfflineStoryId);
          if (targetStory) {
            dependencies.onSaveOfflineStory({
              ...targetStory,
              messages: [...targetStory.messages, ...input.createdMessages],
              updatedAt: now(),
            });
          }
        }
        return;
      }

        const configuredRounds = input.activeCharacter.summaryTriggerRound;
        const extractIntervalRounds = getChatArchiveRoundLimit(configuredRounds);
        const currentMessages = input.userMsg
          ? [...input.currentChatMessages, input.userMsg, ...input.createdMessages]
          : [...input.currentChatMessages, ...input.createdMessages];

        let eligibleMessages = currentMessages;
        if (input.activeRelationship?.lastImmediateSummaryMsgId) {
          const summaryIndex = currentMessages.findIndex(
            (message) => message.id === input.activeRelationship?.lastImmediateSummaryMsgId,
          );
          if (summaryIndex !== -1) {
            eligibleMessages = currentMessages.slice(summaryIndex + 1);
          }
        }

        const completedTurns = splitCompletedChatTurns(eligibleMessages);
        const priorityRequested = !input.activeCharacter.isGroupChat && Boolean(input.activeRelationship)
          && requestsPriorityMemory(input.userMsg) && input.createdMessages.some(message => message.sender === "character");
        // enableAutoSummary === false is a real off switch: no automatic
        // extraction (including priority "remember this" triggers). Manual
        // immediate summary does not go through this controller.
        if (input.activeCharacter.enableAutoSummary !== false
          && (completedTurns.length >= extractIntervalRounds || priorityRequested)) {
          const summaryScopeKey = input.activeRelationship?.id || input.activeCharacter.id;
          // Normal Direct Chat is the only production consumer in this stage.
          // Group, Offline, and relationship-less paths keep their existing
          // extraction lifecycle unchanged.
          if (!autoSummaryInFlight.has(summaryScopeKey)
            && !input.activeCharacter.isGroupChat && input.activeRelationship) {
            let cheapFilter: ReturnType<typeof evaluateMemoryExtractionCheapFilter>;
            try {
              cheapFilter = evaluateMemoryExtractionCheapFilter(eligibleMessages);
            } catch {
              // A filter defect must never become a memory false negative.
              cheapFilter = { decision: "extract", reason: "uncertain" };
            }
            if (cheapFilter.decision === "skip") {
              const lastMessage = eligibleMessages[eligibleMessages.length - 1];
              clearAutoSummaryFailure(summaryScopeKey);
              if (lastMessage) {
                const persistResult = dependencies.persistArchiveProgress?.({
                  activeCharacter: input.activeCharacter,
                  activeRelationship: input.activeRelationship,
                  lastMessage,
                });
                if (persistResult && typeof (persistResult as Promise<unknown>).then === "function") {
                  void (persistResult as Promise<unknown>).catch((error) => {
                    console.warn("Automatic memory archive cursor persistence failed:", error);
                  });
                } else if (persistResult !== false && !dependencies.persistArchiveProgress) {
                  saveRelationships(input.relationships, (previous) => previous.map((relation) => relation.id === input.activeRelationship?.id
                    ? { ...relation, lastImmediateSummaryMsgId: lastMessage.id, updatedAt: now() }
                    : relation));
                }
              }
              return;
            }
          }
          const currentTime = now();
          const cooldownUntil = autoSummaryCooldownUntil.get(summaryScopeKey) || 0;
          if (!autoSummaryInFlight.has(summaryScopeKey) && currentTime >= cooldownUntil) {
            // Mark this scope before scheduling. The controller can be
            // recreated by React between replies, so this guard intentionally
            // lives at module scope and prevents duplicate hidden requests.
            autoSummaryInFlight.add(summaryScopeKey);
            schedule(async () => {
              try {
                const count = await dependencies.extractMemories(eligibleMessages, { automatic: true });
                // Empty results never purchase a second attempt. Sources remain available.
                // The extraction entry point owns the cursor because it can
                // verify canonical/summary persistence. Do not advance it a
                // second time here: doing so could hide a failed cursor write
                // behind a successful React state update.
                if (count >= 0) {
                  clearAutoSummaryFailure(summaryScopeKey);
                } else {
                  // A failed background request must not be replayed on every
                  // following chat turn. Manual extraction is unaffected.
                  noteAutoSummaryFailure(summaryScopeKey, now());
                }
              } catch (error) {
                noteAutoSummaryFailure(summaryScopeKey, now());
                console.warn("Automatic memory extraction skipped after an API failure:", error instanceof Error ? error.message : error);
              } finally {
                autoSummaryInFlight.delete(summaryScopeKey);
              }
            }, 200);
          }
        }
      if (input.activeCharacter.album && input.activeCharacter.album.length > 0) {
        const needsCover = !input.activeCharacter.momentsCover;
        const shouldChangeCover = needsCover || Math.random() < 0.35;
        if (shouldChangeCover) {
          const albumList = input.activeCharacter.album;
          const selectedCover = albumList[Math.floor(Math.random() * albumList.length)];
          if (selectedCover !== input.activeCharacter.momentsCover) {
            if (dependencies.updateCharacter) {
              void dependencies.updateCharacter(input.activeCharacter.id, { momentsCover: selectedCover });
            } else {
              dependencies.onSaveCharacter({
                ...input.activeCharacter,
                momentsCover: selectedCover,
              });
            }
          }
        }
      }
    },
  };
}

export function markChatInitiated(previous: string[], chatKey: string): string[] {
  return previous.includes(chatKey) ? previous : [...previous, chatKey];
}

export function markChatRead(
  previous: LastReadTimestamps,
  chatKey: string,
  timestamp: number,
): LastReadTimestamps {
  return { ...previous, [chatKey]: timestamp };
}

export function touchRelationshipSession(
  relationships: CharacterRelationship[],
  relationId: string,
  timestamp: number,
): CharacterRelationship[] {
  return relationships.map((relation) => relation.id === relationId
    ? { ...relation, lastActiveTime: timestamp, updatedAt: timestamp }
    : relation);
}
