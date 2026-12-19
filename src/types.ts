import type { CharacterRoutine } from "./domain/characterLife/characterRoutine/characterRoutineTypes";

export interface CharacterReference {
  id: string;
  title: string;
  content: string;
}

const CHAT_ICON_KEYS = [
  "image", "textImage", "camera", "voice", "sticker", "redPacket", "transfer",
  "location", "call", "video", "file", "favorite", "screenShare", "plus", "more",
  "close", "back", "menu", "profile", "send", "sendOnly", "sendReply", "stop",
] as const;
export type ChatIconKey = typeof CHAT_ICON_KEYS[number];
export type ChatIconOverrides = Partial<Record<ChatIconKey, string>>;

/** A user-imported chat theme stored with the character profile. */
export interface ChatThemeEntry {
  id: string;
  name: string;
  css: string;
  createdAt: number;
  /** Optional icon bundle captured with a global theme package. */
  icons?: ChatIconOverrides;
}

/** Keeps persisted/imported icon configuration safe for direct image rendering. */
export function sanitizeChatIcons(value: unknown): ChatIconOverrides {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>;
  return CHAT_ICON_KEYS.reduce<ChatIconOverrides>((icons, key) => {
    const icon = source[key];
    if (typeof icon === "string" && icon.trim()) icons[key] = icon.trim();
    return icons;
  }, {});
}

export interface Character {
  /** Absent on legacy records: keep their original roleplay behavior. */
  chatIdentityMode?: "roleplay" | "model-direct";
  id: string;
  /** Optional dev-only synthetic fixture namespace; production records omit it. */
  syntheticFixtureId?: string;
  name: string;
  /** Original import filename kept as source metadata, never as a display name. */
  sourceFileName?: string;
  age?: number | "" | "∞";
  avatar: string; // URL, emoji, or base64
  gender?: string;
  /** Optional role-wide text API selection; absent/disabled inherits global settings. */
  characterApi?: CharacterApiConfig;
  mbti?: string;
  personality: string;
  backstory: string;
  /** Explicit visible reply language. When absent, it is inferred from the complete persona, nationality, and visible World Book metadata. */
  replyLanguage?: string;
  remark?: string; // Edit remark in chat menu
  isPinned?: boolean; // Pin chat to top
  chatBg?: string; // Custom chat background image
  momentsCover?: string; // Personal moments background cover
  album?: string[]; // Personal photo gallery / album
  references?: CharacterReference[];
  /** Automatic chat summary switch; absent means enabled, false disables automatic extraction (manual summary still works). */
  enableAutoSummary?: boolean;
  /** Automatic diary generation switch; absent means enabled, false disables auto diary (manual generation still works). */
  enableAutoDiary?: boolean;
  enableAutoTranslate?: boolean;
  summaryTriggerRound?: number; // 10~100, default 50 rounds
  compressedMemory?: string;
  /** Optional character-level routine configuration; it is a prompt hint only. */
  routine?: CharacterRoutine;
  enableProactiveChat?: boolean;
  /** Whether this contact may occasionally start an incoming voice call. */
  enableProactiveCall?: boolean;
  /** Show local sticker recommendations while typing in this chat. */
  enableStickerAssociation?: boolean;
  /** Allows user-requested Moments generation; startup/timers never generate posts. */
  enableMomentGeneration?: boolean;
  proactiveChatInterval?: number;
  proactiveStartTime?: string;
  proactiveEndTime?: string;
  lastActiveTime?: number;
  scheduledProactiveTime?: number;
  /** CSS scoped to this character's active chat conversation. */
  customChatCSS?: string;
  /** Imported, reusable CSS themes for this character's chat page. */
  chatThemes?: ChatThemeEntry[];
  /** Per-character overrides for chat function icon resources. */
  customChatIcons?: ChatIconOverrides;
  /** @deprecated Use customChatCSS for chat-only styling. */
  customCss?: string;
  chatStylePreset?: "default" | "floating-cute" | "liquid-glass";
  greeting?: string;
  /** First-chat setup used as hidden guidance instead of a visible greeting bubble. */
  initialChatContext?: string;
  initialChatMode?: "greeting" | "context";
  lastImmediateSummaryMsgId?: string;
  disableBracketActions?: boolean;
  /** Number of chat messages processed per automatic/manual archive batch. */
  historyMemoryLimit?: number;
  /** Display batch size only; never controls model context or memory extraction. */
  chatHistoryPageSize?: number;
  contextMemoryLimit?: number; // 10~300 messages, default 150
  /** Long-term memory items retrieved and injected per chat turn. */
  retrievalHistoryLimit?: number; // 10~300, default 50
  archiveTemplateType?: "refined" | "delicate"; // "refined" (event log) | "delicate" (first person diary)
  enableTimeAwareness?: boolean;
  isGroupChat?: boolean;
  memberIds?: string[];
  /** When enabled, group history is projected into each member's direct memory scope. */
  groupMemorySyncEnabled?: boolean;
  /** Identity that owns this contact or group. Unset records belong to the legacy primary identity. */
  ownerIdentityId?: string;
  /** Contact copies are hidden from the archive and keep a link to their source profile. */
  isContactInstance?: boolean;
  profileSourceId?: string;
  /** Identifies a chat profile created from a Relationship Network NPC. */
  relationshipNetworkNpcId?: string;
  minimaxVoiceId?: string;
  mosslandVoiceId?: string;
  elevenlabsVoiceId?: string;
  minimaxSpeed?: number;
  voiceFrequency?: "low" | "medium" | "high" | "none";
  /** Canonical appearance data only. It is intentionally never relation-scoped. */
  enableImageGeneration?: boolean;
  /** Allows this character to decide to send an image without a direct user image request. */
  enableProactiveImageGeneration?: boolean;
  imageAppearancePrompt?: string;
  imageNegativePrompt?: string;
  /** A single reference image blob is stored in IndexedDB; this is metadata only. */
  imageReferenceAssetId?: string;
  imageReferenceMimeType?: string;
  imageReferenceUpdatedAt?: number;
}

export interface Message {
  id: string;
  characterId: string;
  /** Direct-chat relationship. Undefined keeps legacy and group records compatible. */
  relationId?: string;
  /** Stable direct-chat thread ID. Group records retain their existing container ID semantics. */
  conversationId?: string;
  sender: "user" | "character";
  /** Groups character bubbles created by one model turn for turn-level actions. */
  replyBatchId?: string;
  /** Only newly sent, unconsumed plain-text user messages may be edited. */
  pendingReplyEditable?: boolean;
  /** Stable call session metadata for voice/video records. Legacy messages omit it. */
  callId?: string;
  callMedia?: "voice" | "video";
  callDirection?: "incoming" | "outgoing";
  callSource?: "user" | "ai" | "scheduler";
  callResponseBatchId?: string;
  senderId?: string;
  /** Frozen identity metadata for user-authored messages. Legacy messages fall back to current settings. */
  authorIdentityId?: string;
  authorNameSnapshot?: string;
  authorAvatarSnapshot?: string;
  /** The user typed this message from the character's simulated phone. */
  sentFromCharacterPhone?: boolean;
  /** The message was recalled and should render as a recall notice. */
  recalledAt?: number;
  content: string;
  timestamp: number;
  /** Original online message ID when this message is copied into an offline context snapshot. */
  sourceMessageId?: string;
  /** Optional structured metadata for red packets; legacy markup remains supported. */
  redPacket?: RedPacketPayload;
  /** Group-turn decision, persisted only as harmless metadata on generated replies. */
  redPacketAction?: "claim_and_reply" | "claim_silent" | "decline_and_reply" | "silent";
  isBookmarked?: boolean;
  isOffline?: boolean;
  /** Snapshot-only online context. It informs a story but is never rendered as story text. */
  isImportedContext?: boolean;
  isNarration?: boolean;
  translation?: string;
  audioUrl?: string;
  /** IndexedDB asset key for synthesized speech. Keeps chat and favorites on the same audio. */
  audioAssetId?: string;
  audioDuration?: number;
  isVoiceMessage?: boolean;
  /** Image data lives in IndexedDB. Legacy uploaded images remain in content as data URLs. */
  imageAssetId?: string;
  imageMimeType?: string;
  imageSource?: "uploaded" | "generated";
  /** Resolves a frozen, public-only forum snapshot from the ForumShare repository. */
  forumShareId?: string;
  /** Resolves a frozen diary snapshot shared explicitly with this direct relation. */
  diaryShareId?: string;
}

type DiaryAuthorType = "user" | "character";
type DiarySource = "manual" | "ai-auto" | "ai-manual";

/** A private local diary entry. Character entries are scoped to one relation. */
export interface DiaryEntry {
  memoryReflection?: {text:string;quote:string;revision:string};
  id: string;
  ownerIdentityId: string;
  authorType: DiaryAuthorType;
  characterId?: string;
  relationId?: string;
  conversationId?: string;
  authorNameSnapshot: string;
  authorAvatarSnapshot?: string;
  title?: string;
  body: string;
  emotionalState?: string;
  weather?: string;
  location?: string;
  tags: string[];
  occurredAt: number;
  createdAt: number;
  updatedAt: number;
  source: DiarySource;
  isFavorite: boolean;
}

/** A frozen, explicit diary disclosure for exactly one direct conversation. */
interface DiaryShareSnapshot {
  authorType: DiaryAuthorType;
  authorName: string;
  title?: string;
  body: string;
  emotionalState?: string;
  occurredAt: number;
}

export interface DiaryShare {
  id: string;
  diaryEntryId: string;
  ownerIdentityId: string;
  targetRelationId: string;
  conversationId: string;
  messageId: string;
  snapshot: DiaryShareSnapshot;
  createdAt: number;
}

export interface DiaryGenerationTask {
  id: string;
  ownerIdentityId: string;
  relationId: string;
  taskKey: string;
  trigger: "lazy" | "manual";
  status: "running" | "completed" | "failed";
  startedAt: number;
  updatedAt: number;
}

export interface DiaryTranslation {
  id: string;
  ownerIdentityId: string;
  diaryEntryId: string;
  sourceContentHash: string;
  targetLanguage: string;
  translatedTitle?: string;
  translatedBody: string;
  translatedEmotionalState?: string;
  createdAt: number;
  lastAccessedAt: number;
}

export interface DiaryDraft {
  id: string;
  ownerIdentityId: string;
  entryId?: string;
  title?: string;
  body: string;
  emotionalState?: string;
  weather?: string;
  location?: string;
  tags: string[];
  occurredAt: number;
  updatedAt: number;
}

export type ImageApiProtocol = "openai-images" | "gemini-native-image" | "imagen-text";
export type GeminiImageAuthMode = "x-goog-api-key" | "bearer";
export type ImageAspectRatio = "1:1" | "3:4" | "4:3" | "16:9" | "9:16";

export interface ImageApiPreset {
  id: string;
  name: string;
  /** Missing on old records means OpenAI Images compatible. */
  protocol?: ImageApiProtocol;
  apiEndpoint: string;
  apiKey: string;
  selectedModel: string;
  /** Preferred output ratio. Legacy presets default to 1:1 at request time. */
  aspectRatio?: ImageAspectRatio;
  /** Gemini middleboxes differ; user selects the authentication header they support. */
  geminiAuthMode?: GeminiImageAuthMode;
  /** Must be enabled only when the selected Gemini middlebox/model explicitly accepts image input. */
  referenceImageSupported?: boolean;
}

export interface ImageGenerationRecord {
  id: string;
  messageId: string;
  /** Always the canonical Character ID, including a group sender. */
  characterId: string;
  /** Direct chats require this relation boundary. */
  relationId?: string;
  /** Direct and group conversations both retain their own container ID. */
  conversationId: string;
  /** Group records retain group semantics instead of using a direct relation. */
  groupId?: string;
  imageAssetId: string;
  trigger: "manual" | "explicit-user-text" | "character-action";
  createdAt: number;
}

/** A private, generated reflection for one character message. This is never part of chat or memory data. */
export interface InnerVoiceRecord {
  id: string;
  /** Always the archive/canonical Character ID, never a contact instance ID. */
  characterId: string;
  /** Concrete active identity. Alias conversations deliberately keep their own scope. */
  userIdentityId?: string;
  /** Direct-chat boundary. Present for every direct-chat Inner Voice record. */
  relationId?: string;
  /** Group-chat boundary. Present for every group-chat Inner Voice record. */
  groupId?: string;
  messageId: string;
  conversationId: string;
  triggerMessageSummary: string;
  /** A complete, character-specific emotional sentence for the current moment. */
  emotionalState?: string;
  /** @deprecated Legacy one-word state, retained only for rendering existing records. */
  state: string;
  content: string;
  /** Translation is kept alongside the reflection instead of modifying Message. */
  translation?: string;
  /** Distinguishes model output from a local no-token fallback or manual backfill. */
  generationSource?: "inline" | "local_fallback" | "manual";
  /** Internal IndexedDB index key; derived from the record's strict conversation scope. */
  storageScopeKey?: string;
  createdAt: number;
}

export interface MomentComment {
  id: string;
  /** Identity that authored this comment when it came from the local user. */
  authorIdentityId?: string;
  /** Stable actor identity prevents comments from different relationships being mixed by display name. */
  characterId?: string;
  relationId?: string;
  /** Stable relationship-network NPC identity, when the comment was generated by an NPC. */
  sourceNpcId?: string;
  authorName: string;
  authorAvatar: string;
  content: string;
  timestamp: number;
  /** Stable parent comment id for public reply threads. */
  replyToCommentId?: string;
}

/** Stable identity-backed like metadata. Legacy Moments keep using `likes`
 * until a user interacts with them again, so this stays optional for a
 * backwards-compatible migration. */
export interface MomentLikeActor {
  identityId?: string;
  name: string;
}

/** Audience for a character's social post. Legacy moments without this field are public. */
export type MomentVisibility = "public" | "private" | "user" | "specific";

export interface Moment {
  id: string;
  characterId?: string; // If posted by a character, otherwise user
  /** Direct-chat relationship that owns an automatically generated character Moment. */
  relationId?: string;
  /** Optional stable source when a relationship-network NPC publishes the post. */
  relationshipNetworkNpcId?: string;
  authorName: string;
  authorAvatar: string;
  /** Identity that owns this user-authored post; character posts keep ownerIdentityId. */
  authorIdentityId?: string;
  content: string;
  timestamp: number;
  likes: string[]; // List of names
  /** Identity-backed likes written by the current Moments implementation. */
  likeActors?: MomentLikeActor[];
  comments: MomentComment[];
  /** Legacy comments parsed from older post content that the user has removed. */
  deletedCommentIds?: string[];
  image?: string; // base64 or URL
  /** Generated/uploaded image blobs can live in IndexedDB instead of metadata. */
  imageAssetId?: string;
  /** Original aspect metadata retained so uploaded photos are never forced into a square tile. */
  imageWidth?: number;
  imageHeight?: number;
  /** A placeholder image rendered from text until image generation is available. */
  imageType?: "photo" | "text";
  imageDescription?: string;
  /** Optional free-form place label shown with the post metadata. */
  location?: string;
  /** The user identity whose social circle this post belongs to. */
  ownerIdentityId?: string;
  /** Who can see this post. `private` stays on the character phone; `user` is visible to the owner only. */
  visibility?: MomentVisibility;
  /** Character or identity ids selected for `specific` visibility. */
  visibilityTargetIds?: string[];
  /** Stable link back to the originating character-phone post. */
  sourceCharacterPhonePostId?: string;
}

export interface ForumPublicAuthor {
  displayName: string;
  avatar?: string;
  kind: "user" | "anonymous-user" | "ai-character" | "anonymous-ai" | "virtual";
  isAnonymous: boolean;
}

export interface ForumVirtualProfile {
  id: string;
  displayName: string;
  avatarSeed: string;
  publicStyle: string;
}

/**
 * A user-created, forum-only community identity.  It is intentionally not a
 * Character and must never be linked to chat, relationships, or Memory.
 */
export interface ForumCommunityNpc {
  id: string;
  ownerIdentityId: string;
  displayName: string;
  avatar?: string;
  personaSummary: string;
  publicStyle: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Internal forum actor identity. Never copy this into a public forum DTO. */
export type ForumActorRef =
  | { kind: "relationship"; relationId: string; characterId: string }
  | { kind: "virtual"; virtualProfileId: string };

export interface ForumActorState {
  ownerIdentityId: string;
  threadId: string;
  actorKey: string;
  actor: ForumActorRef;
  lastReplyAt?: number;
  recentReplyIds: string[];
  recentTopicFingerprints: string[];
  hourlyReplyTimestamps: number[];
  cooldownUntil?: number;
  updatedAt: number;
}

export interface ForumThread {
  id: string;
  ownerIdentityId: string;
  /** Stable link to the current local Forum profile for non-anonymous user posts. */
  authorUserId?: string;
  publicAuthor: ForumPublicAuthor;
  /** Private author mapping is never copied into a public snapshot or Message. */
  privateAuthorRelationId?: string;
  privateAuthorCharacterId?: string;
  title: string;
  body: string;
  /** Optional user-selected forum category; legacy threads default to 推荐. */
  category?: string;
  source: "user" | "user-anonymous" | "ai-character" | "ai-character-anonymous" | "ai-virtual" | "virtual";
  occurredAt: number;
  baseLikeCount: number;
  likedByIdentityIds: string[];
  replyCount: number;
  createdAt: number;
  updatedAt: number;
  /** Public thread activity time. Likes and views must not advance this value. */
  lastActivityAt?: number;
  /** Public-only continuity metadata for eligible AI/NPC story threads. */
  storyArc?: import("./domain/forum/forumStoryArc").ForumStoryArc;
}

/** User-created Forum categories keep their generation worldview separate from the display label. */
export interface ForumCategoryDefinition {
  id: string;
  name: string;
  worldview: string;
  mode: "manual" | "character";
  sourceCharacterId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ForumReply {
  id: string;
  threadId: string;
  ownerIdentityId: string;
  /** Stable link to the current local Forum profile for non-anonymous user replies. */
  authorUserId?: string;
  /** Main post is floor 1. Reply floors are allocated once and never renumbered. */
  floor: number;
  /** Missing on phase-one records means a normal reply. */
  kind?: "reply" | "author-update";
  publicAuthor: ForumPublicAuthor;
  body: string;
  replyToReplyId?: string;
  replyToFloor?: number;
  replyToAuthorName?: string;
  quotedText?: string;
  source: "user" | "user-anonymous" | "ai-character" | "ai-character-anonymous" | "ai-virtual";
  occurredAt: number;
  baseLikeCount: number;
  likedByIdentityIds: string[];
  createdAt: number;
  updatedAt: number;
  /** Deleted replies remain as tombstones so floors and quote targets stay stable. */
  isDeleted?: boolean;
  deletedAt?: number;
  /** Local scheduling metadata. It is intentionally omitted from shares and backups. */
  privateActor?: ForumActorRef;
}

export interface ForumActivityActorSlot {
  slotId: string;
  publicAuthor: ForumPublicAuthor;
  actor: ForumActorRef;
  safePublicStyle: string;
}

export interface ForumPendingActivityEvent {
  id: string;
  ownerIdentityId: string;
  threadId: string;
  batchId: string;
  localId: string;
  actorSlotSnapshot: ForumActivityActorSlot;
  privateActor?: ForumActorRef;
  kind: "reply" | "author-update";
  body: string;
  replyTarget: { type: "thread" } | { type: "floor"; floor: number } | { type: "batch"; localId: string };
  scheduledAt: number;
  status: "pending" | "released" | "skipped";
  resolvedReplyId?: string;
  resolvedFloor?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ForumActivityTask {
  id: string;
  ownerIdentityId: string;
  threadId: string;
  trigger: "automatic" | "manual-thread-refresh" | "initial-replies" | "like-engagement" | "user-interaction";
  status: "running" | "succeeded" | "failed" | "blocked";
  startedAt: number;
  completedAt?: number;
  retryAfter?: number;
  pendingEvents: ForumPendingActivityEvent[];
  createdAt: number;
  updatedAt: number;
}

export interface ForumMutationEvent {
  type: "reply-created" | "thread-updated";
  ownerIdentityId: string;
  threadId: string;
  replyId?: string;
  publicAuthor?: ForumPublicAuthor;
  occurredAt: number;
}

export interface ForumUserProfile {
  ownerIdentityId: string;
  displayName: string;
  avatar?: string;
  avatarAssetId?: string;
  bio?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ForumVisitHistory {
  id: string;
  ownerIdentityId: string;
  threadId: string;
  lastVisitedAt: number;
  visitCount: number;
  publicSnapshot: ForumThreadPublicSnapshot;
}

export interface ForumReplyPublicSnapshot {
  id: string;
  floor: number;
  body: string;
  publicAuthor: ForumPublicAuthor;
  occurredAt: number;
  isDeleted?: boolean;
}

export interface ForumLikeHistoryRecord {
  id: string;
  ownerIdentityId: string;
  targetType: "thread" | "reply";
  threadId: string;
  replyId?: string;
  likedAt: number;
  publicSnapshot: {
    thread: ForumThreadPublicSnapshot;
    reply?: ForumReplyPublicSnapshot;
  };
}

export interface ForumNotification {
  id: string;
  eventKey: string;
  ownerIdentityId: string;
  type: "thread-reply" | "reply-reply";
  actorPublicSnapshot: ForumPublicAuthor;
  threadId: string;
  replyId: string;
  targetReplyId?: string;
  preview: string;
  occurredAt: number;
  readAt?: number;
}

export type ForumGenerationTrigger =
  | "refresh"
  | "initial-replies"
  | "lazy"
  | "like-engagement"
  | "manual-thread-refresh";
type ForumGenerationTaskStatus = "running" | "succeeded" | "failed" | "stale";

export interface ForumGenerationTask {
  id: string;
  taskKey: string;
  ownerIdentityId: string;
  relationId?: string;
  characterId?: string;
  threadId?: string;
  trigger: ForumGenerationTrigger;
  status: ForumGenerationTaskStatus;
  startedAt: number;
  completedAt?: number;
  retryAfter?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ForumThreadPublicSnapshot {
  threadId: string;
  title: string;
  body: string;
  publicAuthor: ForumPublicAuthor;
  occurredAt: number;
  replyCount: number;
  replies: Array<{
    id: string;
    floor: number;
    kind?: "reply" | "author-update";
    body: string;
    publicAuthor: ForumPublicAuthor;
    replyToFloor?: number;
    replyToAuthorName?: string;
    quotedText?: string;
    occurredAt: number;
  }>;
}

export interface ForumShare {
  id: string;
  ownerIdentityId: string;
  threadId: string;
  targetRelationId: string;
  conversationId: string;
  sourceMessageId: string;
  publicSnapshot: ForumThreadPublicSnapshot;
  createdAt: number;
}

/**
 * A disposable, public-text-only translation cache entry. Forum source text is
 * never replaced by this value.
 */
export interface ForumTranslation {
  id: string;
  ownerIdentityId: string;
  contentType: "thread" | "reply";
  contentId: string;
  sourceContentHash: string;
  targetLanguage: string;
  translatedTitle?: string;
  translatedBody: string;
  createdAt: number;
  lastAccessedAt: number;
}

export type MusicTrackSource = "local" | "network-link" | "netease";

export interface MusicTrack {
  id: string;
  title: string;
  artist: string;
  /** Runtime ObjectURL for a local file, or the persisted URL for a network track. */
  url: string;
  isLocal: boolean;
  /** Explicit provider identity; missing values are inferred for legacy tracks. */
  source?: MusicTrackSource;
  /** Provider-native ID for remote tracks; never used as a local IndexedDB key. */
  providerTrackId?: string;
  /** Account scope for remote provider records, when a provider account is involved. */
  providerAccountId?: string;
  /** Runtime-only expiry hint for a provider playback URL. */
  remoteUrlExpiresAt?: number;
  duration?: string;
  /** Local audio blobs live in MusicAppDB. Old tracks use id as the asset key. */
  audioAssetId?: string;
  audioMimeType?: string;
  /** Local cover blobs live in MusicAppDB; remote covers may use coverUrl. */
  coverAssetId?: string;
  coverMimeType?: string;
  coverUrl?: string;
}

export interface MusicPlaylist {
  id: string;
  name: string;
  tracks: string[]; // Track IDs
}

export type WorldBookScope =
  | { kind: "global" }
  | { kind: "character"; characterId: string }
  | { kind: "characters"; characterIds: string[] }
  | { kind: "identity"; userIdentityId: string }
  | { kind: "relationship"; relationId: string; characterId: string; userIdentityId: string };

export type WorldBookVisibility = "public" | "private";
export type WorldBookPurpose = "world_canon" | "persona_rule" | "relationship_context" | "generation_rule";
export type WorldBookPosition = "after_main_prompt" | "before_char_def" | "after_char_def" | "before_chat_history" | "at_depth";

export interface WorldBookEntry {
  id: string;
  title: string;
  category: string;
  content: string;
  timestamp: number;
  characterId?: string; // "global" or a specific character's ID
  /** Multiple canonical characters that may use this entry. */
  characterIds?: string[];
  /** New explicit scope; missing scope keeps legacy character/global reads compatible. */
  scope?: WorldBookScope;
  /** Public entries must opt in explicitly; missing visibility is legacy/private. */
  visibility?: WorldBookVisibility;
  purpose?: WorldBookPurpose;
  triggerType?: "keys" | "constant" | "vector";
  keywords?: string;
  isActive?: boolean;
  position?: WorldBookPosition;
  depth?: number;
}

export interface UserIdentity {
  id: string;
  /** Optional dev-only synthetic fixture namespace; production records omit it. */
  syntheticFixtureId?: string;
  name: string;
  avatar: string;
  signature: string;
  bio: string;
  /** Alias identities belong to the contacts identity switcher, not the main profile/settings surfaces. */
  kind?: "primary" | "alias";
  /** Stable owner space for grouping a primary identity and its aliases. */
  rootIdentityId?: string;
  /** The primary identity that owns this alias. Never inferred from names or avatars. */
  parentIdentityId?: string;
  /** Archived identities remain addressable so their history is not lost. */
  archived?: boolean;
  /** Stable ordering for identity managers; legacy records use array order. */
  sortOrder?: number;
}

export interface UserSettings {
  memoryEmbedding?: { enabled: boolean; apiEndpoint: string; model: string; apiKey: string; minimumSimilarity?: number };
  name: string;
  avatar: string;
  signature: string;
  bio: string;
  apiKey: string;
  selectedModel: string;
  wallpaper: string; // Wallpaper URL or base64
  /** Distinguishes an explicit user/preset wallpaper from legacy placeholder defaults. */
  wallpaperSource?: "user" | "preset" | "legacy-default" | null;
  /** When present, the actual wallpaper bytes live in IndexedDB. */
  wallpaperAssetId?: string | null;
  customIcons: Record<string, string>; // appKey -> image base64/URL or empty
  /** When present, custom icon bytes live in IndexedDB. */
  customIconsAssetId?: string | null;
  /** Four applications that remain pinned in the bottom Dock. */
  dockApps?: string[];
  bubbleCss: string; // Custom bubble CSS
  globalCss: string; // Custom global CSS
  /** CSS scoped to active chat conversation screens only. */
  chatGlobalCSS?: string;
  /** Selects the selector contract used to scope custom chat CSS. Legacy data defaults to v1. */
  chatCssApiVersion?: 1 | 2;
  /** Globally configured chat function icon resources. */
  chatIcons?: ChatIconOverrides;
  /** Imported, reusable CSS themes for the global chat settings page. */
  chatThemes?: ChatThemeEntry[];
  globalChatStylePreset?: "default" | "floating-cute" | "liquid-glass";
  /** Prevents the first-use liquid-glass defaults from overwriting later user colour choices. */
  liquidGlassTextDefaultsApplied?: boolean;
  /** Marks the complete liquid-glass bubble/background defaults as initialized. */
  liquidGlassVisualDefaultsApplied?: boolean;
  /** One-time migration marker for legacy unreadable liquid-glass palettes. */
  liquidGlassPaletteMigrationVersion?: number;
  liquidGlassOtherBubbleBg?: string;
  liquidGlassOtherBubbleColor?: string;
  liquidGlassOtherBubbleOpacity?: number;
  liquidGlassOtherBubbleRadius?: number;
  liquidGlassSelfBubbleBg?: string;
  liquidGlassSelfBubbleColor?: string;
  liquidGlassSelfBubbleOpacity?: number;
  liquidGlassSelfBubbleRadius?: number;
  liquidGlassBubbleTailEnabled?: boolean;
  liquidGlassBubbleTailVertical?: "top" | "center" | "bottom";
  liquidGlassBubblePosition?: "side" | "above" | "below";
  liquidGlassBubbleBorderEnabled?: boolean;
  liquidGlassBubbleBorderWidth?: number;
  liquidGlassOtherBubbleBorderColor?: string;
  liquidGlassSelfBubbleBorderColor?: string;
  activePreset: string; // Preset name
  momentsCover?: string; // Moments cover image URL or base64
  apiEndpoint?: string;
  apiTemperature?: number;
  streamCompatible?: boolean;
  apiPresets?: ApiPreset[];
  activeApiPresetId?: string;
  showHomeButton?: boolean;
  /** Hide the simulated phone status bar when enabled. */
  hideStatusBar?: boolean;
  /** When enabled, Enter inserts a line break in the chat composer; otherwise it sends only. */
  chatEnterKeyNewline?: boolean;
  dockColor?: string;
  dockOpacity?: number;
  widgetOpacity?: number;
  customFontName?: string;
  customFontData?: string;
  /** Global application typography. Uploaded font binaries live in IndexedDB. */
  globalFontSource?: "default" | "upload" | "url";
  globalFontName?: string;
  globalFontUrl?: string;
  globalFontAssetId?: string;
  globalFontSize?: number;
  iconBorderRadius?: number;
  iconBgOpacity?: number;
  iconBorderWidth?: number;
  iconBorderOpacity?: number;
  hideAppNames?: boolean;
  /** Color used for desktop application names. */
  desktopAppTextColor?: string;
  /** Built-in icon treatment; light keeps default glyphs legible on dark wallpapers. */
  desktopIconMode?: "light" | "dark";
  enableTimeAwareness?: boolean;
  /**
   * Opt-in automatic Moment comments/replies and relationship-network
   * interactions. Missing/false means off: publishing or commenting never
   * triggers paid generation until the user explicitly enables this.
   * The manual "let the relationship network join" action is exempt.
   */
  enableMomentAutoComment?: boolean;
  /**
   * Opt-in visual analysis of photos attached to the user's Moments.
   * Missing/false means off; no vision API call is made.
   */
  enableMomentPhotoAnalysis?: boolean;
  /**
   * Opt-in automatic forum generation after posting, replying, liking, or
   * commenting on a story thread. Missing/false means off; manual forum
   * refresh actions remain available.
   */
  enableForumAutoGeneration?: boolean;
  /**
   * Opt-in sharing of the current identity's memos/todos (and a few diary
   * entries) with characters in chat. Missing/false means off: nothing is
   * injected into chat prompts and the mention ledger is untouched. When on,
   * selected items are sent to the configured text API with each reply.
   */
  enableMemoChatSharing?: boolean;
  /**
   * Per-character daily cap for scheduler-driven proactive messages.
   * Missing means the default (3); 0 means unlimited. Agreed follow-ups
   * count toward the day but are not blocked by the cap.
   */
  proactiveMessageDailyLimit?: number;
  /** Max simultaneous proactive-message generations. Missing means 2. */
  proactiveMessageMaxConcurrent?: number;
  /**
   * Group-chat private-awareness decision calls (one extra API call per
   * selected member). Missing means "limited"; "off" makes no calls and
   * every member uses neutral guidance; "full" asks every member with
   * private context.
   */
  groupAwarenessMode?: "off" | "limited" | "full";
  /** Member cap for "limited" group awareness. Missing means 3. */
  groupAwarenessMaxMembers?: number;
  homeButtonPosition?: { x: number; y: number };
  identities?: UserIdentity[];
  activeIdentityId?: string;
  /** Version of the identity/alias ownership model. Added without rewriting history. */
  identityDataVersion?: number;
  avatarBorderRadius?: number;
  otherBubbleBg?: string;
  otherBubbleColor?: string;
  /** One-time repair version for unreadable legacy classic bubble palettes. */
  classicBubblePaletteMigrationVersion?: number;
  otherBubbleRadius?: number;
  otherBubbleOpacity?: number;
  selfBubbleBg?: string;
  selfBubbleColor?: string;
  selfBubbleRadius?: number;
  selfBubbleOpacity?: number;
  collapseConsecutiveAvatars?: boolean;
  hideHomeWelcomeWidget?: boolean;
  dockBorderRadius?: number;
  widgetBorderRadius?: number;
  iconBorderEnabled?: boolean;
  bubbleTailEnabled?: boolean;
  bubbleTailVertical?: "top" | "center" | "bottom";
  bubblePosition?: "side" | "above" | "below";
  /** Base vertical gap between rendered chat message rows, in pixels. */
  bubbleSpacing?: number;
  hideNicknames?: boolean;
  bubbleBorderEnabled?: boolean;
  bubbleBorderWidth?: number;
  otherBubbleBorderColor?: string;
  selfBubbleBorderColor?: string;
  avatarBorderEnabled?: boolean;
  avatarBorderWidth?: number;
  avatarBorderColor?: string;

  // Voice synthesis settings. The legacy enableMiniMaxTts key remains the global switch.
  enableMiniMaxTts?: boolean;
  ttsProvider?: "minimax" | "mossland" | "elevenlabs";
  minimaxApiKey?: string;
  minimaxGroupId?: string;
  minimaxModel?: string;
  minimaxSpeed?: number;
  minimaxPitch?: number;
  minimaxVol?: number;
  minimaxProxyUrl?: string;
  mosslandApiEndpoint?: string;
  mosslandApiKey?: string;
  mosslandModel?: string;
  elevenlabsApiEndpoint?: string;
  elevenlabsApiKey?: string;
  elevenlabsModel?: string;
  /** Enables request-time emotional delivery for supported TTS models. */
  ttsEmotionEnabled?: boolean;
  /** Controls how strongly the inferred delivery tag is expressed. */
  ttsEmotionIntensity?: "natural" | "clear" | "strong";

  // OpenAI Images compatible settings. Disabled by default so no image request
  // can occur until both this and the canonical Character setting are enabled.
  enableImageGeneration?: boolean;
  /** Separate global gate for unsolicited character image actions. */
  enableProactiveImageGeneration?: boolean;
  imageApiPresets?: ImageApiPreset[];
  activeImageApiPresetId?: string;
}

export type UserSettingsUpdate = UserSettings | ((previous: UserSettings) => UserSettings);

export interface CharacterApiConfig {
  enabled: boolean;
  presetId?: string;
  custom?: Omit<ApiPreset, "id">;
}

export interface ApiPreset {
  id: string;
  name: string;
  apiEndpoint: string;
  apiKey: string;
  selectedModel: string;
  apiTemperature: number;
  streamCompatible: boolean;
}

export interface StylePreset {
  id: string;
  name: string;
  bubbleCss: string;
  globalCss: string;
  wallpaper: string;
  themeColor: string;
  /** Optional semantic palette applied by the global theme preset runtime. */
  themeTokens?: ThemeTokenSet;
  /** Optional swatches shown in the preset library preview. */
  previewColors?: string[];
}

export type ThemeTokenMap = Record<string, string>;

interface ThemeTokenSet {
  light: ThemeTokenMap;
  dark?: ThemeTokenMap;
}

export interface HomeScreenItem {
  id: string;
  type: "app" | "widget";
  widgetType?: "album" | "calendar-album" | "time" | "music" | "dual-music" | "anniversary" | "todo" | "reading" | "chat-stats" | "welcome";
  size: "1x1" | "2x2" | "1x4" | "2x3" | "2x4";
  /** Legacy mirror kept during migration. position.page is authoritative. */
  page: number;
  position?: HomeScreenPosition;
}

export interface HomeScreenPosition {
  page: number;
  row: number;
  column: number;
}

export interface DualMusicWidgetConfig {
  widgetId: string;
  ownerIdentityId: string;
  relationId?: string;
  /** Canonical profile reference only; relationId remains the ownership boundary. */
  characterId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface IdentityMusicState {
  ownerIdentityId: string;
  currentTrackId?: string;
  recentTrackIds: string[];
  updatedAt: number;
}

export interface RelationshipMusicState {
  relationId: string;
  conversationId: string;
  /** Canonical profile reference only. */
  characterId: string;
  currentTrackId?: string;
  recentTrackIds: string[];
  selectedAt?: number;
  nextRefreshAt?: number;
  selectionReason?: string;
  selectionSource?: "ai" | "local";
  updatedAt: number;
}

export interface MemoryItem {
  id: string;
  characterId: string;
  /** The direct relationship that owns this remembered interaction. */
  relationId?: string;
  /** Optional scope metadata for records created by newer memory writers. */
  userIdentityId?: string;
  conversationId?: string;
  /** The Moment that created this automatic memory, when applicable. */
  sourceMomentId?: string;
  /** The cinema media that created this compatibility memory, when applicable. */
  sourceCinemaId?: string;
  /** Authoritative Truth Layer records represented by this compatibility view. */
  sourceKnowledgeClaimIds?: string[];
  /** Temporarily excludes this record from recall without deleting its content. */
  recallDisabled?: boolean;
  content: string;
  timestamp: number;
  importance?: number; // 1-10, default 5
  isManual?: boolean;
  /** A confirmed reading interaction may mirror into this exact relationship only. */
  sourceReadingRoomId?: string;
  sourceReadingCommentId?: string;
  sourceReadingEvidence?: {
    bookId: string;
    chapterId?: string;
    paragraphAnchorId?: string;
  };
}

export interface MusicPlaybackHistoryItem {
  id: string;
  ownerIdentityId: string;
  trackId: string;
  title: string;
  artist: string;
  source?: MusicTrackSource;
  providerTrackId?: string;
  providerAccountId?: string;
  playedAt: number;
}

export interface MusicRemoteLibraryItem {
  id: string;
  ownerIdentityId: string;
  provider: "netease";
  providerAccountId: string;
  providerTrackId: string;
  title: string;
  artist: string;
  coverUrl?: string;
  savedAt: number;
}

export type RedPacketMode = "lucky" | "exclusive";

export interface RedPacketPayload {
  mode: RedPacketMode;
  totalAmount: number;
  count: number;
  greeting: string;
  recipientId?: string;
  recipientName?: string;
}

export interface MemoryVaultSettings {
  extractModel: string;
  extractModelConfigured?: boolean;
  legacyExtractModel?: string;
  recallCount: number;
  autoExtract: boolean;
  extractInterval: number;
}

export interface MemoryArchiveStats {
  sourceMessageCount: number;
  acceptedTruthCount: number;
  summaryCount: number;
  ruleCount: number;
  compatibilityCount: number;
  rejectedCandidateCount: number;
}

export interface ImmediateSummaryTask {
  characterId: string;
  relationId?: string;
  conversationId?: string;
  status: "idle" | "summarizing" | "completed" | "error";
  rounds: number;
  extractedCount: number;
  archiveStats?: MemoryArchiveStats;
  error?: string;
}

export interface OfflineStory {
  id: string;
  characterId: string;
  /** Exact identity that created this story. Legacy records infer it from relation/character. */
  ownerIdentityId?: string;
  /** Direct relationship that owns this story. Group stories intentionally leave this unset. */
  relationId?: string;
  conversationId?: string;
  characterIds?: string[];
  /** Frozen display data for multiplayer story cards; live characters remain authoritative for prompts. */
  participantSnapshots?: Array<{
    id: string;
    name: string;
    avatar?: string;
  }>;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** One-time director guidance, consumed after the next successful generation. */
  oneTimeGuidance?: string;
  /** Ongoing director guidance, applied to every future generation. */
  ongoingGuidance?: string;
  mode: "director" | "continue" | "if";
  ifPrompt?: string;
  sourceChatId?: string; // Optional reference source
  sourceChatMsgCount?: number;
  /** Confirmed appointment that explicitly opened this continuation. */
  sourceAppointmentId?: string;
  /** One-shot request for the inviting character to open the first scene. */
  autoStartFirstAct?: boolean;
  messages: Message[];
  wordLimit?: number;
  partnerPerspective?: string;
  userPerspective?: string;
  /** Defaults to true for legacy stories. When false, AI cannot speak or decide for the user. */
  allowCharacterToSpeakForUser?: boolean;
  stylePresetId?: string;
  stylePromptName?: string;
  stylePromptContent?: string;
  showAvatars?: boolean;
  customCss?: string;
  /** Optional local wallpaper asset; when present it overrides custom CSS backgrounds. */
  backgroundImageAssetId?: string;
  backgroundImageMimeType?: string;
  /** Continue-mode stories inherit this from the source chat; other modes choose it at creation. */
  enableTimeAwareness?: boolean;
  /** Confirmed Truth/manual-memory snapshot captured for this isolated story. */
  knowledgeSnapshot?: string[];
  /** Adapter-validated source references captured by an explicit online import. */
  memoryReadFrame?: unknown;
  /** Per-participant memory snapshot for multi-character stories. */
  memberKnowledgeSnapshots?: Record<string, string[]>;
  /** Frozen at the moment an online chat is explicitly imported into this story. */
  importedContext?: {
    messages: Message[];
    memories: string[];
    /** Deterministic facts extracted at the online → offline handoff. */
    handoffFacts?: OfflineHandoffFact[];
    /** Group imports keep each member's relationship-private memory separate. */
    memberMemories?: Record<string, string[]>;
    /** Legacy imported world-book copy; new stories use the current world book directly. */
    worldBook?: string[];
    importedAt: number;
  };
  archivedAt?: number;
  archivedMemoryIds?: string[];
  /** Number of story messages already condensed into online memory. */
  lastSyncedMessageCount?: number;
  memorySyncStatus?: "pending" | "synced" | "partial" | "failed";
  /** Resumable business candidates; never provider prompts or API configuration. */
  memoryArchiveWork?: Record<string,OfflineArchiveCheckpoint>;
  /** Version 3 proves full-source repair or a new revision-aware archive. */
  memoryArchiveVersion?:3;
  memoryRepair?: {
    version:1;scopeKey:string;sourceRevisions:Record<string,string>;nextBatch:number;totalBatches:number;
    stagedClaims:unknown[];checkpoint?:OfflineArchiveCheckpoint;status:"running"|"failed";
  };
  memorySyncReport?: {retained:number;review:number;skipped:number;failed:number};
  lastMemorySyncAt?: number;
  /** Last automatic/manual archive failure; automatic retries cool down for 10 minutes after this. */
  lastMemorySyncFailureAt?: number;
  /** User-facing diagnostic retained when a memory extraction attempt fails. */
  lastMemorySyncError?: string;
  syncedSourceMessageIds?: string[];
  /** Semantic source revisions committed by the last successful offline consolidation. */
  syncedSourceMessageRevisions?: Record<string,string>;
  memorySyncOutcome?: "retained" | "skipped" | "review";
  /** Durable one-shot bridge from a completed offline story back to this relationship's online chat. */
  onlineHandoff?: {
    status: "pending" | "acknowledged";
    createdAt: number;
    startedAt: number;
    endedAt: number;
    sourceMessageIds: string[];
    sourceMessageRevisions?: Record<string,string>;
    /** Successful online replies that received this hidden bridge. */
    deliveredReplyCount?: number;
    acknowledgedAt?: number;
  };
}

export interface Sticker {
  id: string;
  name: string;
  url: string; // Dynamic ObjectURL or base64/url
  /** Cached multimodal understanding. Chat prompts use this instead of an inaccessible blob/url. */
  semanticDescription?: string;
}

export interface OfflineHandoffFact {
  id: string;
  sourceMessageIds: string[];
  speaker: "user" | "character";
  kind: "schedule" | "plan" | "preference" | "context";
  content: string;
  /** Human-readable absolute local time resolved from relative words such as 明天/明晚. */
  normalizedTime?: string;
  sourceTimestamp: number;
}

export interface StickerGroup {
  id: string;
  name: string;
  stickers: Sticker[];
}




/** Business checkpoint is generic to keep public types independent of memory internals. */
export interface OfflineArchiveCheckpoint<TCandidate=unknown> {
 impressionCandidates?: readonly unknown[];
 version:1; scope:{characterId:string;relationId:string;userIdentityId:string;conversationId?:string};
 sourceRevisions:Record<string,string>; extracted:boolean; candidates:TCandidate[];
 reviewedIds:string[]; skippedIds:string[]; failures:{candidateIds:string[];code:string}[];
 rejectedCandidateCount:number; valueSkippedCount:number;
}
