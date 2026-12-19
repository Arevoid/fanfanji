import { useDesktopSwipeMotion } from "./features/home/useDesktopSwipeMotion";
import { cachedModule, startAppPreloading, COMMON_APP_PRELOAD_ORDER } from "./features/home/appPreloading";
import { useAppNavigation } from "./features/home/useAppNavigation";
import { AppOpeningPlaceholder } from "./features/home/AppOpeningPlaceholder";
import { canEditPendingMessage } from "./domain/chat/pendingMessageEdit";
import { createPendingMessageMutationQueue } from "./features/chat/services/pendingMessageMutationQueue";
import { resolveCharacterTextSettings } from "./domain/character/characterTextApiRouting";
import { selectOfflineExtractionSettings } from "./domain/memory/offlineExtractionSettings";
import type { MemoryExtractionApiResult } from "./domain/memory/memoryTypes";
import { createOfflineStoryMemorySyncActions } from "./features/offline/hooks/useOfflineStoryMemorySyncActions";
import { installOfflineArchiveExecutor } from "./features/offline/services/offlineArchiveQueue";
import { installCharacterTextApiContext } from "./domain/character/characterTextApiRouting";
import React, { useState, useEffect, useLayoutEffect, useRef } from "react";
import { motion } from "motion/react";
import { subscribeOfflineMemorySyncNotifications } from "./features/offline/services/offlineMemorySyncNotifications";
import { createId } from "./core/id/createId";
import { apiChat, apiExtractMemoriesWithModelFallback } from "./utils/apiHelper";
import { prepareMemoryIdentityRegistry } from "./features/characterKnowledge/services/memoryIdentityRegistryService";
import { createMemorySettingReviewer } from "./features/characterKnowledge/services/memorySettingReviewService";
import { audioDb, getTrackAudioAssetId } from "./utils/audioDb";
import { hydrateSettingsOverlays, loadSettings, resolveSettingsUpdate, saveSettings, saveSettingsAsync } from "./core/storage/repositories/settingsRepository";
import { getLocalStorage, readString, remove as removeStoredValue, STORAGE_WRITE_FAILURE_EVENT, writeJson, writeString } from "./core/storage/storageAdapter";
import { readArray } from "./core/storage/repositories/repositoryUtils";
import { flushCharacters, initializeCharacterRepository, loadCharacters, saveCharacters } from "./core/storage/repositories/characterRepository";
import { flushMessages, initializeMessages, loadMessages, saveMessages } from "./core/storage/repositories/messageRepository";
import {
  consumeMessagePersistenceDecision,
  createMessagePersistenceLifecycle,
  markMessageHydrated,
  markMessageSnapshotPersisted,
} from "./core/messagePersistenceLifecycle";
import { flushMoments, initializeMomentRepository, loadMoments, saveMoments } from "./core/storage/repositories/momentRepository";
import { recordDeletedCharacterMoment } from "./features/moments/services/momentGenerationGuard";
import { removeMemoriesForMoment } from "./features/moments/services/momentMemory";
import { sanitizeMomentPublishText } from "./features/moments/services/momentContent";
import { cleanAndExtractMoment } from "./features/moments/services/chatMomentUtils";
import { generateRelationshipNetworkNpcMoment } from "./features/moments/services/relationshipNetworkNpcMomentService";
import { upsertMomentPreservingOrder } from "./features/moments/services/momentState";
import { limitMomentCommentsPerActor } from "./features/moments/services/momentCommentLimit";
import { migrateMomentIdentitySnapshots, toggleMomentLike } from "./features/moments/services/momentIdentityPresentation";
import { loadWorldBookEntries, saveWorldBookEntries } from "./core/storage/repositories/worldBookRepository";
import { loadMemories, loadMemorySettings, saveMemories, saveMemorySettings, confirmMemoryPersistence } from "./core/storage/repositories/memoryRepository";
import { loadOfflineStories, mergeOfflineStoryCollections, installOfflineSourceReader } from "./core/storage/repositories/offlineRepository";
import { offlineStoryDb } from "./core/storage/offlineStoryDb";
import { isIndexedDbAvailable, isMessageEntryStoreEnabled, isOfflineStoryEntryStoreEnabled } from "./core/storage/contentStorageFlags";
import { isContentStorageMigrationActive } from "./core/storage/contentStorageRuntimeLock";
import { loadRelationships, saveRelationships } from "./core/storage/repositories/relationshipRepository";
import { startCharacterContinuityRuntime } from "./features/characterKnowledge/services/characterContinuityRuntime";
import { mutateSourceMessages } from "./features/characterKnowledge/services/sourceMessageMutationService";
import { appendMany as appendKnowledgeClaims, loadKnowledgeClaims, retractBySourceMessageIds, retractBySourceStoryIds } from "./core/storage/repositories/characterKnowledgeRepository";
import { loadConversationSummaries, retractConversationSummariesBySourceMessageIds, conversationSummaryRepository } from "./core/storage/repositories/conversationSummaryRepository";
import { loadBehaviorCorrections, retractBehaviorCorrectionsBySourceMessageIds } from "./core/storage/repositories/behaviorCorrectionRepository";
import { initializeInnerVoiceRepository, loadInnerVoiceRecords, removeInnerVoicesByCharacter, saveInnerVoiceRecords } from "./core/storage/repositories/innerVoiceRepository";
import { loadScheduleStore, removeAppointmentsByIds, removeAppointmentsByRelations, saveScheduleStore, upsertAppointment } from "./core/storage/repositories/scheduleRepository";
import { loadCharacterScheduleStore, removeCharacterScheduleByIds, removeCharacterScheduleForRelations, saveCharacterScheduleEntry, loadUserScheduleStore, removeUserScheduleEntry, saveUserScheduleEntry, loadPeriodStore, removePeriodRecordById, savePeriodRecord } from "./features/schedule/scheduleDataService";
import { projectAppointmentsToScheduleEntries } from "./domain/schedule/scheduleProjection";
import type { Appointment } from "./domain/schedule/scheduleTypes";
import { createCharacterScheduleEntry, type CharacterScheduleEntry } from "./domain/characterLife/scheduleRuntime";
import type { CalendarViewItem, PeriodRecord, UserScheduleEntry } from "./domain/schedule/calendarTypes";
import { loadPresets, savePresets } from "./core/storage/repositories/presetRepository";
import { commitForumMutation, loadForumActivityTasks, loadForumActorStates, loadForumGenerationTasks, loadForumReplies, loadForumShares, loadForumThreads } from "./core/storage/repositories/forumRepository";
import { MemoryService, formatDelicateMemoryDiary, formatExtractedMemorySummary } from "./domain/memory/MemoryService";
import { resolveArchiveCursorAfterRemoval, selectImmediateSummarySegment } from "./domain/memory/chatArchiveTurns";
import { commitMemoryWriteBundle } from "./domain/memory/memoryWriteCoordinator";
import { reconcileMemoryProjectionJobsOnStartup } from "./core/memory/memoryProjectionStartupReconciliation";
import { runPendingConversationSummaryProjections } from "./core/memory/memoryProjectionRunner";
import { migrateLegacyCharacterIdentityData, resolveCanonicalCharacterId } from "./domain/character/characterIdentity";
import { migrateLegacyRelationshipData } from "./domain/relationship/relationshipMigration";
import { removeCanonicalCharacterData } from "./domain/relationship/relationshipCleanup";
import { cleanupForumDataForDeletedCharacter } from "./domain/forum/forumShare";
import { cleanupDiaryForRelations } from "./domain/diary/diaryCleanup";
import { loadDiaryEntries, loadDiaryGenerationTasks, loadDiaryShares, loadDiaryTranslations, saveDiaryEntries, saveDiaryGenerationTasks, saveDiaryShares, saveDiaryTranslations } from "./core/storage/repositories/diaryRepository";
import { removeForumGenerationTasksByRelations } from "./domain/forum/forumGenerationGuard";
import { loadImageGenerationRecords, removeImageGenerationRecordsByCharacter, saveImageGenerationRecords } from "./core/storage/repositories/imageGenerationRepository";
import { applyLiquidGlassTextDefaults } from "./features/chat/styles/liquidGlassDefaults";
import { useRuntimeErrorMonitoring } from "./features/monitoring/hooks/useRuntimeErrorMonitoring";
import {
  bindDualMusicWidget,
  loadDualMusicWidgetConfigs,
  loadIdentityMusicStates,
  loadRelationshipMusicStates,
  removeMusicDataByRelations,
  removeMusicTrackReferences,
  saveDualMusicWidgetConfigs,
  saveIdentityMusicStates,
  saveRelationshipMusicStates,
  upsertIdentityMusicTrack,
} from "./core/storage/repositories/musicWidgetRepository";
import { imageAssetDb } from "./utils/imageAssetDb";
import { createCharacterPhone, getCharacterPhone, initializeCharacterPhoneRepository, listCharacterPhonesForOneTimeCleanup, removeCharacterPhonesByCharacterIds, saveCharacterPhone } from "./core/storage/repositories/characterPhoneRepository";
import { runCharacterPhoneIsolationRepair, runCharacterPhoneOneTimeCleanup } from "./core/storage/characterPhoneOneTimeCleanup";
import { normalizeCharacterPhoneProactiveMessages } from "./features/characterPhone/characterPhoneContent";
import { isTransparencyPreservedImage } from "./utils/pngParser";
import { createRelationship, DEFAULT_IDENTITY_ID, findPrimaryIdentityForIdentity, getConversationId, getOfflineModeStorageKey, getOfflineStoryStorageKey, normalizeRelationshipIdentityScopes, type CharacterRelationship } from "./domain/relationship/characterRelationship";
import { resolveRelationshipNetworkNpcActor } from "./domain/relationshipNetwork/relationshipNetworkNpcActor";
import type { RelationshipNetworkNpc } from "./domain/relationshipNetwork/relationshipNetworkTypes";
import { findRelationshipNetworkChatLink, loadRelationshipNetworkChatLinks } from "./core/storage/repositories/relationshipNetworkChatLinkRepository";
import { findRelationshipNetworkNpcAutomationState, upsertRelationshipNetworkNpcAutomationState } from "./core/storage/repositories/relationshipNetworkNpcAutomationRepository";
import { listRelationshipNetworkMapsForIdentity, listRelationshipNetworkNpcsForIdentity, loadRelationshipNetworkNpcs } from "./core/storage/repositories/relationshipNetworkRepository";
import {
  appendRelationshipNetworkPendingMoment,
  listRelationshipNetworkPendingMomentsForIdentity,
  removeRelationshipNetworkPendingMoment,
} from "./core/storage/repositories/relationshipNetworkPendingMomentRepository";
import type { RelationshipNetworkPendingMoment } from "./domain/relationshipNetwork/relationshipNetworkTypes";
import { selectRelationshipNetworkNpcMomentAutomationCandidate } from "./features/moments/services/relationshipNetworkNpcAutomationService";
import type { RelationshipNetworkNpcMomentAutomationTrigger } from "./features/moments/services/relationshipNetworkNpcAutomationService";
import { captureRelationshipCreatedEvent } from "./features/characterLife/services/characterEventCaptureService";
import { messageMatchesMutationScope, type MessageMutationScope } from "./features/chat/context/directInteractionScope";
import { RED_PACKET_STATUSES_KEY, removePaymentStatusesByRelation, removePaymentStatusesForMessages, type RedPacketStatusMap } from "./features/chat/services/paymentScope";
import { repairLegacyCharacterPhoneOwnership } from "./features/characterPhone/characterPhoneOwnership";
import { Character, Message, Moment, UserIdentity, UserSettings, StylePreset, MusicTrack, MusicPlaylist, WorldBookEntry, MomentComment, HomeScreenItem, MemoryItem, MemoryVaultSettings, ImmediateSummaryTask, OfflineStory, InnerVoiceRecord, type DualMusicWidgetConfig, type HomeScreenPosition, type IdentityMusicState, type RelationshipMusicState, type UserSettingsUpdate } from "./types";
import type { CharacterPhoneImageSaveInput } from "./domain/characterPhone/types";
import type { CharacterPhonePost, CharacterPhonePostComment } from "./domain/characterPhone/types";
import { 
  AlbumWidget, 
  CalendarAlbumWidget,
  TimeWidget,
  MusicWidget,
  DualMusicWidget,
  AnniversaryWidget, 
  TodoWidget, 
  ReadingWidget,
  ChatStatsWidget,
  WelcomeWidget,
  AddWidgetSheet 
} from "./components/HomeScreenWidgets";

const scheduleDateKey = (date: Date): string => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
import {
  HOME_GRID_COLUMNS,
  MAX_HOME_GRID_ROWS,
  MAX_HOME_PAGES,
  canPlaceAt,
  findFirstAvailablePosition,
  getHomeGridPositionFromPoint,
  getHighestOccupiedPage,
  getHomeItemDimensions,
  getOverlappingItemIds,
  getResponsiveHomeGridRowCount,
  getVisibleHomePageCount,
  normalizeHomeItemSize,
  normalizeHomeScreenLayout,
  placeItemAt,
  placeItemWithDisplacement,
  swapOneByOneItems,
} from "./features/home/homeGrid";
import { applyRelationshipRecommendation, recommendDualMusicTrack } from "./features/music/services/dualMusicRecommendationService";
import { isNeteaseMusicTrack, normalizeMusicTrack } from "./features/music/services/musicTrackModel";
import { getNeteaseTrackStreamUrl } from "./features/music/services/neteaseMusicApi";
import { loadMusicPlaybackHistory, recordMusicPlayback } from "./core/storage/repositories/musicPlaybackHistoryRepository";
import type { MusicPlaybackHistoryItem } from "./types";
import type { NeteaseMusicQuality } from "./features/music/neteaseTypes";
import { getMusicPlaybackAction, shouldRecordIdentityListening } from "./features/music/services/musicPlayback";
import { persistDirectChatMemoryLongEvidenceArtifact } from "./features/chat/services/directChatMemoryLongEvidencePersistenceClient";
import { resolveDesktopBackground } from "./features/theme/desktopBackground";
import { useTheme } from "./features/theme/ThemeProvider";
import { applyThemePresetToRoot, BERRY_GRID_PRESET, resolveThemePreset } from "./features/theme/themePresetLibrary";
import { BerryGridIcon, type BerryGridIconId } from "./features/theme/berryGridIcons";
import { useGlobalTypography } from "./features/theme/useGlobalTypography";
import { useVisualViewport } from "./features/viewport/useVisualViewport";
import { removeCharacterLifeEventsForRelations } from "./features/characterLife/services/characterEventCaptureService";
import { listByRelation as listCharacterEventsByRelation, retractByOfflineStoryIds } from "./core/storage/repositories/characterEventRepository";
import { removeCharacterTruthForRelationsDurable as removeCharacterTruthForRelations } from "./features/characterKnowledge/services/characterTruthCleanupService";
import { loadMomentTopicRecords, removeMomentTopicsForCharacters, removeMomentTopicsForMoments } from "./core/storage/repositories/momentTopicRepository";
import { removeProactiveTopicsForRelations, removeProactiveTopicsForCharacters } from "./core/storage/repositories/proactiveTopicRepository";
import { runLegacyCharacterKnowledgeMigration } from "./features/characterKnowledge/services/legacyCharacterKnowledgeMigrationRunner";
import { createConversationSummaryRecord } from "./features/characterKnowledge/services/conversationSummaryService";
import { isInternalDeliveryMarkerOnly } from "./features/chat/services/messageParser";
import { getNotificationChatTarget, isNotificationForActiveChat } from "./features/chat/services/chatNotificationScope";
import { claimAppointmentReminder, getAppointmentReminder } from "./features/schedule/appointmentReminderService";
import { MOMENT_CHARACTER_EXPRESSION_PROMPT } from "./utils/livingPrompt";
import { USER_DATA_RESET_EVENT, type UserDataAppId } from "./features/settings/userDataDeletion";
import { createIdentityScope } from "./domain/identity/identityScope";
import {
  migrateLegacyClassicBubblePreset,
  migrateUnreadableClassicBubblePalette,
} from "./features/chat/styles/classicBubblePreset";
import StatusBar from "./components/StatusBar";
import { resolveActiveChatStylePreset } from "./features/chat/styles/chatStylePreset";
import { useForumActivityEngine } from "./features/forum/hooks/useForumActivityEngine";
import {
  FRESH_DESKTOP_DEFAULT_APP_IDS,
  shouldSeedFreshDesktopDefaults,
} from "./features/home/freshInstallPolicy";
import {
  BookOpen,
  BookOpenText,
  Bookmark,
  CalendarDays,
  Cloud,
  ContactRound,
  Film,
  Network,
  Images,
  Layers3,
  MessageCircle,
  MessagesSquare,
  Music2,
  NotebookTabs,
  NotebookText,
  BookHeart,
  Palette,
  PartyPopper,
  ScanLine,
  Settings as SettingsIcon,
  Eye,
  ShoppingBag,
  WalletCards,
  Smartphone,
  X
} from "lucide-react";

const loadAppChat = cachedModule(() => import("./components/AppChat"));
const loadAppArchives = cachedModule(() => import("./components/AppArchives"));
const loadAppWorldBook = cachedModule(() => import("./components/AppWorldBook"));
const loadAppMusic = cachedModule(() => import("./components/AppMusic"));
const loadAppForum = cachedModule(() => import("./components/AppForum"));
const loadAppNotes = cachedModule(() => import("./components/AppNotes"));
const loadAppDiary = cachedModule(() => import("./components/AppDiary"));
const loadAppStore = cachedModule(() => import("./components/AppStore"));
const loadAppSettings = cachedModule(() => import("./components/AppSettings"));
const loadAppMemory = cachedModule(() => import("./components/AppMemory"));
const loadAppOffline = cachedModule(() => import("./components/AppOffline"));
const loadAppSchedule = cachedModule(() => import("./components/AppSchedule"));
const loadAppReading = cachedModule(() => import("./components/AppReading"));
const loadAppCinema = cachedModule(() => import("./components/AppCinema"));
const loadAppCharacterPhone = cachedModule(() => import("./components/AppCharacterPhone"));
const loadAppRelationshipNetwork = cachedModule(() => import("./components/AppRelationshipNetwork"));
const loadAppSms = cachedModule(() => import("./components/AppSms"));
const loadAppNow = cachedModule(() => import("./components/AppNow"));

// Vite can briefly return a failed module response while the dev server is
// transforming the large chat module. Give the same navigation attempt one
// bounded retry, and make preload failures non-fatal to the actual click.
type LazyModuleWithDefault = { default: unknown };

const isLazyModuleWithDefault = (value: unknown): value is LazyModuleWithDefault => Boolean(
  value
  && typeof value === "object"
  && "default" in value
  && (value as { default?: unknown }).default,
);

const loadModuleWithDefault = async <T extends LazyModuleWithDefault>(loader: () => Promise<T>): Promise<T> => {
  const module = await loader();
  if (!isLazyModuleWithDefault(module)) {
    throw new Error("Lazy module default export unavailable");
  }
  return module;
};

const withModuleRetry = <T extends LazyModuleWithDefault>(loader: () => Promise<T>) => async (): Promise<T> => {
  try {
    return await loadModuleWithDefault(loader);
  } catch (firstError) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    try {
      return await loadModuleWithDefault(loader);
    } catch {
      throw firstError;
    }
  }
};

const APP_LOADERS: Record<string, () => Promise<unknown>> = {
  chat: withModuleRetry(loadAppChat),
  archives: withModuleRetry(loadAppArchives),
  worldbook: withModuleRetry(loadAppWorldBook),
  music: withModuleRetry(loadAppMusic),
  forum: withModuleRetry(loadAppForum),
  notes: withModuleRetry(loadAppNotes),
  diary: withModuleRetry(loadAppDiary),
  store: withModuleRetry(loadAppStore),
  settings: withModuleRetry(loadAppSettings),
  memory: withModuleRetry(loadAppMemory),
  offline: withModuleRetry(loadAppOffline),
  schedule: withModuleRetry(loadAppSchedule),
  reading: withModuleRetry(loadAppReading),
  cinema: withModuleRetry(loadAppCinema),
  "character-phone": withModuleRetry(loadAppCharacterPhone),
  "relationship-network": withModuleRetry(loadAppRelationshipNetwork),
  sms: withModuleRetry(loadAppSms),
};

const preloadApp = (appId: string) => {
  const loader = APP_LOADERS[appId];
  if (loader) void loader().catch((error) => {
    console.warn(`预加载应用 ${appId} 失败，打开时将再次尝试。`, error);
  });
};

const IDLE_PRELOAD_APP_IDS = COMMON_APP_PRELOAD_ORDER;

// Use the same bounded retry for the component that is actually rendered.
// Preloading alone cannot recover a WebKit service-worker update that cancels
// the first dynamic import: React.lazy would otherwise keep the rejected
// promise forever and render a blank error boundary.
const AppChat = React.lazy(withModuleRetry(loadAppChat));
const AppArchives = React.lazy(withModuleRetry(loadAppArchives));
const AppWorldBook = React.lazy(withModuleRetry(loadAppWorldBook));
const AppMusic = React.lazy(withModuleRetry(loadAppMusic));
const AppForum = React.lazy(withModuleRetry(loadAppForum));
const AppNotes = React.lazy(withModuleRetry(loadAppNotes));
const AppDiary = React.lazy(withModuleRetry(loadAppDiary));
const AppStore = React.lazy(withModuleRetry(loadAppStore));
const AppSettings = React.lazy(withModuleRetry(loadAppSettings));
const AppMemory = React.lazy(withModuleRetry(loadAppMemory));
const AppOffline = React.lazy(withModuleRetry(loadAppOffline));
const AppSchedule = React.lazy(withModuleRetry(loadAppSchedule));
const AppReading = React.lazy(withModuleRetry(loadAppReading));
const AppCinema = React.lazy(withModuleRetry(loadAppCinema));
const AppCharacterPhone = React.lazy(withModuleRetry(loadAppCharacterPhone));
const AppRelationshipNetwork = React.lazy(withModuleRetry(loadAppRelationshipNetwork));
const AppSms = React.lazy(withModuleRetry(loadAppSms));
const AppNow = React.lazy(withModuleRetry(loadAppNow));
class LazyAppErrorBoundary extends React.Component<
  React.PropsWithChildren<{ visible?: boolean }>,
  { error: Error | null }
> {
  state = { error: null as Error | null };

  constructor(props: React.PropsWithChildren<{ visible?: boolean }>) {
    super(props);
  }

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error("[LazyAppBoundary] 应用模块加载或渲染失败", error, info);
    if (isLazyModuleLoadError(error)) {
      void recoverFromLazyModuleError();
    }
  }

  componentDidUpdate(previousProps: React.PropsWithChildren<{ visible?: boolean }>) {
    // App instances stay mounted when the user returns to the desktop. If a
    // lazy import failed once, clear the boundary when the app is opened
    // again so the recovery path gets another chance instead of reusing the
    // previous error screen forever.
    const currentProps = (this as unknown as { props: React.PropsWithChildren<{ visible?: boolean }> }).props;
    if (!previousProps.visible && currentProps.visible && this.state.error) {
      (this as unknown as { setState: (nextState: { error: Error | null }) => void }).setState({ error: null });
    }
  }

  render() {
    const currentProps = (this as unknown as { props: React.PropsWithChildren<{ visible?: boolean }> }).props;
    if (!this.state.error) return currentProps.children;
    const message = this.state.error.message || "未知错误";
    const isModuleError = /dynamically imported module|importing a module script failed|loading chunk|failed to fetch/i.test(message);
    return (
      <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 bg-[var(--app-bg)] px-6 text-center text-[var(--text-secondary)]" role="alert">
        <span className="text-sm font-semibold text-[var(--text-primary)]">{isModuleError ? "应用版本正在更新" : "应用加载失败"}</span>
        <span className="max-w-[18rem] text-xs leading-5">{isModuleError ? "检测到旧版资源缓存，刷新后会重新加载最新模块。" : "请刷新后继续；如果反复出现，可把错误信息提供给我们。"}</span>
        <button type="button" className="rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-white" onClick={() => window.location.reload()}>刷新并重试</button>
        <details className="max-w-[18rem] text-left text-[10px] text-[var(--text-tertiary)]">
          <summary className="cursor-pointer text-center">查看诊断信息</summary>
          <code className="mt-2 block break-words rounded-lg bg-[var(--surface-muted)] p-2">{message}</code>
        </details>
      </div>
    );
  }
}

const isLazyModuleLoadError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error || "");
  return /dynamically imported module|importing a module script failed|loading chunk|failed to fetch|cannot access .*uninitialized variable|before initialization|_result\.default|lazy module default export unavailable/i.test(message);
};

const recoverFromLazyModuleError = async (): Promise<void> => {
  if (typeof window === "undefined") return;
  const recoveryKey = "fanfan-stale-module-recovery-v2-at";
  const now = Date.now();
  try {
    const previousAttempt = Number(window.sessionStorage.getItem(recoveryKey) || 0);
    if (Number.isFinite(previousAttempt) && previousAttempt > 0 && now - previousAttempt < 30_000) return;
    window.sessionStorage.setItem(recoveryKey, String(now));
  } catch {
    // Continue with the cache cleanup even when session storage is restricted.
  }

  try {
    if ("serviceWorker" in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((registration) => registration.unregister()));
    }
    if ("caches" in window) {
      const cacheNames = await window.caches.keys();
      await Promise.all(cacheNames.map((cacheName) => window.caches.delete(cacheName)));
    }
  } catch {
    // A failed cleanup should not leave the user stuck on the error screen.
  } finally {
    window.location.reload();
  }
};

function LazyAppBoundary({
  children,
  visible = true,
}: React.PropsWithChildren<{ visible?: boolean }>) {
  return (
    <div
      className="absolute inset-0 h-full w-full"
      style={{ display: visible ? "block" : "none" }}
      aria-hidden={!visible}
    >
      <LazyAppErrorBoundary visible={visible}>
      <React.Suspense
      fallback={<AppOpeningPlaceholder />}
      >
        {children}
      </React.Suspense>
      </LazyAppErrorBoundary>
    </div>
  );
}

const AppIcons = {
  archives: (className = "w-6 h-6") => <ContactRound className={className} strokeWidth={1.5} />,
  worldbook: (className = "w-6 h-6") => <BookOpen className={className} strokeWidth={1.5} />,
  chat: (className = "w-6 h-6") => <MessageCircle className={className} strokeWidth={1.5} />,
  offline: (className = "w-6 h-6") => <Layers3 className={className} strokeWidth={1.5} />,
  music: (className = "w-6 h-6") => <Music2 className={className} strokeWidth={1.5} />,
  notes: (className = "w-6 h-6") => <NotebookText className={className} strokeWidth={1.5} />,
  diary: (className = "w-6 h-6") => <BookHeart className={className} strokeWidth={1.5} />,
  memory: (className = "w-6 h-6") => <NotebookTabs className={className} strokeWidth={1.5} />,
  store: (className = "w-6 h-6") => <ShoppingBag className={className} strokeWidth={1.5} />,
  settings: (className = "w-6 h-6") => <SettingsIcon className={className} strokeWidth={1.5} />,
  forum: (className = "w-6 h-6") => <Images className={className} strokeWidth={1.5} />,
  schedule: (className = "w-6 h-6") => <CalendarDays className={className} strokeWidth={1.5} />,
  reading: (className = "w-6 h-6") => <BookOpenText className={className} strokeWidth={1.5} />,
  cinema: (className = "w-6 h-6") => <Film className={className} strokeWidth={1.5} />,
  "character-phone": (className = "w-6 h-6") => <Smartphone className={className} strokeWidth={1.5} />,
  "relationship-network": (className = "w-6 h-6") => <Network className={className} strokeWidth={1.5} />,
  sms: (className = "w-6 h-6") => <MessagesSquare className={className} strokeWidth={1.5} />,
  now: (className = "w-6 h-6") => <Eye className={className} strokeWidth={1.5} />,
  timeline: (className = "w-6 h-6") => <CalendarDays className={className} strokeWidth={1.5} />,
  theme: (className = "w-6 h-6") => <Palette className={className} strokeWidth={1.5} />,
  activities: (className = "w-6 h-6") => <PartyPopper className={className} strokeWidth={1.5} />,
  favorites: (className = "w-6 h-6") => <Bookmark className={className} strokeWidth={1.5} />,
  cloud: (className = "w-6 h-6") => <Cloud className={className} strokeWidth={1.5} />,
  scan: (className = "w-6 h-6") => <ScanLine className={className} strokeWidth={1.5} />,
  wallet: (className = "w-6 h-6") => <WalletCards className={className} strokeWidth={1.5} />,
};

// Keep the user's desktop and Dock tiles on the same compact iOS-like scale.
const HOME_APP_ICON_SIZE = 55;
// The tile was reduced from 60px to 55px. Keep the Lucide glyph in proportion
// so its stroke does not look heavier just because the surrounding surface is
// smaller.
const HOME_APP_ICON_GLYPH_CLASS = "h-8 w-8";

const hexToRgba = (hex: string, opacityPercent: number) => {
  if (!hex || !hex.startsWith("#")) {
    return `rgba(255, 255, 255, ${opacityPercent / 100})`;
  }
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${isNaN(r) ? 255 : r}, ${isNaN(g) ? 255 : g}, ${isNaN(b) ? 255 : b}, ${opacityPercent / 100})`;
};

const isStandalonePwa = () =>
  typeof window !== "undefined" &&
  (window.matchMedia("(display-mode: standalone)").matches ||
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true);

interface DragSession {
  itemId: string;
  origin: HomeScreenPosition;
  target?: HomeScreenPosition;
  grabOffsetX: number;
  grabOffsetY: number;
  validity: "valid" | "invalid" | "swap" | "displace";
  swapWithId?: string;
}

const HOME_WELCOME_WIDGET_ID = "welcome_widget_1";

const DEFAULT_HOME_SCREEN_ITEMS: HomeScreenItem[] = [
  { id: HOME_WELCOME_WIDGET_ID, type: "widget", widgetType: "welcome", size: "1x4", page: 0, position: { page: 0, row: 0, column: 0 } },
  { id: "album_widget_1", type: "widget", widgetType: "album", size: "2x2", page: 0, position: { page: 0, row: 1, column: 0 } },
  { id: "archives", type: "app", size: "1x1", page: 0, position: { page: 0, row: 1, column: 2 } },
  { id: "worldbook", type: "app", size: "1x1", page: 0, position: { page: 0, row: 1, column: 3 } },
  { id: "chat", type: "app", size: "1x1", page: 0, position: { page: 0, row: 2, column: 2 } },
  { id: "sms", type: "app", size: "1x1", page: 0, position: { page: 0, row: 2, column: 1 } },
  { id: "now", type: "app", size: "1x1", page: 0, position: { page: 0, row: 2, column: 0 } },
  { id: "offline", type: "app", size: "1x1", page: 0, position: { page: 0, row: 2, column: 3 } },
  { id: "music", type: "app", size: "1x1", page: 0, position: { page: 0, row: 3, column: 0 } },
  { id: "memory", type: "app", size: "1x1", page: 0, position: { page: 0, row: 3, column: 1 } },
  { id: "music_widget_1", type: "widget", widgetType: "music", size: "2x2", page: 0, position: { page: 0, row: 3, column: 2 } },
  { id: "store", type: "app", size: "1x1", page: 0, position: { page: 0, row: 4, column: 0 } },
  { id: "settings", type: "app", size: "1x1", page: 0, position: { page: 0, row: 4, column: 1 } },
  { id: "notes", type: "app", size: "1x1", page: 0, position: { page: 0, row: 5, column: 0 } },
  { id: "schedule", type: "app", size: "1x1", page: 0, position: { page: 0, row: 5, column: 1 } },
  { id: "character-phone", type: "app", size: "1x1", page: 0, position: { page: 0, row: 5, column: 2 } },
  { id: "forum", type: "app", size: "1x1", page: 0, position: { page: 0, row: 5, column: 3 } },
  { id: "reading", type: "app", size: "1x1", page: 0, position: { page: 0, row: 6, column: 0 } },
  { id: "cinema", type: "app", size: "1x1", page: 0, position: { page: 0, row: 6, column: 1 } },
  { id: "relationship-network", type: "app", size: "1x1", page: 0, position: { page: 0, row: 6, column: 2 } },
  { id: "diary", type: "app", size: "1x1", page: 0, position: { page: 0, row: 6, column: 3 } },
];

const DEFAULT_WORLDBOOK_ENTRIES: WorldBookEntry[] = [];

// Default Seed Characters
const DEFAULT_CHARACTERS: Character[] = [];

function createChatCharacterFromRelationshipNetworkNpc(npc: RelationshipNetworkNpc, characterId: string, ownerIdentityId: string): Character {
  return {
    id: characterId,
    name: npc.name,
    avatar: npc.avatar || "👤",
    personality: npc.personality || npc.summary || "一个从关系网档案创建的角色。",
    backstory: [npc.summary, npc.motivation ? `当前动机：${npc.motivation}` : "", npc.tags?.length ? `标签：${npc.tags.join("、")}` : ""].filter(Boolean).join("\n\n"),
    remark: npc.role || "来自关系网的 NPC",
    ownerIdentityId,
    relationshipNetworkNpcId: npc.id,
  };
}

function hydrateRelationshipNetworkCharacters(baseCharacters: Character[]): Character[] {
  const npcs = loadRelationshipNetworkNpcs().value;
  const npcById = new Map(npcs.map((npc) => [npc.id, npc]));
  const nextCharacters = [...baseCharacters];
  loadRelationshipNetworkChatLinks().forEach((link) => {
    const npc = npcById.get(link.npcId);
    if (!npc || nextCharacters.some((character) => character.id === link.characterId)) return;
    nextCharacters.push(createChatCharacterFromRelationshipNetworkNpc(npc, link.characterId, link.ownerIdentityId));
  });
  return nextCharacters;
}

function hydrateRelationshipNetworkRelationships(baseRelationships: CharacterRelationship[]): CharacterRelationship[] {
  const nextRelationships = [...baseRelationships];
  loadRelationshipNetworkChatLinks().forEach((link) => {
    if (nextRelationships.some((relationship) => relationship.id === link.relationId)) return;
    nextRelationships.push(createRelationship({
      id: link.relationId,
      characterId: link.characterId,
      userIdentityId: link.ownerIdentityId,
      now: link.createdAt,
      relationship: "unknown",
    }));
  });
  return nextRelationships;
}

const CHARACTER_PHONE_TEST_CHARACTER: Character = {
  id: "character-phone-test",
  name: "测试角色",
  age: "",
  avatar: "https://img.remit.ee/api/file/BQACAgUAAyEGAASHRsPbAAEW4T5qT0zAjLfrXvRikuEGegScd-tWAQAC4yIAAuHegVbmzmM_t9RkTDwE.jpg",
  gender: "神秘",
  mbti: "",
  personality: "仅用于角色手机功能测试。",
  backstory: "",
  greeting: "今天也有好好吃饭吗？",
};

export const DEFAULT_SETTINGS: UserSettings = {
  name: "饭饭",
  avatar: "https://free.picui.cn/free/2026/07/08/6a4e12049700d.png",
  signature: "今天你也想我了吗",
  bio: "",
  apiKey: "",
  selectedModel: "gemini-3.5-flash",
  wallpaper: "linear-gradient(135deg, #f8fafc 0%, #e2e8f0 100%)",
  customIcons: {},
  dockApps: ["chat", "music", "archives", "settings"],
  globalChatStylePreset: "default",
  chatEnterKeyNewline: false,
  bubbleCss: "",
  globalCss: ``,
  chatGlobalCSS: ``,
  chatIcons: {},
  customFontName: "",
  customFontData: "",
  globalFontSource: "default",
  globalFontName: "",
  globalFontUrl: "",
  globalFontAssetId: "",
  globalFontSize: 16,
  activePreset: "温和灰蓝 (Default)",
  momentsCover: "",
  apiEndpoint: "",
  apiTemperature: 0.7,
  streamCompatible: false,
  enableTimeAwareness: true,
  enableMomentAutoComment: false,
  enableMomentPhotoAnalysis: false,
  enableForumAutoGeneration: false,
  enableMemoChatSharing: false,
  proactiveMessageDailyLimit: 3,
  proactiveMessageMaxConcurrent: 2,
  groupAwarenessMode: "limited",
  groupAwarenessMaxMembers: 3,
  ttsProvider: "minimax",
  mosslandApiEndpoint: "https://api.mosi.cn/v1/audio/speech",
  mosslandModel: "moss-tts",
  elevenlabsApiEndpoint: "https://api.elevenlabs.io",
  elevenlabsModel: "eleven_multilingual_v2",
  ttsEmotionEnabled: false,
  ttsEmotionIntensity: "natural",
  activeApiPresetId: "preset-gemini",
  apiPresets: [
    {
      id: "preset-gemini",
      name: "Default Gemini",
      apiEndpoint: "",
      apiKey: "",
      selectedModel: "gemini-3.5-flash",
      apiTemperature: 0.7,
      streamCompatible: false
    },
    {
      id: "preset-deepseek",
      name: "DeepSeek Official",
      apiEndpoint: "https://api.deepseek.com/v1",
      apiKey: "",
      selectedModel: "deepseek-v4-flash",
      apiTemperature: 0.7,
      streamCompatible: false
    }
  ],
  activeIdentityId: "identity-1",
  identityDataVersion: 2,
  identities: [
    {
      id: "identity-1",
      name: "饭饭",
      avatar: "https://free.picui.cn/free/2026/07/08/6a4e12049700d.png",
      signature: "今天你也想我了吗",
      bio: ""
    },
    {
      id: "identity-2",
      name: "",
      avatar: "https://free.picui.cn/free/2026/07/08/6a4e12049700d.png",
      signature: "",
      bio: ""
    },
    {
      id: "identity-3",
      name: "",
      avatar: "https://free.picui.cn/free/2026/07/08/6a4e12049700d.png",
      signature: "",
      bio: ""
    }
  ],
  dockColor: "#ffffff",
  dockOpacity: 70,
  widgetOpacity: 70,
  dockBorderRadius: 26,
  widgetBorderRadius: 22,
  desktopAppTextColor: "#000000",
  desktopIconMode: "dark",
  iconBorderEnabled: true,
  selfBubbleRadius: 6,
  otherBubbleRadius: 6,
  bubbleTailEnabled: false,
  bubbleTailVertical: "top",
  bubblePosition: "side"
  ,enableImageGeneration: false,
  imageApiPresets: [
    { id: "image-preset-default", name: "图片 API 配置", protocol: "openai-images", apiEndpoint: "", apiKey: "", selectedModel: "" }
  ],
  activeImageApiPresetId: "image-preset-default",
};

const SMS_ICON_REFRESH_KEY = "phone_sms_icon_refresh_v1";

function migrateLegacySmsIcon(settings: UserSettings): { settings: UserSettings; changed: boolean } {
  if (typeof window === "undefined" || readString(SMS_ICON_REFRESH_KEY).value === "1" || !settings.customIcons?.sms) {
    return { settings, changed: false };
  }
  const customIcons = { ...settings.customIcons };
  delete customIcons.sms;
  return { settings: { ...settings, customIcons }, changed: true };
}

const DEFAULT_MESSAGES: Message[] = [];

/** Character-phone data has one owner: the primary identity workspace. */
function resolveCharacterPhoneOwnerIdentityId(
  identityId: string,
  identities: readonly UserIdentity[] = [],
): string {
  const primary = findPrimaryIdentityForIdentity(identityId, identities);
  if (primary) return primary.id;
  const identity = identities.find((candidate) => candidate.id === identityId);
  if (identity?.kind === "alias" && identity.parentIdentityId) {
    const parent = identities.find((candidate) => candidate.id === identity.parentIdentityId);
    if (parent?.kind === "primary") return parent.id;
  }
  return identityId;
}

/** Dual-music playback is stored with the主人设 even while an alias is active. */
function resolveMusicStateOwnerIdentityId(
  origin: string | null | undefined,
  identityId: string,
  identities: readonly UserIdentity[] = [],
): string {
  return origin?.startsWith("dual:")
    ? resolveCharacterPhoneOwnerIdentityId(identityId, identities)
    : identityId;
}

const normalizeLoadedMoments = (loadedMoments: Moment[]): Moment[] => loadedMoments.map((moment) => ({
  ...moment,
  comments: limitMomentCommentsPerActor(moment.comments),
}));

type PendingMomentIdentityMigration = { previous: UserSettings; next: UserSettings };

export default function App() {
  useRuntimeErrorMonitoring();
  const { resolvedTheme } = useTheme();
  useVisualViewport();
  const [storageWriteWarning, setStorageWriteWarning] = useState<string | null>(null);

  useEffect(() => {
    const onStorageWriteFailure = (event: Event) => {
      const detail = (event as CustomEvent<{ error?: string; key?: string; source?: string }>).detail;
      if (detail?.error === "conflict") {
        setStorageWriteWarning("数据已被其他页面更新，本次未覆盖。请先保留当前输入，再刷新页面后重试；其他功能仍可使用。");
        return;
      }
      const target = detail?.source === "memory-indexeddb" ? "记忆 IndexedDB" : detail?.source === "indexeddb" ? "IndexedDB" : "LocalStorage";
      const reason = detail?.error === "quota"
        ? `${target} 空间不足`
        : detail?.error === "unavailable"
          ? `${target} 不可用`
          : `${target} 未能确认写入完成`;
      const keyHint = detail?.key ? `（数据项：${detail.key}）` : "";
      setStorageWriteWarning(`${reason}${keyHint}，部分更改可能尚未保存。请先导出系统备份，再检查本地存储诊断。`);
    };
    window.addEventListener(STORAGE_WRITE_FAILURE_EVENT, onStorageWriteFailure);
    return () => window.removeEventListener(STORAGE_WRITE_FAILURE_EVENT, onStorageWriteFailure);
  }, []);

  useEffect(() => {
    void initializeInnerVoiceRepository([]).then((result) => {
      if (!result.valid) console.warn("[inner-voice] IndexedDB hydration did not complete; legacy records remain available.");
    });
  }, []);

  const [settingsOverlaysReady, setSettingsOverlaysReady] = useState(false);
  const desktopInteractionRef = useRef(false);

  useEffect(() => {
    if (!settingsOverlaysReady) return;
    const connection = (navigator as Navigator & { connection?: EventTarget & { saveData?: boolean; effectiveType?: string } }).connection;
    const idleWindow = window as Window & { requestIdleCallback?: (work: () => void, options?: { timeout?: number }) => number; cancelIdleCallback?: (id: number) => void };
    const preloader = startAppPreloading({
      order: IDLE_PRELOAD_APP_IDS,
      load: id => APP_LOADERS[id]?.() || Promise.resolve(),
      allowed: () => !desktopInteractionRef.current && document.visibilityState !== "hidden" && navigator.onLine !== false && !connection?.saveData && !/^(slow-2g|2g|3g)$/.test(connection?.effectiveType || ""),
      schedule: work => {
        // No timeout: preload only in genuinely idle time, never force it
        // into a busy main thread (pointerdown preload covers intent).
        if (idleWindow.requestIdleCallback) { const id = idleWindow.requestIdleCallback(work); return () => idleWindow.cancelIdleCallback?.(id); }
        const id = window.setTimeout(work, 600); return () => window.clearTimeout(id);
      },
    });
    document.addEventListener("visibilitychange", preloader.wake);
    window.addEventListener("online", preloader.wake);
    window.addEventListener("desktop-swipe-idle", preloader.wake);
    connection?.addEventListener("change", preloader.wake);
    return () => { preloader.stop(); document.removeEventListener("visibilitychange",preloader.wake); window.removeEventListener("online",preloader.wake); window.removeEventListener("desktop-swipe-idle",preloader.wake); connection?.removeEventListener("change",preloader.wake); };
  }, [settingsOverlaysReady]);

  const seedFreshDesktopDefaults = useRef(
    (() => { const storage = getLocalStorage(); return storage !== null && shouldSeedFreshDesktopDefaults(storage); })(),
  ).current;
  const isCharacterPhoneTest = typeof window !== "undefined"
    && new URLSearchParams(window.location.search).get("characterPhoneTest") === "1";

  // Load initial states from LocalStorage or fallbacks
  const [characters, setCharacters] = useState<Character[]>(() => {
    const loaded = hydrateRelationshipNetworkCharacters(loadCharacters(DEFAULT_CHARACTERS).value);
    return isCharacterPhoneTest && loaded.length === 0
      ? [CHARACTER_PHONE_TEST_CHARACTER]
      : loaded;
  });
  const charactersRef = useRef<Character[]>(characters);
  charactersRef.current = characters;

  useEffect(() => {
    let active = true;
    initializeCharacterRepository(DEFAULT_CHARACTERS).then((result) => {
      if (active && result.valid) {
        charactersRepositoryHydrated.current = true;
        skipNextCharactersPersistenceRef.current = true;
        const hydratedCharacters = hydrateRelationshipNetworkCharacters(result.value);
        setCharacters(isCharacterPhoneTest && hydratedCharacters.length === 0
          ? [CHARACTER_PHONE_TEST_CHARACTER]
          : hydratedCharacters);
      }
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    // Role-phone records are formal data. Hydrate their dedicated IndexedDB
    // store during app startup so a localStorage quota problem cannot make an
    // otherwise valid phone render as an empty device after refresh.
    let active = true;
    void initializeCharacterPhoneRepository()
      .then(async (result) => {
        if (!active || !result.valid) return;
        const cleanup = await runCharacterPhoneOneTimeCleanup();
        if (!cleanup.result.success) {
          console.warn("[character-phone] One-time legacy cleanup did not complete:", cleanup.result.error);
          return;
        }
        if (!active) return;
        const isolationRepair = await runCharacterPhoneIsolationRepair();
        if (!isolationRepair.result.success || !active) {
          if (!isolationRepair.result.success) {
            console.warn("[character-phone] Source-hydration isolation repair did not complete:", isolationRepair.result.error);
          }
          return;
        }
      })
      .catch((error) => {
        console.warn("[character-phone] One-time legacy cleanup failed:", error);
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    initializeMomentRepository([]).then((result) => {
      if (active) setMomentsStorageReady(true);
      if (active && result.valid) {
        momentsPersistenceReady.current = true;
        skipNextMomentsPersistenceRef.current = true;
        const normalizedMoments = normalizeLoadedMoments(result.value);
        const pendingIdentityMigration = pendingMomentIdentityMigrationRef.current;
        const repairedMoments = pendingIdentityMigration
          ? migrateMomentIdentitySnapshots(pendingIdentityMigration.previous, pendingIdentityMigration.next, normalizedMoments)
          : { moments: normalizedMoments, changed: false };
        pendingMomentIdentityMigrationRef.current = null;
        const commentsWereTrimmed = normalizedMoments.some((moment, index) =>
          moment.comments.length !== result.value[index]?.comments.length,
        );
        // Persist a one-time cleanup for legacy feeds that already contain an
        // unbounded NPC comment/reply chain.
        if (commentsWereTrimmed || repairedMoments.changed) skipNextMomentsPersistenceRef.current = false;
        setMoments(repairedMoments.moments);
      }
    });
    return () => { active = false; };
  }, []);

  const [settings, setSettingsState] = useState<UserSettings>(() => {
    const loadedSettings = loadSettings(DEFAULT_SETTINGS).value;
    const migration = migrateLegacyClassicBubblePreset(loadedSettings);
    const classicPaletteMigration = migrateUnreadableClassicBubblePalette(migration.settings);
    const liquidGlassSettings = applyLiquidGlassTextDefaults(classicPaletteMigration.settings);
    const removedThemeSelected = liquidGlassSettings.activePreset === "p-thin-strawberry" || liquidGlassSettings.activePreset === "薄巧莓莓";
    const migratedSettings = removedThemeSelected
      ? {
          ...liquidGlassSettings,
          activePreset: BERRY_GRID_PRESET.name,
          wallpaper: BERRY_GRID_PRESET.wallpaper,
          wallpaperSource: "preset" as const,
          wallpaperAssetId: null,
          bubbleCss: BERRY_GRID_PRESET.bubbleCss,
          globalCss: BERRY_GRID_PRESET.globalCss,
        }
      : liquidGlassSettings;
    const smsIconMigration = migrateLegacySmsIcon(migratedSettings);
    if (migration.migrated || classicPaletteMigration.settings !== migration.settings || migratedSettings !== classicPaletteMigration.settings || smsIconMigration.changed) {
      const saved = saveSettings(smsIconMigration.settings);
      if (!saved.success) console.warn("[settings] Could not persist the settings migration.");
    }
    return smsIconMigration.settings;
  });
  useGlobalTypography(settings);
  const settingsRef = useRef<UserSettings>(settings);
  useEffect(() => installCharacterTextApiContext(() => ({ settings: settingsRef.current, characters: charactersRef.current })), []);


  // Hydrate reference fallbacks before large IndexedDB-backed image assets.
  // When localStorage is over quota, an asset's stable ID can exist only in
  // the durable settings overlay; loading the asset map first would skip it.
  useEffect(() => {
    let active = true;
    void hydrateSettingsOverlays(
      () => settingsRef.current,
      (hydrated) => {
        if (!active) return;
        const smsIconMigration = migrateLegacySmsIcon(hydrated);
        const nextSettings = smsIconMigration.settings;
        if (smsIconMigration.changed) {
          const saved = saveSettings(nextSettings);
          if (!saved.success) console.warn("[settings] Could not persist the SMS icon refresh.");
        }
        const markerWrite = writeString(SMS_ICON_REFRESH_KEY, "1");
        if (!markerWrite.success) console.warn("[settings] Could not persist the SMS icon refresh marker.");
        settingsRef.current = nextSettings;
        setSettingsState(nextSettings);
      },
    )
      .catch((error) => {
        console.warn("[settings] Could not hydrate settings overlays before first paint.", error);
      })
      .finally(() => {
        if (active) setSettingsOverlaysReady(true);
      });
    return () => { active = false; };
  }, []);

  // Keep the in-memory Moments snapshot available to settings updates. Profile
  // edits and feed mutations can happen in the same render, so the ref avoids
  // waiting for a second render before migrating identity-backed snapshots.
  const [moments, setMoments] = useState<Moment[]>(() => normalizeLoadedMoments(loadMoments([]).value));
  const momentsRef = useRef<Moment[]>(moments);
  momentsRef.current = moments;
  // Tombstones for Moments deleted this session. Async generation
  // (photo analysis, comments, likes, image generation) may finish after
  // the user deletes a post; its write-back must not resurrect it.
  const deletedMomentIdsRef = useRef<Set<string>>(new Set());
  const pendingMomentIdentityMigrationRef = useRef<PendingMomentIdentityMigration | null>(null);

  const setSettings = (update: UserSettingsUpdate): boolean => {
    const previousSettings = settingsRef.current;
    const nextSettings = applyLiquidGlassTextDefaults(resolveSettingsUpdate(previousSettings, update));
    const result = saveSettings(nextSettings);
    if (!result.success) {
      console.error("Failed to save settings to localStorage:", result.error);
      return false;
    }
    const migratedMoments = migrateMomentIdentitySnapshots(previousSettings, nextSettings, momentsRef.current);
    if (migratedMoments.changed) {
      momentsRef.current = migratedMoments.moments;
      setMoments(migratedMoments.moments);
      if (momentsPersistenceReady.current) {
        const momentsResult = saveMoments(migratedMoments.moments);
        if (!momentsResult.success) console.error("Failed to save renamed Moments identity snapshots:", momentsResult.error);
      } else {
        pendingMomentIdentityMigrationRef.current = pendingMomentIdentityMigrationRef.current
          ? { previous: pendingMomentIdentityMigrationRef.current.previous, next: nextSettings }
          : { previous: previousSettings, next: nextSettings };
      }
    }
    settingsRef.current = nextSettings;
    setSettingsState(nextSettings);
    return true;
  };

  const setSettingsAsync = async (update: UserSettingsUpdate): Promise<boolean> => {
    const previousSettings = settingsRef.current;
    const nextSettings = applyLiquidGlassTextDefaults(resolveSettingsUpdate(previousSettings, update));
    const result = await saveSettingsAsync(nextSettings);
    if (!result.success) {
      console.error("Failed to persist settings update:", result.error);
      return false;
    }
    const migratedMoments = migrateMomentIdentitySnapshots(previousSettings, nextSettings, momentsRef.current);
    if (migratedMoments.changed) {
      momentsRef.current = migratedMoments.moments;
      setMoments(migratedMoments.moments);
      if (momentsPersistenceReady.current) {
        const momentsResult = saveMoments(migratedMoments.moments);
        if (!momentsResult.success) console.error("Failed to save renamed Moments identity snapshots:", momentsResult.error);
      } else {
        pendingMomentIdentityMigrationRef.current = pendingMomentIdentityMigrationRef.current
          ? { previous: pendingMomentIdentityMigrationRef.current.previous, next: nextSettings }
          : { previous: previousSettings, next: nextSettings };
      }
    }
    settingsRef.current = nextSettings;
    setSettingsState(nextSettings);
    return true;
  };

  const [messages, setMessages] = useState<Message[]>(() => {
    const initial = isMessageEntryStoreEnabled() && isIndexedDbAvailable()
      ? []
      : loadMessages(DEFAULT_MESSAGES).value;
    return normalizeCharacterPhoneProactiveMessages(initial.filter((message) => !(message.sender === "character" && isInternalDeliveryMarkerOnly(message.content))));
  });
  const messagesRef = useRef<Message[]>(messages);
  messagesRef.current = messages;

  useEffect(() => {
    let active = true;
    void initializeMessages(DEFAULT_MESSAGES).then((result) => {
      if (!active || !result.valid) return;
      markMessageHydrated(messagesPersistenceLifecycleRef.current);
      setMessages(normalizeCharacterPhoneProactiveMessages(result.value.filter((message) =>
        !(message.sender === "character" && isInternalDeliveryMarkerOnly(message.content)),
      )));
    });
    return () => { active = false; };
  }, []);

  const [momentsStorageReady, setMomentsStorageReady] = useState(false);

  const [presets, setPresets] = useState<StylePreset[]>(() => loadPresets([]).value);

  useEffect(() => {
    applyThemePresetToRoot(resolveThemePreset(settings.activePreset, presets), resolvedTheme);
  }, [presets, resolvedTheme, settings.activePreset]);

  const [tracks, setTracks] = useState<MusicTrack[]>(() => readArray<MusicTrack>("phone_music_tracks", []).value.map(normalizeMusicTrack));
  const tracksRef = useRef<MusicTrack[]>(tracks);
  const [dualMusicConfigs, setDualMusicConfigs] = useState<DualMusicWidgetConfig[]>(() => loadDualMusicWidgetConfigs());
  const [identityMusicStates, setIdentityMusicStates] = useState<IdentityMusicState[]>(() => loadIdentityMusicStates());
  const [relationshipMusicStates, setRelationshipMusicStates] = useState<RelationshipMusicState[]>(() => loadRelationshipMusicStates());
  const [playbackOrigin, setPlaybackOrigin] = useState<string | null>(null);
  const [musicPlaybackError, setMusicPlaybackError] = useState<string | null>(null);
  const [musicRecommendationRelationId, setMusicRecommendationRelationId] = useState<string | null>(null);
  const [musicRecommendationError, setMusicRecommendationError] = useState<string | null>(null);
  const musicRecommendationInFlightRef = useRef(new Set<string>());

  useEffect(() => { tracksRef.current = tracks; }, [tracks]);
  useEffect(() => () => {
    tracksRef.current.forEach((track) => {
      if (track.isLocal && track.url.startsWith("blob:")) URL.revokeObjectURL(track.url);
    });
  }, []);

  const [playlists, setPlaylists] = useState<MusicPlaylist[]>(() => readArray<MusicPlaylist>("phone_music_playlists", []).value);

  const [scheduleStore, setScheduleStore] = useState(() => loadScheduleStore().value);
  const scheduleStoreRef = useRef(scheduleStore);
  scheduleStoreRef.current = scheduleStore;
  const handleSaveAppointment = (appointment: Appointment): boolean => {
    const result = upsertAppointment(scheduleStoreRef.current, appointment);
    if (!result.success) return false;
    const persisted = saveScheduleStore(result.store);
    if (!persisted.success) return false;
    scheduleStoreRef.current = result.store;
    setScheduleStore(result.store);
    return true;
  };
  const scheduleEntries = React.useMemo(
    () => projectAppointmentsToScheduleEntries(scheduleStore.appointments),
    [scheduleStore.appointments],
  );

  const [characterScheduleStore, setCharacterScheduleStore] = useState(() => loadCharacterScheduleStore().value);
  const characterScheduleStoreRef = useRef(characterScheduleStore);
  characterScheduleStoreRef.current = characterScheduleStore;
  const [userScheduleStore, setUserScheduleStore] = useState(() => loadUserScheduleStore().value);
  const userScheduleStoreRef = useRef(userScheduleStore);
  userScheduleStoreRef.current = userScheduleStore;
  const [periodStore, setPeriodStore] = useState(() => loadPeriodStore().value);
  const periodStoreRef = useRef(periodStore);
  periodStoreRef.current = periodStore;

  const handleSaveCharacterSchedule = (entry: CharacterScheduleEntry): boolean => {
    const persisted = saveCharacterScheduleEntry(entry);
    if (!persisted.success) return false;
    const next = loadCharacterScheduleStore().value;
    characterScheduleStoreRef.current = next;
    setCharacterScheduleStore(next);
    return true;
  };

  const handleClearScheduleForRelation = (relationId: string): void => {
    const nextAppointments = removeAppointmentsByRelations([relationId], scheduleStoreRef.current);
    const appointmentsSaved = saveScheduleStore(nextAppointments).success;
    if (appointmentsSaved) {
      scheduleStoreRef.current = nextAppointments;
      setScheduleStore(nextAppointments);
    }
    const characterScheduleSaved = removeCharacterScheduleForRelations([relationId]).success;
    if (characterScheduleSaved) {
      const nextCharacterSchedule = loadCharacterScheduleStore().value;
      characterScheduleStoreRef.current = nextCharacterSchedule;
      setCharacterScheduleStore(nextCharacterSchedule);
    }
    if (!appointmentsSaved || !characterScheduleSaved) {
      console.warn("Unable to clear all schedule records for relation", relationId);
    }
  };

  const handleSaveUserSchedule = (entry: UserScheduleEntry): boolean => {
    const persisted = saveUserScheduleEntry(entry);
    if (!persisted.success) return false;
    const next = loadUserScheduleStore().value;
    userScheduleStoreRef.current = next;
    setUserScheduleStore(next);
    return true;
  };

  const handleDeleteCalendarItem = (item: CalendarViewItem): boolean => {
    if (item.category === "appointment") {
      const next = removeAppointmentsByIds([item.sourceId || item.id.replace(/^schedule:/u, "")], scheduleStoreRef.current);
      const persisted = saveScheduleStore(next);
      if (!persisted.success) return false;
      scheduleStoreRef.current = next;
      setScheduleStore(next);
      return true;
    }
    if (item.category === "character_schedule") {
      const persisted = removeCharacterScheduleByIds([item.sourceId || item.id]);
      if (!persisted.success) return false;
      const next = loadCharacterScheduleStore().value;
      characterScheduleStoreRef.current = next;
      setCharacterScheduleStore(next);
      return true;
    }
    if (item.category === "user_schedule") {
      const persisted = removeUserScheduleEntry(item.sourceId || item.id, item.userIdentityId || activeIdentityId);
      if (!persisted.success) return false;
      const next = loadUserScheduleStore().value;
      userScheduleStoreRef.current = next;
      setUserScheduleStore(next);
      return true;
    }
    return false;
  };

  const handleSavePeriodRecord = (record: PeriodRecord): boolean => {
    const persisted = savePeriodRecord(record);
    if (!persisted.success) return false;
    const next = loadPeriodStore().value;
    periodStoreRef.current = next;
    setPeriodStore(next);
    return true;
  };

  const handleDeletePeriodRecord = (record: PeriodRecord): boolean => {
    const persisted = removePeriodRecordById(record.id, record.userIdentityId);
    if (!persisted.success) return false;
    const next = loadPeriodStore().value;
    periodStoreRef.current = next;
    setPeriodStore(next);
    return true;
  };

  const [worldBookEntries, setWorldBookEntries] = useState<WorldBookEntry[]>(() => loadWorldBookEntries(DEFAULT_WORLDBOOK_ENTRIES).value);

  // Navigation State
  const { activeApp, setActiveApp, openFromIcon, phoneScreenRef, transitioning } = useAppNavigation();
  useEffect(() => {
    const close = () => setActiveApp(null);
    window.addEventListener("app-opening-cancel", close);
    return () => window.removeEventListener("app-opening-cancel",close);
  });
  const [memoryDiagnosticsRequestId, setMemoryDiagnosticsRequestId] = useState(0);
  const [mountedAppIds, setMountedAppIds] = useState<Set<string>>(() => new Set());
  const isAppMounted = (appId: string) => activeApp === appId || mountedAppIds.has(appId);
  // Temporary test-only entry for the unfinished character phone experiment.
  // It is intentionally query-gated and does not alter installed apps or the
  // normal desktop/store surfaces.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (new URLSearchParams(window.location.search).get("characterPhoneTest") === "1") {
      setActiveApp("character-phone");
    }
  }, []);
  useEffect(() => {
    if (!activeApp) return;
    setMountedAppIds((current) => current.has(activeApp)
      ? current
      : new Set([...current, activeApp]));
  }, [activeApp]);
  const handleChatNavigateToApp = (appId: string) => {
    if (appId === "memory") setMemoryDiagnosticsRequestId((current) => current + 1);
    setActiveApp(appId);
  };
  const [chatModuleActivated, setChatModuleActivated] = useState(false);
  const [activeChatCharId, setActiveChatCharId] = useState<string | null>(null);
  const [activeChatRelationId, setActiveChatRelationId] = useState<string | null>(null);
  const [pendingOfflineStoryId, setPendingOfflineStoryId] = useState<string | null>(null);
  const [pendingOfflineHistoryTarget, setPendingOfflineHistoryTarget] = useState<{ storyId: string; id: string; requestId: number }>();
  const [pendingDiaryShareMessageId, setPendingDiaryShareMessageId] = useState<string | null>(null);
  const [openForumShareId, setOpenForumShareId] = useState<string | null>(null);
  const [relationships, setRelationships] = useState<CharacterRelationship[]>(() => hydrateRelationshipNetworkRelationships(loadRelationships([]).value));
  const relationshipsRef = useRef<CharacterRelationship[]>(relationships);
  relationshipsRef.current = relationships;

  const handleGenerateCharacterSchedule = async ({ characterId, range }: { characterId: string; relationId?: string; range: "day" | "week" }): Promise<{ dateKey?: string; count: number }> => {
    const ownerIdentityId = settingsRef.current.activeIdentityId || DEFAULT_IDENTITY_ID;
    const relationship = relationshipsRef.current.find((candidate) =>
      candidate.userIdentityId === ownerIdentityId && candidate.characterId === characterId && candidate.communicationStatus !== "blocked",
    );
    if (!relationship) throw new Error("当前身份没有找到这个角色的有效关系，无法生成角色日程。");
    const character = characters.find((candidate) => candidate.id === characterId);
    if (!character) throw new Error("角色不存在。");

    // Bound every block that enters the schedule prompt: entry/message
    // counts alone do not cap characters.
    const relevantWorldBook = worldBookEntries
      .filter((entry) => entry.isActive !== false && (!entry.characterId || entry.characterId === "global" || entry.characterId === characterId || entry.characterIds?.includes(characterId)))
      .slice(0, 18)
      .map((entry) => `【${entry.title.slice(0, 80)}】${entry.content.slice(0, 1200)}`)
      .join("\n")
      .slice(0, 12_000);
    const recentContext = messages
      .filter((message) => message.characterId === characterId && (!message.relationId || message.relationId === relationship.id))
      .slice(-20)
      .map((message) => `${message.sender === "user" ? "用户" : character.name}：${message.content.slice(0, 500)}`)
      .join("\n");
    const today = new Date();
    const todayKey = scheduleDateKey(today);
    const weekEnd = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 6);
    const weekEndKey = scheduleDateKey(weekEnd);
    const rangeHint = range === "day"
      ? "只生成今天 0-5 条安排；如果没有足够依据可以生成 0-1 条，不要为了凑数编造"
      : "生成未来 7 天每天 0-5 条安排，按早晨、白天、傍晚、夜间等时间段分布；如果某天没有足够依据可以少于 2 条或为空，不要为了凑数编造";
    const schedulePlanningRules = "每条安排尽量对应不同时间段，优先使用明确的 startTime/endTime；同一天最多 5 条。只能依据角色人设、世界书和最近对话，无法确认的安排省略。";
    const response = await apiChat({
      message: `请根据角色资料、可见世界书和最近对话，${rangeHint}。${schedulePlanningRules}只返回 JSON，不要 Markdown。格式：{"items":[{"title":"课程或事项","detail":"简短说明","dateKey":"YYYY-MM-DD","startTime":"HH:mm","endTime":"HH:mm","kind":"one_off或recurring_routine"}]}。没有证据的内容不要编造，时间不确定就省略时间。`,
      history: [],
      systemInstruction: `你是角色日程生成器。角色：${character.name}\n人设：${(character.personality || "").slice(0, 1600)}\n背景：${(character.backstory || "").slice(0, 2400)}\n世界书：${relevantWorldBook || "暂无"}\n最近对话：${recentContext || "暂无"}\n只生成角色本人日程，不生成用户日程、见面约定或隐私内容。${schedulePlanningRules}`,
      apiKey: settingsRef.current.apiKey,
      model: settingsRef.current.selectedModel || "gemini-3.5-flash",
      apiEndpoint: settingsRef.current.apiEndpoint,
      purpose: "schedule_generate",
      characterId,
      relationId: relationship.id,
      conversationId: relationship.conversationId,
      contextItems: ["人设", "世界书", "最近对话"],
      estimatedOutputTokens: 1800,
      maxOutputTokens: 1800,
    });

    const cleaned = response.text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
    const parsed = JSON.parse(cleaned) as { items?: unknown };
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    const now = Date.now();
    const generatedDateCounts = new Map<string, number>();
    const generated = items.slice(0, range === "day" ? 5 : 35).map((raw, index) => {
      if (!raw || typeof raw !== "object") return undefined;
      const candidate = raw as Record<string, unknown>;
      const title = typeof candidate.title === "string" ? candidate.title.trim().slice(0, 160) : "";
      if (!title) return undefined;
      const fallbackDateKey = scheduleDateKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() + (range === "day" ? 0 : index % 7)));
      const modelDateKey = typeof candidate.dateKey === "string" && /^\d{4}-\d{2}-\d{2}$/.test(candidate.dateKey)
        ? candidate.dateKey
        : undefined;
      // Keep model output inside the requested window. A free-form date from the
      // model must not make a freshly generated schedule disappear from today's
      // view (for example, returning an unrelated historical date).
      const dateKey = range === "day"
        ? todayKey
        : modelDateKey && modelDateKey >= todayKey && modelDateKey <= weekEndKey
          ? modelDateKey
          : fallbackDateKey;
      const dateCount = generatedDateCounts.get(dateKey) || 0;
      if (dateCount >= 5) return undefined;
      generatedDateCounts.set(dateKey, dateCount + 1);
      const startTime = typeof candidate.startTime === "string" && /^\d{2}:\d{2}$/.test(candidate.startTime) ? candidate.startTime : undefined;
      const endTime = typeof candidate.endTime === "string" && /^\d{2}:\d{2}$/.test(candidate.endTime) ? candidate.endTime : undefined;
      const startAt = startTime ? new Date(`${dateKey}T${startTime}:00`).getTime() : undefined;
      const endAt = endTime ? new Date(`${dateKey}T${endTime}:00`).getTime() : undefined;
      return createCharacterScheduleEntry({
        id: `character-schedule-ai-${now}-${index}`,
        relationId: relationship.id,
        characterId,
        userIdentityId: ownerIdentityId,
        kind: candidate.kind === "recurring_routine" ? "recurring_routine" : "one_off",
        title,
        ...(typeof candidate.detail === "string" && candidate.detail.trim() ? { detail: candidate.detail.trim().slice(0, 500) } : {}),
        dateKey,
        ...(startAt !== undefined && Number.isFinite(startAt) ? { startAt } : {}),
        ...(endAt !== undefined && Number.isFinite(endAt) && (startAt === undefined || endAt >= startAt) ? { endAt } : {}),
        source: "ai_generated",
        reviewState: "confirmed",
        sourceRefs: ["character-profile", ...(relevantWorldBook ? ["world-book"] : []), ...(recentContext ? ["recent-chat"] : [])],
        sourceEventRefs: [],
        createdAt: now,
      });
    }).filter((entry): entry is CharacterScheduleEntry => Boolean(entry));
    if (generated.length === 0) return { count: 0 };
    const failed = generated.some((entry) => !handleSaveCharacterSchedule(entry));
    if (failed) throw new Error("部分角色日程保存失败。");
    return { dateKey: generated[0]?.dateKey, count: generated.length };
  };

  useEffect(() => {
    if (!charactersRepositoryHydrated.current || characterPhoneOwnershipRepairRunRef.current) return;
    characterPhoneOwnershipRepairRunRef.current = true;
    let active = true;
    void initializeCharacterPhoneRepository().then((result) => {
      if (!active || !result.valid) return;
      const repair = repairLegacyCharacterPhoneOwnership({
        characters,
        relationships,
        phones: listCharacterPhonesForOneTimeCleanup(),
        identities: settings.identities || [],
      });
      if (!repair.changed) return;
      const saved = saveCharacters(repair.characters);
      if (!saved.success || !active) return;
      setCharacters(repair.characters);
      charactersRef.current = repair.characters;
    }).catch((error) => {
      characterPhoneOwnershipRepairRunRef.current = false;
      console.warn("[character-phone] Legacy character ownership repair failed:", error);
    });
    return () => { active = false; };
  }, [characters, relationships, settings.identities]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let active = true;
    let drainSchedule: number | undefined;
    const schedule = window.setTimeout(() => {
      void reconcileMemoryProjectionJobsOnStartup({
        relationships,
        characters,
        activeIdentityId: settings.activeIdentityId || DEFAULT_IDENTITY_ID,
        identities: settings.identities || [],
      }).then((diagnostics) => {
        if (active && !diagnostics.databaseAvailable) {
          console.warn("[memory-projection] Durable reconciliation unavailable; existing Memory behavior remains active.");
        }
        if (active) {
          drainSchedule = window.setTimeout(() => {
            void runPendingConversationSummaryProjections().then((runnerDiagnostics) => {
              if (active && !runnerDiagnostics.databaseAvailable) {
                console.warn("[memory-projection] Durable projection drain unavailable; existing Memory behavior remains active.");
              }
            });
          }, 0);
        }
      });
    }, 0);
    return () => {
      active = false;
      window.clearTimeout(schedule);
      if (drainSchedule !== undefined) window.clearTimeout(drainSchedule);
    };
  }, [characters, relationships, settings.activeIdentityId, settings.identities]);

  // Do not download/mount the large chat application when another app is
  // opened first. Once activated, keep its runtime mounted until App closes,
  // including on the home screen: in-flight replies, stop controls and drafts
  // belong to their conversations and must survive navigation.
  useEffect(() => {
    if (activeApp === "chat") setChatModuleActivated(true);
  }, [activeApp]);

  // Offline Stories State & Handlers
  const [offlineStories, setOfflineStories] = useState<OfflineStory[]>(() => (
    isOfflineStoryEntryStoreEnabled() && isIndexedDbAvailable()
      ? []
      : loadOfflineStories([]).value
  ));
  const offlineStoriesRef = useRef(offlineStories);
  const offlineStoriesHydratedRef = useRef(false);
  useEffect(() => installOfflineSourceReader(() => offlineStoriesHydratedRef.current ? offlineStoriesRef.current : undefined), []);
  const deletedOfflineStoryIdsRef = useRef(new Set<string>());
  const charactersRepositoryHydrated = useRef(false);
  const characterPhoneOwnershipRepairRunRef = useRef(false);
  const messagesPersistenceLifecycleRef = useRef(createMessagePersistenceLifecycle());
  const momentsPersistenceReady = useRef(false);
  const skipNextCharactersPersistenceRef = useRef(false);
  const skipNextMomentsPersistenceRef = useRef(false);
  const presetsPersistenceReady = useRef(false);
  const worldBookPersistenceReady = useRef(false);
  const memoriesPersistenceReady = useRef(false);
  const skipNextMemoriesPersistenceRef = useRef(false);
  const characterIdentityMigrationLogRef = useRef(new Set<string>());
  const memorySettingsPersistenceReady = useRef(false);
  const relationshipsPersistenceReady = useRef(false);
  const tracksPersistenceReady = useRef(false);
  const playlistsPersistenceReady = useRef(false);
  const dualMusicConfigsPersistenceReady = useRef(false);
  const identityMusicStatesPersistenceReady = useRef(false);
  const relationshipMusicStatesPersistenceReady = useRef(false);

  const persistOfflineStories = async (stories: OfflineStory[], changedStory?: OfflineStory): Promise<boolean> => {
    let durableSuccess = false;
    try {
      if (changedStory) await offlineStoryDb.save(changedStory);
      else await offlineStoryDb.replaceAll(stories);
      durableSuccess = true;
    } catch (error) {
      console.error("Failed to save offline stories to IndexedDB:", error);
    }
    return durableSuccess;
  };

  const replaceOfflineStories = (stories: readonly OfflineStory[]): void => {
    const nextStories = [...stories];
    const nextIds = new Set(nextStories.map((story) => story.id));
    offlineStoriesRef.current.forEach((story) => {
      if (!nextIds.has(story.id)) deletedOfflineStoryIdsRef.current.add(story.id);
    });
    offlineStoriesRef.current = nextStories;
    setOfflineStories(nextStories);
    if (offlineStoriesHydratedRef.current) {
      void offlineStoryDb.replaceAll(nextStories).catch((error) => {
        console.error("Failed to replace offline stories in IndexedDB:", error);
      });
    }
  };

  const handleSaveOfflineStory = (story: OfflineStory): Promise<boolean> => {
    deletedOfflineStoryIdsRef.current.delete(story.id);
    const previous = offlineStoriesRef.current;
    const index = previous.findIndex((item) => item.id === story.id);
    const updated = index >= 0
      ? previous.map((item, itemIndex) => itemIndex === index ? story : item)
      : [story, ...previous];
    offlineStoriesRef.current = updated;
    setOfflineStories(updated);
    return persistOfflineStories(updated, story);
  };

  useEffect(() => {
    let cancelled = false;
    void offlineStoryDb.loadAll().then(async (durableStories) => {
      if (cancelled) return;
      const merged = mergeOfflineStoryCollections(
        offlineStoriesRef.current,
        durableStories.filter((story) => !deletedOfflineStoryIdsRef.current.has(story.id)),
      );
      offlineStoriesHydratedRef.current = true;
      const durableInMergeOrder = [...durableStories].sort((left, right) => right.updatedAt - left.updatedAt);
      const alreadySynchronized = JSON.stringify(durableInMergeOrder) === JSON.stringify(merged);
      if (!alreadySynchronized) {
        await offlineStoryDb.replaceAll(merged);
      } else if (isContentStorageMigrationActive()) {
        // A migration owns the storage boundary. Leave the fallback untouched
        // until the migration either succeeds and reloads or fails safely.
        return;
      }
      // Only remove the fallback after the durable write has succeeded. This
      // protects LocalStorage when a migration or IndexedDB write fails.
      removeStoredValue("phone_offline_stories");
      offlineStoriesRef.current = merged;
      setOfflineStories(merged);
    }).catch((error) => {
      offlineStoriesHydratedRef.current = true;
      console.warn("Unable to hydrate the durable offline-story store; using localStorage only.", error);
    });
    return () => { cancelled = true; };
  }, []);

  const handleDeleteOfflineStory = (storyId: string) => {
    deletedOfflineStoryIdsRef.current.add(storyId);
    void offlineStoryDb.delete(storyId).catch((error) => console.warn("Unable to delete the durable offline story.", error));
    const deletedStory = offlineStoriesRef.current.find((story) => story.id === storyId);
    if (deletedStory?.backgroundImageAssetId) {
      void imageAssetDb.deleteImage(deletedStory.backgroundImageAssetId)
        .catch((error) => console.warn("Failed to delete offline story background asset:", error));
    }
    retractBySourceStoryIds([storyId]);
    retractByOfflineStoryIds([storyId]);
    if (deletedStory) {
      const archivedMemoryIds = new Set(deletedStory.archivedMemoryIds || []);
      const marker = `offline-story:${deletedStory.id}:`;
      setMemories((previous) => previous.filter((memory) =>
        !archivedMemoryIds.has(memory.id) && !memory.content.includes(marker)));
      if (deletedStory.sourceAppointmentId) {
        const nextAppointments = removeAppointmentsByIds([deletedStory.sourceAppointmentId], scheduleStoreRef.current);
        if (nextAppointments.appointments.length !== scheduleStoreRef.current.appointments.length) {
          const persisted = saveScheduleStore(nextAppointments);
          if (persisted.success) {
            scheduleStoreRef.current = nextAppointments;
            setScheduleStore(nextAppointments);
          } else {
            console.warn("Unable to remove the appointment linked to deleted offline story.");
          }
        }
      }
    }
    replaceOfflineStories(offlineStoriesRef.current.filter((story) => story.id !== storyId));
  };

  // Global message notification banner state
  const [globalNotification, setGlobalNotification] = useState<{
    characterId: string;
    relationId: string | null;
    conversationId: string | null;
    avatar: string;
    name: string;
    content: string;
    timestamp: number;
  } | null>(null);
  const [globalNotificationDragY, setGlobalNotificationDragY] = useState(0);
  const [globalNotificationDismissing, setGlobalNotificationDismissing] = useState(false);
  const globalNotificationGestureRef = useRef<{
    pointerId: number;
    startY: number;
    lastY: number;
    moved: boolean;
  } | null>(null);
  const globalNotificationDismissTimerRef = useRef<number | null>(null);

  const dismissGlobalNotification = () => {
    if (!globalNotification) return;
    if (globalNotificationDismissTimerRef.current !== null) {
      window.clearTimeout(globalNotificationDismissTimerRef.current);
    }
    setGlobalNotificationDismissing(true);
    globalNotificationDismissTimerRef.current = window.setTimeout(() => {
      setGlobalNotification(null);
      setGlobalNotificationDragY(0);
      setGlobalNotificationDismissing(false);
      globalNotificationDismissTimerRef.current = null;
    }, 180);
  };

  const handleGlobalNotificationPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    globalNotificationGestureRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      lastY: event.clientY,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleGlobalNotificationPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const gesture = globalNotificationGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const deltaY = event.clientY - gesture.startY;
    gesture.lastY = event.clientY;
    if (Math.abs(deltaY) > 10) gesture.moved = true;
    setGlobalNotificationDragY(deltaY < 0 ? Math.max(-180, deltaY) : Math.min(20, deltaY * 0.2));
  };

  const handleGlobalNotificationPointerEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    const gesture = globalNotificationGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const deltaY = event.clientY - gesture.startY;
    globalNotificationGestureRef.current = { ...gesture, lastY: event.clientY };
    if (deltaY < -48) {
      dismissGlobalNotification();
    } else {
      setGlobalNotificationDragY(0);
    }
    window.setTimeout(() => {
      globalNotificationGestureRef.current = null;
    }, 0);
  };

  useEffect(() => () => {
    if (globalNotificationDismissTimerRef.current !== null) {
      window.clearTimeout(globalNotificationDismissTimerRef.current);
    }
  }, []);

  useEffect(() => {
    setGlobalNotificationDragY(0);
    setGlobalNotificationDismissing(false);
    globalNotificationGestureRef.current = null;
  }, [globalNotification?.timestamp]);

  // Global Toast warning/success state (P2: alert on save failures)
  const [globalToast, setGlobalToast] = useState<{ message: string; isError?: boolean } | null>(null);
  useEffect(() => subscribeOfflineMemorySyncNotifications((notification) => {
    setGlobalToast(notification);
    window.setTimeout(() => setGlobalToast((current) => current?.message === notification.message ? null : current), 3200);
  }), []);
  useEffect(() => {
    if (!globalToast) return;
    const timer = window.setTimeout(() => setGlobalToast(null), 3200);
    return () => window.clearTimeout(timer);
  }, [globalToast]);

  // A small deterministic sweep keeps accepted appointments useful even when
  // the chat is not open. It catches up on page restore and emits the same
  // in-app toast used by other background events; browser notifications are
  // opt-in and are only used when permission already exists.
  useEffect(() => {
    const sweep = () => {
      const now = Date.now();
      for (const appointment of scheduleStore.appointments) {
        const reminder = getAppointmentReminder(appointment, now);
        if (!reminder || !claimAppointmentReminder(reminder)) continue;
        const character = characters.find((candidate) => candidate.id === reminder.characterId);
        const when = reminder.kind === "due" ? "现在" : "15 分钟后";
        const message = `日程提醒：${character?.remark || character?.name || "对方"} · ${reminder.title} · ${when}`;
        setGlobalToast({ message });
        if (typeof window !== "undefined" && "Notification" in window && Notification.permission === "granted") {
          try { new Notification("日程提醒", { body: message, tag: reminder.key }); } catch { /* browser notification is best effort */ }
        }
        break;
      }
    };
    sweep();
    const timer = window.setInterval(sweep, 30_000);
    window.addEventListener("pageshow", sweep);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("pageshow", sweep);
    };
  }, [characters, scheduleStore.appointments]);

  const [isStandaloneMode, setIsStandaloneMode] = useState(isStandalonePwa);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const standaloneQuery = window.matchMedia("(display-mode: standalone)");
    const updateAppFrame = () => {
      const standalone = isStandalonePwa();
      setIsStandaloneMode(standalone);

    };

    const handleDisplayModeChange = () => updateAppFrame();

    updateAppFrame();
    window.addEventListener("resize", updateAppFrame);
    if (standaloneQuery.addEventListener) {
      standaloneQuery.addEventListener("change", handleDisplayModeChange);
    } else {
      standaloneQuery.addListener(handleDisplayModeChange);
    }

    return () => {
      window.removeEventListener("resize", updateAppFrame);
      if (standaloneQuery.removeEventListener) {
        standaloneQuery.removeEventListener("change", handleDisplayModeChange);
      } else {
        standaloneQuery.removeListener(handleDisplayModeChange);
      }
    };
  }, []);

  // Restore local track object URLs on mount from IndexedDB
  useEffect(() => {
    const restoreLocalTracks = async () => {
      const raw = readString("phone_music_tracks").value;
      if (!raw) return;
      try {
        const parsedTracks = (JSON.parse(raw) as MusicTrack[]).map(normalizeMusicTrack);
        const localTracks = parsedTracks.filter((t) => t.isLocal);
        if (localTracks.length === 0) return;

        let updated = false;
        const restored = await Promise.all(
          parsedTracks.map(async (track) => {
            if (track.isLocal) {
              try {
                const blob = await audioDb.getTrackFile(getTrackAudioAssetId(track));
                if (blob) {
                  const newUrl = URL.createObjectURL(blob);
                  updated = true;
                  return {
                    ...track,
                    audioAssetId: track.audioAssetId || track.id,
                    audioMimeType: track.audioMimeType || blob.type || undefined,
                    url: newUrl,
                  };
                }
              } catch (err) {
                console.error("Failed to restore local track:", track.id, err);
              }
            }
            return track;
          })
        );

        if (updated) {
          setTracks(restored);
          // Also sync currentTrack if it's local
          setCurrentTrack((current) => {
            if (current && current.isLocal) {
              const matching = restored.find((t) => t.id === current.id);
              if (matching) {
                return matching;
              }
            }
            return current;
          });
        }
      } catch (e) {
        console.error("Failed to parse music tracks for restoration:", e);
      }
    };

    restoreLocalTracks();
  }, []);

  // Auto-close global notification after 3 seconds
  useEffect(() => {
    if (globalNotification) {
      const timer = setTimeout(() => {
        setGlobalNotification(null);
      }, 3000);
      return () => clearTimeout(timer);
    }
  }, [globalNotification]);

  // Monitor messages to show notification banner if not currently chatting with the sender
  useEffect(() => {
    if (messages.length > 0) {
      const latestMsg = messages[messages.length - 1];
      if (
        latestMsg &&
        latestMsg.sender === "character" &&
        Date.now() - latestMsg.timestamp < 4000
      ) {
        const notificationScope = {
          characterId: latestMsg.characterId,
          relationId: latestMsg.relationId || null,
          conversationId: latestMsg.conversationId || null,
        };
        const isNotActiveChat = activeApp !== "chat" || !isNotificationForActiveChat(notificationScope, {
          characterId: activeChatCharId,
          relationId: activeChatRelationId,
        });
        const previousScopedMessage = messages
          .slice(0, -1)
          .reverse()
          .find((message) => message.characterId === latestMsg.characterId
            && (message.relationId || null) === notificationScope.relationId
            && (message.conversationId || null) === notificationScope.conversationId
            && message.timestamp <= latestMsg.timestamp);
        const isCharacterPhoneResponse = previousScopedMessage?.sender === "user"
          && previousScopedMessage.sentFromCharacterPhone === true;
        if (isNotActiveChat && !isCharacterPhoneResponse) {
          const char = characters.find((c) => c.id === latestMsg.characterId);
          if (char) {
            setGlobalNotification({
              characterId: char.id,
              relationId: notificationScope.relationId,
              conversationId: notificationScope.conversationId,
              avatar: char.avatar,
              name: char.remark || char.name,
              content: latestMsg.content,
              timestamp: latestMsg.timestamp,
            });
          }
        }
      }
    }
  }, [messages, activeApp, activeChatCharId, activeChatRelationId, characters]);


  const [installedAppIds, setInstalledAppIds] = useState<string[]>(() => {
    const raw = readString("phone_installed_apps").value;
    let parsed: string[] = ["chat", "archives", "worldbook", "music", "notes", "offline", "store", "settings"];
    if (!raw && seedFreshDesktopDefaults) {
      parsed.push(...FRESH_DESKTOP_DEFAULT_APP_IDS);
    }
    if (raw) {
      try {
        const candidate = JSON.parse(raw);
        if (Array.isArray(candidate)) {
          parsed = candidate.filter((id): id is string => typeof id === "string" && Boolean(id));
        }
      } catch {
        // Keep the safe defaults when a legacy value is malformed.
      }
    }
    const filtered = parsed;
    if (!filtered.includes("notes")) {
      filtered.push("notes");
    }
    if (!filtered.includes("offline")) {
      filtered.push("offline");
    }
    return filtered;
  });

  useEffect(() => {
    writeJson("phone_installed_apps", installedAppIds);
  }, [installedAppIds]);

  // Global Music Player State
  const [currentTrack, setCurrentTrack] = useState<MusicTrack | null>(null);
  const [runtimeQueueTracks, setRuntimeQueueTracks] = useState<MusicTrack[]>([]);
  const [neteaseQuality, setNeteaseQuality] = useState<NeteaseMusicQuality>("standard");
  const [musicPlaybackHistory, setMusicPlaybackHistory] = useState<MusicPlaybackHistoryItem[]>(() => loadMusicPlaybackHistory(settings.activeIdentityId || DEFAULT_IDENTITY_ID));
  const [isPlaying, setIsPlaying] = useState(false);
  const [playMode, setPlayMode] = useState<"single" | "list" | "random">("list");
  const [volume, setVolume] = useState(0.8);
  const globalAudioRef = useRef<HTMLAudioElement | null>(null);

  const PRESEED_MUSIC_TRACKS: MusicTrack[] = [];

  useEffect(() => {
    setMusicPlaybackHistory(loadMusicPlaybackHistory(settings.activeIdentityId || DEFAULT_IDENTITY_ID));
  }, [settings.activeIdentityId]);
  const getMusicQueue = () => [
    ...PRESEED_MUSIC_TRACKS,
    ...tracks,
    ...runtimeQueueTracks.filter((track) => !tracks.some((localTrack) => localTrack.id === track.id)),
  ];

  const handleNextTrack = () => {
    const allTracks = getMusicQueue();
    if (allTracks.length === 0) return;
    
    if (playMode === "single") {
      const audio = globalAudioRef.current;
      if (audio) {
        audio.currentTime = 0;
        audio.play().catch(() => setIsPlaying(false));
      }
    } else if (playMode === "random") {
      const randomIndex = Math.floor(Math.random() * allTracks.length);
      const nextTrack = allTracks[randomIndex];
      setCurrentTrack(nextTrack);
      if (playbackOrigin && shouldRecordIdentityListening(playbackOrigin)) {
        setIdentityMusicStates((states) => upsertIdentityMusicTrack(
          states,
          resolveMusicStateOwnerIdentityId(
            playbackOrigin,
            settings.activeIdentityId || DEFAULT_IDENTITY_ID,
            settings.identities || [],
          ),
          nextTrack.id,
        ));
      }
      setIsPlaying(true);
    } else {
      const currentIndex = allTracks.findIndex((t) => t.id === currentTrack?.id);
      const nextIndex = (currentIndex + 1) % allTracks.length;
      const nextTrack = allTracks[nextIndex];
      setCurrentTrack(nextTrack);
      if (playbackOrigin && shouldRecordIdentityListening(playbackOrigin)) {
        setIdentityMusicStates((states) => upsertIdentityMusicTrack(
          states,
          resolveMusicStateOwnerIdentityId(
            playbackOrigin,
            settings.activeIdentityId || DEFAULT_IDENTITY_ID,
            settings.identities || [],
          ),
          nextTrack.id,
        ));
      }
      setIsPlaying(true);
    }
  };

  const handlePrevTrack = () => {
    const allTracks = getMusicQueue();
    if (allTracks.length === 0) return;
    const currentIndex = allTracks.findIndex((t) => t.id === currentTrack?.id);
    const prevIndex = (currentIndex - 1 + allTracks.length) % allTracks.length;
    const previousTrack = allTracks[prevIndex];
    setCurrentTrack(previousTrack);
    if (playbackOrigin && shouldRecordIdentityListening(playbackOrigin)) {
      setIdentityMusicStates((states) => upsertIdentityMusicTrack(
        states,
        resolveMusicStateOwnerIdentityId(
          playbackOrigin,
          settings.activeIdentityId || DEFAULT_IDENTITY_ID,
          settings.identities || [],
        ),
        previousTrack.id,
      ));
    }
    setIsPlaying(true);
  };

  useEffect(() => {
    if (!globalAudioRef.current) {
      globalAudioRef.current = new Audio();
    }
    const audio = globalAudioRef.current;
    
    const handleEnded = () => {
      if (playbackOrigin?.endsWith(":right")) {
        setIsPlaying(false);
        return;
      }
      handleNextTrack();
    };
    const handleAudioError = async () => {
      setIsPlaying(false);
      const failedTrack = currentTrack;
      if (failedTrack && isNeteaseMusicTrack(failedTrack) && failedTrack.url.startsWith("/api/music/netease/")) {
        try {
          // Audio elements intentionally expose only a generic MediaError.
          // Probe the same-origin stream once so provider/auth failures can
          // be shown instead of making every failure look like a bad MP3.
          const response = await fetch(failedTrack.url, {
            credentials: "same-origin",
            headers: { Range: "bytes=0-1" },
          });
          const contentType = response.headers.get("content-type") || "";
          if (contentType.includes("application/json")) {
            const payload = await response.json().catch(() => null) as { error?: unknown } | null;
            const message = typeof payload?.error === "string" && payload.error.trim() ? payload.error.trim() : undefined;
            await response.body?.cancel().catch(() => undefined);
            if (message && currentTrack?.id === failedTrack.id) {
              setMusicPlaybackError(message);
              return;
            }
          } else {
            await response.body?.cancel().catch(() => undefined);
          }
        } catch {
          // Keep the stable user-facing fallback for network/decode errors.
        }
      }
      setMusicPlaybackError("无法播放这首歌，请检查音频格式、网络链接或重新导入文件。");
    };

    audio.addEventListener("ended", handleEnded);
    audio.addEventListener("error", handleAudioError);
    return () => {
      audio.removeEventListener("ended", handleEnded);
      audio.removeEventListener("error", handleAudioError);
    };
  }, [tracks, currentTrack, playMode, playbackOrigin]);

  useEffect(() => {
    const audio = globalAudioRef.current;
    if (!audio) return;
    
    if (currentTrack) {
      if (audio.src !== currentTrack.url) {
        audio.src = currentTrack.url;
      }
      if (isPlaying) {
        audio.play().catch(() => {
          setIsPlaying(false);
          setMusicPlaybackError("浏览器未能播放这首歌，请再次点击或检查音频格式。");
        });
      } else {
        audio.pause();
      }
    } else {
      audio.pause();
    }
  }, [currentTrack, isPlaying]);

  const toggleTrack = (trackId: string, origin: string, recordIdentityPlayback = false, trackOverride?: MusicTrack) => {
    const track = trackOverride || tracks.find((item) => item.id === trackId);
    if (!track) {
      setMusicPlaybackError("歌曲已不存在，请重新选择。");
      return;
    }
    if (track.isLocal && (!track.url || !track.url.startsWith("blob:"))) {
      setMusicPlaybackError("本地音频文件缺失，请重新导入这首歌。");
      return;
    }
    if (!track.isLocal && !/^https?:\/\//i.test(track.url) && !track.url.startsWith("/")) {
      setMusicPlaybackError("歌曲链接无效，请在音乐库中更新。");
      return;
    }
    setMusicPlaybackError(null);
    if (getMusicPlaybackAction({
      currentTrackId: currentTrack?.id,
      currentOrigin: playbackOrigin,
      isPlaying,
      targetTrackId: track.id,
      targetOrigin: origin,
    }) === "pause") {
      setIsPlaying(false);
      return;
    }
    setCurrentTrack(track);
    setPlaybackOrigin(origin);
    setIsPlaying(true);
    if (recordIdentityPlayback && shouldRecordIdentityListening(origin)) {
      const ownerIdentityId = resolveMusicStateOwnerIdentityId(
        origin,
        settings.activeIdentityId || DEFAULT_IDENTITY_ID,
        settings.identities || [],
      );
      setIdentityMusicStates((states) => upsertIdentityMusicTrack(states, ownerIdentityId, track.id));
    }
  };

  // Sync with navigator.mediaSession for robust background playback
  useEffect(() => {
    if (typeof window === "undefined" || !("mediaSession" in navigator) || !currentTrack) return;

    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentTrack.title || "未知曲目",
        artist: currentTrack.artist || "未知歌手",
        album: "朋友圈音乐馆",
        artwork: [
          { src: currentTrack.coverUrl || "https://images.unsplash.com/photo-1507838153414-b4b713384a76?w=256&h=256&fit=crop", sizes: "256x256", type: "image/jpeg" }
        ]
      });

      navigator.mediaSession.playbackState = isPlaying ? "playing" : "paused";

      navigator.mediaSession.setActionHandler("play", () => {
        setIsPlaying(true);
      });
      navigator.mediaSession.setActionHandler("pause", () => {
        setIsPlaying(false);
      });
      navigator.mediaSession.setActionHandler("previoustrack", () => {
        handlePrevTrack();
      });
      navigator.mediaSession.setActionHandler("nexttrack", () => {
        handleNextTrack();
      });
    } catch (e) {
      console.warn("MediaSession interaction error: ", e);
    }

    return () => {
      if ("mediaSession" in navigator) {
        try {
          navigator.mediaSession.setActionHandler("play", null);
          navigator.mediaSession.setActionHandler("pause", null);
          navigator.mediaSession.setActionHandler("previoustrack", null);
          navigator.mediaSession.setActionHandler("nexttrack", null);
        } catch (err) {
          // ignore cleanup failures
        }
      }
    };
  }, [currentTrack, isPlaying, tracks, playMode]);

  // HomeScreen layout items (Apps + Widgets)
  const [homeScreenItems, setHomeScreenItems] = useState<HomeScreenItem[]>(() => {
    const raw = readString("phone_homescreen_items").value;
    let items: HomeScreenItem[];
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw);
        items = Array.isArray(parsed) ? parsed : [];
      } catch {
        items = [];
      }
    } else {
      items = DEFAULT_HOME_SCREEN_ITEMS
        .filter((item) => item.id !== HOME_WELCOME_WIDGET_ID || !settings.hideHomeWelcomeWidget)
        .filter((item) => seedFreshDesktopDefaults || !FRESH_DESKTOP_DEFAULT_APP_IDS.includes(item.id as typeof FRESH_DESKTOP_DEFAULT_APP_IDS[number]))
        .map((item) => ({
        ...item,
        position: item.position ? { ...item.position } : undefined,
        }));
    }

    items = items.filter((item) => item.id !== HOME_WELCOME_WIDGET_ID || !settings.hideHomeWelcomeWidget);
    if (!items.some((item) => item.id === "now")) {
      const position = findFirstAvailablePosition(items, "1x1", 0, MAX_HOME_GRID_ROWS);
      if (position) items = [...items, { id: "now", type: "app", size: "1x1", page: position.page, position }];
    }
    if (!settings.hideHomeWelcomeWidget && !items.some((item) => item.id === HOME_WELCOME_WIDGET_ID)) {
      const positionedItems = normalizeHomeScreenLayout(items);
      const canInsertAtTop = positionedItems
        .filter((item) => item.position?.page === 0)
        .every((item) => item.position && item.position.row + getHomeItemDimensions(item.size).height < MAX_HOME_GRID_ROWS);
      const position = { page: 0, row: 0, column: 0 };
      items = canInsertAtTop
        ? [
          {
            id: HOME_WELCOME_WIDGET_ID,
            type: "widget",
            widgetType: "welcome",
            size: "1x4",
            page: 0,
            position,
          },
          ...positionedItems.map((item) => item.position?.page === 0
            ? { ...item, page: 0, position: { ...item.position, row: item.position.row + 1 } }
            : item),
        ]
        : (() => {
          const fallbackPosition = findFirstAvailablePosition(positionedItems, "1x4", 0, MAX_HOME_GRID_ROWS);
          return fallbackPosition
            ? [...positionedItems, {
              id: HOME_WELCOME_WIDGET_ID,
              type: "widget" as const,
              widgetType: "welcome" as const,
              size: "1x4" as const,
              page: fallbackPosition.page,
              position: fallbackPosition,
            }]
            : positionedItems;
        })();
    }

    items = items
      .filter((item) => !(item.widgetType === "album" && item.size === "1x4"))
      .map((item) => item.widgetType === "album" && item.size === "2x4"
        ? { ...item, widgetType: "calendar-album" }
        : item);
    const normalized = normalizeHomeScreenLayout(items);
    writeJson("phone_homescreen_items", normalized);
    return normalized;
  });

  // Memory Vault (Memory Book) States
  const [memories, setMemories] = useState<MemoryItem[]>(() => loadMemories([]).value);

  // App-scoped data deletion is handled without a document reload. A reload
  // can race lazy chunks in an embedded/mobile browser and leave only the
  // wallpaper visible. Reset the in-memory snapshots here, unmounting any
  // previously opened app so its next visit reads the freshly cleared store,
  // while keeping the settings page available for a safe exit.
  useEffect(() => {
    const handleUserDataReset = (event: Event) => {
      const detail = (event as CustomEvent<{ apps?: unknown }>).detail;
      const apps = Array.isArray(detail?.apps)
        ? detail.apps.filter((value): value is UserDataAppId => typeof value === "string")
        : [];
      const selected = new Set<UserDataAppId>(apps);

      if (selected.has("chat")) {
        setMessages([]);
        setActiveChatCharId(null);
        setActiveChatRelationId(null);
      }
      if (selected.has("characters")) {
        charactersRepositoryHydrated.current = true;
        setCharacters(hydrateRelationshipNetworkCharacters(DEFAULT_CHARACTERS));
        setRelationships([]);
        setActiveChatCharId(null);
        setActiveChatRelationId(null);
      }
      if (selected.has("worldbook")) setWorldBookEntries(DEFAULT_WORLDBOOK_ENTRIES);
      if (selected.has("moments")) setMoments([]);
      if (selected.has("diary")) setPendingDiaryShareMessageId(null);
      if (selected.has("schedule")) {
        setScheduleStore(loadScheduleStore().value);
        setCharacterScheduleStore(loadCharacterScheduleStore().value);
        setUserScheduleStore(loadUserScheduleStore().value);
        setPeriodStore(loadPeriodStore().value);
      }
      if (selected.has("music")) {
        setTracks([]);
        setPlaylists([]);
        setDualMusicConfigs([]);
        setIdentityMusicStates([]);
        setRelationshipMusicStates([]);
        setCurrentTrack(null);
        setIsPlaying(false);
        setPlaybackOrigin(null);
      }
      if (selected.has("offline")) setOfflineStories([]);
      if (selected.has("memory")) setMemories([]);

      // Keep the settings page visible after the destructive operation. This
      // gives the user an immediate, clickable way to leave the page instead
      // of switching into a desktop render while the app tree is being
      // remounted. Other lazy apps are discarded so their next visit reads
      // the freshly cleared storage instead of retaining stale state.
      setMountedAppIds(new Set(["settings"]));
      setActiveApp("settings");
    };
    window.addEventListener(USER_DATA_RESET_EVENT, handleUserDataReset);
    return () => window.removeEventListener(USER_DATA_RESET_EVENT, handleUserDataReset);
  }, []);

  // A one-time, idempotent bridge from character-keyed legacy data to the
  // default historical relationship. New direct data is always relation keyed.
  useEffect(() => {
    const rawFriendIds = (() => {
      try { return JSON.parse(readString("phone_friend_ids").value || "[]") as string[]; } catch { return []; }
    })();
    const result = migrateLegacyRelationshipData({
      characters,
      relationships,
      legacyFriendIds: rawFriendIds,
      messages,
      memories,
      offlineStories,
      // Legacy records predate identity-scoped relationships. They always
      // belong to the historical primary identity, never whichever identity
      // happens to be active when the app starts.
      defaultIdentityId: DEFAULT_IDENTITY_ID,
      now: Date.now(),
    });
    const scopedRelationships = normalizeRelationshipIdentityScopes(result.relationships, settings.identities || []);
    const relationshipsChanged = result.createdRelationshipCount || result.deduplicatedRelationshipCount || scopedRelationships.changed;
    if (relationshipsChanged) setRelationships(scopedRelationships.relationships);
    if (result.migratedMessageCount || result.deduplicatedRelationshipCount) setMessages(result.messages);
    if (result.migratedMemoryCount || result.deduplicatedRelationshipCount) setMemories(result.memories);
    if (result.migratedStoryCount || result.deduplicatedRelationshipCount) replaceOfflineStories(result.offlineStories);
    Object.entries(result.relationIdRemaps).forEach(([fromRelationId, toRelationId]) => {
      const sourceStoryId = readString(getOfflineStoryStorageKey(fromRelationId)).value;
      if (sourceStoryId && !readString(getOfflineStoryStorageKey(toRelationId)).value) {
        writeString(getOfflineStoryStorageKey(toRelationId), sourceStoryId);
      }
      removeStoredValue(getOfflineStoryStorageKey(fromRelationId));
      removeStoredValue(getOfflineModeStorageKey(fromRelationId));
    });
  }, [characters, relationships, messages, memories, offlineStories, settings.identities]);

  // Keep legacy contact copies readable, while canonicalizing dependent data so
  // every feature sees one archive character for the same identity.
  useEffect(() => {
    const migration = migrateLegacyCharacterIdentityData({
      characters,
      memories,
      moments,
      offlineStories,
    });
    if (migration.idMap.size === 0) return;

    const logMigration = (message: string) => {
      if (characterIdentityMigrationLogRef.current.has(message)) return;
      characterIdentityMigrationLogRef.current.add(message);
      console.info(`[character identity migration] ${message}`);
    };
    migration.duplicateLogs.forEach(logMigration);
    if (migration.migratedMemoryCount > 0) {
      logMigration(`Migrated memory records: ${migration.migratedMemoryCount}.`);
    }
    if (migration.migratedMomentCount > 0) {
      logMigration(`Migrated moment author records: ${migration.migratedMomentCount}.`);
    }
    if (migration.referencedOfflineStoryCount > 0) {
      logMigration(`Offline stories retaining legacy references: ${migration.referencedOfflineStoryCount}.`);
    }

    const memoriesChanged = migration.memories.some((memory, index) =>
      memory.characterId !== memories[index]?.characterId,
    );
    const momentsChanged = migration.moments.some((moment, index) =>
      moment.characterId !== moments[index]?.characterId,
    );
    if (memoriesChanged) setMemories(migration.memories);
    if (momentsChanged) setMoments(migration.moments);
  }, [characters, memories, moments, offlineStories]);

  // Legacy memory conversion is consent-driven from the memory center.
  // Never clear user records merely because the application mounted.

  // Offline-story handoffs must be persisted before their story is marked as
  // synced. The ordinary effect remains the single path for every other memory
  // update, while this callback gives the offline exit flow a durable result.
  const persistOfflineStoryMemories = async (nextMemories: MemoryItem[]): Promise<boolean> => {
    const result = await confirmMemoryPersistence(saveMemories(nextMemories));
    if (!result.success) {
      console.error("Failed to persist offline story memories:", result.error);
      return false;
    }
    skipNextMemoriesPersistenceRef.current = true;
    setMemories(loadMemories(nextMemories).value);
    return true;
  };

  const [recallSettings, setRecallSettings] = useState<MemoryVaultSettings>(() => loadMemorySettings({
    extractModel: "default-chat-model",
    recallCount: 5,
    autoExtract: true,
    extractInterval: 10,
  }).value);
  useEffect(()=>installOfflineArchiveExecutor(async(story,options)=>{
    const latest=offlineStoriesRef.current.find(item=>item.id===story.id);
    if(!latest)throw Error("offline_story_source_unavailable");
    const activeStoryRef={current:latest as OfflineStory|null};
    const actions=createOfflineStoryMemorySyncActions({characters:charactersRef.current,relationships,settings:settingsRef.current,
      memories,recallSettings,activeIdentityId:settingsRef.current.activeIdentityId||DEFAULT_IDENTITY_ID,activeStoryRef,memorySyncInFlightRef:{current:new Set<string>()},
      setMemorySyncingStoryId:()=>{},onSaveOfflineStory:handleSaveOfflineStory,onSaveMemories:setMemories,
      onSaveRelationships:setRelationships,saveActiveStorySnapshot:next=>{activeStoryRef.current=next;},
      showToast:()=>{},needsLegacyHandoffRepair:()=>false,needsMissingSummaryRepair:()=>false,needsUninformativeSummaryRepair:()=>false});
    return actions.handleSyncMemoryToBrain(latest,options);
  },id=>offlineStoriesRef.current.find(item=>item.id===id)),[relationships,memories,recallSettings,settings.activeIdentityId]);
  useEffect(() => {
    const runtime = startCharacterContinuityRuntime({ characters, relationships, settings,recallSettings });
    return runtime.stop;
  }, [characters, relationships, settings.apiKey, settings.selectedModel, settings.apiEndpoint,recallSettings.extractModel]);

  const [immediateSummaryTask, setImmediateSummaryTask] = useState<ImmediateSummaryTask>(() => {
    const raw = readString("phone_immediate_summary_task").value;
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed.status === "summarizing") {
          parsed.status = "idle";
        }
        return parsed;
      } catch (e) {}
    }
    return {
      characterId: "",
      status: "idle",
      rounds: 15,
      extractedCount: 0,
    };
  });

  useEffect(() => {
    writeJson("phone_immediate_summary_task", immediateSummaryTask);
  }, [immediateSummaryTask]);

  const [immediateFailureResponse, setImmediateFailureResponse] = useState<MemoryExtractionApiResult | null>(null);
  const immediateSummaryRunning = useRef(false);
  const handleStartImmediateSummary = async (characterId: string, rounds: number, relationId?: string, conversationId?: string) => {
    if (immediateSummaryRunning.current) return;
    immediateSummaryRunning.current = true;
    setImmediateFailureResponse(null);
    setImmediateSummaryTask({
      characterId,
      relationId,
      conversationId,
      status: "summarizing",
      rounds,
      extractedCount: 0,
    });

    try {
      const char = characters.find(c => c.id === characterId);
      if (!char) {
        setImmediateSummaryTask(prev => ({ ...prev, status: "error", error: "角色不存在" }));
        return;
      }

      // A summary without a relation cannot be assigned to one user's
      // relationship scope. Keep legacy records readable, but never create a
      // new long-term memory from a characterId-only fallback.
      if (!relationId) {
        setImmediateSummaryTask(prev => ({
          ...prev,
          status: "error",
          error: "需要明确当前关系后才能总结记忆",
        }));
        return;
      }

      const settings = resolveCharacterTextSettings(settingsRef.current, char);
      const relation = relationships.find((item) =>
        item.id === relationId
        && item.characterId === characterId
        && item.userIdentityId === (settingsRef.current.activeIdentityId || DEFAULT_IDENTITY_ID)
        && item.conversationId === (conversationId || item.conversationId),
      );
      if (!relation) {
        setImmediateSummaryTask(prev => ({ ...prev, status: "error", error: "当前关系作用域无效，无法写入长期认知" }));
        return;
      }
      const charMsgs = messages.filter((message) => message.relationId === relationId);
      if (charMsgs.length === 0) {
        setImmediateSummaryTask(prev => ({ ...prev, status: "error", error: "暂无与该角色的聊天记录，无法进行总结" }));
        return;
      }

      // Summarize forward from the archive cursor: taking the most recent
      // turns re-burned archived content and jumped the cursor past any
      // unarchived middle segment.
      const msgsToSummarize = selectImmediateSummarySegment(charMsgs, relation.lastImmediateSummaryMsgId, rounds);
      if (msgsToSummarize.length === 0) {
        setImmediateSummaryTask(prev => ({ ...prev, status: "error", error: "暂无未总结的新对话" }));
        return;
      }

      // Preserve the original one-item summary format and save it only once.
      const isDelicate = char.archiveTemplateType === "delicate";
      const headerLabel = isDelicate ? `【心境日记一键归档 (细腻版 - 未总结段 ${rounds} 轮内)】` : `【精炼事件日志一键归档 (精炼版 - 未总结段 ${rounds} 轮内)】`;
      const settingReviewer = createMemorySettingReviewer(char, {characterId, relationId, userIdentityId: relation.userIdentityId, conversationId: relation.conversationId}, "chat", settings);
      const result = await MemoryService.extractMemories({
        singlePass: true,
        streamCompatible: settings.streamCompatible,
        onFailedResponse: response => setImmediateFailureResponse({text: response.text?.slice(0,65536), errorDetails: response.errorDetails, structuredOutputTelemetry: response.structuredOutputTelemetry}),
        requireFactResolution: true,
        memorySettings: selectOfflineExtractionSettings(settingReviewer.inlineSettings(), msgsToSummarize.map(message => message.content).join("\n")),
        character: char,
        characterId,
        relationId,
        userIdentityId: relation.userIdentityId,
        conversationId: relation.conversationId,
        recentMessages: msgsToSummarize,
        existingClaims: loadKnowledgeClaims().value,
        reviewAuthorizedSettings: settingReviewer,
        prepareSemanticRegistry: (query) => prepareMemoryIdentityRegistry({ characterId, relationId,
          userIdentityId: relation.userIdentityId, conversationId: relation.conversationId }, settings, query),
        existingMemories: [],
        scenario: "immediate-summary",
        apiKey: settings.apiKey,
        model: (settings.selectedModel || "gemini-3.5-flash"),
        apiEndpoint: settings.apiEndpoint,
        templateType: char.archiveTemplateType,
        createId: () => createId("reading"),
        currentTime: () => Date.now(),
        formatContent: (items, formatOptions) => isDelicate
          ? formatDelicateMemoryDiary(headerLabel, formatOptions?.displayItems || items)
          : formatExtractedMemorySummary(headerLabel, items),
      }, (params) => apiExtractMemoriesWithModelFallback(params, settings.selectedModel));
      if (result.apiError) {
        setImmediateSummaryTask(prev => ({
          ...prev,
          status: "error",
          error: result.apiError || "提炼失败，未提取到有效记忆或API请求出错",
        }));
        return;
      }
      const processedCount = result.acceptedClaims.length;
      const extractedSummary = createConversationSummaryRecord({
        scope: {
          relationId: relation.id,
          characterId: relation.characterId,
          userIdentityId: relation.userIdentityId,
          conversationId: relation.conversationId,
        },
        claims: result.acceptedClaims,
        sourceMessageIds: msgsToSummarize.map((message) => message.id),
        generatedAt: Date.now(),
        layer: "episode",
        rangeStartAt: msgsToSummarize[0]?.timestamp,
        rangeEndAt: msgsToSummarize[msgsToSummarize.length - 1]?.timestamp,
      });
      const write = await commitMemoryWriteBundle({
        claims: result.acceptedClaims,
        summary: extractedSummary,
        appendClaims: appendKnowledgeClaims,
        appendSummaries: (summaries) => conversationSummaryRepository.appendMany(summaries),
      });
      if (!write.canonicalWritten) {
        console.error("Immediate summary memory bundle could not be persisted:", write.error);
        setImmediateSummaryTask(prev => ({ ...prev, status: "error", error: "长期认知写入失败" }));
        return;
      }
      if (!write.summaryWritten) console.warn("Conversation summary cache could not be persisted:", write.summaryError);

      setImmediateSummaryTask({
        characterId,
        relationId,
        conversationId,
        status: "completed",
        rounds,
        extractedCount: processedCount,
        archiveStats: {
          sourceMessageCount: msgsToSummarize.length,
          acceptedTruthCount: result.acceptedClaims.length,
          summaryCount: write.summaryWritten ? 1 : 0,
          ruleCount: 0,
          compatibilityCount: 0,
          rejectedCandidateCount: result.rejectedCandidateCount,
        },
      });

      // Direct-chat summary markers belong to the relationship. Character keeps no
      // cross-identity conversation state.
      const lastMsg = msgsToSummarize[msgsToSummarize.length - 1];
      if (lastMsg && relationId) {
        setRelationships((previous) => previous.map((relation) => relation.id === relationId
          ? { ...relation, lastImmediateSummaryMsgId: lastMsg.id, updatedAt: Date.now() }
          : relation));
      }
    } catch (err: any) {
      setImmediateSummaryTask(prev => ({
        ...prev,
        status: "error",
        error: "网络错误或请求超时，请稍后重试",
      }));
    } finally {
      immediateSummaryRunning.current = false;
    }
  };

  const handleResetImmediateSummary = () => {
    setImmediateSummaryTask({
      characterId: "",
      status: "idle",
      rounds: 15,
      extractedCount: 0,
    });
  };

  const [currentPage, setCurrentPage] = useState(0);
  const [isEditingHomeScreen, setIsEditingHomeScreen] = useState(false);
  const [dragSession, setDragSession] = useState<DragSession | null>(null);
  const dragSessionRef = useRef<DragSession | null>(null);
  const [dragCurrent, setDragCurrent] = useState({ x: 0, y: 0 });
  const [homeLayoutError, setHomeLayoutError] = useState<string | null>(null);
  const longPressTimerRef = useRef<NodeJS.Timeout | null>(null);
  const swipeStartRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const pendingItemPressRef = useRef<{
    item: HomeScreenItem;
    startX: number;
    startY: number;
    grabOffsetX: number;
    grabOffsetY: number;
    longPressed: boolean;
    pointerId: number;
    targetElement: HTMLDivElement;
  } | null>(null);
  const suppressNextItemClickRef = useRef(false);
  const [isShowingAddWidget, setIsShowingAddWidget] = useState(false);
  const pageContainerRef = useRef<HTMLDivElement | null>(null);
  const pageViewportRef = useRef<HTMLDivElement | null>(null);
  const [homeGridWidth, setHomeGridWidth] = useState(() =>
    typeof window === "undefined" ? 343 : Math.max(0, window.innerWidth - 32),
  );
  const [homeGridHeight, setHomeGridHeight] = useState(0);
  // Keep the reference spacing on the normal 375px phone while allowing the
  // same grid to breathe on narrow browser viewports. A fixed minimum tile
  // width was previously able to overflow the four-column grid.
  const homeGridPadding = Math.max(8, Math.min(12, homeGridWidth * 0.034));
  const homeGridInnerWidth = Math.max(0, homeGridWidth - homeGridPadding * 2);
  const homeGridGap = Math.max(8, Math.min(16, homeGridWidth * 0.045));
  const homeGridColumnGap = homeGridGap;
  // Keep rows and columns on the same square grid so widgets retain their
  // original proportions. App labels use a compact line box below the tile.
  const homeGridRowGap = homeGridGap;
  const homeGridTrackWidth = Math.max(
    1,
    (homeGridInnerWidth - homeGridColumnGap * (HOME_GRID_COLUMNS - 1)) / HOME_GRID_COLUMNS,
  );
  const homeGridIconWidth = Math.min(HOME_APP_ICON_SIZE, homeGridTrackWidth);
  const homeGridRowHeight = homeGridTrackWidth;
  const homeGridRows = getResponsiveHomeGridRowCount({
    containerHeight: homeGridHeight,
    paddingTop: 14,
    paddingBottom: 14,
    rowHeight: homeGridRowHeight,
    rowGap: homeGridRowGap,
  });
  const pageSwitchTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const pageSwitchEdgeRef = useRef<"left" | "right" | null>(null);
  const draggedItem = dragSession
    ? homeScreenItems.find((item) => item.id === dragSession.itemId) || null
    : null;
  const visibleHomePageCount = getVisibleHomePageCount(homeScreenItems, isEditingHomeScreen);
  const desktopSwipe = useDesktopSwipeMotion(currentPage, visibleHomePageCount, pageViewportRef, setCurrentPage);
  const finishDesktopInteraction = () => { desktopInteractionRef.current = false; window.dispatchEvent(new Event("desktop-swipe-idle")); };

  useEffect(() => {
    writeJson("phone_homescreen_items", homeScreenItems);
  }, [homeScreenItems]);

  useEffect(() => {
    const placedAppIds = homeScreenItems
      .filter((item) => item.type === "app")
      .map((item) => item.id);
    setInstalledAppIds((current) => {
      const merged = [...new Set([...current, ...placedAppIds])];
      return merged.length === current.length && merged.every((id, index) => id === current[index])
        ? current
        : merged;
    });
  }, [homeScreenItems]);

  useEffect(() => {
    setCurrentPage((page) => Math.max(0, Math.min(page, visibleHomePageCount - 1)));
  }, [visibleHomePageCount]);

  useLayoutEffect(() => {
    const grid = pageContainerRef.current;
    const viewport = pageViewportRef.current;
    if (!grid && !viewport) return;
    const updateGridSize = () => {
      const gridRect = grid?.getBoundingClientRect();
      const viewportRect = viewport?.getBoundingClientRect();
      const width = gridRect?.width || viewportRect?.width || 0;
      const height = gridRect?.height || 0;
      if (width > 0) setHomeGridWidth(width);
      if (height > 0) setHomeGridHeight(height);
    };
    updateGridSize();
    const observer = new ResizeObserver(updateGridSize);
    if (grid) observer.observe(grid);
    if (viewport && viewport !== grid) observer.observe(viewport);
    return () => observer.disconnect();
  }, [currentPage, visibleHomePageCount]);

  const handleInstallApp = (id: string) => {
    if (installedAppIds.includes(id)) return;
    setHomeScreenItems((current) => {
      if (current.some((item) => item.id === id)) {
        setInstalledAppIds((previous) => {
          const next = previous.includes(id) ? previous : [...previous, id];
          writeJson("phone_installed_apps", next);
          return next;
        });
        return current;
      }
      const position = findFirstAvailablePosition(current, "1x1", 0, homeGridRows);
      if (!position) {
        setHomeLayoutError(`桌面已达到 ${MAX_HOME_PAGES} 页上限，无法安装更多应用。`);
        return current;
      }
      setInstalledAppIds((previous) => {
        const next = previous.includes(id) ? previous : [...previous, id];
        writeJson("phone_installed_apps", next);
        return next;
      });
      setTimeout(() => setCurrentPage(position.page), 50);
      const next = [...current, { id, type: "app" as const, size: "1x1" as const, page: position.page, position }];
      writeJson("phone_homescreen_items", next);
      return next;
    });
  };

  const handleUninstallApp = (id: string) => {
    setInstalledAppIds((prev) => prev.filter((appId) => appId !== id));
    setHomeScreenItems((current) => current.filter((item) => item.id !== id));
    if (activeApp === id) {
      setActiveApp(null);
    }
  };

  const handleItemPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    item: HomeScreenItem,
  ) => {
    if ((e.target as HTMLElement).closest("[data-home-delete]") || (swipeStartRef.current && swipeStartRef.current.pointerId !== e.pointerId)) return;
    e.stopPropagation();
    const itemRect = e.currentTarget.getBoundingClientRect();
    pendingItemPressRef.current = {
      item,
      startX: e.clientX,
      startY: e.clientY,
      grabOffsetX: e.clientX - itemRect.left,
      grabOffsetY: e.clientY - itemRect.top,
      longPressed: isEditingHomeScreen,
      pointerId: e.pointerId,
      targetElement: e.currentTarget,
    };
    if (isEditingHomeScreen) setDragCurrent({ x: e.clientX, y: e.clientY });
    desktopSwipe.begin(); desktopInteractionRef.current = true;
    swipeStartRef.current = { x: e.clientX, y: e.clientY, pointerId:e.pointerId };

    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    if (!isEditingHomeScreen) {
      longPressTimerRef.current = setTimeout(() => {
        setIsEditingHomeScreen(true);
        const pending = pendingItemPressRef.current;
        if (pending?.item.id === item.id && pending.item.position) {
          pending.longPressed = true;
          desktopSwipe.cancel();
          setDragCurrent({x:pending.startX,y:pending.startY});
          try {
            pending.targetElement.setPointerCapture(pending.pointerId);
          } catch {
            // Pointer capture may be unavailable after a browser gesture cancellation.
          }
          const nextSession: DragSession = {
            itemId: pending.item.id,
            origin: { ...pending.item.position },
            target: { ...pending.item.position },
            grabOffsetX: pending.grabOffsetX,
            grabOffsetY: pending.grabOffsetY,
            validity: "valid",
          };
          suppressNextItemClickRef.current = true;
          dragSessionRef.current = nextSession;
          setDragSession(nextSession);
        }
      }, 400);
    }
  };

  const debouncePageSwitch = (targetPage: number, edge: "left" | "right") => {
    if (pageSwitchTimeoutRef.current || pageSwitchEdgeRef.current === edge) return;
    pageSwitchEdgeRef.current = edge;
    pageSwitchTimeoutRef.current = setTimeout(() => {
      setCurrentPage(targetPage);
      const session = dragSessionRef.current;
      const nextSession = session
        ? {
            ...session,
            target: session.target ? { ...session.target, page: targetPage } : undefined,
            validity: "invalid" as const,
            swapWithId: undefined,
          }
        : null;
      dragSessionRef.current = nextSession;
      setDragSession(nextSession);
      pageSwitchTimeoutRef.current = null;
    }, 600);
  };

  const clearPageSwitchTimeout = (resetEdge = true) => {
    if (pageSwitchTimeoutRef.current) {
      clearTimeout(pageSwitchTimeoutRef.current);
      pageSwitchTimeoutRef.current = null;
    }
    if (resetEdge) pageSwitchEdgeRef.current = null;
  };

  const updateDragTarget = (e: PointerEvent, session: DragSession) => {
    const item = homeScreenItems.find((candidate) => candidate.id === session.itemId);
    const container = pageContainerRef.current;
    if (!item || !container) return;
    const rect = container.getBoundingClientRect();
    const style = window.getComputedStyle(container);
    const itemSize = normalizeHomeItemSize(item);
    const paddingLeft = Number.parseFloat(style.paddingLeft) || 0;
    const paddingRight = Number.parseFloat(style.paddingRight) || 0;
    const paddingTop = Number.parseFloat(style.paddingTop) || 0;
    const columnGap = Number.parseFloat(style.columnGap) || 0;
    const rowGap = Number.parseFloat(style.rowGap) || 0;
    const fallbackTrackWidth = (rect.width - paddingLeft - paddingRight
      - columnGap * (HOME_GRID_COLUMNS - 1)) / HOME_GRID_COLUMNS;
    const target = getHomeGridPositionFromPoint({
      page: currentPage,
      pointerX: e.clientX,
      pointerY: e.clientY,
      grabOffsetX: session.grabOffsetX,
      grabOffsetY: session.grabOffsetY,
      containerLeft: rect.left,
      containerTop: rect.top,
      containerWidth: rect.width,
      paddingLeft,
      paddingRight,
      paddingTop,
      columnGap,
      rowGap,
      rowHeight: Number.parseFloat(style.gridAutoRows) || fallbackTrackWidth,
      rowCount: homeGridRows,
      size: itemSize,
    });
    const overlaps = getOverlappingItemIds(homeScreenItems, item, target, homeGridRows);
    const swapTarget = overlaps.length === 1
      ? homeScreenItems.find((candidate) => candidate.id === overlaps[0])
      : undefined;
    const canSwap = Boolean(
      swapTarget
      && itemSize === "1x1"
      && normalizeHomeItemSize(swapTarget) === "1x1",
    );
    const displacedLayout = overlaps.length > 0
      ? placeItemWithDisplacement(homeScreenItems, item.id, target, homeGridRows)
      : null;
    const displacedItem = displacedLayout?.find((candidate) => candidate.id === item.id);
    const canDisplace = Boolean(
      overlaps.length > 0
      && displacedItem?.position?.page === target.page
      && displacedItem.position.row === target.row
      && displacedItem.position.column === target.column,
    );
    const nextSession: DragSession = {
      ...session,
      target,
      validity: overlaps.length === 0 && canPlaceAt(homeScreenItems, item, target, homeGridRows)
        ? "valid"
        : canSwap
          ? "swap"
          : canDisplace
            ? "displace"
          : "invalid",
      swapWithId: canSwap ? swapTarget?.id : undefined,
    };
    dragSessionRef.current = nextSession;
    setDragSession(nextSession);
  };

  const handlePointerMove = (e: PointerEvent) => {
    const pending = pendingItemPressRef.current;
    const activeSession = dragSessionRef.current;
    if (!activeSession && pending) {
      const distance = Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY);
      if (!pending.longPressed && distance > 10) {
        if (longPressTimerRef.current) {
          clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = null;
        }
        pendingItemPressRef.current = null;
        return;
      }
      if (pending.longPressed && distance > 6 && pending.item.position) {
        const nextSession: DragSession = {
          itemId: pending.item.id,
          origin: { ...pending.item.position },
          target: { ...pending.item.position },
          grabOffsetX: pending.grabOffsetX,
          grabOffsetY: pending.grabOffsetY,
          validity: "valid",
        };
        suppressNextItemClickRef.current = true;
        dragSessionRef.current = nextSession;
        setDragSession(nextSession);
        updateDragTarget(e, nextSession);
      }
      return;
    }
    if (!activeSession) return;

    const clientX = e.clientX;
    const clientY = e.clientY;
    const cloneEl = document.getElementById("tactile-drag-clone");
    if (cloneEl) {
      cloneEl.style.left = `${clientX}px`;
      cloneEl.style.top = `${clientY}px`;
    }

    setDragCurrent({ x: clientX, y: clientY });

    if (pageViewportRef.current) {
      const rect = pageViewportRef.current.getBoundingClientRect();
      const relativeX = clientX - rect.left;

      if (relativeX < 40 && currentPage > 0) {
        debouncePageSwitch(currentPage - 1, "left");
      } else if (relativeX > rect.width - 40) {
        const highestPage = getHighestOccupiedPage(homeScreenItems);
        const lastVisiblePage = Math.min(
          MAX_HOME_PAGES - 1,
          highestPage + (isEditingHomeScreen ? 1 : 0),
        );
        if (currentPage < lastVisiblePage) {
          debouncePageSwitch(currentPage + 1, "right");
        }
      } else {
        clearPageSwitchTimeout();
      }
    }
    updateDragTarget(e, activeSession);
  };

  const finishDrag = (cancelled: boolean) => {
    clearPageSwitchTimeout();
    const completedSession = dragSessionRef.current;
    if (!cancelled && completedSession?.target) {
      setHomeScreenItems((current) => {
        if (completedSession.validity === "swap" && completedSession.swapWithId) {
          return swapOneByOneItems(current, completedSession.itemId, completedSession.swapWithId);
        }
        if (completedSession.validity === "displace") {
          return placeItemWithDisplacement(
            current,
            completedSession.itemId,
            completedSession.target!,
            homeGridRows,
          );
        }
        if (completedSession.validity === "valid") {
          return placeItemAt(current, completedSession.itemId, completedSession.target!, homeGridRows);
        }
        return current;
      });
    }
    pendingItemPressRef.current = null;
    dragSessionRef.current = null;
    setDragSession(null);
    setTimeout(() => {
      suppressNextItemClickRef.current = false;
    }, 0);
  };

  useEffect(() => {
    const handleGlobalPointerMove = (e: PointerEvent) => {
      if (swipeStartRef.current && swipeStartRef.current.pointerId !== e.pointerId) return;
      if (dragSessionRef.current || pendingItemPressRef.current) {
        handlePointerMove(e);
        if (dragSessionRef.current || pendingItemPressRef.current) return;
      }

      if (swipeStartRef.current) {
        const dx = e.clientX - swipeStartRef.current.x;
        const dy = e.clientY - swipeStartRef.current.y;
        const distance = Math.hypot(dx, dy);

        if (distance > 10) {
          suppressNextItemClickRef.current = true;
          // User is moving! Cancel any active long press timers
          if (longPressTimerRef.current) {
            clearTimeout(longPressTimerRef.current);
            longPressTimerRef.current = null;
          }
        }

        if (desktopSwipe.move(dx,dy)) suppressNextItemClickRef.current = true;
      }
    };

    const handleGlobalPointerUp = (e: PointerEvent) => {
      if (swipeStartRef.current && swipeStartRef.current.pointerId !== e.pointerId) return;
      if (longPressTimerRef.current) {
        clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
      const wasDragging = Boolean(dragSessionRef.current);
      if (wasDragging) finishDrag(false);
      pendingItemPressRef.current = null;

      if (swipeStartRef.current && !wasDragging) {
        const dx = e.clientX - swipeStartRef.current.x;
        const dy = e.clientY - swipeStartRef.current.y;
        desktopSwipe.end(dx,dy);
      } else desktopSwipe.cancel();
      swipeStartRef.current = null;
      finishDesktopInteraction();
      setTimeout(() => { suppressNextItemClickRef.current = false; },0);
    };
    const handleGlobalPointerCancel = () => {
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
      pendingItemPressRef.current = null;
      swipeStartRef.current = null;
      desktopSwipe.cancel();
      finishDesktopInteraction();
      if (dragSessionRef.current) finishDrag(true);
    };

    window.addEventListener("pointermove", handleGlobalPointerMove);
    window.addEventListener("pointerup", handleGlobalPointerUp, { passive: true });
    window.addEventListener("pointercancel", handleGlobalPointerCancel, { passive: true });
    window.addEventListener("blur", handleGlobalPointerCancel);

    return () => {
      window.removeEventListener("pointermove", handleGlobalPointerMove);
      window.removeEventListener("pointerup", handleGlobalPointerUp);
      window.removeEventListener("pointercancel", handleGlobalPointerCancel);
      window.removeEventListener("blur", handleGlobalPointerCancel);
    };
  }, [dragSession, currentPage, homeScreenItems, homeGridRows, isEditingHomeScreen]);

  const handleDesktopPointerDown = (e: React.PointerEvent) => {
    if (swipeStartRef.current && swipeStartRef.current.pointerId !== e.pointerId) return;
    if (
      (e.target as HTMLElement).closest(".grid-item") || 
      (e.target as HTMLElement).closest(".dock-container") ||
      (e.target as HTMLElement).closest("button") ||
      (e.target as HTMLElement).closest("form") ||
      (e.target as HTMLElement).closest("input")
    ) {
      return;
    }

    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);

    // Track swipe start on empty desktop as well
    desktopSwipe.begin(); desktopInteractionRef.current = true;
    swipeStartRef.current = { x: e.clientX, y: e.clientY, pointerId:e.pointerId };

    longPressTimerRef.current = setTimeout(() => {
      setIsEditingHomeScreen(true);
      setIsShowingAddWidget(true);
    }, 500);
  };

  const handleDesktopPointerUp = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const handleDesktopClick = (e: React.MouseEvent) => {
    if (suppressNextItemClickRef.current) return;
    if (
      isEditingHomeScreen &&
      !(e.target as HTMLElement).closest(".grid-item") &&
      !(e.target as HTMLElement).closest(".dock-container") &&
      !(e.target as HTMLElement).closest(".add-widget-sheet")
    ) {
      if (dragSession) finishDrag(true);
      setIsEditingHomeScreen(false);
    }
  };

  const handleAddWidget = (widgetType: "album" | "music" | "dual_music" | "anniversary" | "todo" | "calendar_album" | "time" | "reading" | "chat-stats" | "welcome") => {
    if (widgetType === "welcome") {
      setSettings(prev => ({ ...prev, hideHomeWelcomeWidget: false }));
      setHomeScreenItems((current) => {
        if (current.some((item) => item.id === HOME_WELCOME_WIDGET_ID)) return current;
        const position = findFirstAvailablePosition(current, "1x4", 0, homeGridRows);
        if (!position) {
          setHomeLayoutError(`桌面已达到 ${MAX_HOME_PAGES} 页上限，无法恢复欢迎卡片。`);
          return current;
        }
        setTimeout(() => setCurrentPage(position.page), 50);
        return [...current, {
          id: HOME_WELCOME_WIDGET_ID,
          type: "widget" as const,
          widgetType: "welcome" as const,
          size: "1x4" as const,
          page: position.page,
          position,
        }];
      });
      setIsShowingAddWidget(false);
      return;
    }

    setHomeScreenItems((current) => {
      let size: HomeScreenItem["size"] = "2x2";
      let actualWidgetType: NonNullable<HomeScreenItem["widgetType"]> = "todo";

      if (widgetType === "calendar_album") {
        size = "2x4";
        actualWidgetType = "calendar-album";
      } else if (widgetType === "time") {
        size = "2x4";
        actualWidgetType = "time";
      } else if (widgetType === "album") {
        size = "2x2";
        actualWidgetType = "album";
      } else if (widgetType === "dual_music") {
        size = "2x3";
        actualWidgetType = "dual-music";
      } else if (widgetType === "reading") {
        size = "2x4";
        actualWidgetType = "reading";
      } else if (widgetType === "chat-stats") {
        size = "2x2";
        actualWidgetType = "chat-stats";
      } else {
        size = "2x2";
        actualWidgetType = widgetType as any;
      }

      const position = findFirstAvailablePosition(current, size, 0, homeGridRows);
      if (!position) {
        setHomeLayoutError(`桌面已达到 ${MAX_HOME_PAGES} 页上限，无法添加更多小组件。`);
        return current;
      }
      const newWidget: HomeScreenItem = {
        id: `widget-${widgetType}-${Date.now()}`,
        type: "widget",
        widgetType: actualWidgetType,
        size,
        page: position.page,
        position,
      };

      setTimeout(() => setCurrentPage(position.page), 50);

      return [...current, newWidget];
    });
    setIsShowingAddWidget(false);
  };

  const handleRemoveWidget = (id: string) => {
    if (id === HOME_WELCOME_WIDGET_ID) {
      setSettings(prev => ({ ...prev, hideHomeWelcomeWidget: true }));
    }
    setHomeScreenItems(current => current.filter(item => item.id !== id));
    setDualMusicConfigs((configs) => configs.filter((config) => config.widgetId !== id));
    removeStoredValue(`time_widget_font_color_${id}`);
  };

  const getWidgetComponent = (type?: string) => {
    switch (type) {
      case "album": return AlbumWidget;
      case "calendar-album": return CalendarAlbumWidget;
      case "time": return TimeWidget;
      case "music": return MusicWidget;
      case "dual-music": return DualMusicWidget;
      case "anniversary": return AnniversaryWidget;
      case "reading": return ReadingWidget;
      case "chat-stats": return ChatStatsWidget;
      case "welcome": return WelcomeWidget;
      case "todo": default: return TodoWidget;
    }
  };

  const handleItemClick = (item: HomeScreenItem, element: HTMLElement) => {
    if (isEditingHomeScreen || suppressNextItemClickRef.current) return;
    if (item.type === "app") {
      preloadApp(item.id);
      openFromIcon(item.id, element);
    }
  };
  useEffect(() => {
    // The first render may only contain a localStorage fallback while the
    // durable character repository is still loading. Never persist that
    // fallback, otherwise it can overwrite newer IndexedDB preferences.
    if (!charactersRepositoryHydrated.current) return;
    if (skipNextCharactersPersistenceRef.current) {
      skipNextCharactersPersistenceRef.current = false;
      return;
    }
    const result = saveCharacters(characters);
    if (!result.success) console.error("Failed to save characters to localStorage:", result.error);
  }, [characters]);

  useEffect(() => {
    const decision = consumeMessagePersistenceDecision(messagesPersistenceLifecycleRef.current, messages);
    if (decision !== "persist") return;
    const result = saveMessages(messages);
    if (!result.success) console.error("Failed to save messages to localStorage:", result.error);
  }, [messages]);

  useEffect(() => {
    if (!momentsPersistenceReady.current) return;
    if (skipNextMomentsPersistenceRef.current) {
      skipNextMomentsPersistenceRef.current = false;
      return;
    }
    const result = saveMoments(moments);
    if (!result.success) console.error("Failed to save moments to localStorage:", result.error);
  }, [moments]);

  useEffect(() => {
    if (!presetsPersistenceReady.current) {
      presetsPersistenceReady.current = true;
      return;
    }
    const result = savePresets(presets);
    if (!result.success) console.error("Failed to save presets to localStorage:", result.error);
  }, [presets]);

  useEffect(() => {
    if (!tracksPersistenceReady.current) {
      tracksPersistenceReady.current = true;
      return;
    }
    try {
      writeJson("phone_music_tracks", tracks.map((track) =>
        track.isLocal ? { ...track, url: "" } : track));
    } catch (e) {
      console.error("Failed to save tracks to localStorage:", e);
    }
  }, [tracks]);

  useEffect(() => {
    if (!dualMusicConfigsPersistenceReady.current) {
      dualMusicConfigsPersistenceReady.current = true;
      return;
    }
    saveDualMusicWidgetConfigs(dualMusicConfigs);
  }, [dualMusicConfigs]);
  useEffect(() => {
    if (!identityMusicStatesPersistenceReady.current) {
      identityMusicStatesPersistenceReady.current = true;
      return;
    }
    saveIdentityMusicStates(identityMusicStates);
  }, [identityMusicStates]);
  useEffect(() => {
    if (!relationshipMusicStatesPersistenceReady.current) {
      relationshipMusicStatesPersistenceReady.current = true;
      return;
    }
    saveRelationshipMusicStates(relationshipMusicStates);
  }, [relationshipMusicStates]);

  useEffect(() => {
    if (!playlistsPersistenceReady.current) {
      playlistsPersistenceReady.current = true;
      return;
    }
    try {
      writeJson("phone_music_playlists", playlists);
    } catch (e) {
      console.error("Failed to save playlists to localStorage:", e);
    }
  }, [playlists]);

  useEffect(() => {
    if (!worldBookPersistenceReady.current) {
      worldBookPersistenceReady.current = true;
      return;
    }
    const result = saveWorldBookEntries(worldBookEntries);
    if (!result.success) console.error("Failed to save worldbook entries to localStorage:", result.error);
  }, [worldBookEntries]);

  useEffect(() => {
    if (!memoriesPersistenceReady.current) {
      memoriesPersistenceReady.current = true;
      return;
    }
    if (skipNextMemoriesPersistenceRef.current) {
      skipNextMemoriesPersistenceRef.current = false;
      return;
    }
    const result = saveMemories(memories);
    if (!result.success) console.error("Failed to save memories to localStorage:", result.error);
  }, [memories]);

  useEffect(() => {
    if (!memorySettingsPersistenceReady.current) {
      memorySettingsPersistenceReady.current = true;
      return;
    }
    const result = saveMemorySettings(recallSettings);
    if (!result.success) console.error("Failed to save memory settings to localStorage:", result.error);
  }, [recallSettings]);

  useEffect(() => {
    if (!relationshipsPersistenceReady.current) {
      relationshipsPersistenceReady.current = true;
      return;
    }
    const result = saveRelationships(relationships);
    if (!result.success) console.error("Failed to save relationships to localStorage:", result.error);
  }, [relationships]);

  // Global Scroll Event Capture to handle show-on-scroll custom thin scrollbars
  useEffect(() => {
    const scrollTimeoutMap = new Map<HTMLElement, any>();

    const handleScrollCapture = (e: Event) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) {
        return;
      }

      // Add the scrolling tracking class
      target.classList.add("is-scrolling");

      // Clear any existing idle timeout for this scrolling element
      if (scrollTimeoutMap.has(target)) {
        clearTimeout(scrollTimeoutMap.get(target));
      }

      // Hide scrollbar after 1000ms of scrolling inactivity
      const timeout = setTimeout(() => {
        target.classList.remove("is-scrolling");
        scrollTimeoutMap.delete(target);
      }, 1000);

      scrollTimeoutMap.set(target, timeout);
    };

    // Capture phase true allows intercepting all scroll events on any child element
    window.addEventListener("scroll", handleScrollCapture, true);
    return () => {
      window.removeEventListener("scroll", handleScrollCapture, true);
      scrollTimeoutMap.forEach((timeout) => clearTimeout(timeout));
    };
  }, []);

  // Handle character creation & updates
  const handleSaveCharacter = async (char: Character): Promise<boolean> => {
    const currentCharacters = charactersRef.current;
    const existingCharacter = currentCharacters.find((candidate) => candidate.id === char.id);
    // New/imported archive records historically omitted ownership, which made
    // the role-phone picker treat the same character as belonging to every
    // identity. Preserve an existing explicit owner, otherwise bind the
    // record to the identity that is active when it is created/edited.
    const activeOwnerIdentityId = settingsRef.current.activeIdentityId || DEFAULT_IDENTITY_ID;
    const ownerIdentityId = existingCharacter?.ownerIdentityId || char.ownerIdentityId || activeOwnerIdentityId;
    const savedCharacter = existingCharacter
      ? { ...existingCharacter, ...char, ownerIdentityId }
      : { ...char, ownerIdentityId };
    const nextCharacters = existingCharacter
      ? currentCharacters.map((candidate) => candidate.id === char.id ? savedCharacter : Object.prototype.hasOwnProperty.call(char,"characterApi")&&resolveCanonicalCharacterId(candidate.id,currentCharacters)===resolveCanonicalCharacterId(char.id,currentCharacters)?{...candidate,characterApi:char.characterApi}:candidate)
      : [...currentCharacters, savedCharacter];
    charactersRef.current = nextCharacters;
    setCharacters(nextCharacters);
    const queued = saveCharacters(nextCharacters);
    if (!queued.success) return false;
    const persisted = await flushCharacters();
    return persisted.success;
  };

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    let cancelled = false;
    let dispose: (() => void) | undefined;
    // Keep the development-only control surface out of the production module graph.
    // Vite still serves this relative source module in dev, while production never
    // evaluates the guarded import and therefore has no dev-control chunk.
    void import(/* @vite-ignore */ "./features/archives/devRuntimeControls").then(({ installDevRuntimeControls }) => {
      if (cancelled) return;
      dispose = installDevRuntimeControls({
        getSettings: () => settingsRef.current,
        saveSettings: setSettings,
        getCharacters: () => charactersRef.current,
        saveCharacter: handleSaveCharacter,
        getRelationships: () => relationshipsRef.current,
        persistRelationships: async (nextRelationships) => {
          const normalized = [...nextRelationships];
          const saved = saveRelationships(normalized);
          if (!saved.success) return false;
          relationshipsRef.current = normalized;
          setRelationships(normalized);
          return true;
        },
        getMessages: () => messagesRef.current,
        captureRelationshipCreatedEvent,
        isCharactersRepositoryHydrated: () => charactersRepositoryHydrated.current,
      });
    });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  const handleUpdateCharacter = async (
    characterId: string,
    patch: Partial<Character>,
  ): Promise<boolean> => {
    const currentCharacters = charactersRef.current;
    // Chat can still be opened from a legacy contact instance. Persist profile
    // edits against the canonical archive record so the visible conversation
    // and every other contact surface observe the same avatar.
    const canonicalCharacterId = resolveCanonicalCharacterId(characterId, currentCharacters);
    // A legacy contact may retain a stale profileSourceId after its archive
    // record was removed by an older import. Keep that historical contact
    // editable instead of reporting a false save failure; valid mappings still
    // always use the canonical archive record above.
    const targetCharacterId = currentCharacters.some((candidate) => candidate.id === canonicalCharacterId)
      ? canonicalCharacterId
      : currentCharacters.some((candidate) => candidate.id === characterId)
        ? characterId
        : null;
    if (!targetCharacterId) return false;
    const nextCharacters = currentCharacters.map((candidate) =>
      candidate.id === targetCharacterId ? { ...candidate, ...patch } : candidate,
    );
    charactersRef.current = nextCharacters;
    setCharacters(nextCharacters);
    const queued = saveCharacters(nextCharacters);
    if (!queued.success) return false;
    const persisted = await flushCharacters();
    return persisted.success;
  };

  const saveImageToCharacterPhone = async (input: CharacterPhoneImageSaveInput): Promise<void> => {
    const canonicalCharacterId = resolveCanonicalCharacterId(input.characterId, charactersRef.current);
    const character = charactersRef.current.find((candidate) => candidate.id === canonicalCharacterId);
    if (!character || character.isGroupChat) return;

    // Chat callbacks may originate while an alias is active. Keep every
    // character-phone artifact in the primary owner's phone instead of
    // creating an orphaned alias phone record.
    const ownerIdentityId = resolveCharacterPhoneOwnerIdentityId(
      input.ownerIdentityId,
      settingsRef.current.identities || [],
    );
    if (!ownerIdentityId) return;
    const phone = getCharacterPhone(ownerIdentityId, canonicalCharacterId)
      || createCharacterPhone(ownerIdentityId, character);
    const safeSourceKey = input.sourceKey?.replace(/[^a-zA-Z0-9_-]/g, "_");
    const galleryItemId = safeSourceKey
      ? `character-phone-gallery-${safeSourceKey}`
      : createId("character-phone-gallery");
    const existingItem = phone.galleryItems.find((item) => item.id === galleryItemId);
    const imageAssetId = existingItem?.imageAssetId || `character-phone-gallery-asset-${galleryItemId}`;
    const previousBlob = existingItem?.imageAssetId ? await imageAssetDb.getImage(imageAssetId) : undefined;
    await imageAssetDb.saveImage(imageAssetId, input.imageBlob);
    const now = Date.now();
    const galleryItem = {
      ...existingItem,
      id: galleryItemId,
      title: input.title.trim() || "保存的照片",
      caption: input.caption?.trim() || "",
      timestamp: now,
      source: input.source,
      imageAssetId,
      imageMimeType: input.imageMimeType || input.imageBlob.type || "image/png",
      imageWidth: input.imageWidth,
      imageHeight: input.imageHeight,
      deletedAt: undefined,
    };
    const saved = saveCharacterPhone({
      ...phone,
      updatedAt: now,
      galleryItems: [galleryItem, ...phone.galleryItems.filter((item) => item.id !== galleryItemId)],
    });
    if (!saved.success) {
      if (previousBlob) await imageAssetDb.saveImage(imageAssetId, previousBlob);
      else await imageAssetDb.deleteImage(imageAssetId);
      throw new Error(`角色手机相册保存失败：${saved.error || "unknown"}`);
    }
    window.dispatchEvent(new CustomEvent("character-phone-gallery-updated", {
      detail: { ownerIdentityId, characterId: canonicalCharacterId },
    }));
  };

  const handleDeleteCharacter = async (id: string, skipConfirm = false, preserveGroupMemories = false) => {
    if (skipConfirm || confirm("确定要删除这名角色人设吗？删除后其相关聊天和动态也将被清空。")) {
      const deletingGroup = characters.some((character) => character.id === id && character.isGroupChat);
      // A previous bad merge could leave a relationship pointing to a contact
      // copy. Delete that legacy reference together with its archive profile,
      // otherwise it remains visible in the address book after archive deletion.
      const characterIds = new Set<string>(characters
        .filter((character) => character.id === id || character.profileSourceId === id)
        .map((character) => character.id));
      characterIds.add(id);
      const deletedCharacterIds = [...characterIds];
      const relationIds = relationships
        .filter((relation) => characterIds.has(relation.characterId))
        .map((relation) => relation.id);
      const memoryCleanup=await removeCharacterTruthForRelations(relationIds,deletedCharacterIds);
      if(!Object.values(memoryCleanup).every(Boolean)){alert("角色记忆清理未完成，角色和聊天保留，请检查存储后重试。");return;}
      removeCharacterLifeEventsForRelations(relationIds);
      removeMomentTopicsForCharacters(deletedCharacterIds);
      removeProactiveTopicsForRelations(relationIds);
      removeProactiveTopicsForCharacters(deletedCharacterIds);
      const cleaned = removeCanonicalCharacterData(
        { relationships, messages, memories, offlineStories },
        id,
        deletedCharacterIds,
      );
      // Group turns used to be written as per-member compatibility memories.
      // They belong to the group lifecycle, not to the member relationships;
      // remove them explicitly on either kind of group disband so “不保存记忆”
      // cannot leave orphaned transcript records behind.
      const cleanedMemories = deletingGroup && !preserveGroupMemories
        ? cleaned.memories.filter((memory) => !memory.id.startsWith(`group-memory:${id}:`) && !memory.id.startsWith(`group-summary:${id}:`))
        : cleaned.memories;
      try {
        const parsed = JSON.parse(readString(RED_PACKET_STATUSES_KEY).value || "{}") as RedPacketStatusMap;
        const removedMessages = messages.filter((message) => relationIds.includes(message.relationId || "") || characterIds.has(message.characterId));
        const withoutRelations = relationIds.reduce((statuses, relationId) => removePaymentStatusesByRelation(statuses, relationId), parsed);
        writeJson(RED_PACKET_STATUSES_KEY, removePaymentStatusesForMessages(withoutRelations, removedMessages));
      } catch (error) {
        console.warn("Unable to clear payment state for deleted character:", error);
      }
      setCharacters((prev) => prev
        .filter((character) => !characterIds.has(character.id))
        .map((character) => character.isGroupChat && character.memberIds
          ? { ...character, memberIds: character.memberIds.filter((memberId) => !characterIds.has(memberId)) }
          : character));
      setRelationships([...cleaned.relationships]);
      setMessages([...cleaned.messages]);
      setMemories([...cleanedMemories]);
      replaceOfflineStories(cleaned.offlineStories);
      const musicCleanup = removeMusicDataByRelations(dualMusicConfigs, relationshipMusicStates, relationIds);
      setDualMusicConfigs(musicCleanup.configs);
      setRelationshipMusicStates(musicCleanup.states);
      const forumCleanup = cleanupForumDataForDeletedCharacter({
        shares: loadForumShares().value,
        threads: loadForumThreads().value,
        relationIds,
        characterIds: deletedCharacterIds,
      });
      const forumReplies = loadForumReplies().value.map((reply) =>
        reply.privateActor?.kind === "relationship" && relationIds.includes(reply.privateActor.relationId)
          ? (() => { const { privateActor: _privateActor, ...publicReply } = reply; return publicReply; })()
          : reply);
      commitForumMutation({
        shares: forumCleanup.shares,
        threads: forumCleanup.threads,
        replies: forumReplies,
        generationTasks: removeForumGenerationTasksByRelations(
          loadForumGenerationTasks().value,
          relationIds,
        ),
        actorStates: loadForumActorStates().value.filter((state) =>
          state.actor.kind !== "relationship" || !relationIds.includes(state.actor.relationId)),
        activityTasks: loadForumActivityTasks().value.map((task) => ({
          ...task,
          pendingEvents: task.pendingEvents.filter((event) => event.privateActor?.kind !== "relationship" || !relationIds.includes(event.privateActor.relationId)),
        })),
      });
      const diaryCleanup = cleanupDiaryForRelations({
        relationIds,
        entries: loadDiaryEntries().value,
        shares: loadDiaryShares().value,
        tasks: loadDiaryGenerationTasks().value,
        translations: loadDiaryTranslations().value,
      });
      saveDiaryEntries(diaryCleanup.entries);
      saveDiaryShares(diaryCleanup.shares);
      saveDiaryGenerationTasks(diaryCleanup.tasks);
      saveDiaryTranslations(diaryCleanup.translations);
      relationIds.forEach((relationId) => {
        removeStoredValue(getOfflineModeStorageKey(relationId));
        removeStoredValue(getOfflineStoryStorageKey(relationId));
      });
      // Relation-aware UI state is intentionally stored as maps keyed by the
      // relation ID. Remove only the deleted character's relation entries.
      ["phone_initiated_chat_ids", "phone_last_read_timestamps"].forEach((key) => {
        try {
          const raw = readString(key).value;
          if (!raw) return;
          const parsed = JSON.parse(raw);
          const next = Array.isArray(parsed)
            ? parsed.filter((value) => !relationIds.includes(value))
            : Object.fromEntries(Object.entries(parsed).filter(([relationId]) => !relationIds.includes(relationId)));
          writeJson(key, next);
        } catch (error) {
          console.warn(`Unable to clear relationship state from ${key}:`, error);
        }
      });
      moments
        .filter((moment) => moment.imageAssetId && characterIds.has(moment.characterId))
        .forEach((moment) => imageAssetDb.deleteImage(moment.imageAssetId!).catch((error) => console.warn("Failed to delete Moment image asset:", error)));
      moments.filter((moment) => characterIds.has(moment.characterId))
        .forEach((moment) => deletedMomentIdsRef.current.add(moment.id));
      setMoments((prev) => prev.filter((moment) => !characterIds.has(moment.characterId)));
      // Inner voices are private chat-experience records and must not survive
      // deletion of their canonical character.
      const innerVoices = loadInnerVoiceRecords([]).value;
      const remainingInnerVoices = deletedCharacterIds.reduce<InnerVoiceRecord[]>(
        (records, characterId) => removeInnerVoicesByCharacter(records, characterId),
        innerVoices,
      );
      if (remainingInnerVoices.length !== innerVoices.length) {
        void saveInnerVoiceRecords(remainingInnerVoices).then((saved) => {
          if (!saved.success) console.warn("[inner-voice] Failed to remove records for deleted characters.");
        });
      }
      const imageRecords = loadImageGenerationRecords([]).value;
      const remainingImageRecords = deletedCharacterIds.reduce(
        (records, characterId) => removeImageGenerationRecordsByCharacter(records, characterId),
        imageRecords,
      );
      const removedImageAssetIds = imageRecords.filter((record) => !remainingImageRecords.some((next) => next.id === record.id)).map((record) => record.imageAssetId);
      if (remainingImageRecords.length !== imageRecords.length) {
        saveImageGenerationRecords(remainingImageRecords);
        removedImageAssetIds.forEach((assetId) => imageAssetDb.deleteImage(assetId).catch((error) => console.warn("Failed to delete generated image asset:", error)));
      }
      deletedCharacterIds.forEach((characterId) => {
        const character = characters.find((item) => item.id === characterId);
        if (character?.imageReferenceAssetId) imageAssetDb.deleteImage(character.imageReferenceAssetId).catch((error) => console.warn("Failed to delete character reference image:", error));
      });
      const characterPhoneCleanup = removeCharacterPhonesByCharacterIds(deletedCharacterIds);
      if (characterPhoneCleanup.result.success) {
        characterPhoneCleanup.imageAssetIds.forEach((assetId) =>
          imageAssetDb.deleteImage(assetId).catch((error) => console.warn("Failed to delete character phone image asset:", error)),
        );
      } else {
        console.warn("Unable to clear character phone data for deleted character:", characterPhoneCleanup.result.error);
      }
      setActiveChatCharId((current) => current && characterIds.has(current) ? null : current);
      setActiveChatRelationId((current) => current && relationIds.includes(current) ? null : current);
      setGlobalNotification((current) => current?.characterId && characterIds.has(current.characterId) ? null : current);
    }
  };

  const handleClearMessages = async (characterId: string, keepLastCount?: number, relationId?: string) => {
    const scoped=messagesRef.current.filter(message=>message.characterId===characterId&&(!relationId||message.relationId===relationId));
    const keep=typeof keepLastCount==="number"&&keepLastCount>0?Math.floor(keepLastCount):0;
    const targets=keep?scoped.slice(0,Math.max(0,scoped.length-keep)):scoped;
    if(!targets.length)return true;
    if(!await mutateSourceMessages(targets)){alert("清空尚未完成，请检查存储空间或重新打开应用恢复后重试。");return false;}
    messagesRef.current=loadMessages([]).value;setMessages(messagesRef.current);setMemories(loadMemories([]).value);
    return true;
  };

  // Chat message send handler
  const ensureMessagesDurable = async (): Promise<boolean> => {
    const result = await flushMessages();
    if (!result.success) {
      console.warn("[chat-persistence] Durable message completion unavailable:", result.error || "write");
    }
    return result.success;
  };

  const handleSendMessage = (msg: Message, ownerIdentityIdOverride?: string) => {
    const isGroupMessage = characters.some((character) => character.id === msg.characterId && character.isGroupChat);
    let messageToSave = msg;
    if (!isGroupMessage) {
      const relationship = msg.relationId ? relationships.find((item) => item.id === msg.relationId) : undefined;
      const ownerIdentityId = ownerIdentityIdOverride || (settingsRef.current.activeIdentityId || DEFAULT_IDENTITY_ID);
      if (!relationship
        || relationship.userIdentityId !== ownerIdentityId
        || resolveCanonicalCharacterId(relationship.characterId, characters) !== resolveCanonicalCharacterId(msg.characterId, characters)
        || (msg.conversationId && msg.conversationId !== (relationship.conversationId || getConversationId(relationship.id)))) {
        console.warn("Direct message write rejected because its relationship scope is missing or inconsistent.", msg.id);
        return;
      }
      messageToSave = { ...msg, conversationId: relationship.conversationId || getConversationId(relationship.id) };
    }
    if (messagesRef.current.some((message) => message.id === messageToSave.id)) return;
    const nextMessages = normalizeCharacterPhoneProactiveMessages([...messagesRef.current, messageToSave]);
    const persisted = saveMessages(nextMessages);
    if (!persisted.success) {
      console.error("Failed to save messages to durable storage:", persisted.error);
    } else {
      markMessageSnapshotPersisted(messagesPersistenceLifecycleRef.current, nextMessages);
    }
    messagesRef.current = nextMessages;
    setMessages(nextMessages);

    // Update character's last active time on message exchange
      if (messageToSave.relationId) {
        setRelationships((previous) => previous.map((relation) => relation.id === messageToSave.relationId ? { ...relation, lastActiveTime: Date.now(), updatedAt: Date.now() } : relation));
      }

    // New replies carry their translation in the same AI response envelope.
    // Do not start a second request here; legacy messages can still be
    // translated explicitly or by the one-time migration when auto-translate
    // is enabled in chat settings.
  };

  const pendingMessageQueue = useRef(createPendingMessageMutationQueue());
  const handlePreparePendingReply = (history: Message[]) => pendingMessageQueue.current(async () => {
    const ids = new Set(history.map(message => message.id));
    const latest = messagesRef.current;
    const next = latest.map(message => ids.has(message.id) && message.pendingReplyEditable ? {...message, pendingReplyEditable:false} : message);
    if (next.some((message,index) => message !== latest[index])) {
      const saved=saveMessages(next);
      if(!saved.success) throw new Error("消息状态保存失败，本次未触发回复");
      messagesRef.current=next;setMessages(next);
    }
    const byId=new Map<string, Message>(next.map((message:Message)=>[message.id,message] as [string,Message]));
    return history.map(message => {const current=byId.get(message.id);return current && messageMatchesMutationScope(current,message) ? current : {...message,pendingReplyEditable:false};});
  });
  const handleEditPendingMessage = (target:Message, content:string) => pendingMessageQueue.current(async () => {
    const latest=messagesRef.current;
    const original=latest.find(message=>message.id===target.id && messageMatchesMutationScope(message,target));
    const owner=settingsRef.current.activeIdentityId || DEFAULT_IDENTITY_ID;
    if(!original || original.authorIdentityId!==owner || !canEditPendingMessage(original,latest) || !content.trim() || /^\[|^data:/i.test(content.trim())) return false;
    if(content===original.content)return true;
    if(!await mutateSourceMessages([original],[{...original,content:content.trim(),translation:undefined}])) return false;
    messagesRef.current=loadMessages([]).value;setMessages(messagesRef.current);setMemories(loadMemories([]).value);
    // Editing keeps the archive cursor: clearing it re-summarized the whole
    // history on the next automatic/manual run.
    return true;
  });

  const handleToggleBookmark = (id: string, scope?: MessageMutationScope) => {
    setMessages((prev) =>
      prev.map((m) => (m.id === id && messageMatchesMutationScope(m, scope) ? { ...m, isBookmarked: !m.isBookmarked } : m))
    );
  };

  // If a removed message was an archive cursor, move that cursor to the
  // nearest surviving earlier message so the next summary continues there
  // instead of restarting from the beginning of the history.
  const repairArchiveCursorsAfterRemoval = (messagesBefore: Message[], removedIds: ReadonlySet<string>) => {
    setRelationships((previous) => previous.map((relation) => {
      const nextCursor = resolveArchiveCursorAfterRemoval(messagesBefore, removedIds, relation.lastImmediateSummaryMsgId);
      return nextCursor === relation.lastImmediateSummaryMsgId
        ? relation
        : { ...relation, lastImmediateSummaryMsgId: nextCursor, updatedAt: Date.now() };
    }));
    setCharacters((previous) => previous.map((character) => {
      const nextCursor = resolveArchiveCursorAfterRemoval(messagesBefore, removedIds, character.lastImmediateSummaryMsgId);
      return nextCursor === character.lastImmediateSummaryMsgId
        ? character
        : { ...character, lastImmediateSummaryMsgId: nextCursor };
    }));
  };

  const handleDeleteMessage = async (id: string, scope?: MessageMutationScope) => {
    const messagesBefore = messagesRef.current;
    const deletedMessage = messagesBefore.find((message) => message.id === id && messageMatchesMutationScope(message, scope));
    if (!deletedMessage) return false;
    if(!await mutateSourceMessages([deletedMessage])){alert("删除尚未完成，请检查存储空间后重试；如仍有恢复任务，请重新打开应用。");return false;}
    messagesRef.current=loadMessages([]).value;
    setMessages(messagesRef.current);setMemories(loadMemories([]).value);
    repairArchiveCursorsAfterRemoval(messagesBefore, new Set([deletedMessage.id]));
    return true;

  };

  const handleReplaceMessages = async (targets: Message[], replacements: Message[]) => {
    const messagesBefore = messagesRef.current;
    if(!await mutateSourceMessages(targets,replacements))return false;
    messagesRef.current=loadMessages([]).value;setMessages(messagesRef.current);setMemories(loadMemories([]).value);
    const survivingIds = new Set(messagesRef.current.map((message) => message.id));
    repairArchiveCursorsAfterRemoval(messagesBefore, new Set(targets.map((target) => target.id).filter((targetId) => !survivingIds.has(targetId))));
    return true;
  };

  const handleUpdateMessage = async (id: string, updatedFields: Partial<Message>, scope?: MessageMutationScope) => {
    const original = messages.find((message) => message.id === id && messageMatchesMutationScope(message, scope));
    if (!original) return;
    const changesEvidence = ["content", "sender", "senderId", "imageAssetId", "timestamp", "recalledAt"].some((key) =>
      key in updatedFields && updatedFields[key as keyof Message] !== original[key as keyof Message]);
    if(changesEvidence){
      if(!await mutateSourceMessages([original],[{...original,...updatedFields}])){alert("修改尚未完成，原始资料已保留。请检查存储空间后重试；如仍有恢复任务，请重新打开应用。");return;}
      messagesRef.current=loadMessages([]).value;setMessages(messagesRef.current);setMemories(loadMemories([]).value);
      // Editing keeps the archive cursor (see pending-message edit above).
      return;
    }
    setMessages((prev) =>
      prev.map((m) => (m.id === id && messageMatchesMutationScope(m, scope) ? { ...m, ...updatedFields } : m))
    );
  };

  // Moments Handlers
  const handleAddMoment = (newMo: Moment) => {
    if (deletedMomentIdsRef.current.has(newMo.id)) return;
    const content = sanitizeMomentPublishText(newMo.content);
    if (!content && !newMo.image && !newMo.imageDescription) return;
    const normalized = {
      ...newMo,
      content,
      location: newMo.location?.trim().slice(0, 80) || undefined,
      visibility: newMo.visibility || "public",
      visibilityTargetIds: newMo.visibility === "specific"
        ? Array.from(new Set((newMo.visibilityTargetIds || []).map((target) => target.trim()).filter(Boolean)))
        : undefined,
      comments: newMo.comments
        .map((comment) => ({ ...comment, content: sanitizeMomentPublishText(comment.content) }))
        .filter((comment) => Boolean(comment.content)),
    };
    // Publishing is immediate; background photo understanding later upserts
    // the same Moment with semantic/aspect metadata instead of duplicating it.
    setMoments((prev) => upsertMomentPreservingOrder(prev, normalized));
  };

  const handleSyncCharacterPhonePost = ({ post, character, ownerIdentityId }: { post: CharacterPhonePost; character: Character; ownerIdentityId: string }) => {
    const existing = moments.find((moment) =>
      moment.sourceCharacterPhonePostId === post.id
      || (post.sourceMomentId && moment.id === post.sourceMomentId),
    );
    const relation = relationships.find((candidate) =>
      candidate.userIdentityId === ownerIdentityId && candidate.characterId === character.id,
    );
    const comments = existing?.comments ? [...existing.comments] : [];
    for (const [index, content] of post.comments.entries()) {
      const detail: CharacterPhonePostComment | undefined = post.commentDetails?.[index];
      const authorName = detail?.authorName || character.remark || character.name;
      const commentId = detail?.id || `character-phone-comment-${post.id}-${index}`;
      if (!comments.some((comment) => comment.id === commentId || (comment.authorName === authorName && comment.content === content))) {
        comments.push({
          id: commentId,
          authorIdentityId: detail?.authorIdentityId,
          characterId: detail?.authorId,
          sourceNpcId: detail?.sourceNpcId,
          relationId: detail?.relationId || (detail?.authorId === character.id ? relation?.id : undefined),
          authorName,
          authorAvatar: detail?.authorAvatar || (detail?.authorId === character.id ? character.avatar : undefined) || "",
          content: detail?.content || content,
          timestamp: detail?.timestamp || post.timestamp + index,
        });
      }
    }
    const likes = existing?.likes ? [...existing.likes] : [];
    while (likes.length < post.likes) likes.push(`${character.remark || character.name}·手机`);
    const normalized: Moment = {
      ...(existing || {}),
      id: existing?.id || post.sourceMomentId || `character-phone-moment-${post.id}`,
      characterId: character.id,
      relationId: relation?.id,
      ownerIdentityId,
      authorName: character.remark || character.name,
      authorAvatar: character.avatar,
      content: sanitizeMomentPublishText(post.content),
      timestamp: post.timestamp,
      likes,
      comments,
      image: post.image || existing?.image,
      imageType: post.imageType || existing?.imageType,
      imageDescription: post.imageDescription || existing?.imageDescription,
      visibility: post.visibility || existing?.visibility || "public",
      visibilityTargetIds: post.visibilityTargetIds || existing?.visibilityTargetIds,
      location: post.location || existing?.location,
      sourceCharacterPhonePostId: post.id,
    };
    if (!normalized.content) return;
    if (deletedMomentIdsRef.current.has(normalized.id)) return;
    setMoments((previous) => upsertMomentPreservingOrder(previous, normalized));
  };

  const handleDeleteCharacterPhonePost = ({ post }: { post: CharacterPhonePost; character: Character; ownerIdentityId: string }) => {
    setMoments((previous) => previous.filter((moment) =>
      moment.sourceCharacterPhonePostId !== post.id
      && (!post.sourceMomentId || moment.id !== post.sourceMomentId),
    ));
  };

  const handleLikeMoment = (id: string, userName: string, identityId?: string) => {
    if (deletedMomentIdsRef.current.has(id)) return;
    setMoments((prev) =>
      prev.map((mom) => {
        return mom.id === id ? toggleMomentLike(mom, { identityId, name: userName }) : mom;
      })
    );
  };

  const handleDeleteMoment = (momentId: string) => {
    deletedMomentIdsRef.current.add(momentId);
    const deletedMoment = moments.find((moment) => moment.id === momentId);
    if (deletedMoment) {
      if (!recordDeletedCharacterMoment(deletedMoment)) {
        console.error("Failed to persist deleted character Moment generation task.");
      }
      if (deletedMoment.imageAssetId) imageAssetDb.deleteImage(deletedMoment.imageAssetId).catch((error) => console.warn("Failed to delete Moment image asset:", error));
      setMemories((previous) => removeMemoriesForMoment(previous, deletedMoment));
    }
    removeMomentTopicsForMoments([momentId]);
    setMoments((prev) => {
      return prev.filter((moment) => moment.id !== momentId);
    });
  };

  const handleDeleteMomentsByRelation = (relationId: string) => {
    const removedMoments = moments.filter((moment) => moment.relationId === relationId);
    const removedMomentIds = removedMoments.map((moment) => moment.id);
    removedMomentIds.forEach((momentId) => deletedMomentIdsRef.current.add(momentId));
    removeMomentTopicsForMoments(removedMomentIds);
    removedMoments
      .filter((moment) => Boolean(moment.imageAssetId))
      .forEach((moment) => imageAssetDb.deleteImage(moment.imageAssetId!).catch((error) => console.warn("Failed to delete Moment image asset:", error)));
    setMemories((previous) => removedMoments.reduce(
      (remaining, moment) => removeMemoriesForMoment(remaining, moment),
      previous,
    ));
    setMoments((previous) => previous
      .filter((moment) => moment.relationId !== relationId)
      .map((moment) => ({
        ...moment,
        comments: moment.comments.filter((comment) => comment.relationId !== relationId),
      })));
  };

  const handleAddCommentToMoment = (momentId: string, comment: MomentComment) => {
    if (deletedMomentIdsRef.current.has(momentId)) return;
    const content = sanitizeMomentPublishText(comment.content);
    if (!content) return;
    setMoments((prev) =>
      prev.map((mom) => {
        if (mom.id === momentId) {
          const nextComment = { ...comment, content };
          return {
            ...mom,
            // This is the final state boundary for every Moments writer
            // (manual comments, automatic replies, and relationship-network
            // NPC interactions), so concurrent generation cannot exceed the
            // per-actor cap.
            comments: limitMomentCommentsPerActor([...mom.comments, nextComment]),
          };
        }
        return mom;
      })
    );
  };

  const handleDeleteCommentFromMoment = (momentId: string, commentId: string) => {
    setMoments((prev) =>
      prev.map((mom) =>
        mom.id === momentId
          ? {
              ...mom,
              comments: mom.comments.filter((comment) => comment.id !== commentId),
              deletedCommentIds: mom.comments.some((comment) => comment.id === commentId)
                ? mom.deletedCommentIds
                : [...(mom.deletedCommentIds || []), commentId],
            }
          : mom
      )
    );
  };

  // Worldbook handlers
  const handleSaveWorldBookEntry = (entry: WorldBookEntry) => {
    setWorldBookEntries((prev) => {
      let next;
      const exists = prev.some((e) => e.id === entry.id);
      if (exists) {
        next = prev.map((e) => (e.id === entry.id ? entry : e));
      } else {
        next = [entry, ...prev];
      }
      return next;
    });
  };

  const handleSaveWorldBookEntries = (entries: WorldBookEntry[]) => {
    setWorldBookEntries((prev) => {
      const incomingIds = new Set(entries.map(e => e.id));
      const filtered = prev.filter(e => !incomingIds.has(e.id));
      const next = [...entries, ...filtered];
      return next;
    });
  };

  const handleDeleteWorldBookEntry = (id: string) => {
    setWorldBookEntries((prev) => {
      const next = prev.filter((e) => e.id !== id);
      return next;
    });
  };

  // Music Handlers
  const handleAddMusicTrack = (track: MusicTrack) => {
    setTracks((prev) => [...prev, normalizeMusicTrack(track)]);
  };

  const handleDeleteMusicTrack = (id: string) => {
    const track = tracks.find((item) => item.id === id);
    if (track?.isLocal) {
      audioDb.deleteTrackFile(getTrackAudioAssetId(track)).catch((err) => {
        console.error("Failed to delete local track from IndexedDB:", err);
      });
    }
    if (track?.coverAssetId) {
      audioDb.deleteTrackCover(track.coverAssetId).catch((err) => {
        console.error("Failed to delete local track cover:", err);
      });
    }
    if (track?.url?.startsWith("blob:")) URL.revokeObjectURL(track.url);
    setTracks((prev) => prev.filter((item) => item.id !== id));
    setPlaylists((prev) => prev.map((playlist) => ({ ...playlist, tracks: playlist.tracks.filter((trackId) => trackId !== id) })));
    const cleaned = removeMusicTrackReferences(identityMusicStates, relationshipMusicStates, id);
    setIdentityMusicStates(cleaned.identityStates);
    setRelationshipMusicStates(cleaned.relationshipStates);
    if (currentTrack?.id === id) {
      globalAudioRef.current?.pause();
      if (globalAudioRef.current) globalAudioRef.current.removeAttribute("src");
      setCurrentTrack(null);
      setIsPlaying(false);
      setPlaybackOrigin(null);
    }
  };

  const refreshRelationshipMusic = async (relationId: string) => {
    if (musicRecommendationInFlightRef.current.has(relationId)) return;
    const relationship = relationships.find((item) => item.id === relationId);
    if (!relationship) return;
    const characterId = resolveCanonicalCharacterId(relationship.characterId, characters);
    const character = characters.find((item) => item.id === characterId);
    if (!character || character.isGroupChat) return;
    if (!tracks.length) {
      setMusicRecommendationError("请先在音乐库添加歌曲。");
      return;
    }
    musicRecommendationInFlightRef.current.add(relationId);
    setMusicRecommendationRelationId(relationId);
    setMusicRecommendationError(null);
    try {
      const recommendation = await recommendDualMusicTrack({
        tracks,
        character,
        relationship,
        messages,
        memories,
        currentState: relationshipMusicStates.find((state) => state.relationId === relationId),
        settings,
        requestAi: apiChat,
      });
      if (!recommendation) {
        setMusicRecommendationError("暂时没有选到合适的歌曲，可以稍后重试。");
        return;
      }
      setRelationshipMusicStates((states) => applyRelationshipRecommendation(states, {
        relationship,
        characterId,
        recommendation,
      }));
    } catch {
      setMusicRecommendationError("选歌失败，已保留原来的歌曲。");
    } finally {
      musicRecommendationInFlightRef.current.delete(relationId);
      setMusicRecommendationRelationId(null);
    }
  };

  const handleBindMusicRelationship = (widgetId: string, relationId: string) => {
    // Dual music is a primary-persona surface. An alias may open the picker,
    // but it must bind and persist against the主人设's relationship workspace.
    const ownerIdentityId = resolveCharacterPhoneOwnerIdentityId(
      settings.activeIdentityId || DEFAULT_IDENTITY_ID,
      settings.identities || [],
    );
    const relationship = relationships.find((item) =>
      item.id === relationId && item.userIdentityId === ownerIdentityId);
    if (!relationship) {
      setMusicRecommendationError("该好友不属于当前身份，无法绑定。");
      return;
    }
    const characterId = resolveCanonicalCharacterId(relationship.characterId, characters);
    setDualMusicConfigs((configs) => bindDualMusicWidget(configs, {
      widgetId,
      ownerIdentityId,
      relationId,
      characterId,
    }));
    if (!relationshipMusicStates.some((state) => state.relationId === relationId)) {
      void refreshRelationshipMusic(relationId);
    }
  };

  const handleDeleteRelationshipMusic = (relationId: string) => {
    setDualMusicConfigs((configs) => configs.map((config) => config.relationId === relationId
      ? { ...config, relationId: undefined, characterId: undefined, updatedAt: Date.now() }
      : config));
    setRelationshipMusicStates((states) => states.filter((state) => state.relationId !== relationId));
  };

  useEffect(() => {
    if (activeApp !== null) return;
    const ownerIdentityId = resolveCharacterPhoneOwnerIdentityId(
      settings.activeIdentityId || DEFAULT_IDENTITY_ID,
      settings.identities || [],
    );
    const now = Date.now();
    const dueRelationIds = new Set<string>(dualMusicConfigs
      .filter((config) =>
        config.ownerIdentityId === ownerIdentityId
        && config.relationId
        && homeScreenItems.some((item) =>
          item.id === config.widgetId && item.widgetType === "dual-music" && item.page === currentPage))
      .map((config) => config.relationId!)
      .filter((relationId) => {
        const state = relationshipMusicStates.find((item) => item.relationId === relationId);
        return !state || (state.nextRefreshAt !== undefined && state.nextRefreshAt <= now);
      }));
    dueRelationIds.forEach((relationId) => { void refreshRelationshipMusic(relationId); });
  }, [activeApp, currentPage, dualMusicConfigs, homeScreenItems, relationshipMusicStates, settings.activeIdentityId, settings.identities, tracks.length]);

  const handleAddMusicPlaylist = (pl: MusicPlaylist) => {
    setPlaylists((prev) => {
      const exists = prev.some((p) => p.id === pl.id);
      if (exists) {
        return prev.map((p) => (p.id === pl.id ? pl : p));
      }
      return [...prev, pl];
    });
  };

  const handleDeleteMusicPlaylist = (id: string) => {
    setPlaylists((prev) => prev.filter((p) => p.id !== id));
  };

  // Preset Handlers
  const handleSavePreset = (preset: StylePreset) => {
    setPresets((prev) => [...prev, preset]);
  };

  const handleDeletePreset = (id: string) => {
    setPresets((prev) => prev.filter((p) => p.id !== id));
  };

  const berryGridActive = settings.activePreset === BERRY_GRID_PRESET.id || settings.activePreset === BERRY_GRID_PRESET.name;
  const renderDesktopAppIcon = (appId: string, className = HOME_APP_ICON_GLYPH_CLASS) => {
    if (berryGridActive) {
      return <BerryGridIcon id={appId as BerryGridIconId} className={className} />;
    }
    const icon = AppIcons[appId as keyof typeof AppIcons];
    return icon ? icon(className) : AppIcons.chat(className);
  };

  // Desktop App Items rendering configuration
  const desktopApps = [
    {
      id: "character-phone",
      name: "手机",
      icon: AppIcons["character-phone"](HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "chat",
      name: "聊天",
      icon: AppIcons.chat(HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "archives",
      name: "档案馆",
      icon: AppIcons.archives(HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "worldbook",
      name: "世界书",
      icon: AppIcons.worldbook(HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "music",
      name: "音乐",
      icon: AppIcons.music(HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "forum",
      name: "论坛",
      icon: AppIcons.forum(HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "store",
      name: "应用商店",
      icon: AppIcons.store(HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "notes",
      name: "备忘录",
      icon: AppIcons.notes(HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "diary",
      name: "日记",
      icon: AppIcons.diary(HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "memory",
      name: "记忆书",
      icon: AppIcons.memory(HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "offline",
      name: "线下",
      icon: AppIcons.offline(HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "schedule",
      name: "日程",
      icon: AppIcons.schedule(HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "reading",
      name: "阅读",
      icon: AppIcons.reading(HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "cinema",
      name: "影视",
      icon: AppIcons.cinema(HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "relationship-network",
      name: "关系网",
      icon: AppIcons["relationship-network"](HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "sms",
      name: "短信",
      icon: AppIcons.sms(HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "now",
      name: "此刻",
      icon: AppIcons.now(HOME_APP_ICON_GLYPH_CLASS),
    },
    {
      id: "settings",
      name: "设置",
      icon: AppIcons.settings(HOME_APP_ICON_GLYPH_CLASS),
    }
  ];
  const resolvedDesktopApps = berryGridActive
    ? desktopApps.map((app) => ({ ...app, icon: renderDesktopAppIcon(app.id) }))
    : desktopApps;
  const activeIdentityId = settings.activeIdentityId || DEFAULT_IDENTITY_ID;
  const activeIdentity = settings.identities?.find((identity) => identity.id === activeIdentityId) || {
    id: activeIdentityId,
    name: settings.name,
    avatar: settings.avatar,
    signature: settings.signature,
    bio: settings.bio,
  };
  const identityScope = createIdentityScope(activeIdentityId, settings.identities || []);
  // Character phones belong to the主人设 only.  Alias identities continue to
  // have their own ordinary chat relationships, but opening the phone always
  // uses the primary identity's phone scope and profile so aliases cannot
  // create a second phone contact list or phone history.
  const characterPhoneOwnerIdentityId = resolveCharacterPhoneOwnerIdentityId(activeIdentityId, settings.identities || []);
  // Character phone remains a primary-owned device. Private memory, offline
  // stories, diary, reading and schedule data follow the exact selected
  // identity. The scope is explicit so each app cannot silently choose a
  // different fallback identity.
  const primaryIdentityId = identityScope.primaryIdentityId;
  const primaryIdentity = settings.identities?.find((identity) => identity.id === primaryIdentityId)
    || activeIdentity;
  const characterPhoneIdentity = settings.identities?.find((identity) => identity.id === characterPhoneOwnerIdentityId)
    || activeIdentity;
  const relationshipNetworkNpcMomentInFlightRef = useRef<Set<string>>(new Set());
  const [relationshipNetworkPendingMoments, setRelationshipNetworkPendingMoments] = useState<RelationshipNetworkPendingMoment[]>(() =>
    listRelationshipNetworkPendingMomentsForIdentity(activeIdentityId));
  useEffect(() => {
    setRelationshipNetworkPendingMoments(listRelationshipNetworkPendingMomentsForIdentity(activeIdentityId));
  }, [activeIdentityId]);
  const handleSwitchIdentity = (identityId: string, openChat?: { relationId: string; characterId: string }) => {
    const currentSettings = settingsRef.current;
    const identity = currentSettings.identities?.find((item) => item.id === identityId);
    if (!identity) return;
    const primaryIdentity = findPrimaryIdentityForIdentity(identity.id, currentSettings.identities || []) || identity;
    const targetRelation = openChat
      ? relationships.find((relation) => relation.id === openChat.relationId
        && relation.userIdentityId === identity.id
        && resolveCanonicalCharacterId(relation.characterId, characters) === openChat.characterId)
      : undefined;
    if (targetRelation) {
      setActiveChatRelationId(targetRelation.id);
      setActiveChatCharId(resolveCanonicalCharacterId(targetRelation.characterId, characters));
    } else {
      setActiveChatCharId(null);
      setActiveChatRelationId(null);
    }
    const saved = setSettings((previous) => ({
      ...previous,
      activeIdentityId: identity.id,
      // Keep the legacy profile fields owned by the selected主人设. A child
      // alias changes the active chat identity, but must never overwrite its
      // parent's profile data.
      name: primaryIdentity.name,
      avatar: primaryIdentity.avatar,
      signature: primaryIdentity.signature || "",
      bio: primaryIdentity.bio || "",
    }));
    if (!saved) {
      alert("身份已切换，但当前浏览器存储空间不足，刷新页面后可能无法保留本次切换。请先清理存储空间。");
    }
  };

  const openCharacterPhoneApp = () => {
    // Character phones are a主人设-only surface. If a user is currently
    // The component itself always reads/writes the primary identity scope.
    // Opening the primary-owned phone must not change the selected chat persona.
    setActiveApp("character-phone");
  };

  const linkRelationshipNetworkNpcToChat = async (npc: RelationshipNetworkNpc): Promise<{ characterId: string; relationId: string } | null> => {
    const ownerIdentityId = settingsRef.current.activeIdentityId || DEFAULT_IDENTITY_ID;
    const savedLink = findRelationshipNetworkChatLink(ownerIdentityId, npc.id);
    const characterId = savedLink?.characterId || npc.linkedCharacterId || createId("char-network-npc");
    const relationId = savedLink?.relationId || createId("relation-network-npc");
    const existingCharacter = characters.find((character) =>
      (character.ownerIdentityId || DEFAULT_IDENTITY_ID) === ownerIdentityId
      && ((character.id === characterId)
        || character.relationshipNetworkNpcId === npc.id
        || (character.name === npc.name && character.remark === (npc.role || "来自关系网的 NPC"))));
    if (existingCharacter) {
      const existingRelation = relationships.find((relation) => relation.userIdentityId === ownerIdentityId
        && (relation.id === relationId || relation.characterId === existingCharacter.id));
      if (existingRelation) return { characterId: existingCharacter.id, relationId: existingRelation.id };
    }

    const now = Date.now();
    if (!existingCharacter) {
      const character = createChatCharacterFromRelationshipNetworkNpc(npc, characterId, ownerIdentityId);
      if (!(await handleSaveCharacter(character))) {
        alert("聊天角色创建失败，请检查浏览器存储空间。关系网 NPC 未被修改。");
        return null;
      }
    }

    const existingRelation = relationships.find((relation) => relation.userIdentityId === ownerIdentityId
      && (relation.id === relationId || relation.characterId === (existingCharacter?.id || characterId)));
    if (existingRelation) {
      setRelationships((current) => current.some((relation) => relation.id === existingRelation.id) ? current : [...current, existingRelation]);
      return { characterId: existingCharacter?.id || characterId, relationId: existingRelation.id };
    }
    const relation = createRelationship({
      id: relationId,
      characterId: existingCharacter?.id || characterId,
      userIdentityId: ownerIdentityId,
      now,
      relationship: "unknown",
    });
    const nextRelationships = [...relationships, relation];
    const savedRelationships = saveRelationships(nextRelationships);
    if (!savedRelationships.success) {
      alert("聊天关系创建失败，请检查浏览器存储空间。完整角色档案已创建，可稍后在关系网中重试提升。");
      return null;
    }
    setRelationships(nextRelationships);
    captureRelationshipCreatedEvent(relation, now);
    return { characterId, relationId: relation.id };
  };

  const generateRelationshipNetworkNpcMomentFromNetwork = async (
    npc: RelationshipNetworkNpc,
    options?: { automationTrigger?: RelationshipNetworkNpcMomentAutomationTrigger },
  ): Promise<{ success: boolean; message: string }> => {
    const ownerIdentityId = settingsRef.current.activeIdentityId || DEFAULT_IDENTITY_ID;
    if (npc.ownerIdentityId !== ownerIdentityId) return { success: false, message: "这个 NPC 不属于当前身份，无法发布动态。" };
    if (relationshipNetworkNpcMomentInFlightRef.current.has(npc.id)) return { success: false, message: "这个 NPC 正在生成动态，请稍候。" };

    const chatLink = findRelationshipNetworkChatLink(ownerIdentityId, npc.id);
    const actor = resolveRelationshipNetworkNpcActor({
      npc,
      ownerIdentityId,
      characters,
      relationships,
      preferredCharacterId: chatLink?.characterId || npc.linkedCharacterId,
      preferredRelationId: chatLink?.relationId,
    });
    const { character: sourceCharacter, relationship: sourceRelationship } = actor;

    relationshipNetworkNpcMomentInFlightRef.current.add(npc.id);
    try {
      const generated = await generateRelationshipNetworkNpcMoment({
        npc,
        sourceCharacter,
        relationship: sourceRelationship,
        characters,
        moments,
        worldBookEntries,
        knowledgeClaims: loadKnowledgeClaims().value,
        memories,
        events: listCharacterEventsByRelation(sourceRelationship.id),
        topicHistory: loadMomentTopicRecords().value,
        settings: settingsRef.current,
        activeIdentityId: ownerIdentityId,
        occurredAt: Date.now(),
        requestAi: apiChat,
        cleanAndExtractMoment,
        characterExpressionPrompt: MOMENT_CHARACTER_EXPRESSION_PROMPT,
        automationTrigger: options?.automationTrigger,
      });
      if (generated.blockedReason === "prohibited-content") {
        return { success: false, message: `「${npc.name}」这次没有发布动态。` };
      }
      if (!generated.moment) return { success: false, message: `「${npc.name}」暂时没有适合公开的新动态。` };

      if (npc.momentApprovalMode === "confirm") {
        const pending: RelationshipNetworkPendingMoment = {
          id: generated.moment.id,
          ownerIdentityId,
          npcId: npc.id,
          sourceCharacterId: sourceCharacter.id,
          sourceRelationId: sourceRelationship.id,
          moment: generated.moment,
          createdAt: Date.now(),
        };
        const pendingResult = appendRelationshipNetworkPendingMoment(pending);
        if (!pendingResult.success) {
          console.error("Failed to queue relationship-network NPC Moment:", pendingResult.error);
          return { success: false, message: "动态已生成，但待确认列表保存失败，请稍后重试。" };
        }
        setRelationshipNetworkPendingMoments((current) => [
          pending,
          ...current.filter((item) => item.id !== pending.id),
        ]);
        return { success: true, message: `「${npc.name}」已生成动态，等待确认发布。` };
      }

      handleAddMoment(generated.moment);
      return { success: true, message: `「${npc.name}」已发布一条朋友圈。` };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (/401|api[_ -]?key|authentication fails|invalid.*key/i.test(errorMessage)) {
        return { success: false, message: "AI 服务鉴权失败，请检查 API Key。" };
      }
      console.error(`Failed to generate relationship-network NPC Moment for ${npc.name}:`, error);
      return { success: false, message: `「${npc.name}」动态生成失败，请稍后重试。` };
    } finally {
      relationshipNetworkNpcMomentInFlightRef.current.delete(npc.id);
    }
  };

  const checkRelationshipNetworkNpcAutomation = async (npc: RelationshipNetworkNpc): Promise<{ success: boolean; message: string }> => {
    const ownerIdentityId = settingsRef.current.activeIdentityId || DEFAULT_IDENTITY_ID;
    if (npc.ownerIdentityId !== ownerIdentityId) return { success: false, message: "这个 NPC 不属于当前身份。" };
    const chatLink = findRelationshipNetworkChatLink(ownerIdentityId, npc.id);
    const actor = resolveRelationshipNetworkNpcActor({
      npc,
      ownerIdentityId,
      characters,
      relationships,
      preferredCharacterId: chatLink?.characterId || npc.linkedCharacterId,
      preferredRelationId: chatLink?.relationId,
    });
    const { relationship: sourceRelationship } = actor;

    const now = Date.now();
    const state = findRelationshipNetworkNpcAutomationState(ownerIdentityId, npc.id);
    const candidate = selectRelationshipNetworkNpcMomentAutomationCandidate({
      npc,
      relationship: sourceRelationship,
      messages,
      moments,
      events: listCharacterEventsByRelation(sourceRelationship.id),
      state,
      now,
    });
    if (!candidate) return { success: false, message: `「${npc.name}」当前没有满足自动发动态条件的时间或事件。` };

    const result = await generateRelationshipNetworkNpcMomentFromNetwork(npc, { automationTrigger: candidate.trigger });
    // Record the trigger even when the model returns SKIP or a provider error;
    // otherwise the 60-second scheduler could hammer the same event forever.
    if (!result.message.includes("正在生成动态")) {
      const stateResult = upsertRelationshipNetworkNpcAutomationState({
        ...(state || { ownerIdentityId, npcId: npc.id }),
        lastAttemptKey: candidate.key,
        lastAttemptAt: now,
        ...(result.success ? { lastPublishedAt: now } : {}),
        updatedAt: now,
      });
      if (!stateResult.success) console.error("Failed to persist NPC automation state:", stateResult.error);
    }
    return result.success
      ? { ...result, message: `${result.message}（${candidate.reason}）` }
      : result;
  };

  const approveRelationshipNetworkNpcMoment = (pending: RelationshipNetworkPendingMoment) => {
    if (pending.ownerIdentityId !== activeIdentityId) return;
    handleAddMoment(pending.moment);
    const nextMoments = [pending.moment, ...moments.filter((moment) => moment.id !== pending.moment.id)];
    const persisted = saveMoments(nextMoments);
    if (!persisted.success) {
      console.error("Failed to persist published relationship-network NPC Moment:", persisted.error);
      return;
    }
    void flushMoments().catch((error) => console.error("Failed to flush published relationship-network NPC Moment:", error));
    const removed = removeRelationshipNetworkPendingMoment(activeIdentityId, pending.id);
    if (!removed.success) {
      console.error("Failed to remove published relationship-network NPC Moment:", removed.error);
      return;
    }
    setRelationshipNetworkPendingMoments((current) => current.filter((item) => item.id !== pending.id));
  };

  const rejectRelationshipNetworkNpcMoment = (pending: RelationshipNetworkPendingMoment) => {
    if (pending.ownerIdentityId !== activeIdentityId) return;
    const removed = removeRelationshipNetworkPendingMoment(activeIdentityId, pending.id);
    if (!removed.success) {
      console.error("Failed to reject relationship-network NPC Moment:", removed.error);
      return;
    }
    setRelationshipNetworkPendingMoments((current) => current.filter((item) => item.id !== pending.id));
  };

  // Every non-chat app can request a chat target. Resolve that target against
  // the current identity before changing the chat route; a relation ID alone
  // must never be enough to open another identity's conversation.
  const openChatForCurrentIdentity = (characterId: string, relationId: string | null) => {
    const ownerIdentityId = settingsRef.current.activeIdentityId || DEFAULT_IDENTITY_ID;
    if (relationId) {
      const relationship = relationships.find((candidate) => candidate.id === relationId
        && candidate.userIdentityId === ownerIdentityId
        && resolveCanonicalCharacterId(candidate.characterId, characters) === resolveCanonicalCharacterId(characterId, characters));
      if (!relationship) return false;
      setActiveChatCharId(resolveCanonicalCharacterId(relationship.characterId, characters));
      setActiveChatRelationId(relationship.id);
    } else {
      const group = characters.find((candidate) => candidate.id === characterId
        && candidate.isGroupChat
        && (candidate.ownerIdentityId || DEFAULT_IDENTITY_ID) === ownerIdentityId);
      if (!group) return false;
      setActiveChatCharId(group.id);
      setActiveChatRelationId(null);
    }
    setActiveApp("chat");
    return true;
  };

  const handlePlayMusicTrack = async (track: MusicTrack) => {
    if (!isNeteaseMusicTrack(track)) {
      toggleTrack(track.id, "music-library", true, track);
      setMusicPlaybackHistory(recordMusicPlayback(track, settings.activeIdentityId || DEFAULT_IDENTITY_ID));
      return;
    }
    if (!track.providerTrackId) {
      setMusicPlaybackError("网易云歌曲缺少歌曲 ID，请重新打开歌单。");
      return;
    }
    const playableTrack = {
      ...track,
      // Resolve the expiring NetEase URL on the same-origin server stream so
      // playback can begin from this user gesture without a second client request.
      url: getNeteaseTrackStreamUrl(track.providerTrackId, neteaseQuality),
    };
      setRuntimeQueueTracks((previous) => previous.some((item) => item.id === track.id) ? previous.map((item) => item.id === track.id ? playableTrack : item) : [...previous, playableTrack]);
      toggleTrack(track.id, "music-library", true, playableTrack);
      setMusicPlaybackHistory(recordMusicPlayback(playableTrack, settings.activeIdentityId || DEFAULT_IDENTITY_ID));
  };
  // Restore/release already generated forum replies across apps. This engine
  // never initiates generation; paid generation requires an explicit forum action.
  useForumActivityEngine({
    ownerIdentityId: activeIdentity.id,
    relationships,
    characters,
    messages,
    memories,
    worldBookEntries,
    settings,
  });
  const availableMusicRelationships = relationships
    // The picker is intentionally primary-scoped so switching to an alias
    // cannot expose or create a second dual-music relationship set.
    .filter((relationship) => relationship.userIdentityId === primaryIdentityId)
    .map((relationship) => ({
      relationship,
      character: characters.find((character) =>
        character.id === resolveCanonicalCharacterId(relationship.characterId, characters)),
    }))
    .filter((item): item is { relationship: CharacterRelationship; character: Character } =>
      Boolean(item.character && !item.character.isGroupChat));

  const runMemoryEvidenceControl = async (action: "start" | "finish" | "summary" | "export") => {
    const runtime = globalThis as typeof globalThis & {
      __fanfanjiMemoryAdmissionLongEvidence?: {
        clear: () => void;
        enable: () => void;
        disable: () => void;
        clearWindow: () => void;
        createWindowToken: () => string;
        startWindow: (windowToken: string) => number | null;
        finishWindow: () => void;
        summary: () => unknown;
        exportJson: () => string;
      };
    };
    const api = runtime.__fanfanjiMemoryAdmissionLongEvidence;
    if (!api) {
      console.warn("[dev] memory evidence collector is unavailable");
      return;
    }
    if (action === "start") {
      api.clearWindow();
      api.clear();
      api.enable();
      console.info("[dev] memory evidence window started", JSON.stringify({ started: api.startWindow(api.createWindowToken()) !== null }));
    } else if (action === "finish") {
      api.finishWindow();
      api.disable();
      const summary = api.summary();
      console.info("[dev] memory evidence window finished", JSON.stringify(summary));
      const persistence = await persistDirectChatMemoryLongEvidenceArtifact(api.exportJson());
      console.info("[dev] memory evidence persistence", JSON.stringify({
        status: persistence.status,
        reason: persistence.reason,
        windowFingerprint: persistence.windowFingerprint,
        artifactPath: persistence.artifactPath,
        closurePath: persistence.closurePath,
        reviewerBefore: persistence.reviewerBefore,
        reviewerAfter: persistence.reviewerAfter,
      }));
    } else if (action === "summary") {
      console.info("[dev] memory evidence summary", JSON.stringify(api.summary()));
    } else {
      console.info("[dev] memory evidence export", api.exportJson());
    }
  };

  let memoryEvidenceDevBuild = false;
  try {
    memoryEvidenceDevBuild = Boolean((import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV);
  } catch {
    memoryEvidenceDevBuild = false;
  }

  return (
    <div
      className="app-viewport-root min-h-0 md:min-h-screen w-full bg-[#f3f4f6] flex items-start md:items-center justify-center p-0 md:p-6 select-none bg-gradient-to-br from-[#f5f5f7] to-[#e5e5eb] overflow-hidden"
      data-app-shell
      data-pwa-standalone={isStandaloneMode ? "true" : "false"}
      style={{
        position: (typeof window !== "undefined" && window.innerWidth < 768) ? "fixed" : "relative",
        top: (typeof window !== "undefined" && window.innerWidth < 768) ? "var(--app-viewport-offset-top, 0px)" : undefined,
        left: (typeof window !== "undefined" && window.innerWidth < 768) ? 0 : undefined,
        width: "100%",
        height: (typeof window !== "undefined" && window.innerWidth < 768) ? "var(--app-viewport-height, 100dvh)" : "100dvh",
        minHeight: (typeof window !== "undefined" && window.innerWidth < 768) ? 0 : undefined,
      }}
    >
      {!settingsOverlaysReady && (
        <div className="absolute inset-0 z-[1000] flex items-center justify-center bg-[var(--desktop-default-bg,#f5f5f7)]" data-settings-hydration-splash role="status" aria-label="准备桌面">
          <div className="w-full max-w-[375px] px-6"><div className="mb-10 h-24 rounded-3xl bg-stone-400/10"/><div className="grid grid-cols-4 gap-x-6 gap-y-8">{Array.from({length:12},(_,index)=><span key={index} className="aspect-square rounded-2xl bg-stone-400/10"/>)}</div><div className="mt-12 h-20 rounded-3xl bg-stone-400/10"/></div>
        </div>
      )}
      {memoryEvidenceDevBuild && (
        <div className="fixed bottom-2 left-2 z-[9999] flex gap-1 rounded bg-black/80 p-1 text-[10px] text-white" data-memory-evidence-controls>
          <button type="button" onClick={() => runMemoryEvidenceControl("start")}>Evidence start</button>
          <button type="button" onClick={() => runMemoryEvidenceControl("summary")}>Evidence summary</button>
          <button type="button" onClick={() => runMemoryEvidenceControl("finish")}>Evidence finish</button>
          <button type="button" onClick={() => runMemoryEvidenceControl("export")}>Evidence export</button>
        </div>
      )}
      {storageWriteWarning && (
        <div role="alert" className="fixed left-3 right-3 top-3 z-[1100] mx-auto flex max-w-lg items-start gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs font-semibold text-amber-950 shadow-lg">
          <span className="flex-1">{storageWriteWarning}</span>
          <button type="button" className="shrink-0 underline" onClick={() => setStorageWriteWarning(null)}>知道了</button>
        </div>
      )}
      
      {/* Live Custom CSS Styling injection */}
      <style>{`
        @media (max-width: 767px) {
          html, body {
            width: 100% !important;
            height: 100% !important;
            overflow: hidden !important;
            position: fixed !important;
            top: 0 !important;
            left: 0 !important;
            margin: 0 !important;
            padding: 0 !important;
          }
        }
        :root, .phone-screen-container {
          --app-icon-radius: ${settings.iconBorderRadius !== undefined ? settings.iconBorderRadius : 35}%;
          --app-icon-bg-opacity: ${(settings.iconBgOpacity !== undefined ? settings.iconBgOpacity : 100) / 100};
          --app-icon-border-width: ${settings.iconBorderEnabled === false ? 0 : (settings.iconBorderWidth !== undefined ? settings.iconBorderWidth : 1)}px;
          --app-icon-border-opacity: ${settings.iconBorderEnabled === false ? 0 : ((settings.iconBorderOpacity !== undefined ? settings.iconBorderOpacity : 100) / 100)};
          --app-default-icon-color: ${settings.desktopIconMode === "dark" ? "#1d1d1f" : "#f3f3f5"};
          --app-default-icon-surface: ${hexToRgba(settings.desktopIconMode === "dark" ? "#ffffff" : "#17181b", settings.iconBgOpacity !== undefined ? settings.iconBgOpacity : 100)};
          --app-default-icon-border: ${hexToRgba(settings.desktopIconMode === "dark" ? "#e5e5e2" : "#2d2e33", settings.iconBorderEnabled === false ? 0 : (settings.iconBorderOpacity !== undefined ? settings.iconBorderOpacity : 100))};
          --desktop-app-text-color: ${settings.desktopAppTextColor || "#000000"};
        }
        .phone-screen-container .app-icon-surface {
          background-color: var(--app-default-icon-surface) !important;
          border-width: var(--app-icon-border-width, 1px) !important;
          border-style: solid !important;
          border-color: var(--app-default-icon-border) !important;
          color: var(--app-default-icon-color) !important;
        }
        .phone-screen-container .app-icon-surface .app-default-icon {
          color: inherit !important;
        }
        .phone-screen-container .app-icon-surface.transparent-custom-icon {
          background: transparent !important;
          border: 0 !important;
          box-shadow: none !important;
        }
        .phone-screen-container .home-screen-drag-surface,
        .phone-screen-container .home-screen-drag-surface * {
          -webkit-touch-callout: none !important;
        }
        .phone-screen-container .home-screen-drag-surface img {
          -webkit-user-drag: none !important;
          user-select: none !important;
        }
        .phone-screen-container .desktop-app-label {
          color: var(--desktop-app-text-color) !important;
        }
        .phone-screen-container div[style*="--app-icon-radius"]:not(.app-icon-surface),
        .phone-screen-container button[style*="--app-icon-radius"]:not(.app-icon-surface),
        .phone-screen-container div.bg-white[style*="--app-icon-radius"]:not(.app-icon-surface),
        .phone-screen-container button.bg-white[style*="--app-icon-radius"]:not(.app-icon-surface) {
          background-color: rgba(255, 255, 255, var(--app-icon-bg-opacity, 1)) !important;
          border-width: var(--app-icon-border-width, 1px) !important;
          border-color: var(--app-default-icon-border) !important;
          border-style: solid !important;
        }
        body, button, input, textarea, select, div, p, span, h1, h2, h3, h4, h5, h6 {
          font-family: var(--app-font-family, var(--app-default-font-family)) !important;
        }
        .phone-screen-container .character-phone-signature-font {
          font-family: "Amerika Signature Demo", cursive !important;
          font-style: normal !important;
          font-weight: 400 !important;
        }

        /* FIGMA SPECIFICATION OVERRIDES FOR ALL PAGES & COMPONENTS */

        /* 1. Base Colors and Backgrounds: Pure White Canvas & Monochrome Scheme */
        .phone-screen-container .bg-slate-50,
        .phone-screen-container .bg-slate-100,
        .phone-screen-container .bg-stone-50,
        .phone-screen-container .bg-stone-100,
        .phone-screen-container .bg-gray-50,
        .phone-screen-container .bg-gray-100,
        .phone-screen-container .bg-neutral-50,
        .phone-screen-container .bg-neutral-100,
        .phone-screen-container .bg-zinc-50,
        .phone-screen-container .bg-zinc-100,
        .phone-screen-container .bg-[#f3f4f6],
        .phone-screen-container .bg-[#fafafa],
        .phone-screen-container .bg-[#f7f7f7],
        .phone-screen-container .bg-white/80,
        .phone-screen-container .bg-white/90,
        .phone-screen-container .bg-stone-900/10,
        .phone-screen-container .bg-stone-900/20,
        .phone-screen-container .bg-stone-900/80,
        .phone-screen-container .bg-neutral-900/95 {
          background-color: var(--surface) !important;
          background-image: none !important;
          color: var(--text-primary) !important;
        }

        /* Ensure all card/panel containers are white */
        .phone-screen-container div.bg-white:not(.app-icon-surface),
        .phone-screen-container div.bg-stone-50,
        .phone-screen-container div.bg-slate-50 {
          background-color: var(--surface) !important;
        }

        /* 2. Unified Container Radius: form controls are handled separately below. */
        .phone-screen-container .rounded-xl,
        .phone-screen-container .rounded-2xl,
        .phone-screen-container .rounded-3xl,
        .phone-screen-container .rounded-lg,
        .phone-screen-container .rounded-md,
        .phone-screen-container .rounded-[18px],
        .phone-screen-container .rounded-[20px],
        .phone-screen-container .rounded-[22px],
        .phone-screen-container .rounded-[26px],
        .phone-screen-container .rounded-[40px],
        .phone-screen-container .rounded-full:not(img):not(.avatar-img):not(.avatar-icon):not(input):not(select):not(textarea),
        .phone-screen-container button:not(.chat-header-control--plain),
        .phone-screen-container [class*="rounded-"]:not(img):not(.avatar-img):not(.avatar-icon):not(input):not(select):not(textarea):not(.chat-header-control--plain),
        .phone-screen-container .back-btn:not(.chat-header-control--plain),
        .phone-screen-container #schedule_back_btn {
          border-radius: 32px !important;
        }

        /* Reading covers and co-reading cards intentionally use tighter book-like corners. */
        .phone-screen-container [data-reading-book-cover] {
          border-radius: 8px !important;
        }
        .phone-screen-container [data-reading-book-card] {
          border-radius: 12px !important;
        }
        .phone-screen-container [data-reading-delete] {
          border-radius: 12px !important;
        }
        .phone-screen-container [data-reading-search] {
          background-color: transparent !important;
        }

        /* 3. Strict 16px Padding & Gap of 12px */
        .phone-screen-container .p-3,
        .phone-screen-container .p-4,
        .phone-screen-container .p-5,
        .phone-screen-container .p-6,
        .phone-screen-container .px-4,
        .phone-screen-container .py-4,
        .phone-screen-container .px-5,
        .phone-screen-container .py-5 {
          padding: 16px !important;
        }

        .phone-screen-container .gap-3,
        .phone-screen-container .gap-4,
        .phone-screen-container .gap-5,
        .phone-screen-container .space-y-3,
        .phone-screen-container .space-y-4,
        .phone-screen-container .space-y-5 {
          gap: 12px !important;
        }

        /* 4. Stroke Style: 1px Inside Subtle Outlines on Inputs, Cards, and Selectors */
        .phone-screen-container input:not([type="range"]):not([type="checkbox"]):not([type="radio"]):not([type="color"]):not([type="file"]),
        .phone-screen-container textarea,
        .phone-screen-container select,
        .phone-screen-container .border,
        .phone-screen-container .border-slate-100,
        .phone-screen-container .border-slate-200,
        .phone-screen-container .border-stone-100,
        .phone-screen-container .border-stone-200,
        .phone-screen-container .border-neutral-200/20 {
          border-width: 1px !important;
          border-style: solid !important;
          border-color: var(--border) !important;
        }

        /* Form controls use a fixed rectangular radius; never inherit avatar/pill rounding. */
        .phone-screen-container input:not([type="range"]):not([type="checkbox"]):not([type="radio"]):not([type="color"]):not([type="file"]),
        .phone-screen-container textarea,
        .phone-screen-container select {
          border-radius: 14px;
          background-color: var(--input-bg) !important;
          color: var(--text-primary) !important;
          /* Form controls stay visually flat; elevation belongs to their parent card. */
          box-shadow: none !important;
          outline: none !important;
        }

        /* A file input is usually hidden behind a styled label. Keep that upload
           control flat as well, without changing the surrounding settings card. */
        .phone-screen-container label:has(input[type="file"]) {
          box-shadow: none !important;
        }

        /* Settings pages use one consistent card primitive across every secondary tab. */
        .phone-screen-container [data-settings-shell] .settings-card {
          border-radius: 16px !important;
          box-shadow: 0 2px 12px rgba(0, 0, 0, 0.06) !important;
          background: var(--surface) !important;
          border-color: var(--border) !important;
        }
        .phone-screen-container [data-settings-shell] .bg-white.p-5 {
          border-radius: 16px !important;
          box-shadow: 0 2px 12px rgba(0, 0, 0, 0.06) !important;
          background: var(--surface) !important;
          border-color: var(--border) !important;
        }
        .phone-screen-container [data-settings-shell] .settings-section-header {
          color: var(--text-tertiary);
          font-size: calc(14px * var(--app-font-scale, 1));
          line-height: calc(20px * var(--app-font-scale, 1));
          padding-inline: 4px;
        }
        .phone-screen-container [data-settings-shell] [data-settings-beauty] [class~="rounded-[24px]"] {
          border-radius: 16px !important;
        }
        .phone-screen-container [data-settings-shell] .settings-compact-toggle {
          width: 42px;
          height: 24px;
          border-radius: 12px !important;
        }
        .phone-screen-container [data-settings-shell] button[role="switch"] {
          width: 42px;
          height: 24px;
          border-radius: 12px !important;
        }
        .phone-screen-container [data-settings-shell] button[role="switch"] > span {
          width: 20px;
          height: 20px;
          border-radius: 50% !important;
        }
        .phone-screen-container [data-settings-shell] .settings-compact-toggle > span,
        .phone-screen-container [data-settings-shell] .settings-compact-toggle > div {
          width: 20px;
          height: 20px;
          border-radius: 50% !important;
        }
        .phone-screen-container [data-settings-shell] .settings-compact-toggle > div {
          flex: 0 0 20px;
        }
        .phone-screen-container [data-settings-shell] .settings-card button:not([role="switch"]),
        .phone-screen-container [data-settings-shell] .bg-white.p-5 button:not([role="switch"]) {
          border-radius: 12px !important;
        }

        /* Shared settings primitives for feature pages outside the main settings shell. */
        .phone-screen-container .settings-panel-card {
          background: var(--surface) !important;
          border: 0 !important;
          border-radius: 10px !important;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.06) !important;
        }

        /* Unified content containers: match the compact grouped-card style
           used by the reference mobile UI. Keep bubbles, avatars, toggles,
           app icons and floating overlays on their own visual system. */
        .phone-screen-container :is([data-theme-page], [data-settings-shell], [data-chat-shell]) :is(div, section, article)[class~="bg-white"][class*="rounded-"]:not([class*="rounded-full"]):not(.app-icon-surface):not(.message-bubble):not(.chat-bubble-other) {
          border-radius: 10px !important;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.06) !important;
        }
        .phone-screen-container .empty-state-action {
          display: inline-flex !important;
          min-height: 44px;
          align-items: center;
          justify-content: center;
          padding: 0 16px;
          border: 1px solid var(--border) !important;
          border-radius: 14px !important;
          background: var(--surface) !important;
          color: var(--text-primary) !important;
          box-shadow: 0 2px 8px rgba(0, 0, 0, 0.06) !important;
          font-size: 12px;
          font-weight: 600;
          transition: background-color 160ms ease, box-shadow 160ms ease;
        }
        .phone-screen-container .empty-state-action:hover {
          background: var(--surface-muted) !important;
          box-shadow: 0 3px 10px rgba(0, 0, 0, 0.08) !important;
        }
        .phone-screen-container .settings-wide-action-group {
          display: flex;
          flex-direction: column;
          gap: 8px;
          width: 100%;
        }
        .phone-screen-container .settings-wide-action {
          width: 100%;
          min-height: 44px;
          border-radius: 12px !important;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 0 16px;
          font-size: calc(14px * var(--app-font-scale, 1));
          font-weight: 600;
          line-height: calc(20px * var(--app-font-scale, 1));
          transition: background-color 160ms ease, border-color 160ms ease, color 160ms ease;
        }
        .phone-screen-container .settings-wide-action-primary {
          background: var(--text-primary) !important;
          color: var(--surface) !important;
          border: 1px solid var(--text-primary) !important;
        }
        .phone-screen-container .settings-wide-action-primary:hover {
          background: var(--text-secondary) !important;
        }
        .phone-screen-container .settings-wide-action-secondary {
          background: var(--surface) !important;
          color: var(--text-primary) !important;
          border: 1px solid var(--border) !important;
        }
        .phone-screen-container .settings-wide-action-secondary:hover {
          background: var(--surface-raised) !important;
        }

        /* Diary editing follows the compact offline-story card geometry. */
        .phone-screen-container [data-theme-page="diary"] .diary-editor-field {
          border-radius: 16px !important;
        }
        .phone-screen-container [data-theme-page="diary"] .diary-body-editor {
          border-radius: 28px !important;
        }

        /* 5. Minimal Shadow Style (Shadows/Base/6) */
        .phone-screen-container .shadow,
        .phone-screen-container .shadow-sm,
        .phone-screen-container .shadow-md,
        .phone-screen-container .shadow-lg,
        .phone-screen-container .shadow-xl,
        .phone-screen-container .shadow-2xl {
          box-shadow: 0 4px 12px var(--shadow-color) !important;
        }

        /* 6. Typography & Text Levels Hierarchy */
        .phone-screen-container h1,
        .phone-screen-container h2,
        .phone-screen-container .font-bold.text-slate-800 {
          color: var(--text-primary) !important;
          font-weight: 800 !important;
          letter-spacing: -0.025em !important;
        }

        .phone-screen-container h3,
        .phone-screen-container h4 {
          color: var(--text-primary) !important;
          font-weight: 600 !important;
        }

        /* Unified Form Field Labels: size 11px, color #52525b */
        .phone-screen-container label,
        .phone-screen-container .block.text-xs.font-semibold.text-slate-500,
        .phone-screen-container .text-xs.font-semibold.text-slate-500,
        .phone-screen-container .text-xs.font-extrabold.text-stone-600,
        .phone-screen-container .text-xs.font-extrabold.text-stone-500,
        .phone-screen-container .text-xs.font-extrabold.text-slate-600,
        .phone-screen-container .text-xs.font-extrabold.text-slate-500,
        .phone-screen-container [class*="text-xs"][class*="font-extrabold"][class*="text-stone-"],
        .phone-screen-container [class*="text-xs"][class*="font-semibold"][class*="text-slate-"],
        .phone-screen-container [class*="text-xs"][class*="font-bold"][class*="text-stone-"] {
          font-size: calc(11px * var(--app-font-scale, 1)) !important;
          color: var(--text-secondary) !important;
          font-weight: 700 !important;
          letter-spacing: 0.02em !important;
        }

        /* Offline identity picker follows the compact story-list typography. */
        .phone-screen-container .offline-identity-picker,
        .phone-screen-container .offline-identity-picker__select {
          font-size: calc(12px * var(--app-font-scale, 1)) !important;
          font-weight: 400 !important;
          letter-spacing: 0 !important;
        }

        /* Unified Helper Small Text: light grey #a1a1aa */
        .phone-screen-container .text-[10px],
        .phone-screen-container .text-xs.text-stone-400,
        .phone-screen-container .text-xs.text-slate-400,
        .phone-screen-container .text-stone-400,
        .phone-screen-container .text-slate-400,
        .phone-screen-container .text-gray-400,
        .phone-screen-container .text-neutral-400,
        .phone-screen-container .text-stone-500/70,
        .phone-screen-container span[class*="text-[10px]"],
        .phone-screen-container span[class*="text-stone-400"],
        .phone-screen-container span[class*="text-slate-400"],
        .phone-screen-container div[class*="text-stone-400"],
        .phone-screen-container div[class*="text-slate-400"] {
          color: var(--text-tertiary) !important;
          font-size: calc(10px * var(--app-font-scale, 1)) !important;
        }

        /* 7. Button Elements Global Harmonization */
        /* High importance/CTA buttons -> Solid Black/Charcoal with pure White text */
        .phone-screen-container button.bg-indigo-600,
        .phone-screen-container button.bg-blue-600,
        .phone-screen-container button.bg-neutral-950,
        .phone-screen-container button.bg-emerald-500,
        .phone-screen-container button.bg-purple-600,
        .phone-screen-container button.bg-violet-600,
        .phone-screen-container button.bg-[#3b82f6],
        .phone-screen-container .bg-neutral-950 {
          background-color: var(--accent) !important;
          color: var(--accent-contrast) !important;
          border-color: var(--accent) !important;
          border-radius: 32px !important;
        }

        /* Direct rule to guarantee selected dark button text is white and visible */
        .phone-screen-container .bg-neutral-950,
        .phone-screen-container .bg-neutral-950 *,
        .phone-screen-container button.bg-neutral-950,
        .phone-screen-container button.bg-neutral-950 * {
          color: var(--accent-contrast) !important;
        }

        /* Secondary text-based button links -> Clean support gray text with link look */
        .phone-screen-container .text-indigo-600,
        .phone-screen-container .text-blue-600,
        .phone-screen-container .text-purple-600,
        .phone-screen-container .text-emerald-500 {
          color: var(--text-secondary) !important;
        }

        /* Back/Close buttons (x/arrow) -> Circle with 1px light grey outline, rounded standardized */
        .phone-screen-container button[title="返回"],
        .phone-screen-container button[title="关闭"],
        .phone-screen-container #schedule_back_btn,
        .phone-screen-container .back-btn:not(.chat-header-control--plain) {
          border-radius: 32px !important;
          background-color: var(--surface) !important;
          border: 1px solid var(--border) !important;
          color: var(--text-primary) !important;
          width: 32px !important;
          height: 32px !important;
          display: flex !important;
          align-items: center !important;
          justify-content: center !important;
          padding: 0 !important;
        }

        /* Navigation icon actions use a flat hit area. Avatars, badges, toggles,
           chips and send controls keep their own shapes. */
        .phone-screen-container button.app-nav-icon-button,
        .phone-screen-container label.app-nav-icon-button,
        .phone-screen-container .app-nav-icon-button,
        .phone-screen-container #schedule_back_btn,
        .phone-screen-container .offline-icon-button {
          border-radius: 0 !important;
          background: transparent !important;
          background-color: transparent !important;
          border: 0 !important;
          box-shadow: none !important;
        }
        .phone-screen-container .app-nav-icon-button:hover,
        .phone-screen-container #schedule_back_btn:hover,
        .phone-screen-container .offline-icon-button:hover {
          background: transparent !important;
          opacity: .72 !important;
        }

        /* 8. Chat bubbles own their palette, radius and border inside AppChat.
           Phone-wide !important rules here used to block the classic controls. */

        /* Double segment buttons (such as stays/experiences, notes/todo tabs) */
        .phone-screen-container .flex-1.py-2.rounded-xl {
          border-radius: 32px !important;
        }

        /* 9. Unified Slider Range Input track and thumb styling */
        .phone-screen-container input[type="range"] {
          -webkit-appearance: none !important;
          appearance: none !important;
          background: transparent !important;
          border: 0 !important;
          border-radius: 0 !important;
          box-shadow: none !important;
          padding: 0 !important;
          min-height: 0 !important;
          width: 100% !important;
          height: 24px !important;
          display: flex !important;
          align-items: center !important;
          cursor: pointer !important;
        }

        /* Track style - Webkit */
        .phone-screen-container input[type="range"]::-webkit-slider-runnable-track {
          width: 100% !important;
          height: 6px !important;
          background-color: var(--surface-muted) !important;
          border-radius: 32px !important; /* Unified border radius size */
          border: 1px solid var(--border) !important;
        }

        /* Thumb style - Webkit */
        .phone-screen-container input[type="range"]::-webkit-slider-thumb {
          -webkit-appearance: none !important;
          appearance: none !important;
          height: 16px !important;
          width: 16px !important;
          border-radius: 32px !important; /* Unified border radius size */
          background-color: var(--accent) !important;
          border: 2px solid var(--surface) !important;
          box-shadow: 0 1px 3px rgba(0,0,0,0.15) !important;
          cursor: pointer !important;
          margin-top: -5px !important; /* Center on track */
          transition: transform 0.1s ease !important;
        }
        .phone-screen-container input[type="range"]::-webkit-slider-thumb:hover {
          transform: scale(1.1) !important;
        }

        /* Track style - Firefox */
        .phone-screen-container input[type="range"]::-moz-range-track {
          width: 100% !important;
          height: 6px !important;
          background-color: var(--surface-muted) !important;
          border-radius: 32px !important;
          border: 1px solid var(--border) !important;
        }

        /* Thumb style - Firefox */
        .phone-screen-container input[type="range"]::-moz-range-thumb {
          height: 16px !important;
          width: 16px !important;
          border-radius: 32px !important;
          background-color: var(--accent) !important;
          border: 2px solid var(--surface) !important;
          box-shadow: 0 1px 3px rgba(0,0,0,0.15) !important;
          cursor: pointer !important;
        }

        ${settings.globalCss || ""}
        /* The appearance setting must win over utility classes and custom/theme CSS. */
        .phone-screen-container .app-icon-surface,
        .phone-screen-container div[style*="--app-icon-radius"]:not(.app-icon-surface),
        .phone-screen-container button[style*="--app-icon-radius"]:not(.app-icon-surface),
        .phone-screen-container div.bg-white[style*="--app-icon-radius"]:not(.app-icon-surface),
        .phone-screen-container button.bg-white[style*="--app-icon-radius"]:not(.app-icon-surface) {
          border-width: var(--app-icon-border-width, 1px) !important;
          border-style: solid !important;
          border-color: var(--app-default-icon-border) !important;
        }
        @keyframes slide-up {
          from { transform: translateY(100%); opacity: 0; }
          to { transform: translateY(0); opacity: 1; }
        }
        @keyframes slide-down {
          from { transform: translateY(-50%); opacity: 0; }
          to { transform: translateY(0); opacity: 1; }
        }
        @keyframes jiggle {
          0% { transform: rotate(-1.2deg); }
          50% { transform: rotate(1.2deg); }
          100% { transform: rotate(-1.2deg); }
        }
        @keyframes jiggle-reverse {
          0% { transform: rotate(1.2deg); }
          50% { transform: rotate(-1.2deg); }
          100% { transform: rotate(1.2deg); }
        }
        .animate-jiggle {
          animation: jiggle 0.24s ease-in-out infinite;
        }
        .animate-jiggle-reverse {
          animation: jiggle-reverse 0.24s ease-in-out infinite;
        }
        .animate-slide-up {
          animation: slide-up 0.28s cubic-bezier(0.16, 1, 0.3, 1) forwards;
        }
        .animate-slide-down {
          animation: slide-down 0.2s ease-out forwards;
        }
        .text-shadow-sm {
          text-shadow: 0 1px 1px rgba(0,0,0,0.1);
        }
      `}</style>

      {/* Phone Glass Screen Frame (Adaptive layout) */}
      <div
        id="phone_glass_screen"
        ref={phoneScreenRef}
        className="w-full md:h-[812px] md:w-[375px] md:rounded-[40px] md:shadow-2xl min-h-0 overflow-hidden relative flex flex-col bg-slate-100 border-none phone-screen-container"
        style={{
          // Keep the first paint from showing placeholder wallpaper/icons and
          // then visibly jumping when IndexedDB-backed settings are restored.
          visibility: settingsOverlaysReady ? "visible" : "hidden",
          background: resolveDesktopBackground({
            resolvedTheme,
            wallpaper: settings.wallpaper,
            wallpaperSource: settings.wallpaperSource,
          }).background,
          // Remains visible when a previously saved image URL or Blob can no longer load.
          // The configured wallpaper is never overwritten just because its resource is unavailable.
          backgroundColor: "var(--desktop-default-bg)",
          position: "relative",
          height: typeof window !== "undefined"
            ? window.innerWidth < 768 ? "var(--app-viewport-height, 100dvh)" : "min(812px, 100dvh)"
            : undefined,
          maxHeight: typeof window !== "undefined" && window.innerWidth < 768
            ? "var(--app-viewport-height, 100dvh)"
            : undefined,
          transition: "width 0.3s ease",
        }}
      >
        {/* Real-time Status Bar (Wi-Fi, Battery, Cellular) is now overlaid absolutely at the bottom of the container to stay on top of everything */}

        {/* Global New Message Notification Banner */}
        {globalNotification && (
          <div
            onPointerDown={handleGlobalNotificationPointerDown}
            onPointerMove={handleGlobalNotificationPointerMove}
            onPointerUp={handleGlobalNotificationPointerEnd}
            onPointerCancel={handleGlobalNotificationPointerEnd}
            onClick={(e) => {
              if (globalNotificationGestureRef.current?.moved) return;
              const target = getNotificationChatTarget(globalNotification);
              const targetRelation = target.relationId
                ? relationships.find((relation) => relation.id === target.relationId)
                : undefined;
              if (targetRelation && targetRelation.userIdentityId !== activeIdentityId) {
                handleSwitchIdentity(targetRelation.userIdentityId, {
                  relationId: targetRelation.id,
                  characterId: resolveCanonicalCharacterId(targetRelation.characterId, characters),
                });
              } else if (!openChatForCurrentIdentity(target.characterId, target.relationId)) {
                setGlobalNotification(null);
                return;
              }
              setGlobalNotification(null);
            }}
            className="absolute left-3.5 right-3.5 z-50 flex cursor-grab select-none items-center gap-3 rounded-2xl border border-slate-100 bg-white/95 p-3 shadow-xl backdrop-blur-md transition-transform active:cursor-grabbing"
            style={{
              top: settings.hideStatusBar ? "8px" : "calc(env(safe-area-inset-top, 0px) + 48px)",
              transform: "translateY(" + (globalNotificationDismissing ? -180 : globalNotificationDragY) + "px)",
              opacity: globalNotificationDismissing ? 0 : 1,
              transition: globalNotificationDragY === 0 || globalNotificationDismissing
                ? "transform 180ms ease-out, opacity 180ms ease-out"
                : "none",
              touchAction: "none",
            }}
          >
            {/* Avatar */}
            <img
              src={globalNotification.avatar}
              alt={globalNotification.name}
              className="w-10 h-10 rounded-full object-cover border border-slate-100 shrink-0 aspect-square"
              referrerPolicy="no-referrer"
            />
            {/* Middle info */}
            <div className="flex-1 min-w-0 pr-6">
              <h5 className="text-[11px] font-bold text-slate-800 truncate">
                {globalNotification.name}
              </h5>
              <p className="text-[10px] text-slate-500 truncate mt-0.5 leading-normal">
                {globalNotification.content}
              </p>
            </div>
          </div>
        )}

        {/* Home Screen Icons Layout or Active Application Render */}
        <div className="flex-1 relative min-h-0 overflow-hidden flex flex-col">
                {(activeApp === "chat" || chatModuleActivated) && (
                  <div style={{ display: activeApp === "chat" ? "block" : "none", paddingTop: settings.hideStatusBar ? "0px" : "calc(env(safe-area-inset-top, 0px) + 36px)", paddingBottom: "0px" }} className="w-full h-full absolute inset-0 z-30 overflow-hidden" data-app-surface="chat" data-app-transitioning={transitioning || undefined}>
                  <div className="relative h-full w-full">
                  <LazyAppBoundary>
                    <AppChat
                    // Keep the chat shell mounted while switching identities so
                    // selecting a persona/alias does not reset the current tab
                    // or sub-view back to the chat list. Identity-scoped data is
                    // still selected by activeIdentityId in AppChat and its hooks.
                    key="chat"
                    characters={characters}
                    relationships={relationships}
                    settings={settings}
                    messages={messages}
                    moments={moments}
                    onSendMessage={handleSendMessage}
                    onEnsureMessageDurability={ensureMessagesDurable}
                    onSaveImageToCharacterPhone={saveImageToCharacterPhone}
                    characterPhoneOwnerIdentityId={characterPhoneIdentity.id}
                    onSaveCharacter={handleSaveCharacter}
                    onUpdateCharacter={handleUpdateCharacter}
                    onAddMoment={handleAddMoment}
                    onAddCommentToMoment={handleAddCommentToMoment}
                    onDeleteCommentFromMoment={handleDeleteCommentFromMoment}
                    onLikeMoment={handleLikeMoment}
                    onDeleteMoment={handleDeleteMoment}
                    onDeleteMomentsByRelation={handleDeleteMomentsByRelation}
                    onToggleBookmark={handleToggleBookmark}
                    onDeleteMessage={handleDeleteMessage}
                    onReplaceMessages={handleReplaceMessages}
                    onUpdateMessage={handleUpdateMessage}
                    onPreparePendingReply={handlePreparePendingReply}
                    onEditPendingMessage={handleEditPendingMessage}
                    onClose={() => setActiveApp(null)}
                    onSaveSettings={setSettings}
                    onSwitchIdentity={handleSwitchIdentity}
                    onNavigateToApp={handleChatNavigateToApp}
                    worldBookEntries={worldBookEntries}
                    onClearMessages={handleClearMessages}
                    memories={memories}
                    onSaveMemories={persistOfflineStoryMemories}
                    recallSettings={recallSettings}
                    activeChatCharId={activeChatCharId}
                    setActiveChatCharId={setActiveChatCharId}
                    activeChatRelationId={activeChatRelationId}
                    setActiveChatRelationId={setActiveChatRelationId}
                    onSaveRelationships={setRelationships}
                    onClearScheduleForRelation={handleClearScheduleForRelation}
                    appointments={scheduleStore.appointments}
                    onSaveAppointment={handleSaveAppointment}
                    offlineStories={offlineStories}
                    onSaveOfflineStory={handleSaveOfflineStory}
                    onOpenOfflineStory={(storyId, messageId) => {
                      setPendingOfflineHistoryTarget(messageId ? { storyId, id: messageId, requestId: Date.now() } : undefined);
                      setPendingOfflineStoryId(storyId);
                      setActiveApp("offline");
                    }}
                    onDeleteOfflineStory={handleDeleteOfflineStory}
                    onDeleteCharacter={handleDeleteCharacter}
                    onDeleteRelationshipMusic={handleDeleteRelationshipMusic}
                    musicTracks={tracks}
                    identityMusicStates={identityMusicStates}
                    relationshipMusicStates={relationshipMusicStates}
                    pendingDiaryShareMessageId={pendingDiaryShareMessageId}
                    onDiaryShareHandled={() => setPendingDiaryShareMessageId(null)}
                    pendingRelationshipNetworkMoments={relationshipNetworkPendingMoments}
                    onApproveRelationshipNetworkNpcMoment={approveRelationshipNetworkNpcMoment}
                    onRejectRelationshipNetworkNpcMoment={rejectRelationshipNetworkNpcMoment}
                    onCheckRelationshipNetworkNpcAutomation={checkRelationshipNetworkNpcAutomation}
                    onOpenForumShare={(shareId) => {
                      setOpenForumShareId(shareId);
                      setActiveApp("forum");
                    }}
                      />
                    </LazyAppBoundary>
                  </div>
                  </div>
                )}

          <div className="pointer-events-none absolute inset-0 z-[90]" data-call-overlay-host />
          {
            <div 
              data-home-surface aria-hidden={activeApp !== null} inert={activeApp !== null}
              className="home-screen-drag-surface flex-1 min-h-0 overflow-hidden flex flex-col p-4 select-none touch-none"
              style={{
                pointerEvents: activeApp ? "none" : undefined,
                opacity: 1,
                 paddingTop: settings.hideStatusBar ? "0px" : "calc(env(safe-area-inset-top, 0px) + 40px)",
                paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 24px)"
              }}
              onContextMenu={(event) => event.preventDefault()}
              onDragStartCapture={(event) => event.preventDefault()}
              onPointerDown={handleDesktopPointerDown}
              onPointerUp={handleDesktopPointerUp}
              onPointerLeave={handleDesktopPointerUp}
              onClick={handleDesktopClick}
            >
              
              {/* Multiple Pages Grid Section */}
              {(() => {
                const totalPages = visibleHomePageCount;
                return (
                  <div className="flex-1 min-h-0 overflow-hidden flex flex-col relative py-2 select-none">
                    <div ref={pageViewportRef} className="flex-1 min-h-0 overflow-hidden relative">
                      {/* Sliding track for page push effect */}
                      <div
                        ref={desktopSwipe.trackRef}
                        data-desktop-page-track
                        className="flex h-full w-full"
                        style={{ transition: "transform 240ms cubic-bezier(.2,.7,.2,1)" }}
                      >
                        {Array.from({ length: totalPages }).map((_, pageIdx) => {
                          const isHiddenNames = !!settings.hideAppNames;
                          const iconWidth = homeGridIconWidth;
                          const iconSizeStyle = {
                            width: `${iconWidth}px`,
                            height: `${iconWidth}px`,
                          };

                          const gridPadding = homeGridPadding;
                          const gapWidth = homeGridColumnGap;
                          const widgetHeight = `${2 * homeGridRowHeight + homeGridRowGap}px`;
                          const rowGapValue = homeGridRowGap;
                          const rowHeightValue = homeGridRowHeight;

                          const gridStyle = {
                            paddingLeft: `${gridPadding}px`,
                            paddingRight: `${gridPadding}px`,
                            paddingTop: "14px",
                            paddingBottom: "14px",
                            display: "grid",
                            gridTemplateColumns: `repeat(${HOME_GRID_COLUMNS}, minmax(0, 1fr))`,
                            justifyContent: "stretch",
                            columnGap: `${gapWidth}px`,
                            gridTemplateRows: `repeat(${homeGridRows}, ${rowHeightValue}px)`,
                            gridAutoRows: `${rowHeightValue}px`,
                            rowGap: `${rowGapValue}px`
                          };

                          return (
                            <div 
                              key={pageIdx}
                              className="w-full h-full min-h-0 flex-shrink-0 flex flex-col select-none px-0"
                            >
                              {/* The grid of apps and widgets for this page */}
                              <div 
                                ref={pageIdx === currentPage ? pageContainerRef : undefined}
                                className="flex-1 min-h-0 content-start select-none"
                                style={gridStyle}
                              >
                                {dragSession?.target?.page === pageIdx && draggedItem && (() => {
                                  const span = getHomeItemDimensions(normalizeHomeItemSize(draggedItem));
                                  return (
                                    <div
                                      className={`pointer-events-none z-40 rounded-xl border-2 ${
                                        dragSession.validity === "invalid"
                                          ? "border-rose-500 bg-rose-400/20"
                                          : dragSession.validity === "swap" || dragSession.validity === "displace"
                                            ? "border-amber-500 bg-amber-300/20"
                                            : "border-sky-500 bg-sky-300/20"
                                      }`}
                                      style={{
                                        gridColumnStart: dragSession.target.column + 1,
                                        gridColumnEnd: `span ${span.width}`,
                                        gridRowStart: dragSession.target.row + 1,
                                        gridRowEnd: `span ${span.height}`,
                                      }}
                                    />
                                  );
                                })()}
                                {homeScreenItems
                                  .filter((item) => item.position?.page === pageIdx)
                                  .map((item, index) => {
                                  const alignClass = "justify-self-center items-center text-center";
                                  const itemPosition = item.position!;
                                  const itemSize = normalizeHomeItemSize(item);
                                  const itemSpan = getHomeItemDimensions(itemSize);
                                  const explicitGridStyle = {
                                    gridColumnStart: itemPosition.column + 1,
                                    gridColumnEnd: `span ${itemSpan.width}`,
                                    gridRowStart: itemPosition.row + 1,
                                    gridRowEnd: `span ${itemSpan.height}`,
                                  };

                                  if (item.type === "app") {
                                    const app = resolvedDesktopApps.find(a => a.id === item.id);
                                    if (!app) return null;
                                    const isDragged = draggedItem?.id === item.id;
                                    const customIconUrl = settings.customIcons[app.id];
                                    const isTransparentCustomIcon = isTransparencyPreservedImage(customIconUrl);

                                    return (
                                      <div
                                        key={item.id}
                                        data-id={item.id}
                                        data-page={pageIdx}
                                        role="button" tabIndex={0} aria-label={app.name}
                                        onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); handleItemClick(item,event.currentTarget); } }}
                                        className={`grid-item col-span-1 row-span-1 flex flex-col ${alignClass} justify-start relative group transition-opacity duration-200 min-w-0 ${
                                          isDragged ? "z-30 opacity-30 scale-95 cursor-grabbing" : "cursor-pointer"
                                        }`}
                                        style={explicitGridStyle}
                                        onPointerDown={(e) => {
                                          if (isEditingHomeScreen) e.preventDefault();
                                          else preloadApp(item.id);
                                          handleItemPointerDown(e, item);
                                        }}
                                        onClick={(event) => handleItemClick(item, event.currentTarget)}
                                      >
                                        <div className={`w-full flex flex-col ${alignClass} ${
                                          isEditingHomeScreen && !isDragged 
                                            ? (index % 2 === 0 ? "animate-jiggle" : "animate-jiggle-reverse") 
                                            : ""
                                        }`}>
                                          <div 
                                            className={`app-icon-surface flex items-center justify-center transform active:scale-95 transition-all duration-150 overflow-hidden shrink-0 ${
                                              isTransparentCustomIcon
                                                ? "transparent-custom-icon"
                                                : "bg-white border border-[#f0f0f3] shadow-[0_3px_8px_rgba(0,0,0,0.05)]"
                                            }`}
                                            style={{
                                              borderRadius: isTransparentCustomIcon ? 0 : "var(--app-icon-radius, 35%)",
                                              ...iconSizeStyle,
                                            }}
                                          >
                                            {customIconUrl ? (
                                              <img
                                                src={customIconUrl}
                                                alt={app.name}
                                                className="w-full h-full object-cover"
                                              />
                                            ) : (
                                              <div className="app-default-icon w-full h-full flex items-center justify-center scale-90">
                                                {app.icon}
                                              </div>
                                            )}
                                          </div>
                                          {!isHiddenNames && (
                                            <span className="desktop-app-label text-[10px] leading-3 font-extrabold mt-0.5 truncate max-w-[72px] w-[calc(100%+20px)] block select-none tracking-tight font-sans text-center">
                                              {app.name}
                                            </span>
                                          )}
                                        </div>

                                        {isEditingHomeScreen && item.id !== "store" && item.id !== "settings" && (
                                          <button
                                            data-home-delete
                                            onPointerDown={(e) => e.stopPropagation()}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              handleUninstallApp(item.id);
                                            }}
                                            className="absolute -top-1 -left-1 w-4 h-4 bg-stone-900/90 hover:bg-stone-950 text-white rounded-full flex items-center justify-center text-[10px] font-black shadow z-20 transition-transform active:scale-90"
                                          >
                                            -
                                          </button>
                                        )}
                                      </div>
                                    );
                                  } else {
                                    const isDragged = draggedItem?.id === item.id;
                                    const WidgetComponent = getWidgetComponent(item.widgetType);
                                    
                                    let colSpanClass = "col-span-2";
                                    let rowSpanClass = "row-span-2";
                                    let currentWidgetHeight = widgetHeight;

                                    if (itemSize === "1x4") {
                                      colSpanClass = "col-span-4";
                                      rowSpanClass = "row-span-1";
                                      currentWidgetHeight = `${rowHeightValue}px`;
                                    } else if (itemSize === "2x4") {
                                      colSpanClass = "col-span-4";
                                      rowSpanClass = "row-span-2";
                                      currentWidgetHeight = `${2 * rowHeightValue + rowGapValue}px`;
                                    } else if (itemSize === "2x3") {
                                      colSpanClass = "col-span-3";
                                      rowSpanClass = "row-span-2";
                                      currentWidgetHeight = `${2 * rowHeightValue + rowGapValue}px`;
                                    } else if (itemSize === "2x2") {
                                      colSpanClass = "col-span-2";
                                      rowSpanClass = "row-span-2";
                                      currentWidgetHeight = widgetHeight;
                                    }

                                    return (
                                      <div
                                        key={item.id}
                                        data-id={item.id}
                                        data-page={pageIdx}
                                        className={`grid-item ${colSpanClass} ${rowSpanClass} relative min-w-0 min-h-0 transition-opacity duration-200 ${
                                          isDragged ? "z-30 opacity-30 scale-95" : ""
                                        }`}
                                        style={{ ...explicitGridStyle, height: currentWidgetHeight }}
                                        onPointerDown={(e) => {
                                          if (isEditingHomeScreen) e.preventDefault();
                                          handleItemPointerDown(e, item);
                                        }}
                                        onClickCapture={(event) => {
                                          if (isEditingHomeScreen && !(event.target as HTMLElement).closest("[data-home-delete]")) {
                                            event.preventDefault();
                                            event.stopPropagation();
                                          }
                                        }}
                                      >
                                        <div className={`w-full h-full min-w-0 min-h-0 ${
                                          isEditingHomeScreen && !isDragged 
                                            ? (index % 2 === 0 ? "animate-jiggle" : "animate-jiggle-reverse") 
                                            : ""
                                        }`}>
                                          <WidgetComponent
                                            id={item.id} 
                                            isEditing={isEditingHomeScreen}
                                            onRemove={() => handleRemoveWidget(item.id)}
                                            isPlaying={isPlaying}
                                            onTogglePlay={() => setIsPlaying(!isPlaying)}
                                            onNext={handleNextTrack}
                                            currentTrack={currentTrack || null}
                                            characters={characters}
                                            messages={messages}
                                            relationships={relationships}
                                            onOpenApp={setActiveApp}
                                            installedAppIds={installedAppIds}
                                            widgetOpacity={settings.widgetOpacity}
                                            widgetBorderRadius={settings.widgetBorderRadius}
                                            size={itemSize}
                                            tracks={tracks}
                                            activeIdentity={item.widgetType === "dual-music" ? primaryIdentity : activeIdentity}
                                            chatStatsIdentity={primaryIdentity}
                                            dualMusicConfig={dualMusicConfigs.find((config) => config.widgetId === item.id && config.ownerIdentityId === primaryIdentityId)}
                                            identityMusicState={identityMusicStates.find((state) => state.ownerIdentityId === primaryIdentityId)}
                                            relationshipMusicState={relationshipMusicStates.find((state) =>
                                              state.relationId === dualMusicConfigs.find((config) => config.widgetId === item.id && config.ownerIdentityId === primaryIdentityId)?.relationId)}
                                            availableMusicRelationships={availableMusicRelationships}
                                            playbackOrigin={playbackOrigin}
                                            onToggleTrack={(trackId: string, origin: string) => toggleTrack(trackId, origin, origin.endsWith(":left"))}
                                            onBindMusicRelationship={handleBindMusicRelationship}
                                            onRefreshRelationshipMusic={(relationId: string) => { void refreshRelationshipMusic(relationId); }}
                                            musicRecommendationLoading={musicRecommendationRelationId === dualMusicConfigs.find((config) => config.widgetId === item.id && config.ownerIdentityId === primaryIdentityId)?.relationId}
                                            musicError={musicRecommendationError || musicPlaybackError}
                                            onOpenReading={(bookId, paragraphAnchorId) => {
                                              setActiveApp("reading");
                                              window.setTimeout(() => window.dispatchEvent(new CustomEvent("open-reading-book", { detail: { bookId, paragraphAnchorId } })), 0);
                                            }}
                                          />
                                        </div>
                                      </div>
                                    );
                                  }
                                })}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* iOS-style Page Indicator Dots */}
                    {totalPages > 1 && (
                      <div className="flex justify-center items-center gap-1.5 py-1 z-20 mt-1">
                        {Array.from({ length: totalPages }).map((_, i) => (
                          <button
                            key={i}
                            aria-label={`第${i+1}页桌面`}
                            aria-current={i === currentPage ? "page" : undefined}
                            onClick={(event) => { event.stopPropagation(); setCurrentPage(i); }}
                            className={`w-1.5 h-1.5 rounded-full transition-all duration-200 ${
                              i === currentPage 
                                ? "bg-stone-800 scale-125" 
                                : "bg-stone-400/50"
                            }`}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Elegant Dock section (containing quick indicators) */}
              {(() => {
                const iconWidth = homeGridIconWidth;
                const iconSizeStyle = {
                  width: `${iconWidth}px`,
                  height: `${iconWidth}px`,
                };
                const dockAppIds = (settings.dockApps?.length === 4
                  ? settings.dockApps
                  : ["chat", "music", "archives", "settings"]);

                return (
                  <div 
                    className="dock-container relative z-20 w-full flex-none backdrop-blur-xl border border-neutral-200/20 py-2.5 shadow-lg mx-0 px-3"
                    style={{
                      display: "grid",
                      gridTemplateColumns: `repeat(4, ${iconWidth}px)`,
                      justifyContent: "space-between",
                      alignItems: "center",
                      backgroundColor: hexToRgba(settings.dockColor || "#ffffff", settings.dockOpacity !== undefined ? settings.dockOpacity : 70),
                      borderRadius: settings.dockBorderRadius !== undefined ? `${settings.dockBorderRadius}px` : "26px"
                    }}
                  >
                    {dockAppIds.map((appId) => {
                      const appIcon = AppIcons[appId as keyof typeof AppIcons];
                      const customIcon = settings.customIcons[appId];
                      const isTransparentIcon = isTransparencyPreservedImage(customIcon);
                      return (
                        <div key={appId} className="flex items-center justify-center w-full h-full">
                          <button
                            onPointerDown={() => preloadApp(appId)}
                            onClick={(event) => {
                              openFromIcon(appId, event.currentTarget);
                            }}
                            className={`app-icon-surface flex items-center justify-center active:scale-90 transition-all overflow-hidden shrink-0 ${
                              isTransparentIcon
                                ? "transparent-custom-icon"
                                : "bg-white border border-[#f0f0f3] shadow-[0_3px_8px_rgba(0,0,0,0.05)] hover:bg-stone-50"
                            }`}
                            style={{ borderRadius: isTransparentIcon ? 0 : "var(--app-icon-radius, 35%)", ...iconSizeStyle }}
                          >
                            {customIcon ? (
                              <img src={customIcon} alt="" className="w-full h-full object-cover" />
                            ) : (
                              <div className="app-default-icon w-full h-full flex items-center justify-center scale-90">
                                {berryGridActive
                                  ? renderDesktopAppIcon(appId, HOME_APP_ICON_GLYPH_CLASS)
                                  : appIcon ? appIcon(HOME_APP_ICON_GLYPH_CLASS) : AppIcons.chat(HOME_APP_ICON_GLYPH_CLASS)}
                              </div>
                            )}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                );
              })()}

              {/* Preset bottom sheet for choosing widgets */}
              {isShowingAddWidget && (
                <div className="add-widget-sheet">
                  <AddWidgetSheet 
                    onAdd={handleAddWidget} 
                    onClose={() => setIsShowingAddWidget(false)} 
                    settings={settings}
                  />
                </div>
              )}
              {musicPlaybackError && (
                <button
                  type="button"
                  onClick={() => setMusicPlaybackError(null)}
                  className="absolute bottom-24 left-1/2 z-[60] w-[86%] -translate-x-1/2 rounded-2xl bg-rose-50 px-4 py-3 text-left text-[11px] font-bold text-rose-600 shadow-lg"
                >
                  {musicPlaybackError}
                </button>
              )}
              {homeLayoutError && (
                <button
                  type="button"
                  onClick={() => setHomeLayoutError(null)}
                  className="absolute bottom-24 left-1/2 z-[61] w-[86%] -translate-x-1/2 rounded-2xl bg-rose-50 px-4 py-3 text-left text-[11px] font-bold text-rose-600 shadow-lg"
                >
                  {homeLayoutError}
                </button>
              )}

            </div>
          }
          {
            // Full screen app view ports with transitions
            <div 
              data-app-surface="other" data-app-transitioning={transitioning || undefined}
              className={`absolute inset-0 z-30 overflow-hidden ${activeApp === "character-phone" ? "bg-transparent" : "bg-slate-50/92 backdrop-blur-md"} flex flex-col h-full`}
              style={{
                display: !activeApp || activeApp === "chat" ? "none" : undefined,
                 paddingTop: settings.hideStatusBar || activeApp === "character-phone" ? "0px" : "calc(env(safe-area-inset-top, 0px) + 36px)",
                // CharacterPhone renders its own status/navigation surfaces and
                // must own the safe-area background too. Leaving the outer
                // surface's bottom padding here exposes the desktop dock
                // behind the unlock screen on iOS/WebKit.
                paddingBottom: activeApp === "character-phone" ? "0px" : "env(safe-area-inset-bottom, 0px)"
              }}
            >
              <div className="w-full flex-1 min-h-0 relative">
                {isAppMounted("archives") && (
                  <LazyAppBoundary visible={activeApp === "archives"}>
                    <AppArchives
                      characters={characters}
                      worldBookEntries={worldBookEntries}
                      onSaveCharacter={handleSaveCharacter}
                      onDeleteCharacter={handleDeleteCharacter}
                      onClose={() => setActiveApp(null)}
                      onOpenCharacterPhone={
                        typeof window !== "undefined" && new URLSearchParams(window.location.search).get("characterPhoneTest") === "1"
                          ? openCharacterPhoneApp
                          : undefined
                      }
                      onSaveWorldBookEntries={handleSaveWorldBookEntries}
                    />
                  </LazyAppBoundary>
                )}

                {isAppMounted("worldbook") && (
                  <LazyAppBoundary visible={activeApp === "worldbook"}>
                    <AppWorldBook
                      entries={worldBookEntries}
                      characters={characters}
                      onSaveEntry={handleSaveWorldBookEntry}
                      onSaveEntries={handleSaveWorldBookEntries}
                      onDeleteEntry={handleDeleteWorldBookEntry}
                      onClose={() => setActiveApp(null)}
                    />
                  </LazyAppBoundary>
                )}

                {isAppMounted("music") && (
                  <LazyAppBoundary visible={activeApp === "music"}>
                    <AppMusic
                    tracks={tracks}
                    playlists={playlists}
                    onAddTrack={handleAddMusicTrack}
                    onDeleteTrack={handleDeleteMusicTrack}
                    onAddPlaylist={handleAddMusicPlaylist}
                    onDeletePlaylist={handleDeleteMusicPlaylist}
                    onClose={() => setActiveApp(null)}
                    currentTrack={currentTrack}
                    queueTracks={runtimeQueueTracks}
                    playbackHistory={musicPlaybackHistory}
                    activeIdentityId={activeIdentityId}
                    neteaseQuality={neteaseQuality}
                    setNeteaseQuality={setNeteaseQuality}
                    setCurrentTrack={setCurrentTrack}
                    isPlaying={isPlaying}
                    setIsPlaying={setIsPlaying}
                    audioRef={globalAudioRef}
                    playMode={playMode}
                    setPlayMode={setPlayMode}
                    volume={volume}
                    setVolume={setVolume}
                    onPlayTrack={handlePlayMusicTrack}
                    />
                  </LazyAppBoundary>
                )}

                {isAppMounted("forum") && (
                  <LazyAppBoundary visible={activeApp === "forum"}>
                    <AppForum
                      activeIdentity={activeIdentity}
                      characters={characters}
                      relationships={relationships}
                      messages={messages}
                      memories={memories}
                      worldBookEntries={worldBookEntries}
                      settings={settings}
                      openForumShareId={openForumShareId}
                      onOpenForumShareHandled={() => setOpenForumShareId(null)}
                      onSendMessage={handleSendMessage}
                      onOpenChat={(characterId, relationId) => {
                        openChatForCurrentIdentity(characterId, relationId);
                      }}
                      onClose={() => setActiveApp(null)}
                    />
                  </LazyAppBoundary>
                )}

                {isAppMounted("notes") && (
                  <LazyAppBoundary visible={activeApp === "notes"}>
                    <AppNotes
                      ownerIdentityId={settings.activeIdentityId || DEFAULT_IDENTITY_ID}
                      onClose={() => setActiveApp(null)}
                    />
                  </LazyAppBoundary>
                )}

                {isAppMounted("schedule") && (
                  <LazyAppBoundary visible={activeApp === "schedule"}>
                    <AppSchedule
                      entries={scheduleEntries}
                      userIdentityId={activeIdentityId}
                      appointments={scheduleStore.appointments}
                      characters={characters}
                      characterScheduleEntries={characterScheduleStore.entries}
                      userScheduleEntries={userScheduleStore.entries}
                      periodRecords={periodStore.records}
                      onSaveUserSchedule={handleSaveUserSchedule}
                      onDeleteCalendarItem={handleDeleteCalendarItem}
                      onSavePeriodRecord={handleSavePeriodRecord}
                      onDeletePeriodRecord={handleDeletePeriodRecord}
                      onGenerateCharacterSchedule={handleGenerateCharacterSchedule}
                      onOpenChat={(characterId, relationId) => {
                        openChatForCurrentIdentity(characterId, relationId);
                      }}
                      onClose={() => setActiveApp(null)}
                    />
                  </LazyAppBoundary>
                )}

                {isAppMounted("reading") && (
                  <LazyAppBoundary visible={activeApp === "reading"}>
                    <AppReading
                      userIdentityId={activeIdentityId}
                      settings={settings}
                      characters={characters}
                      relationships={relationships}
                      worldBookEntries={worldBookEntries}
                      onClose={() => setActiveApp(null)}
                    />
                  </LazyAppBoundary>
                )}

                {isAppMounted("cinema") && (
                  <LazyAppBoundary visible={activeApp === "cinema"}>
                    <AppCinema
                      userIdentityId={activeIdentityId}
                      settings={settings}
                      characters={characters}
                      worldBookEntries={worldBookEntries}
                      relationships={relationships}
                      memories={memories}
                      onSaveMemories={persistOfflineStoryMemories}
                      onClose={() => setActiveApp(null)}
                    />
                  </LazyAppBoundary>
                )}

                {isAppMounted("relationship-network") && (
                  <LazyAppBoundary visible={activeApp === "relationship-network"}>
                    <AppRelationshipNetwork
                      identities={settings.identities}
                      settings={settings}
                      worldBookEntries={worldBookEntries}
                      key={`relationship-network-${activeIdentityId}`}
                      activeIdentity={activeIdentity}
                      characters={characters}
                      relationships={relationships}
                      onOpenChat={(characterId, relationId) => {
                        openChatForCurrentIdentity(characterId, relationId);
                      }}
                      onLinkNpcToChat={linkRelationshipNetworkNpcToChat}
                      onGenerateNpcMoment={generateRelationshipNetworkNpcMomentFromNetwork}
                      onCheckNpcAutomation={checkRelationshipNetworkNpcAutomation}
                      onClose={() => setActiveApp(null)}
                    />
                  </LazyAppBoundary>
                )}

                {isAppMounted("character-phone") && (
                  <LazyAppBoundary visible={activeApp === "character-phone"}>
                    <AppCharacterPhone
                      userIdentityId={characterPhoneIdentity.id}
                      activeIdentity={characterPhoneIdentity}
                      identities={settings.identities}
                      characters={characters}
                      relationships={relationships}
                      messages={messages}
                      moments={moments}
                      worldBookEntries={worldBookEntries}
                      relationshipNetworkNpcs={listRelationshipNetworkNpcsForIdentity(characterPhoneIdentity.id)}
                      relationshipNetworkMaps={listRelationshipNetworkMapsForIdentity(characterPhoneIdentity.id)}
                      characterScheduleEntries={characterScheduleStore.entries}
                      appointments={scheduleStore.appointments}
                      musicTracks={tracks}
                      settings={settings}
                      resolvedTheme={resolvedTheme}
                      hideStatusBar={settings.hideStatusBar}
                      onSendMessage={handleSendMessage}
                      onDeleteMessage={handleDeleteMessage}
                      onUpdateMessage={handleUpdateMessage}
                      onSaveImageToCharacterPhone={saveImageToCharacterPhone}
                      onSyncCharacterPhonePost={handleSyncCharacterPhonePost}
                      onDeleteCharacterPhonePost={handleDeleteCharacterPhonePost}
                      onOpenChat={(characterId, relationId) => {
                        if (characterPhoneIdentity.id !== activeIdentityId) {
                          handleSwitchIdentity(characterPhoneIdentity.id, relationId
                            ? { relationId, characterId }
                            : undefined);
                          return;
                        }
                        openChatForCurrentIdentity(characterId, relationId);
                      }}
                      onClose={() => setActiveApp(null)}
                    />
                  </LazyAppBoundary>
                )}

                {isAppMounted("sms") && (
                  <LazyAppBoundary visible={activeApp === "sms"}>
                    <AppSms
                      activeIdentity={activeIdentity}
                      identities={settings.identities}
                      characters={characters}
                      relationships={relationships}
                      worldBookEntries={worldBookEntries}
                      settings={settings}
                      onClose={() => setActiveApp(null)}
                    />
                  </LazyAppBoundary>
                )}

                {isAppMounted("now") && (
                  <LazyAppBoundary visible={activeApp === "now"}>
                    <AppNow
                      activeIdentity={activeIdentity}
                      identities={settings.identities}
                      characters={characters}
                      relationships={relationships}
                      messages={messages}
                      offlineStories={offlineStories}
                      worldBookEntries={worldBookEntries}
                      settings={settings}
                      visible={activeApp === "now"}
                      onClose={() => setActiveApp(null)}
                    />
                  </LazyAppBoundary>
                )}

                {isAppMounted("diary") && (
                  <LazyAppBoundary visible={activeApp === "diary"}>
                    <AppDiary
                    activeIdentity={activeIdentity}
                    characters={characters}
                    relationships={relationships}
                    messages={messages}
                    worldBookEntries={worldBookEntries}
                    settings={settings}
                    onUpdateCharacter={handleUpdateCharacter}
                    onSendMessage={handleSendMessage}
                    onOpenChat={(characterId, relationId, sourceMessageId) => {
                      if (!openChatForCurrentIdentity(characterId, relationId)) {
                        return;
                      }
                      setPendingDiaryShareMessageId(sourceMessageId || null);
                    }}
                    onClose={() => setActiveApp(null)}
                    />
                  </LazyAppBoundary>
                )}

                {isAppMounted("store") && (
                  <LazyAppBoundary visible={activeApp === "store"}>
                    <AppStore
                    installedAppIds={installedAppIds}
                    onInstallApp={handleInstallApp}
                    onUninstallApp={handleUninstallApp}
                    onClose={() => setActiveApp(null)}
                    renderAppIcon={(id, className) => {
                      const customIconUrl = settings.customIcons[id];
                      if (customIconUrl) {
                        return <img src={customIconUrl} alt={id} className="w-full h-full object-cover" />;
                      }
                      const iconFn = AppIcons[id as keyof typeof AppIcons];
                      return iconFn ? iconFn(className) : null;
                    }}
                    />
                  </LazyAppBoundary>
                )}

                {isAppMounted("settings") && (
                  <LazyAppBoundary visible={activeApp === "settings"}>
                    <AppSettings
                      settings={settings}
                      bubbleStylePreset={resolveActiveChatStylePreset(
                        characters.find((character) => character.id === activeChatCharId)?.chatStylePreset,
                        settings.globalChatStylePreset,
                      )}
                      onSwitchIdentity={handleSwitchIdentity}
                      presets={presets}
                      onSaveSettings={setSettings}
                      onSaveSettingsAsync={setSettingsAsync}
                      onSavePreset={handleSavePreset}
                      onDeletePreset={handleDeletePreset}
                      onClose={() => setActiveApp(null)}
                    />
                  </LazyAppBoundary>
                )}

                {isAppMounted("memory") && (
                  <LazyAppBoundary visible={activeApp === "memory"}>
                    <AppMemory
                    isActive={activeApp === "memory"}
                    settings={settings}
                    characters={characters}
                    relationships={relationships}
                    identities={settings.identities}
                    activeIdentityId={activeIdentityId}
                    memories={memories}
                    onSaveMemories={persistOfflineStoryMemories}
                    recallSettings={recallSettings}
                    onSaveRecallSettings={setRecallSettings}
                    embeddingConfiguration={settings.memoryEmbedding}
                    onSaveEmbeddingConfiguration={(memoryEmbedding) => setSettings((previous) => ({ ...previous, memoryEmbedding }))}
                    immediateFailureResponse={immediateFailureResponse}
                    onClearImmediateFailureResponse={() => setImmediateFailureResponse(null)}
                    immediateSummaryTask={immediateSummaryTask}
                    onStartImmediateSummary={handleStartImmediateSummary}
                    onResetImmediateSummary={handleResetImmediateSummary}
                    onClose={() => setActiveApp(null)}
                    openDiagnosticsRequestId={memoryDiagnosticsRequestId}
                    selectedModel={settings.selectedModel}
                    apiEndpoint={settings.apiEndpoint}
                    />
                  </LazyAppBoundary>
                )}

                {isAppMounted("offline") && (
                  <LazyAppBoundary visible={activeApp === "offline"}>
                    <AppOffline
                      characters={characters}
                      relationships={relationships}
                      settings={settings}
                      ownerIdentityId={activeIdentityId}
                      offlineStories={offlineStories}
                      openStoryId={pendingOfflineStoryId}
                      historyTarget={pendingOfflineHistoryTarget}
                      onHistoryTargetHandled={() => setPendingOfflineHistoryTarget(undefined)}
                      onOpenOfflineStoryHandled={(storyId) => {
                        setPendingOfflineStoryId((current) => current === storyId ? null : current);
                      }}
                      messages={messages}
                      activeChatCharId={activeChatCharId}
                      worldBookEntries={worldBookEntries}
                      appointments={scheduleStore.appointments}
                      onSaveAppointment={handleSaveAppointment}
                      onSaveOfflineStory={handleSaveOfflineStory}
                      onSaveRelationships={setRelationships}
                      onDeleteOfflineStory={handleDeleteOfflineStory}
                      onClose={() => setActiveApp(null)}
                      activeChatRelationId={activeChatRelationId}
                      onNavigateToChat={(charId, relationId, conversationId) => {
                        const ownerIdentityId = activeIdentityId;
                        const relationship = relationId
                          ? relationships.find((candidate) =>
                              candidate.id === relationId
                              && candidate.userIdentityId === ownerIdentityId
                              && resolveCanonicalCharacterId(candidate.characterId, characters)
                                === resolveCanonicalCharacterId(charId, characters),
                            )
                          : undefined;
                        if (relationId && (
                          !relationship
                          || (conversationId
                            && conversationId !== (relationship.conversationId || getConversationId(relationship.id)))
                        )) return;
                        const groupCharacter = !relationId
                          ? characters.find((character) => character.id === charId && character.isGroupChat)
                          : undefined;
                        if (!relationId && conversationId?.startsWith("group:")
                          && (!groupCharacter || conversationId !== `group:${groupCharacter.id}`)) return;
                        setActiveChatCharId(relationship?.characterId || charId);
                        setActiveChatRelationId(relationship?.id || null);
                        setActiveApp("chat");
                      }}
                      memories={memories}
                      onSaveMemories={persistOfflineStoryMemories}
                      onPersistMemories={persistOfflineStoryMemories}
                      recallSettings={recallSettings}
                    />
                  </LazyAppBoundary>
                )}
              </div>
            </div>
          }

          {/* Real-time Status Bar (Wi-Fi, Battery, Cellular) - Overlaid absolutely on top of everything */}
          {(() => {
            if (activeApp === "character-phone") return null;
            const desktopBackground = resolveDesktopBackground({
              resolvedTheme,
              wallpaper: settings.wallpaper,
              wallpaperSource: settings.wallpaperSource,
            });
            const isDesktop = activeApp === null;
            return <StatusBar
              hideStatusBar={settings.hideStatusBar}
              mode={isDesktop ? "desktop" : "app"}
              wallpaper={isDesktop ? settings.wallpaper : undefined}
              hasUserWallpaper={isDesktop && desktopBackground.hasUserWallpaper}
              fallbackTheme={resolvedTheme}
            />;
          })()}
        </div>

        {/* Tactile absolute clone of the dragged item following cursor */}
        {draggedItem && (
          <div
            id="tactile-drag-clone"
            className="fixed pointer-events-none z-50 transform -translate-x-1/2 -translate-y-1/2 scale-110 shadow-2xl opacity-90 transition-none"
            style={{
              left: dragCurrent.x,
              top: dragCurrent.y,
            }}
          >
            {draggedItem.type === "app" ? (
              <div className="flex flex-col items-center">
                <div 
                  className={`flex items-center justify-center overflow-hidden shrink-0 ${
                    isTransparencyPreservedImage(settings.customIcons[draggedItem.id])
                      ? "bg-transparent border-0 shadow-none"
                      : "bg-white border border-[#f0f0f3] shadow-lg"
                  }`}
                  style={{ 
                    borderRadius: isTransparencyPreservedImage(settings.customIcons[draggedItem.id])
                      ? 0
                      : "var(--app-icon-radius, 35%)",
                    width: `${homeGridIconWidth}px`,
                    height: `${homeGridIconWidth}px`
                  }}
                >
                  {settings.customIcons[draggedItem.id] ? (
                    <img
                      src={settings.customIcons[draggedItem.id]}
                      alt=""
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center scale-90 text-stone-800">
                      {resolvedDesktopApps.find(a => a.id === draggedItem.id)?.icon}
                    </div>
                  )}
                </div>
                {!settings.hideAppNames && (
                  <span className="desktop-app-label text-[10px] font-black mt-1">
                    {resolvedDesktopApps.find(a => a.id === draggedItem.id)?.name}
                  </span>
                )}
              </div>
            ) : (
              <div
                style={(() => {
                  const draggedItemSize = normalizeHomeItemSize(draggedItem);
                  return {
                    width: draggedItemSize === "1x4" || draggedItemSize === "2x4" ? "300px" : draggedItemSize === "2x3" ? "225px" : (settings.hideAppNames ? "154px" : "150px"),
                    height: draggedItemSize === "1x4" ? "54px" : draggedItemSize === "2x4" || draggedItemSize === "2x3" ? "120px" : (settings.hideAppNames ? "154px" : "150px"),
                  };
                })()}
              >
                {React.createElement(getWidgetComponent(draggedItem.widgetType), {
                  id: draggedItem.id,
                  isPlaying,
                  currentTrack: currentTrack || null,
                  characters,
                  messages,
                  relationships,
                  installedAppIds,
                  widgetOpacity: settings.widgetOpacity,
                  widgetBorderRadius: settings.widgetBorderRadius,
                  size: normalizeHomeItemSize(draggedItem),
                  tracks,
                  activeIdentity: draggedItem.widgetType === "dual-music" ? primaryIdentity : activeIdentity,
                  chatStatsIdentity: primaryIdentity,
                  dualMusicConfig: dualMusicConfigs.find((config) => config.widgetId === draggedItem.id && config.ownerIdentityId === primaryIdentityId),
                  identityMusicState: identityMusicStates.find((state) => state.ownerIdentityId === primaryIdentityId),
                  availableMusicRelationships,
                })}
              </div>
            )}
          </div>
        )}

        {/* Floating Back to Home Button */}
        {settings.showHomeButton && activeApp !== null && (
          <motion.div
            id="floating_home_button"
            drag
            dragConstraints={phoneScreenRef}
            dragElastic={0.05}
            dragMomentum={false}
            onClick={() => setActiveApp(null)}
            className="absolute bottom-24 right-4 w-12 h-12 bg-white/45 hover:bg-white/70 backdrop-blur-md rounded-full border border-neutral-300/30 shadow-lg flex items-center justify-center cursor-pointer z-50 group active:scale-95 select-none transition-all duration-200"
            style={{
              boxShadow: "0 8px 32px 0 rgba(0, 0, 0, 0.15)",
              touchAction: "none"
            }}
            title="一键返回主页"
          >
            {/* Concentric physical circular Home button design */}
            <div className="w-10 h-10 rounded-full border border-neutral-400/25 flex items-center justify-center bg-white/10">
              <div className="w-7 h-7 rounded-full border border-neutral-500/40 flex items-center justify-center">
                <div className="w-3.5 h-3.5 border-2 border-neutral-600/70 rounded-md" />
              </div>
            </div>
          </motion.div>
        )}

        {/* Global Toast Warning Overlay */}
        {globalToast && (
          <div className={`absolute left-1/2 -translate-x-1/2 z-[9999] px-4 py-3 rounded-2xl shadow-xl border text-xs font-medium max-w-[90%] text-center flex items-center gap-2 backdrop-blur-md transition-all duration-300 ${
            globalToast.isError 
              ? "border-rose-200 bg-rose-50 text-rose-800" 
              : "border-emerald-200 bg-emerald-50 text-emerald-800"
          }`} style={{
            top: activeApp === "offline"
              ? "auto"
              : globalNotification
                ? "calc(env(safe-area-inset-top, 0px) + 132px)"
                : "calc(env(safe-area-inset-top, 0px) + 96px)",
            bottom: activeApp === "offline"
              ? "calc(env(safe-area-inset-bottom, 0px) + 96px)"
              : "auto",
          }}>
            <span>{globalToast.message}</span>
          </div>
        )}

      </div>
    </div>
  );
}
