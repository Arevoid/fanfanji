import type { MemoryItem } from "../../types";

/**
 * Prompt budgets are deliberately measured in characters.  They are easy to
 * explain in the UI, stable across providers, and independent from a model's
 * tokenizer.  The final provider request still has its own token guard.
 */
export const DEFAULT_MEMORY_RECALL_CHARACTER_LIMIT = 4_800;
export const DEFAULT_TRUTH_PROMPT_CHARACTER_LIMIT = 6_000;
/**
 * Hard recall ceilings. Direct chat used to recall with no character/token
 * bound at all (up to 300 records of any length); now even the most generous
 * caller is clamped to these totals and whole records that would overflow
 * are skipped. Byte-token = UTF-8 bytes, the conservative token upper bound.
 */
export const MAX_MEMORY_RECALL_RECORDS = 300;
export const MAX_MEMORY_RECALL_CHARACTERS = 24_000;
export const MAX_MEMORY_RECALL_TOKENS = 12_000;

export interface MemoryRecallBudget {
  maxItems: number;
  maxCharacters?: number;
}

export const normalizeMemoryRecallBudget = (
  budget: Partial<MemoryRecallBudget> | undefined,
  fallbackItems = 5,
): MemoryRecallBudget => ({
  maxItems: Math.max(1, Math.min(50, Math.floor(budget?.maxItems ?? fallbackItems))),
  maxCharacters: budget?.maxCharacters === undefined
    ? undefined
    : Math.min(MAX_MEMORY_RECALL_CHARACTERS, Math.max(120, Math.floor(budget.maxCharacters))),
});

/**
 * Keep complete memory records within the character budget. A record that
 * would overflow is skipped whole; if even the first record exceeds the
 * whole budget it enters as a marked excerpt instead of blowing the budget,
 * so one huge legacy record cannot make recall unbounded or empty.
 */
export function selectMemoryItemsWithinBudget(
  memories: readonly MemoryItem[],
  budget: Partial<MemoryRecallBudget> | undefined,
): MemoryItem[] {
  const normalized = normalizeMemoryRecallBudget(budget, memories.length || 1);
  const candidates = memories.slice(0, normalized.maxItems);
  if (normalized.maxCharacters === undefined) return candidates;

  const selected: MemoryItem[] = [];
  let usedCharacters = 0;
  for (const memory of candidates) {
    const cost = memory.content.length;
    if (usedCharacters + cost > normalized.maxCharacters) {
      if (selected.length === 0 && normalized.maxCharacters >= 120) {
        selected.push({ ...memory, content: truncatePromptText(memory.content, normalized.maxCharacters) });
        usedCharacters = normalized.maxCharacters;
      }
      continue;
    }
    selected.push(memory);
    usedCharacters += cost;
  }
  return selected;
}

export function truncatePromptText(text: string, maxCharacters: number): string {
  const limit = Math.max(0, Math.floor(maxCharacters));
  if (text.length <= limit) return text;
  if (limit <= 1) return text.slice(0, limit);
  return `${text.slice(0, limit - 1).trimEnd()}…`;
}
