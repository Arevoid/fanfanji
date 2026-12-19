import { buildModelDirectIdentity, modelDirectProfile, resolveChatIdentityMode } from "../../../domain/prompt/modelDirectIdentity";
import type { apiChat } from "../../../utils/apiHelper";
import type { Character, Message, UserSettings, WorldBookEntry } from "../../../types";
import type { CharacterRelationship } from "../../../domain/relationship/characterRelationship";
import { requestAiReply } from "./aiReplyService";
import { createGroupCharacterMessage } from "./messageFactory";
import { containsNonChineseText } from "../../../utils/textLanguage";
import { normalizeVoiceTranslation } from "./voiceMessageContent";
import { sanitizeCharacterActionText } from "./characterActionProtocol";
import { cleanAiReplyText, normalizePaymentMarkup } from "./messageParser";
import { suppressCharacterEmoji } from "./characterEmojiPolicy";
import { matchGroupReplyMembers, parseGroupReplies } from "./groupReplyParser";
import type { AiChatRequest } from "./chatServiceTypes";
import { serializeMessageContentForPrompt } from "../prompts/messagePromptSerializer";
import { buildWorldBookSystemBlocks } from "../../../utils/worldBook";
import { buildGroupMemberPrivateContext, type GroupMemberPrivateContextInput } from "../prompts/groupMemberPrivateContext";
import { buildGroupChatSystemInstruction, buildGroupChatTaskMessage } from "../prompts/chatPromptBuilders";
import { createLocalInnerVoiceFallback, INLINE_GROUP_INNER_VOICE_INSTRUCTION, parseGroupTurnResponse } from "./chatTurnResponseProtocol";
import type { InlineInnerVoicePayload } from "./chatTurnResponseProtocol";
import { DEFAULT_CHAT_CONTEXT_MEMORY_LIMIT, MAX_CHAT_CONTEXT_MEMORY_LIMIT } from "./chatMemoryRetrievalSettings";
import { buildWorldBookScanText } from "../../../domain/worldbook/worldBookTriggerScan";
import { publicGroupAwarenessGuidance, type GroupAwarenessAction, type GroupAwarenessInput } from "./groupMemberAwareness";
import {
  resolveGroupAwarenessMaxMembers,
  resolveGroupAwarenessMode,
  runGroupAwarenessPool,
  selectGroupAwarenessCandidates,
} from "./groupAwarenessPolicy";

export type GroupChatTurnGenerator = (input: {
  prompt: {
    scenario: "group-chat";
    message: string;
    history: [];
    systemInstruction: string;
    imageDataUrl?: string;
    historyInjections: ReturnType<typeof buildWorldBookSystemBlocks>["at_depth"];
  };
  settings: UserSettings;
  members: readonly Character[];
  groupId: string;
  disableBracketActions: boolean;
  createId: (index: number) => string;
  currentTime: () => number;
  signal?: AbortSignal;
}) => Promise<{ messages: Message[]; members: Character[]; innerVoices?: Array<{ message: Message; member: Character; content: InlineInnerVoicePayload }> }>;

export function buildGroupChatHistoryContext(input: {
  sourceMessages: readonly Message[];
  groupMembers: readonly Character[];
  userName: string;
  contextMemoryLimit?: number;
  scanMessage?: Message | null;
}): { messages: Message[]; historyText: string; scanText: string } {
  const uniqueMessages = new Map<string, Message>();
  input.sourceMessages.forEach((message) => {
    if (message) uniqueMessages.set(message.id, message);
  });
  const finalMessages = Array.from(uniqueMessages.values()).sort((left, right) => left.timestamp - right.timestamp);
  const limit = Math.min(MAX_CHAT_CONTEXT_MEMORY_LIMIT, input.contextMemoryLimit !== undefined ? input.contextMemoryLimit : DEFAULT_CHAT_CONTEXT_MEMORY_LIMIT);
  const messages = finalMessages.slice(-limit);
  const historyText = messages.map((message) => {
    const senderCharacter = message.sender === "character"
      ? input.groupMembers.find((character) => character.id === message.senderId)
      : undefined;
    const senderName = message.sender === "user"
      ? input.userName
      : senderCharacter ? (senderCharacter.remark || senderCharacter.name) : (message.senderId || "成员");
    const content = serializeMessageContentForPrompt(message, {
      mode: "history",
      userName: input.userName,
      characterName: senderName,
    });
    return message.sender === "user"
      ? `${input.userName} (机主): ${content}`
      : `${senderName}: ${content}`;
  }).join("\n");
  const scanText = buildWorldBookScanText(
    input.scanMessage ? serializeMessageContentForPrompt(input.scanMessage, { mode: "current", userName: input.userName }) : "",
    messages.map((message) => serializeMessageContentForPrompt(message, { mode: "history", userName: input.userName })),
  );
  return { messages, historyText, scanText };
}

export function buildGroupMemberPromptContexts(input: {
  truthContextByMemberId?: ReadonlyMap<string,string>;
  groupId?: string;
  groupMembers: readonly Character[];
  worldBookEntries: WorldBookEntry[];
  scanText: string;
  groupWorldBookBlocks: ReturnType<typeof buildWorldBookSystemBlocks>;
  characters: readonly Character[];
  relationships: readonly CharacterRelationship[];
  activeIdentityId: string;
  claims: GroupMemberPrivateContextInput["claims"];
  summaries: GroupMemberPrivateContextInput["summaries"];
  corrections: GroupMemberPrivateContextInput["corrections"];
  recallLimit: number;
  userName: string;
}): {
  groupAtDepthInjections: Map<string, ReturnType<typeof buildWorldBookSystemBlocks>["at_depth"][number]>;
  memberAtDepthInjections: Map<string, ReturnType<typeof buildWorldBookSystemBlocks>["at_depth"]>;
  privateContextByMemberId: Map<string, string>;
  publicMemberDefinitions: string[];
} {
  const groupAtDepthInjections = new Map(input.groupWorldBookBlocks.at_depth.map((entry) => [entry.sourceId, entry]));
  const memberAtDepthInjections = new Map<string, ReturnType<typeof buildWorldBookSystemBlocks>["at_depth"]>();
  const includedWorldBookEntryIds = new Set(input.groupWorldBookBlocks.allTriggered.map((entry) => entry.id));
  const privateContextByMemberId = new Map<string, string>();
  const publicMemberDefinitions = input.groupMembers.map((member, index) => {
    const memberWorldBookBlocks = buildWorldBookSystemBlocks(input.worldBookEntries, member.id, input.scanText, {
      scenario: "group",
      characterId: member.id,
    });
    memberAtDepthInjections.set(member.id, memberWorldBookBlocks.at_depth);
    const memberOnlyWorldBook = memberWorldBookBlocks.allTriggered
      .filter((entry) => !input.groupWorldBookBlocks.allTriggered.some((shared) => shared.id === entry.id));
    const privateContext = buildGroupMemberPrivateContext({
      truthContext: input.truthContextByMemberId?.get(member.id),
      mentionChannel: input.groupId ? `group:${input.groupId}` : undefined,
      member,
      characters: input.characters,
      relationships: input.relationships,
      activeIdentityId: input.activeIdentityId,
      claims: input.claims,
      summaries: input.summaries,
      corrections: input.corrections,
      queryText: input.scanText,
      limit: input.recallLimit,
      alreadyPromptedTexts: input.scanText ? [input.scanText] : [],
    });
    const memberWorldBookText = memberOnlyWorldBook.length
      ? `\n- 该角色专属世界书背景/日程/时间线设定:\n${memberOnlyWorldBook.map((entry) => `【设定 - ${entry.title}】\n${entry.content}`).join("\n\n")}`
      : "";
    if (privateContext || memberWorldBookText) privateContextByMemberId.set(member.id, `${privateContext}${memberWorldBookText}`);
    if(resolveChatIdentityMode(member)==="model-direct")return `[群聊成员 ${index+1}: ${member.name}]\n${buildModelDirectIdentity(modelDirectProfile(member))}`;
    return `[群聊成员 ${index + 1}: ${member.name}]
- 角色人设/性格: ${member.personality}
- 与机主(${input.userName})的关系: 根据人设及世界观设定
`;
  });
  return { groupAtDepthInjections, memberAtDepthInjections, privateContextByMemberId, publicMemberDefinitions };
}

export async function generateIsolatedGroupChatReplies(input: {
  decideMemberAwareness?: (input: GroupAwarenessInput) => Promise<GroupAwarenessAction>;
  /** Current user message text; mentioned members win limited-mode slots. */
  awarenessMentionText?: string;
  userName: string;
  userBio?: string;
  groupName: string;
  groupId: string;
  settings: UserSettings;
  groupMembers: readonly Character[];
  worldBookEntries: WorldBookEntry[];
  groupWorldBookBlocks: ReturnType<typeof buildWorldBookSystemBlocks>;
  groupWorldContext: string;
  historyText: string;
  imageDataUrl?: string;
  hasUserMessage: boolean;
  groupAtDepthInjections: Map<string, ReturnType<typeof buildWorldBookSystemBlocks>["at_depth"][number]>;
  memberAtDepthInjections: Map<string, ReturnType<typeof buildWorldBookSystemBlocks>["at_depth"]>;
  privateContextByMemberId: Map<string, string>;
  publicMemberDefinitions: string[];
  disableBracketActions: boolean;
  generateTurn: GroupChatTurnGenerator;
  createRouteId: () => string;
  createReplyId: () => string;
  currentTime: () => number;
  signal?: AbortSignal;
}): Promise<{ messages: Message[]; members: Character[]; innerVoices?: Array<{ message: Message; member: Character; content: InlineInnerVoicePayload }> } | null> {
  // One request is intentionally used for the whole public group turn. Sending
  // one request per member was expensive and also made the first-turn delivery
  // look stuck while several sequential calls were in flight. Private member
  // contexts are not merged here: doing so would expose one member's private
  // memory to another member in the same model request.
  const awareness = new Map<string, GroupAwarenessAction>();
  if (input.decideMemberAwareness) {
    if (input.signal?.aborted) return null;
    // Mode-gated and capped: each selected member still gets its own
    // isolated decision call (never merged, so private context cannot leak
    // across members), now through a small pool instead of serially.
    // Unselected members fall through to neutral guidance below.
    const decideMemberAwareness = input.decideMemberAwareness;
    const candidates = input.groupMembers
      .filter((record) => input.privateContextByMemberId.has(record.id))
      .map((member) => ({ member, privateContext: input.privateContextByMemberId.get(member.id)! }));
    const selected = selectGroupAwarenessCandidates(candidates, {
      mode: resolveGroupAwarenessMode(input.settings),
      maxMembers: resolveGroupAwarenessMaxMembers(input.settings),
      mentionText: input.awarenessMentionText,
    });
    const decisions = await runGroupAwarenessPool(selected, ({ member, privateContext }) =>
      decideMemberAwareness({
        member, privateContext,
        publicHistory: input.historyText, groupId: input.groupId, settings: input.settings, signal: input.signal,
      }), { signal: input.signal });
    decisions.forEach(({ item, action }) => awareness.set(item.member.id, action));
    if (input.signal?.aborted) return null;
  }
  const result = await input.generateTurn({
    prompt: {
      scenario: "group-chat",
      message: `${buildGroupChatTaskMessage(input.historyText, input.hasUserMessage)}\n\n【群聊本轮回复】本轮至少让 1 位成员实际发言；每位成员最多发送 6 条独立短消息，不限制整轮总消息数。请根据群成员各自的人设、关系、上下文剧情、时间状态和当前话题自然判断哪些成员发言、各发几条，不能固定为 3 人，也不能返回空回复。每条回复必须以 [SENDER_NAME: 角色原名] 开头；同一成员的每条消息都必须重复自己的发送者标签。不得替其他成员发言，不得输出群外角色。若上下文中存在红包，必须先为每个成员独立判断 redPacketAction，再决定是否生成可见发言：claim_and_reply=先领取并发言，claim_silent=先领取但潜水不发言，decline_and_reply=不领取但发言，silent=不领取且不发言。领取动作必须基于红包对象、专属限制、角色人设和当前剧情判断，不能因为“快点领/不许领/别领”等话术误触发。红包可以跨越多轮对话继续存在：如果历史中有尚未领取且仍未过期的红包，成员可以本轮先和其他人聊天后再领取，也可以隔几轮看到后再领取；不要因为中间出现了其他消息就忽略它。${input.imageDataUrl ? `\n【群聊用户图片留存判断】每位成员都可以根据自己的性格、关系和图片内容，自主判断是否值得保存到自己的私人相册。不要每张都保存，只有少数确实重要或有纪念意义的图片才保存。决定保存的成员请在自己的回复末尾单独输出内部标记 [[SAVE_USER_IMAGE]]；系统会隐藏该标记，未决定保存就不要输出。` : ""}${INLINE_GROUP_INNER_VOICE_INSTRUCTION}${input.groupMembers.some((member) => member.enableAutoTranslate) ? "\n群内开启了全部翻译的成员必须同时提供 translation 字段，并保持对应回复的气泡结构。" : ""}`,
      history: [],
      ...(input.imageDataUrl ? { imageDataUrl: input.imageDataUrl } : {}),
      systemInstruction: buildGroupChatSystemInstruction({
        userName: input.userName,
        userBio: input.userBio,
        groupName: input.groupName,
        worldContext: input.groupWorldContext,
        memberDefinitions: input.publicMemberDefinitions.map((definition, index) => `${definition}\n本轮表达方式：${publicGroupAwarenessGuidance(awareness.get(input.groupMembers[index]?.id) || "neutral")}`).join("\n\n"),
      }),
      historyInjections: [...input.groupAtDepthInjections.values()],
    },
    settings: input.settings,
    members: input.groupMembers,
    groupId: input.groupId,
    disableBracketActions: input.disableBracketActions,
    createId: input.createRouteId,
    currentTime: input.currentTime,
    signal: input.signal,
  });
  if (input.signal?.aborted) return null;
  return result;
}

export async function generateGroupReplyCandidates(input: {
  requestAi: typeof apiChat;
  request: AiChatRequest;
  members: readonly Character[];
  groupId: string;
  disableBracketActions: boolean;
  createId: (index: number) => string;
  currentTime: () => number;
}): Promise<{ messages: Message[]; members: Character[]; innerVoices?: Array<{ message: Message; member: Character; content: InlineInnerVoicePayload }> }> {
  const data = await requestAiReply(input.requestAi, input.request);
  if (!data?.text) return { messages: [], members: [] };
  const structured = parseGroupTurnResponse(data.text);
  const rawReplies = structured
    ? structured.map((reply) => ({ charName: reply.sender, content: reply.content }))
    : parseGroupReplies(data.text);
  const matched = matchGroupReplyMembers(rawReplies, input.members);
  const valid = matched.map((item) => ({
    ...item,
    // Match by the original reply index, not sender name: a member may send
    // several bubbles in one turn, each with a different inner voice/action.
    structuredReply: structured?.[item.index],
    content: normalizePaymentMarkup(suppressCharacterEmoji(cleanAiReplyText(sanitizeCharacterActionText(item.reply.content.trim()), input.disableBracketActions, resolveChatIdentityMode(item.member)==="model-direct"))),
  })).filter((item) => Boolean(item.content) || item.structuredReply?.redPacketAction === "claim_silent" || item.structuredReply?.redPacketAction === "silent");
  const messages = valid.map((item) => createGroupCharacterMessage({
    id: input.createId(item.index), characterId: input.groupId, senderId: item.member.id,
    conversationId: `group:${input.groupId}`,
    content: item.content, timestamp: input.currentTime(),
    translation: containsNonChineseText(item.content)
      ? normalizeVoiceTranslation(item.structuredReply?.translation ? sanitizeCharacterActionText(item.structuredReply.translation) : undefined)
      : undefined,
    redPacketAction: item.structuredReply?.redPacketAction,
  }));
  const innerVoices: Array<{ message: Message; member: Character; content: InlineInnerVoicePayload }> = [];
  for (const [index, item] of valid.entries()) {
    const message = messages[index];
    if (!message || !item.content || message.redPacketAction === "claim_silent" || message.redPacketAction === "silent") continue;
    // One group response covers every visible member bubble. Missing inline
    // voices use the zero-token fallback instead of extra per-member calls.
    const content = item.structuredReply?.innerVoice || createLocalInnerVoiceFallback();
    if (content) innerVoices.push({ message, member: item.member, content });
  }
  return {
    members: valid.map((item) => item.member),
    messages,
    innerVoices,
  };
}
