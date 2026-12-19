import type { TemporalStatus } from "../characterKnowledge/characterKnowledgeTypes";

/**
 * Slim plan-lifecycle signal (route A retirement of memory-admission-v2).
 *
 * The extraction prompt asks plan candidates to attach a minimal
 * `v2: { schemaVersion: 2, kind: "plan", planLifecycle }` object. That is the
 * only classification signal that survives: it lets the direct-chat runtime
 * drop a plan claim the model itself marked as cancelled. Every other V2
 * classification field (semantic facet, epistemic status, durability,
 * authority role, relationship signal, actor/target roles) and the shadow
 * admission layer built on them are gone.
 *
 * The wire names (`structuredCandidatesV2`, `enableV2Shadow`,
 * `v2MetadataPresent`) are deliberately unchanged so a new client talking to
 * an old server/worker (or the reverse) still forwards the signal; unknown
 * extra fields from an older producer are ignored here, and a producer that
 * sends no signal simply yields no candidates (fail-open downstream).
 */

const MEMORY_EXTRACTION_SCHEMA_V2 = 2 as const;

export type MemoryPlanLifecycle = "active" | "cancelled" | "uncertain" | "completed" | "unknown";

type MemoryExtractionRejectionStage = "parser" | "knowledge_gate" | "admission";
export type MemoryExtractionCandidateDecision = "accepted" | "rejected" | "incomparable";

/** Diagnostics carry classification only; candidate bodies and quotes stay out. */
export interface MemoryExtractionRejectionDiagnostic {
  decision: MemoryExtractionCandidateDecision;
  stage: MemoryExtractionRejectionStage;
  reason: string;
  candidateKind?: string;
  sourceMessageCount?: number;
  temporalStatus?: TemporalStatus;
  /** Opaque source/evidence correlation token; never a raw source ID. */
  correlationKey?: string;
}

/**
 * One plan candidate's lifecycle signal. `statement`, `temporalStatus`,
 * `sourceMessageIds` and `evidenceQuote` are copied from the outer legacy
 * candidate (embedded form) or carried on the standalone form; they exist so
 * the runtime can pair the signal with the accepted claim it describes.
 */
export interface MemoryExtractionCandidateV2 {
  schemaVersion: typeof MEMORY_EXTRACTION_SCHEMA_V2;
  kind: "plan";
  planLifecycle: MemoryPlanLifecycle;
  statement: string;
  temporalStatus: TemporalStatus;
  sourceMessageIds: readonly string[];
  evidenceQuote: string;
}

export interface MemoryExtractionCandidateV2NormalizationOptions {
  /**
   * Local source-ref transport (`M1`, `M2`, ...) must retain raw model hints
   * so the runtime can resolve them to canonical IDs and reject out-of-batch
   * refs itself instead of dropping the candidate at parse time.
   */
  preserveUnvalidatedSourceHints?: boolean;
  /** Retain a candidate with no source hint instead of dropping it. */
  allowMissingSourceHints?: boolean;
}

const PLAN_LIFECYCLES = new Set<MemoryPlanLifecycle>(["active", "cancelled", "uncertain", "completed", "unknown"]);
const TEMPORAL = new Set<TemporalStatus>(["past", "present", "future", "timeless", "unknown"]);
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/**
 * Normalize one plan-lifecycle signal. Anything that is not a plan candidate
 * with a valid lifecycle is dropped: non-plan classification no longer has a
 * consumer, and a missing/invalid lifecycle must never suppress a claim.
 */
export function normalizeMemoryExtractionCandidateV2(
  value: unknown,
  allowedMessageIds: ReadonlySet<string>,
  options: MemoryExtractionCandidateV2NormalizationOptions = {},
): MemoryExtractionCandidateV2 | undefined {
  const sourceMessageIds = Array.isArray(value && typeof value === "object" ? (value as Record<string, unknown>).sourceMessageIds : undefined)
    ? ((value as Record<string, unknown>).sourceMessageIds as unknown[])
    : undefined;
  if (!isRecord(value)
    || value.schemaVersion !== MEMORY_EXTRACTION_SCHEMA_V2
    || value.kind !== "plan"
    || !PLAN_LIFECYCLES.has(value.planLifecycle as MemoryPlanLifecycle)
    || !nonEmpty(value.statement)
    || !TEMPORAL.has(value.temporalStatus as TemporalStatus)
    || (!sourceMessageIds && !options.allowMissingSourceHints)
    || (sourceMessageIds && sourceMessageIds.some((id) => !nonEmpty(id)
      || (!options.preserveUnvalidatedSourceHints && !allowedMessageIds.has(id.trim())))
    )
    || (!options.allowMissingSourceHints && (sourceMessageIds?.length || 0) === 0)
    || !nonEmpty(value.evidenceQuote)) return undefined;

  return {
    schemaVersion: MEMORY_EXTRACTION_SCHEMA_V2,
    kind: "plan",
    planLifecycle: value.planLifecycle as MemoryPlanLifecycle,
    statement: value.statement.trim(),
    temporalStatus: value.temporalStatus as TemporalStatus,
    sourceMessageIds: (options.preserveUnvalidatedSourceHints
      ? (sourceMessageIds || []).map((id) => (id as string).trim())
      : Array.from(new Set((sourceMessageIds || []).map((id) => (id as string).trim())))),
    evidenceQuote: value.evidenceQuote.trim(),
  };
}

/**
 * Read the plan-lifecycle signal embedded in one legacy candidate object. The
 * legacy statement, temporal fields, source references and evidence remain
 * the single copy; the embedded object cannot replace those values.
 */
export function normalizeEmbeddedMemoryExtractionCandidateV2(
  value: unknown,
  allowedMessageIds: ReadonlySet<string>,
  options: MemoryExtractionCandidateV2NormalizationOptions = {},
): MemoryExtractionCandidateV2 | undefined {
  if (!isRecord(value) || !isRecord(value.v2)) return undefined;
  const metadata = value.v2;
  return normalizeMemoryExtractionCandidateV2({
    schemaVersion: metadata.schemaVersion,
    kind: metadata.kind,
    planLifecycle: metadata.planLifecycle,
    statement: value.statement,
    temporalStatus: value.temporalStatus,
    sourceMessageIds: value.sourceMessageIds,
    evidenceQuote: value.evidenceQuote,
  }, allowedMessageIds, options);
}
