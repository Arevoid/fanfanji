import type { Message } from "../../types";

/** A turn may contain consecutive user inputs and any number of reply bubbles. */
export function splitCompletedChatTurns(messages: readonly Message[]): Message[][] {
  const turns: Message[][] = [];
  let pending: Message[] = [];
  let hasUser = false;
  let hasReply = false;
  for (const message of messages) {
    const conversational = !message.callId && !message.isNarration && !message.isImportedContext
      && !message.recalledAt && !message.isOffline && !(typeof message.content==="string"&&message.content.startsWith("[通话记录]|"));
    if (conversational && message.sender === "user" && hasReply) {
      turns.push(pending);
      pending = [];
      hasUser = false;
      hasReply = false;
    }
    pending.push(message);
    if (!conversational) continue;
    if (message.sender === "user") hasUser = true;
    else if (hasUser) hasReply = true;
  }
  // An unanswered input is kept for the next successful reply, never marked archived.
  if (hasReply) turns.push(pending);
  return turns;
}

export const DEFAULT_CHAT_ARCHIVE_ROUNDS = 50;

export function getChatArchiveRoundLimit(rounds?: number): number {
  return Number.isFinite(rounds) ? Math.min(100, Math.max(10, Math.round(rounds!))) : DEFAULT_CHAT_ARCHIVE_ROUNDS;
}

/**
 * When the archive-cursor message itself is removed, continue from the
 * nearest surviving message before it (same relation when known) instead of
 * clearing the cursor and re-summarizing the whole history. Returns the
 * unchanged cursor when it survives, or undefined when nothing before the
 * removed cursor survives (the next segment then starts at the beginning of
 * what remains, which is after the removed cursor).
 */
export function resolveArchiveCursorAfterRemoval(
  messagesBefore: readonly Message[],
  removedMessageIds: ReadonlySet<string>,
  cursorMessageId?: string,
): string | undefined {
  if (!cursorMessageId || !removedMessageIds.has(cursorMessageId)) return cursorMessageId;
  const cursorIndex = messagesBefore.findIndex((message) => message.id === cursorMessageId);
  if (cursorIndex === -1) return cursorMessageId;
  const relationId = messagesBefore[cursorIndex].relationId;
  for (let index = cursorIndex - 1; index >= 0; index -= 1) {
    const candidate = messagesBefore[index];
    if (removedMessageIds.has(candidate.id)) continue;
    if (relationId && candidate.relationId !== relationId) continue;
    return candidate.id;
  }
  return undefined;
}

/**
 * Immediate (manual) summary segment: the first `rounds` completed turns
 * after the archive cursor, never the most recent turns. This keeps manual
 * summaries from re-burning already archived content and from jumping the
 * cursor past an unarchived middle segment. A missing cursor (legacy data)
 * starts from the beginning of the loaded scope for the same reason.
 */
export function selectImmediateSummarySegment(
  messages: readonly Message[],
  cursorMessageId: string | undefined,
  rounds: number,
): Message[] {
  const cursorIndex = cursorMessageId
    ? messages.findIndex((message) => message.id === cursorMessageId)
    : -1;
  const unarchived = cursorIndex === -1 ? messages : messages.slice(cursorIndex + 1);
  const safeRounds = Math.max(1, Math.floor(rounds) || 1);
  const turns = splitCompletedChatTurns(unarchived);
  if (turns.length > 0) return turns.slice(0, safeRounds).flat();
  return unarchived.slice(0, safeRounds * 2);
}

export function splitChatArchiveTurnBatches(messages: readonly Message[], rounds: number): Message[][] {
  const turns = splitCompletedChatTurns(messages);
  const batches: Message[][] = [];
  const size = Math.max(1, Math.floor(rounds));
  for (let index = 0; index < turns.length; index += size) batches.push(turns.slice(index, index + size).flat());
  return batches;
}

/** Scheduling hint only. The extractor must still assess evidence and value. */
export function requestsPriorityMemory(message?: Message | null): boolean {
  return Boolean(message && message.sender === "user" && !message.recalledAt && !message.callId
    && /(?:请你记住|请记住|帮我记住|替我记住|别忘(?:了|记)?|不要忘(?:了|记)?|这件事.{0,8}记住|remember\s+(?:this|that)|please\s+remember)/iu.test(message.content)
    && !/(?:不要|不用|不必|别).{0,5}记住|(?:do\s*not|don't|no\s*need\s*to)\s+remember/iu.test(message.content));
}
