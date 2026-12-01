export {
  TideConnection,
  RpcCallError,
  UNAUTHORIZED_CLOSE,
  type BackoffOptions,
  type ConnectionStatus,
  type StreamHandle,
  type TideAuth,
  type TideConnectionOptions,
} from "./connection.ts";
export { childThreadsOf, selectChildAttention, selectChildRequests } from "./childRequests.ts";
export { selectWaitingOn, type InboxAttention } from "./inboxSelectors.ts";
export { repoGroupOf, selectRepoGroups, selectRepoSiblings, type RepoGroup } from "./repoSelectors.ts";
export {
  createModelStore,
  type ModelStore,
  type ModelStoreConnection,
  type ModelStoreOptions,
  type ModelStoreState,
} from "./modelStore.ts";
export {
  EARLIER_TURNS,
  INITIAL_TURNS,
  KEEP_THREADS,
  createThreadActivities,
  windowStartIndex,
  type ThreadActivities,
  type ThreadActivitiesHost,
  type ThreadWindow,
} from "./threadActivities.ts";
export { onPageHidden, scheduleFrame, type FrameScheduler } from "./frameScheduler.ts";
export {
  EnvironmentConnection,
  type EnvConnectionSnapshot,
  type EnvConnectionState,
  type EnvironmentConnectionOptions,
  type SocketLike,
} from "./environmentConnection.ts";
export { MergedModel, emptyOwnership, type ModelMapKey, type Ownership } from "./mergedModel.ts";
export {
  UnauthorizedError,
  preflight,
  ticketGetter,
  type FetchLike,
  type FetchResponseLike,
  type PreflightResult,
  type Timers,
} from "./preflight.ts";
export { ROUTE_PRIORITY, httpOriginFor, routeFor, routeKindFor, sortRoutes, wsUrlFor } from "./urls.ts";
export {
  compareByAttention,
  groupActivities,
  selectActiveTurn,
  selectIdleMs,
  selectCheckpointTurns,
  selectDelegates,
  descendantThreads,
  selectExpertsBoard,
  selectExpertsSessions,
  selectScheduledTasks,
  isThreadMerged,
  selectAllThreads,
  selectCostRollup,
  selectInbox,
  selectProviderRateLimits,
  worstRateLimit,
  selectProjectLinks,
  selectProjects,
  selectProjectTotals,
  selectQueuedTurns,
  selectPrCounts,
  selectRecentThreads,
  selectRunningThreads,
  selectLimited,
  selectSnoozed,
  selectRailGroups,
  selectSettled,
  isSettled,
  isMergedSettle,
  isListedThread,
  type RailGroups,
  type RailGroupOptions,
  selectPrWatch,
  selectLineage,
  isSnoozed,
  type PrWatched,
  selectThreadLinks,
  selectThreadMessages,
  selectThreadsByProject,
  selectThreadsNeedingAttention,
  selectThreadTurns,
  selectLatestSettledTurnId,
  memoByRef,
  selectTimeline,
  selectTurnPrompt,
  selectSteerFallbackReason,
  steerFallbackReason,
  selectTeamStages,
  type TeamStageStatus,
  type TeamStageView,
  type CostRollup,
  type ExpertsBoard,
  type InboxItem,
  type PrCounts,
  type ProjectTotals,
  type ProviderCost,
  type ResolvedThreadLink,
  type RunningThread,
  type TimelineItem,
  type TimelineNode,
} from "./selectors.ts";
// R15: stable-identity per-thread views (kept in their own export so parallel edits to the list above do not collide)
export { selectThreadTurnsStable, selectTimelineStable } from "./selectors.ts";
export {
  prChecksSummary,
  prReadiness,
  selectOpenPrCount,
  sortByReadiness,
  type PrChecksSummary,
  type PrReadiness,
  type PrReadinessLabel,
} from "./prSelectors.ts";
export {
  checkoutLabel,
  isUp,
  previewPort,
  previewTarget,
  runSummary,
  serviceKey,
  stackServices,
  type PreviewTarget,
  type RunSummary,
  type StackService,
} from "./runSelectors.ts";
export { clipTarget, displayToolName, shortTarget } from "./toolTarget.ts";
export {
  BACKGROUND_QUIET_MS,
  countBackgroundAgents,
  countBackgroundShells,
  selectBackgroundAgents,
  selectBackgroundAgentsCore,
  type BackgroundAgent,
  type BackgroundAgentCore,
  type BackgroundAgentStep,
} from "./backgroundAgents.ts";
export { threadSendBlock, type SendBlock, type SendBlockKind } from "./sendBlock.ts";
// R20: limit phases and usage quotas
export {
  limitNeedsUser,
  limitPhaseOf,
  limitedView,
  selectLimitReady,
  type LimitedView,
} from "./limitSelectors.ts";
export {
  queueHoldText,
  quotaCapText,
  quotaFigureText,
  quotaHoldText,
  quotaView,
  selectHeldProjects,
  selectProjectQuota,
  selectQuotaHold,
  selectThreadQuota,
  type HeldProject,
  type QuotaStatus,
  type QuotaView,
} from "./quotaSelectors.ts";
export { BOARD_COLUMNS, isBoardPinned, deriveBoardColumn, selectBoardColumns } from "./boardSelectors.ts";
export { selectCompareGroup, selectCompareGroups, type CompareGroup } from "./compareSelectors.ts";
