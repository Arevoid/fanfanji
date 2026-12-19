import type { ReadingAnalysisEntityKind } from "../../../domain/reading/analysisTypes";

interface ReadingAnalysisEntityDraft {
  kind: ReadingAnalysisEntityKind;
  name: string;
  aliases: string[];
  summary: string;
  attributes: Record<string, string>;
  confidence: number;
}

export interface ReadingChapterAnalysisResult {
  summary: string;
  keyPoints: string[];
  entities: ReadingAnalysisEntityDraft[];
  premise?: string;
  worldRules?: string[];
  storyLines?: string[];
  timeline?: string[];
}

type ReadingAnalysisResponseValidation =
  | { ok: true; value: ReadingChapterAnalysisResult }
  | { ok: false; error: string };

const trim = (value: unknown, max: number): string => typeof value === "string" ? value.trim().slice(0, max) : "";
const list = (value: unknown, max: number, itemMax: number): string[] => Array.isArray(value) ? value.filter((item): item is string => Boolean(typeof item === "string" && item.trim())).map((item) => item.trim().slice(0, itemMax)).slice(0, max) : [];
const entityKinds: ReadingAnalysisEntityKind[] = ["character", "location", "faction", "event"];
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));

function parseEntity(raw: unknown): ReadingAnalysisEntityDraft {
  if (!isRecord(raw) || !entityKinds.includes(raw.kind as ReadingAnalysisEntityKind)) throw new Error("实体 kind 无效");
  const name = trim(raw.name, 300);
  const summary = trim(raw.summary, 4000);
  if (!name || !summary) throw new Error("实体缺少名称或摘要");
  const attributes = isRecord(raw.attributes)
    ? Object.fromEntries(Object.entries(raw.attributes).filter(([, value]) => typeof value === "string").slice(0, 30).map(([key, value]) => [key.slice(0, 100), String(value).slice(0, 1000)]))
    : {};
  const confidence = Number(raw.confidence);
  return { kind: raw.kind as ReadingAnalysisEntityKind, name, aliases: list(raw.aliases, 20, 200), summary, attributes, confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0.5 };
}

/** Validates untrusted model JSON before it can enter the analysis repository. */
export function validateReadingChapterAnalysisResponse(raw: unknown): ReadingAnalysisResponseValidation {
  try {
    if (!isRecord(raw)) throw new Error("分析结果必须是对象");
    const summary = trim(raw.summary, 8000);
    if (!summary) throw new Error("章节摘要不能为空");
    if (raw.keyPoints !== undefined && !Array.isArray(raw.keyPoints)) throw new Error("keyPoints 必须是数组");
    if (raw.entities !== undefined && !Array.isArray(raw.entities)) throw new Error("entities 必须是数组");
    const rawEntities = raw.entities === undefined ? [] : raw.entities as unknown[];
    const entities = rawEntities.slice(0, 100).map(parseEntity);
    return {
      ok: true,
      value: {
        summary,
        keyPoints: list(raw.keyPoints, 30, 500),
        entities,
        ...(trim(raw.premise, 6000) ? { premise: trim(raw.premise, 6000) } : {}),
        ...(raw.worldRules !== undefined ? { worldRules: list(raw.worldRules, 100, 1000) } : {}),
        ...(raw.storyLines !== undefined ? { storyLines: list(raw.storyLines, 100, 1000) } : {}),
        ...(raw.timeline !== undefined ? { timeline: list(raw.timeline, 200, 1000) } : {}),
      },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "分析结果校验失败" };
  }
}
