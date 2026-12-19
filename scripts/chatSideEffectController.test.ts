import { strict as assert } from "node:assert";
import type { Character, Message, OfflineStory } from "../src/types";
import type { CharacterRelationship } from "../src/domain/relationship/characterRelationship";
import {
  createChatSideEffectController,
  markChatInitiated,
  markChatRead,
  touchRelationshipSession,
} from "../src/features/chat/controllers/chatSideEffectController";

const userMessage = {
  id: "user-1",
  characterId: "character-1",
  sender: "user",
  content: "hello",
  timestamp: 1,
} as Message;
const assistantMessage = {
  id: "assistant-1",
  characterId: "character-1",
  sender: "character",
  content: "hi",
  timestamp: 2,
} as Message;
const character = {
  id: "character-1",
  enableAutoSummary: true,
  summaryTriggerRound: 10,
  album: [],
} as Character;
const relationship = {
  id: "relation-1",
  lastImmediateSummaryMsgId: undefined,
} as CharacterRelationship;
const relationships = [relationship];
const previousMessages = Array.from({ length: 18 }, (_, index) => ({
  ...userMessage,
  id: `history-${index}`,
  sender: index % 2 === 0 ? "user" : "character",
  timestamp: index + 10,
})) as Message[];

const scheduled: Array<() => void | Promise<void>> = [];
let savedOfflineStory: OfflineStory | undefined;
let extractedMessages: Message[] = [];
let extractionOptions: { automatic?: boolean; retryHighValue?: boolean } | undefined;
let savedRelationships: CharacterRelationship[] = [];
const offlineStory = {
  id: "offline-1",
  messages: [userMessage],
} as OfflineStory;

const controller = createChatSideEffectController({
  offlineStories: [offlineStory],
  onSaveOfflineStory: (story) => {
    savedOfflineStory = story;
  },
  extractMemories: async (messages, options) => {
    extractedMessages = messages;
    extractionOptions = options;
    return 1;
  },
  onSaveRelationships: (nextRelationships) => {
    savedRelationships = nextRelationships;
  },
  onSaveCharacter: () => undefined,
  schedule: (task) => {
    scheduled.push(task);
  },
  now: () => 42,
});

controller.afterReplySuccess({
  userMsg: userMessage,
  currentChatMessages: previousMessages,
  createdMessages: [assistantMessage],
  activeCharacter: character,
  activeRelationship: relationship,
  relationships,
  isOffline: true,
  activeOfflineStoryId: "offline-1",
});
assert.equal(savedOfflineStory?.messages.length, 2);
assert.equal(savedOfflineStory?.updatedAt, 42);

controller.afterReplySuccess({
  userMsg: userMessage,
  currentChatMessages: previousMessages,
  createdMessages: [assistantMessage],
  activeCharacter: character,
  activeRelationship: relationship,
  relationships,
  isOffline: false,
});
assert.equal(scheduled.length, 1);
await scheduled[0]();
assert.equal(extractedMessages.length, 20);
assert.deepEqual(extractedMessages.slice(-2).map((message) => message.id), ["user-1", "assistant-1"]);
assert.equal(extractionOptions?.automatic, true, "automatic archive must preserve its invocation kind");
assert.equal(savedRelationships[0]?.lastImmediateSummaryMsgId, undefined, "archive cursor belongs to the extraction writer");

const retryScheduled: Array<() => void | Promise<void>> = [];
let retryCalls = 0;
const retryOptions: Array<{ automatic?: boolean; retryHighValue?: boolean } | undefined> = [];
const retryRelationship = { id: "relation-retry", lastImmediateSummaryMsgId: undefined } as CharacterRelationship;
const retryController = createChatSideEffectController({
  offlineStories: [],
  extractMemories: async (_messages, options) => {
    retryCalls += 1;
    retryOptions.push(options);
    return 0;
  },
  onSaveRelationships: () => undefined,
  onSaveCharacter: () => undefined,
  schedule: (task) => { retryScheduled.push(task); },
  now: () => 80,
});
retryController.afterReplySuccess({
  userMsg: { ...userMessage, content: "我们约定明天见面" },
  currentChatMessages: previousMessages,
  createdMessages: [assistantMessage],
  activeCharacter: { ...character, id: "character-retry" } as Character,
  activeRelationship: retryRelationship,
  relationships: [retryRelationship],
  isOffline: false,
});
await retryScheduled[0]();
assert.equal(retryCalls, 1, "an empty extraction must not silently purchase a second request");
assert.equal(retryOptions.length, 1);

const duplicateScheduled: Array<() => void | Promise<void>> = [];
let duplicateCalls = 0;
const duplicateRelationship = { id: "relation-duplicate", lastImmediateSummaryMsgId: undefined } as CharacterRelationship;
const duplicateController = createChatSideEffectController({
  offlineStories: [],
  extractMemories: async () => { duplicateCalls += 1; return 0; },
  onSaveRelationships: () => undefined,
  onSaveCharacter: () => undefined,
  schedule: (task) => { duplicateScheduled.push(task); },
  now: () => 100,
});
const duplicateInput = {
  userMsg: userMessage,
  currentChatMessages: previousMessages,
  createdMessages: [assistantMessage],
  activeCharacter: { ...character, id: "character-duplicate" } as Character,
  activeRelationship: duplicateRelationship,
  relationships: [duplicateRelationship],
  isOffline: false,
};
duplicateController.afterReplySuccess(duplicateInput);
duplicateController.afterReplySuccess(duplicateInput);
assert.equal(duplicateScheduled.length, 1, "同一关系的自动归档不能重复排队");
await duplicateScheduled[0]();
assert.equal(duplicateCalls, 1);

const cooldownScheduled: Array<() => void | Promise<void>> = [];
let cooldownCalls = 0;
const cooldownRelationship = { id: "relation-cooldown", lastImmediateSummaryMsgId: undefined } as CharacterRelationship;
const cooldownController = createChatSideEffectController({
  offlineStories: [],
  extractMemories: async () => { cooldownCalls += 1; return -1; },
  onSaveRelationships: () => undefined,
  onSaveCharacter: () => undefined,
  schedule: (task) => { cooldownScheduled.push(task); },
  now: () => 200,
});
const cooldownInput = { ...duplicateInput, activeRelationship: cooldownRelationship, relationships: [cooldownRelationship] };
cooldownController.afterReplySuccess(cooldownInput);
await cooldownScheduled[0]();
cooldownController.afterReplySuccess(cooldownInput);
assert.equal(cooldownScheduled.length, 1, "自动归档失败后应进入冷却，不能每条消息重试");
assert.equal(cooldownCalls, 1);

// enableAutoSummary === false must really disable automatic extraction.
const disabledScheduled: Array<() => void | Promise<void>> = [];
let disabledCalls = 0;
const disabledRelationship = { id: "relation-disabled", lastImmediateSummaryMsgId: undefined } as CharacterRelationship;
const disabledController = createChatSideEffectController({
  offlineStories: [],
  extractMemories: async () => { disabledCalls += 1; return 0; },
  onSaveRelationships: () => undefined,
  onSaveCharacter: () => undefined,
  schedule: (task) => { disabledScheduled.push(task); },
  now: () => 300,
});
disabledController.afterReplySuccess({
  ...duplicateInput,
  userMsg: { ...userMessage, content: "请记住这件事" },
  activeCharacter: { ...character, id: "character-disabled", enableAutoSummary: false } as Character,
  activeRelationship: disabledRelationship,
  relationships: [disabledRelationship],
});
assert.equal(disabledScheduled.length, 0, "关闭自动总结后不应排队自动归档（含请记住触发）");
assert.equal(disabledCalls, 0);

assert.deepEqual(markChatInitiated([], "chat-1"), ["chat-1"]);
assert.deepEqual(markChatInitiated(["chat-1"], "chat-1"), ["chat-1"]);
assert.deepEqual(markChatRead({}, "chat-1", 10), { "chat-1": 10 });
assert.equal(touchRelationshipSession(relationships, "relation-1", 11)[0]?.lastActiveTime, 11);

console.log("Chat side effect controller: 8 fixed acceptance checks passed");
