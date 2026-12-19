import type { Character, UserSettings } from "../../../types";
import type { GroupAwarenessAction } from "./groupMemberAwareness";

/**
 * Bounds the per-member private-awareness decision calls made before a group
 * turn (and for imported group stories offline). Each selected member costs
 * one extra API call carrying only that member's private context; requests
 * are never merged across members, so one member's private memory can never
 * leak into another member's request. Unselected members simply get the
 * neutral guidance, exactly as a failed/timed-out decision already does.
 */
export type GroupAwarenessMode = "off" | "limited" | "full";

export const DEFAULT_GROUP_AWARENESS_MODE: GroupAwarenessMode = "limited";
export const DEFAULT_GROUP_AWARENESS_MAX_MEMBERS = 3;
export const GROUP_AWARENESS_CONCURRENCY = 3;

export function resolveGroupAwarenessMode(
  settings: Pick<UserSettings, "groupAwarenessMode"> | undefined | null,
): GroupAwarenessMode {
  const mode = settings?.groupAwarenessMode;
  return mode === "off" || mode === "limited" || mode === "full"
    ? mode
    : DEFAULT_GROUP_AWARENESS_MODE;
}

export function resolveGroupAwarenessMaxMembers(
  settings: Pick<UserSettings, "groupAwarenessMaxMembers"> | undefined | null,
): number {
  const value = settings?.groupAwarenessMaxMembers;
  if (value === undefined || value === null || !Number.isFinite(value) || value < 1) {
    return DEFAULT_GROUP_AWARENESS_MAX_MEMBERS;
  }
  return Math.floor(value);
}

export interface GroupAwarenessCandidate {
  member: Pick<Character, "id" | "name" | "remark">;
  privateContext: string;
}

function isMentioned(candidate: GroupAwarenessCandidate, mentionText: string): boolean {
  if (!mentionText) return false;
  return [candidate.member.name, candidate.member.remark]
    .some((label) => Boolean(label?.trim()) && mentionText.includes(label!.trim()));
}

/**
 * Picks which candidates get a decision call. "off" selects none, "full"
 * selects everyone, "limited" selects at most maxMembers, preferring
 * members mentioned (by name or remark, including @) in the current user
 * message, then those with the most private context at stake. The result
 * keeps the original candidate order so downstream prompt layout is stable.
 */
export function selectGroupAwarenessCandidates<T extends GroupAwarenessCandidate>(
  candidates: readonly T[],
  options: { mode: GroupAwarenessMode; maxMembers: number; mentionText?: string },
): T[] {
  if (options.mode === "off") return [];
  if (options.mode === "full") return [...candidates];
  const maxMembers = Math.max(1, Math.floor(options.maxMembers) || DEFAULT_GROUP_AWARENESS_MAX_MEMBERS);
  if (candidates.length <= maxMembers) return [...candidates];
  const mentionText = options.mentionText || "";
  const ranked = candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((left, right) => {
      const mentionDelta = Number(isMentioned(right.candidate, mentionText))
        - Number(isMentioned(left.candidate, mentionText));
      if (mentionDelta !== 0) return mentionDelta;
      const contextDelta = right.candidate.privateContext.length - left.candidate.privateContext.length;
      if (contextDelta !== 0) return contextDelta;
      return left.index - right.index;
    });
  const selected = new Set(ranked.slice(0, maxMembers).map((entry) => entry.candidate));
  return candidates.filter((candidate) => selected.has(candidate));
}

/**
 * Runs decision calls through a small worker pool instead of serially.
 * Every item settles independently: a throwing/timing-out decision (or an
 * abort before it starts) yields "neutral" for that member only. Results
 * come back in input order regardless of completion order.
 */
export async function runGroupAwarenessPool<T>(
  items: readonly T[],
  decide: (item: T) => Promise<GroupAwarenessAction>,
  options: { concurrency?: number; signal?: AbortSignal } = {},
): Promise<Array<{ item: T; action: GroupAwarenessAction }>> {
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? GROUP_AWARENESS_CONCURRENCY) || 1);
  const results = new Array<{ item: T; action: GroupAwarenessAction }>(items.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      const item = items[index];
      if (options.signal?.aborted) {
        results[index] = { item, action: "neutral" };
        continue;
      }
      try {
        results[index] = { item, action: await decide(item) };
      } catch {
        results[index] = { item, action: "neutral" };
      }
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.allSettled(workers);
  return results;
}
