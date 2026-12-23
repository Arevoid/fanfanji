import type { KnowledgeClaim, MemoryLayer } from "./characterKnowledgeTypes";

export const MEMORY_LAYERS: readonly MemoryLayer[] = ["event", "session", "episodic", "fact", "profile", "archive"];

export const isMemoryLayer = (value: unknown): value is MemoryLayer =>
  typeof value === "string" && (MEMORY_LAYERS as readonly string[]).includes(value);

/**
 * Derive the layer of a claim that predates explicit layer tagging (old data
 * and old backups carry no layer field). The mapping only reads fields the
 * record already has; it never invents content:
 * - archived / superseded / retracted residue is archive;
 * - a plan or a dated happening is an event;
 * - preferences and timeless facts about a person are profile;
 * - a past scene from a story/summary source is episodic;
 * - a belief/hypothesis formed in one conversation is session residue;
 * - everything else durable is fact.
 */
export function deriveMemoryLayer(claim: Pick<KnowledgeClaim,
  "kind" | "temporalStatus" | "status" | "archivedAt" | "supersededById" | "coreMemory" | "source" | "occurredAt" | "event" | "layer">): MemoryLayer {
  if (isMemoryLayer(claim.layer)) return claim.layer;
  if (claim.archivedAt !== undefined || claim.status === "retracted" || claim.supersededById) return "archive";
  if (claim.kind === "plan" || claim.event !== undefined) return "event";
  if (claim.kind === "preference") return "profile";
  if (claim.kind === "fact" && (claim.temporalStatus === "timeless" || claim.coreMemory)) return "profile";
  if (claim.temporalStatus === "past" && (claim.occurredAt !== undefined
    || claim.source.kind === "offline_story" || claim.source.kind === "automatic_summary")) return "episodic";
  if (claim.kind === "belief" || claim.kind === "hypothesis") return "session";
  if (claim.temporalStatus === "past") return "episodic";
  return "fact";
}

export const memoryLayerOf = (claim: KnowledgeClaim): MemoryLayer => deriveMemoryLayer(claim);

/** Layers that retention may evict under pressure; fact/profile/core never go. */
export const isEvictableMemoryLayer = (layer: MemoryLayer): boolean =>
  layer === "episodic" || layer === "session" || layer === "event" || layer === "archive";

/**
 * Recall weight from the write-time tags. Emotional impact always counts a
 * little (a strongly felt memory surfaces sooner); a query that names the
 * recorded place or dominant emotion counts more. Missing tags weigh 0 —
 * absence is unknown, not neutral-by-invention.
 */
export function memoryTagRecallWeight(
  claim: Pick<KnowledgeClaim, "emotionImpact" | "mainEmotion" | "location">,
  queryText: string,
): number {
  let weight = 0;
  if (typeof claim.emotionImpact === "number" && Number.isFinite(claim.emotionImpact)) {
    weight += Math.min(1, Math.max(0, claim.emotionImpact)) * 6;
  }
  const query = queryText.trim().toLocaleLowerCase().normalize("NFKC");
  if (query) {
    if (claim.location && query.includes(claim.location.trim().toLocaleLowerCase().normalize("NFKC"))) weight += 10;
    if (claim.mainEmotion && query.includes(claim.mainEmotion.trim().toLocaleLowerCase().normalize("NFKC"))) weight += 8;
  }
  return weight;
}

/** True when the query literally names the claim's recorded place/emotion. */
export function memoryTagMatchesQuery(
  claim: Pick<KnowledgeClaim, "mainEmotion" | "location">,
  queryText: string,
): boolean {
  const query = queryText.trim().toLocaleLowerCase().normalize("NFKC");
  if (!query) return false;
  return Boolean(
    (claim.location && query.includes(claim.location.trim().toLocaleLowerCase().normalize("NFKC")))
    || (claim.mainEmotion && query.includes(claim.mainEmotion.trim().toLocaleLowerCase().normalize("NFKC"))),
  );
}
