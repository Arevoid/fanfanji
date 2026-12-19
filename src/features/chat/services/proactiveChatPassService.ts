import type { Character, Message } from "../../../types";
import type { CharacterRelationship } from "../../../domain/relationship/characterRelationship";
import { resolveCanonicalCharacterId } from "../../../domain/character/characterIdentity";
import { getScheduledContactTime } from "./chatTime";
import {
  canTriggerProactiveMessage,
  createProactiveMessageTriggerPatch,
  getLocalDayKey,
  getProactiveMessageCountToday,
  resolveProactiveMessageDailyLimit,
  resolveProactiveMessageMaxConcurrent,
  type ProactiveMessageBlockReason,
} from "./proactiveMessagePolicy";

interface ProactiveChatPassDependencies {
  relationships: readonly CharacterRelationship[];
  characters: readonly Character[];
  messages: readonly Message[];
  settingsName: string;
  isOfflineStoryActiveFor: (relationId: string) => boolean;
  processedCatchups: Set<string>;
  scheduleNextProactiveMessage: (character: Character) => number;
  updateRelationshipSession: (relationId: string, patch: Partial<CharacterRelationship>) => void;
  triggerProactiveFor: (relationId: string, customTaskText?: string, backdateTimestamp?: number) => void | Promise<void>;
  checkAndTriggerCharacterMoments: () => void | Promise<void>;
  runRelationshipNetworkNpcAutomationPass?: () => void | Promise<void>;
  /** Per-character daily cap; 0 = unlimited. Missing uses the policy default. */
  proactiveMessageDailyLimit?: number;
  /** Max simultaneous proactive generations. Missing uses the policy default. */
  proactiveMessageMaxConcurrent?: number;
  /** Live in-flight proactive generations, sampled once at pass start. */
  getProactiveMessageInFlightCount?: () => number;
  now?: () => number;
  random?: () => number;
}

function findFriend(deps: ProactiveChatPassDependencies, relation: CharacterRelationship): Character | undefined {
  return deps.characters.find((character) => character.id === resolveCanonicalCharacterId(relation.characterId, deps.characters));
}

/**
 * One reservation gate shared by all four proactive routes. A pass loop is
 * synchronous, so generations cannot finish mid-pass: capacity is the
 * in-flight count sampled at pass start plus this pass's own reservations,
 * which also avoids double-counting triggers that register themselves in
 * the caller's in-flight set synchronously. Daily counts are tracked per
 * relation on top of the (possibly stale) snapshot for the same reason.
 * Blocked routes neither reschedule nor trigger, so the next pass retries.
 */
function createProactiveReservationGate(deps: ProactiveChatPassDependencies, now: number) {
  const dailyLimit = resolveProactiveMessageDailyLimit(deps.proactiveMessageDailyLimit);
  const maxConcurrent = resolveProactiveMessageMaxConcurrent(deps.proactiveMessageMaxConcurrent);
  const baseInFlightCount = Math.max(0, deps.getProactiveMessageInFlightCount?.() ?? 0);
  let reservedThisPass = 0;
  const reservedCountByRelationId = new Map<string, number>();

  return function tryReserveProactiveMessage(
    relation: CharacterRelationship,
    options: { bypassDailyLimit?: boolean } = {},
  ): { allowed: true; patch: Partial<CharacterRelationship>; reason?: undefined }
    | { allowed: false; patch?: undefined; reason: ProactiveMessageBlockReason } {
    const alreadyReserved = reservedCountByRelationId.get(relation.id) || 0;
    // The count is already today's (cross-day counts read as zero), so pair
    // it with today's key for the gate and the pre-deduct patch.
    const snapshot = {
      proactiveMessageDayKey: getLocalDayKey(now),
      proactiveMessageCount: getProactiveMessageCountToday(relation, now) + alreadyReserved,
    };
    const decision = canTriggerProactiveMessage({
      relation: snapshot,
      now,
      dailyLimit,
      inFlightCount: baseInFlightCount + reservedThisPass,
      maxConcurrent,
      bypassDailyLimit: options.bypassDailyLimit,
    });
    if (!decision.allowed) return { allowed: false, reason: decision.reason ?? "concurrency" };
    reservedThisPass += 1;
    reservedCountByRelationId.set(relation.id, alreadyReserved + 1);
    return { allowed: true, patch: createProactiveMessageTriggerPatch(snapshot, now) };
  };
}

export function runProactiveCatchupPass(deps: ProactiveChatPassDependencies): void {
  const now = deps.now?.() ?? Date.now();
  const tryReserve = createProactiveReservationGate(deps, now);
  deps.relationships.forEach((relation) => {
    const friend = findFriend(deps, relation);
    if (!friend || friend.isGroupChat || !friend.enableProactiveChat || deps.isOfflineStoryActiveFor(relation.id)) return;
    if (deps.processedCatchups.has(relation.id)) return;
    deps.processedCatchups.add(relation.id);
    const scheduled = relation.scheduledProactiveTime;
    if (!scheduled) {
      deps.updateRelationshipSession(relation.id, { scheduledProactiveTime: deps.scheduleNextProactiveMessage(friend) });
      return;
    }
    if (scheduled < now) {
      // Blocked catchups keep their past schedule untouched: the background
      // pass retries them as a due schedule once capacity/quota allows.
      const reservation = tryReserve(relation);
      if (!reservation.allowed) return;
      deps.updateRelationshipSession(relation.id, {
        ...reservation.patch,
        scheduledProactiveTime: deps.scheduleNextProactiveMessage(friend),
        lastActiveTime: now,
      });
      const missedTime = new Date(scheduled).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      deps.triggerProactiveFor(
        relation.id,
        `This is a catchup/missed message that was scheduled to be sent to the user at exactly ${missedTime} today while they were offline/away. You are proactively initiating contact to check in on them, share something interesting about your day/life, or show your warmth. Keep it perfectly natural, spontaneous, and matching your character profile.`,
        scheduled,
      );
    }
  });
}

export async function runBackgroundProactivePass(deps: ProactiveChatPassDependencies): Promise<void> {
  const now = deps.now?.() ?? Date.now();
  const current = new Date(now);
  const currentHM = `${current.getHours().toString().padStart(2, "0")}:${current.getMinutes().toString().padStart(2, "0")}`;
  const tryReserve = createProactiveReservationGate(deps, now);
  deps.relationships.forEach((relation) => {
    const friend = findFriend(deps, relation);
    if (!friend || friend.isGroupChat || !friend.enableProactiveChat || deps.isOfflineStoryActiveFor(relation.id)) return;
    let dailyLimitReached = false;
    if (relation.scheduledProactiveTime && now >= relation.scheduledProactiveTime) {
      const reservation = tryReserve(relation);
      if (!reservation.allowed) {
        // Concurrency blocks every route this pass; a daily-limit block
        // still lets an explicitly agreed follow-up through below.
        if (reservation.reason === "concurrency") return;
        dailyLimitReached = true;
      } else {
        deps.updateRelationshipSession(relation.id, { ...reservation.patch, scheduledProactiveTime: deps.scheduleNextProactiveMessage(friend), lastActiveTime: now });
        deps.triggerProactiveFor(relation.id);
        return;
      }
    }
    const relationMessages = deps.messages.filter((message) => message.relationId === relation.id);
    const schedule = getScheduledContactTime(relationMessages, deps.settingsName);
    if (schedule) {
      const lastMessage = relationMessages[relationMessages.length - 1];
      const isSilent = lastMessage ? now - lastMessage.timestamp >= 2 * 60 * 1000 : true;
      if (now >= schedule.triggerTime && (!lastMessage || lastMessage.timestamp < schedule.triggerTime) && isSilent) {
        // The user explicitly agreed to this contact, so it counts toward
        // the day but is not blocked by the daily cap; concurrency still
        // applies and a blocked follow-up retries on the next pass.
        const reservation = tryReserve(relation, { bypassDailyLimit: true });
        if (!reservation.allowed) return;
        deps.updateRelationshipSession(relation.id, { ...reservation.patch, scheduledProactiveTime: deps.scheduleNextProactiveMessage(friend), lastActiveTime: now });
        deps.triggerProactiveFor(relation.id, "You and the user previously agreed that you would contact or chat with them after a certain amount of time (which has now passed). You are proactively initiating contact exactly as promised/agreed. Please follow up on what they went to do, show concern, or start a fresh, warm conversation as promised, keeping it spontaneous, natural, and perfectly matching your character profile.");
        return;
      }
    }
    if (dailyLimitReached) return;
    const startTime = friend.proactiveStartTime || "09:00";
    const endTime = friend.proactiveEndTime || "22:00";
    const isWithinRange = startTime === endTime
      || (startTime < endTime ? currentHM >= startTime && currentHM <= endTime : currentHM >= startTime || currentHM <= endTime);
    if (!isWithinRange) return;
    const lastActive = relation.lastActiveTime || (now - 4 * 60 * 60 * 1000);
    if (now - lastActive < 2 * 60 * 60 * 1000 || (deps.random?.() ?? Math.random()) >= 0.005) return;
    const reservation = tryReserve(relation);
    if (!reservation.allowed) return;
    deps.updateRelationshipSession(relation.id, { ...reservation.patch, scheduledProactiveTime: deps.scheduleNextProactiveMessage(friend), lastActiveTime: now });
    deps.triggerProactiveFor(relation.id);
  });
  await deps.checkAndTriggerCharacterMoments();
  await deps.runRelationshipNetworkNpcAutomationPass?.();
}
