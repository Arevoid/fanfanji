import type { Character } from "../../../types";
import type { CharacterRelationship } from "../../../domain/relationship/characterRelationship";
import { loadRelationships, saveRelationships } from "../../../core/storage/repositories/relationshipRepository";
import { loadCharacters, saveCharacters } from "../../../core/storage/repositories/characterRepository";

/**
 * Legacy compressedMemory is a plaintext summary that used to survive message
 * deletion and memory forgetting, then kept being injected into prompts.
 * Deleting source content now clears it for the affected relations/characters
 * in storage and notifies the app shell so in-memory state cannot resurrect it.
 */
export const COMPRESSED_MEMORY_CLEARED_EVENT = "fanfanji:compressed-memory-cleared";

export function clearCompressedMemoryFromRelationships(
  relationships: readonly CharacterRelationship[],
  relationIds: ReadonlySet<string>,
): CharacterRelationship[] {
  if (!relationIds.size) return [...relationships];
  return relationships.map((relation) => relationIds.has(relation.id) && relation.compressedMemory
    ? { ...relation, compressedMemory: undefined, lastImmediateSummaryMsgId: undefined, updatedAt: Date.now() }
    : relation);
}

export function clearCompressedMemoryFromCharacters(
  characters: readonly Character[],
  characterIds: ReadonlySet<string>,
): Character[] {
  if (!characterIds.size) return [...characters];
  return characters.map((character) => characterIds.has(character.id) && character.compressedMemory
    ? { ...character, compressedMemory: undefined, lastImmediateSummaryMsgId: undefined }
    : character);
}

export function clearStoredCompressedMemory(relationIds: readonly string[], characterIds: readonly string[] = []): void {
  const relations = new Set(relationIds.filter(Boolean));
  const characters = new Set(characterIds.filter(Boolean));
  if (!relations.size && !characters.size) return;
  if (relations.size) {
    const loaded = loadRelationships([]);
    if (loaded.valid) {
      const next = clearCompressedMemoryFromRelationships(loaded.value, relations);
      if (JSON.stringify(next) !== JSON.stringify(loaded.value)) saveRelationships(next);
    }
  }
  if (characters.size) {
    const loaded = loadCharacters([]);
    if (loaded.valid && loaded.value.length) {
      const next = clearCompressedMemoryFromCharacters(loaded.value, characters);
      if (JSON.stringify(next) !== JSON.stringify(loaded.value)) saveCharacters(next);
    }
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent !== "undefined") {
    window.dispatchEvent(new CustomEvent(COMPRESSED_MEMORY_CLEARED_EVENT, {
      detail: { relationIds: [...relations], characterIds: [...characters] },
    }));
  }
}
