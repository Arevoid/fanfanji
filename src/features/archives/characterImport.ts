import type { Character } from "../../types";
import { createCharacterFromImportedProfile } from "./characterExport";
import { mapSillyTavernToCharacter } from "../../utils/pngParser";

const asRecord = (value: unknown): Record<string, any> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, any>
    : null;

/**
 * Extracts the embedded world book from a parsed character card, mirroring
 * the AppWorldBook PNG/JSON import: the book may sit under `data` (V2/V3
 * cards) or at the top level (legacy cards), under any of the three
 * historical key spellings.
 */
export const extractCharacterBook = (parsed: unknown): any => {
  const root = asRecord(parsed);
  if (!root) return null;
  const inner = asRecord(root.data) || root;
  return inner.character_book || inner.world_book || inner.worldbook || null;
};

/** Normalizes character_book entries (array or index-keyed object) to a list. */
export const getCharacterBookEntries = (characterBook: unknown): any[] => {
  const book = asRecord(characterBook);
  if (!book) return [];
  if (Array.isArray(book.entries)) return book.entries;
  const entries = asRecord(book.entries);
  return entries ? Object.values(entries) : [];
};

const SILLY_TAVERN_PERSONA_FIELDS = [
  "personality",
  "description",
  "first_mes",
  "char_persona",
  "scenario",
  "world_scenario",
  "mes_example",
  "system_prompt",
  "systemPrompt",
  "creator_notes",
] as const;

const hasSillyTavernPersona = (record: Record<string, any> | null): boolean =>
  !!record
  && typeof (record.name || record.char_name) === "string"
  && !!(record.name || record.char_name).trim()
  && SILLY_TAVERN_PERSONA_FIELDS.some((field) => typeof record[field] === "string" && record[field].trim());

export interface ParsedCharacterCard {
  character: Character;
  characterBook: any;
}

/**
 * Parses a standalone JSON character card. Only two shapes are accepted:
 * Fanfanji's own export (restored field-for-field from
 * `data.extensions.fanfanji.character`, never re-joined through the
 * SillyTavern mapper, which would splice personality/description into a
 * 【性格】/【详细人设】 composite) and standard SillyTavern / chara_card
 * cards. Any other JSON (backups, settings, world-book-only files, ...)
 * is rejected with an explicit error instead of being guessed at. The
 * character always receives the caller-supplied fresh id, so an import
 * never overwrites an existing character, and passes the persona-only
 * whitelist either way.
 */
export const parseCharacterCardJson = (parsed: unknown, id: string): ParsedCharacterCard => {
  const root = asRecord(parsed);
  const data = root ? asRecord(root.data) : null;
  const fanfanjiProfile = data ? asRecord(asRecord(data.extensions)?.fanfanji)?.character : null;

  if (asRecord(fanfanjiProfile)) {
    return {
      character: createCharacterFromImportedProfile(fanfanjiProfile, id),
      characterBook: extractCharacterBook(parsed),
    };
  }

  const isDeclaredCard = !!root
    && typeof root.spec === "string"
    && root.spec.startsWith("chara_card")
    && hasSillyTavernPersona(data);
  if (isDeclaredCard || hasSillyTavernPersona(data) || hasSillyTavernPersona(root)) {
    const mapped = mapSillyTavernToCharacter(parsed, "");
    return {
      character: createCharacterFromImportedProfile(mapped, id),
      characterBook: extractCharacterBook(parsed),
    };
  }

  throw new Error("该 JSON 不是角色卡：仅支持饭饭机导出的角色卡 JSON 与标准 SillyTavern 角色卡（chara_card），备份/设置/纯世界书 JSON 请到对应页面导入。");
};
