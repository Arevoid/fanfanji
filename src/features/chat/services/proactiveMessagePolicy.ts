import type { CharacterRelationship } from "../../../domain/relationship/characterRelationship";
import { getLocalDayKey } from "./proactiveVoiceCallPolicy";

export { getLocalDayKey };

/**
 * Caps for scheduler-driven proactive chat messages (catchup / due schedule /
 * agreed follow-up / random). Character-level enableProactiveChat and its
 * time window stay the opt-in; these limits only bound how often an opted-in
 * character may spend API calls initiating contact. Counters live on the
 * relationship record so reopening the app cannot reset them, mirroring the
 * proactive voice-call throttle.
 */
export const DEFAULT_PROACTIVE_MESSAGE_DAILY_LIMIT = 3;
export const DEFAULT_PROACTIVE_MESSAGE_MAX_CONCURRENT = 2;

/** 0 means unlimited; missing/invalid values fall back to the default cap. */
export function resolveProactiveMessageDailyLimit(value: number | undefined | null): number {
  if (value === undefined || value === null || !Number.isFinite(value) || value < 0) {
    return DEFAULT_PROACTIVE_MESSAGE_DAILY_LIMIT;
  }
  return Math.floor(value);
}

/** At least one generation may run; missing/invalid values use the default. */
export function resolveProactiveMessageMaxConcurrent(value: number | undefined | null): number {
  if (value === undefined || value === null || !Number.isFinite(value) || value < 1) {
    return DEFAULT_PROACTIVE_MESSAGE_MAX_CONCURRENT;
  }
  return Math.floor(value);
}

export function getProactiveMessageCountToday(
  relation: Pick<CharacterRelationship, "proactiveMessageDayKey" | "proactiveMessageCount">,
  now: number,
): number {
  return relation.proactiveMessageDayKey === getLocalDayKey(now)
    ? Math.max(0, relation.proactiveMessageCount || 0)
    : 0;
}

export type ProactiveMessageBlockReason = "daily_limit" | "concurrency";

export interface ProactiveMessageDecision {
  allowed: boolean;
  reason?: ProactiveMessageBlockReason;
}

/**
 * Pure gate checked before a proactive trigger is reserved. The agreed
 * follow-up route passes bypassDailyLimit because the user explicitly agreed
 * to be contacted; it still counts toward the day and still respects the
 * concurrency cap so a burst of due follow-ups cannot fan out unbounded.
 */
export function canTriggerProactiveMessage(input: {
  relation: Pick<CharacterRelationship, "proactiveMessageDayKey" | "proactiveMessageCount">;
  now: number;
  dailyLimit: number;
  inFlightCount: number;
  maxConcurrent: number;
  bypassDailyLimit?: boolean;
}): ProactiveMessageDecision {
  const maxConcurrent = resolveProactiveMessageMaxConcurrent(input.maxConcurrent);
  if (Math.max(0, input.inFlightCount) >= maxConcurrent) {
    return { allowed: false, reason: "concurrency" };
  }
  const dailyLimit = resolveProactiveMessageDailyLimit(input.dailyLimit);
  if (!input.bypassDailyLimit && dailyLimit > 0
    && getProactiveMessageCountToday(input.relation, input.now) >= dailyLimit) {
    return { allowed: false, reason: "daily_limit" };
  }
  return { allowed: true };
}

/**
 * Pre-deduct patch merged into the same relationship update that reschedules
 * the next proactive time. The count is spent when the trigger is reserved,
 * so a generation that later fails still consumes the day's quota; refunding
 * on failure would let a persistently failing API retry every pass.
 */
export function createProactiveMessageTriggerPatch(
  relation: Pick<CharacterRelationship, "proactiveMessageDayKey" | "proactiveMessageCount">,
  now: number,
): Pick<CharacterRelationship, "proactiveMessageDayKey" | "proactiveMessageCount" | "lastProactiveMessageAt"> {
  return {
    proactiveMessageDayKey: getLocalDayKey(now),
    proactiveMessageCount: getProactiveMessageCountToday(relation, now) + 1,
    lastProactiveMessageAt: now,
  };
}
