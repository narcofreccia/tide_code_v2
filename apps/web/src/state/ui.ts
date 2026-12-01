import { create } from "zustand";
import { recordThreadOpen } from "../lib/threadRecency.ts";
import { persist } from "zustand/middleware";
import { useModel } from "./model.ts";

export type FocusMode = "thread" | "split" | "workbench";
/** `threads` is the per-project "All threads" list opened from Mission Control. */
/** `prs` is the PR tab (R10), `usage` the usage glass-box page. */
export type View = "mission" | "thread" | "settings" | "experts" | "threads" | "prs" | "usage" | "compare";
export type SettingsSection = "general" | "projects" | "inbox" | "notifications" | "providers" | "git" | "decisions" | "automations" | "teams" | "appearance" | "keyboard" | "environments" | "glassBox" | "mcp" | "about";

export const SETTINGS_SECTIONS: SettingsSection[] = [
  "general",
  "projects",
  "inbox",
  "notifications",
  "providers",
  "git",
  "decisions",
  "automations",
  "teams",
  "appearance",
  "keyboard",
  "environments",
  "glassBox",
  "mcp",
  "about",
];

/** A thread-scoped modal the palette or the thread header can raise. */
export interface ThreadDialog {
  kind: "archive" | "delete" | "detach" | "rollback" | "fork";
  threadId: string;
  /** rollback / fork: the turn the action starts from */
  turnId?: string;
}

/** A project-scoped modal raised from the rail's context menu. */
export interface ProjectDialog {
  kind: "rename" | "archive" | "icon";
  projectId: string;
}

export type MissionTab = "overview" | "board";

export type NewThreadTab = "thread" | "team" | "compare";

export interface NewThreadRequest {
  projectId?: string;
  parentThreadId?: string;
  tab?: NewThreadTab;
}

interface UiState {
  view: View;
  selectedProjectId: string | null;
  /** the rail's project filter (empty = All); `selectedProjectId` mirrors it when exactly one is chosen */
  projectFilter: string[];
  selectedThreadId: string | null;
  /** the Experts session whose board fills the Thread column (view === "experts") */
  selectedExpertsSessionId: string | null;
  /** the view the board was opened from, so Esc goes back */
  expertsReturnTo: View;
  /** project whose "All threads" list fills the content area (view === "threads") */
  allThreadsProjectId: string | null;
  /** the compare group whose contenders fill the content area (view === "compare") */
  selectedCompareGroupId: string | null;
  /** the PR tab's project filter; null is "All projects" */
  prsProjectId: string | null;
  /** thread whose "Link a PR…" dialog is open, null when closed */
  linkPrThreadId: string | null;
  /** project the create-experts dialog is open for, null when closed */
  newExpertsProjectId: string | null;
  newProjectOpen: boolean;
  /** project the ⌘K / ⌘N new-thread dialog is open for, null when closed */
  newThreadProjectId: string | null;
  /** `+ child` / "New child thread": the parent the new-thread form is prefilled with */
  newThreadParentId: string | null;
  /** which side of the new-thread form opens first */
  newThreadTab: NewThreadTab;
  /** project rename / archive dialog raised from the rail */
  projectDialog: ProjectDialog | null;
  /** project whose "Linked repositories" editor is open, null when closed */
  linksProjectId: string | null;
  /** ⌘K command palette */
  paletteOpen: boolean;
  /** archive / detach confirmation, null when none is open */
  threadDialog: ThreadDialog | null;
  focusMode: FocusMode;
  /** Mission Control body: the overview, or the workspace board (Todo · In Progress · Review · Done) */
  missionTab: MissionTab;
  setMissionTab: (tab: MissionTab) => void;
  railCollapsed: boolean;
  /** R12: rail panel width in px (beside the 44px strip), 240–360 */
  railWidth: number;
  /** R12: thread whose rail merge-back waits on a confirmation, null when none */
  mergeConfirmThreadId: string | null;
  /** bulk merge-back from the rail selection bar: threads awaiting confirmation, null when none */
  mergeConfirmThreadIds: string[] | null;
  /** thread column share of the split, 0.2–0.8 */
  splitRatio: number;
  /** Changes tab: side-by-side diff when true, unified when false (⌘⇧D) */
  diffSideBySide: boolean;
  fileListCollapsed: boolean;
  /** last Settings section, persisted */
  settingsSection: SettingsSection;
  /** the view Settings was opened from, so Esc goes back */
  settingsReturnTo: View;
  selectProject: (projectId: string | null) => void;
  /** scope to several projects at once (a repo's clones across machines); the first becomes `selectedProjectId` */
  selectProjects: (projectIds: string[]) => void;
  /** adds or removes one project from the filter (⌘-click on a chip) */
  toggleProjectFilter: (projectId: string) => void;
  clearProjectFilter: () => void;
  selectThread: (threadId: string | null) => void;
  selectExpertsSession: (sessionId: string | null) => void;
  closeExperts: () => void;
  setNewExpertsProject: (projectId: string | null) => void;
  showMission: () => void;
  /** opens the "All threads" list of a project; null goes back to Mission Control */
  showAllThreads: (projectId: string | null) => void;
  /** opens the PR tab, filtered to a project when one is given */
  showPrs: (projectId?: string | null) => void;
  showUsage: () => void;
  /** opens the side-by-side view of one Compare Harnesses race */
  showCompare: (groupId: string) => void;
  setLinkPrThread: (threadId: string | null) => void;
  showSettings: () => void;
  /** opens Settings on one section */
  openSettings: (section: SettingsSection) => void;
  toggleSettings: () => void;
  closeSettings: () => void;
  setSettingsSection: (section: SettingsSection) => void;
  setNewProjectOpen: (open: boolean) => void;
  setNewThreadProject: (projectId: string | null) => void;
  /** opens the new-thread dialog; with only a parent, its project is used */
  openNewThread: (request: NewThreadRequest) => void;
  setProjectDialog: (dialog: ProjectDialog | null) => void;
  setLinksProject: (projectId: string | null) => void;
  setPaletteOpen: (open: boolean) => void;
  setThreadDialog: (dialog: ThreadDialog | null) => void;
  setFocusMode: (mode: FocusMode) => void;
  toggleRail: () => void;
  setRailWidth: (width: number) => void;
  setMergeConfirm: (threadId: string | null) => void;
  setMergeConfirmMany: (threadIds: string[] | null) => void;
  setSplitRatio: (ratio: number) => void;
  toggleDiffSideBySide: () => void;
  toggleFileList: () => void;
}

export const UI_STORAGE_KEY = "tide.ui";

/** The rail panel's drag range (the strip beside it is a fixed 44px). */
export const RAIL_WIDTH = { min: 240, max: 360, initial: 280 } as const;

export function clampRailWidth(width: number): number {
  return Math.round(Math.min(RAIL_WIDTH.max, Math.max(RAIL_WIDTH.min, width)));
}

/** Only layout preferences persist; selection is per-session. */
export const useUi = create<UiState>()(
  persist(
    (set) => ({
      view: "mission",
      selectedProjectId: null,
      projectFilter: [],
      selectedThreadId: null,
      selectedExpertsSessionId: null,
      expertsReturnTo: "mission",
      allThreadsProjectId: null,
      selectedCompareGroupId: null,
      prsProjectId: null,
      linkPrThreadId: null,
      newExpertsProjectId: null,
      newProjectOpen: false,
      newThreadProjectId: null,
      newThreadParentId: null,
      newThreadTab: "thread",
      projectDialog: null,
      linksProjectId: null,
      paletteOpen: false,
      threadDialog: null,
      focusMode: "split",
      missionTab: "overview",
      railCollapsed: false,
      railWidth: RAIL_WIDTH.initial,
      mergeConfirmThreadId: null,
      mergeConfirmThreadIds: null,
      splitRatio: 0.45,
      diffSideBySide: true,
      fileListCollapsed: false,
      settingsSection: "providers",
      settingsReturnTo: "mission",
      selectProject: (selectedProjectId) =>
        set({ selectedProjectId, projectFilter: selectedProjectId === null ? [] : [selectedProjectId] }),
      selectProjects: (projectIds) =>
        set({ projectFilter: [...projectIds], selectedProjectId: projectIds[0] ?? null }),
      toggleProjectFilter: (projectId) =>
        set((s) => {
          const projectFilter = s.projectFilter.includes(projectId)
            ? s.projectFilter.filter((id) => id !== projectId)
            : [...s.projectFilter, projectId];
          return { projectFilter, selectedProjectId: projectFilter.length === 1 ? (projectFilter[0] ?? null) : null };
        }),
      clearProjectFilter: () => set({ projectFilter: [], selectedProjectId: null }),
      selectThread: (selectedThreadId) => {
        if (selectedThreadId) recordThreadOpen(selectedThreadId);
        set(selectedThreadId ? { selectedThreadId, view: "thread" } : { selectedThreadId: null, view: "mission" });
      },
      selectExpertsSession: (selectedExpertsSessionId) =>
        set((s) =>
          selectedExpertsSessionId === null
            ? { selectedExpertsSessionId: null, view: "mission" }
            : {
                selectedExpertsSessionId,
                view: "experts",
                ...(s.view === "experts" ? {} : { expertsReturnTo: s.view }),
              },
        ),
      closeExperts: () => set((s) => (s.view === "experts" ? { view: s.expertsReturnTo } : s)),
      setNewExpertsProject: (newExpertsProjectId) => set({ newExpertsProjectId }),
      showMission: () => set({ view: "mission" }),
      showAllThreads: (allThreadsProjectId) =>
        set(allThreadsProjectId === null ? { allThreadsProjectId, view: "mission" } : { allThreadsProjectId, view: "threads" }),
      showPrs: (projectId = null) => set({ view: "prs", prsProjectId: projectId }),
      showUsage: () => set({ view: "usage" }),
      showCompare: (selectedCompareGroupId) => set({ view: "compare", selectedCompareGroupId }),
      setLinkPrThread: (linkPrThreadId) => set({ linkPrThreadId }),
      showSettings: () =>
        set((s) => (s.view === "settings" ? s : { view: "settings", settingsReturnTo: s.view })),
      openSettings: (settingsSection) =>
        set((s) => (s.view === "settings" ? { settingsSection } : { view: "settings", settingsSection, settingsReturnTo: s.view })),
      toggleSettings: () =>
        set((s) =>
          s.view === "settings" ? { view: s.settingsReturnTo } : { view: "settings", settingsReturnTo: s.view },
        ),
      closeSettings: () => set((s) => (s.view === "settings" ? { view: s.settingsReturnTo } : s)),
      setSettingsSection: (settingsSection) => set({ settingsSection }),
      setNewProjectOpen: (newProjectOpen) => set({ newProjectOpen }),
      setNewThreadProject: (newThreadProjectId) => set({ newThreadProjectId, newThreadParentId: null, newThreadTab: "thread" }),
      openNewThread: ({ projectId, parentThreadId, tab }) => {
        const parent = parentThreadId === undefined ? undefined : useModel.getState().model.threads[parentThreadId];
        const project = projectId ?? parent?.projectId;
        if (project === undefined) return;
        set({ newThreadProjectId: project, newThreadParentId: parent ? parent.id : null, newThreadTab: tab ?? "thread" });
      },
      setProjectDialog: (projectDialog) => set({ projectDialog }),
      setLinksProject: (linksProjectId) => set({ linksProjectId }),
      setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
      setThreadDialog: (threadDialog) => set({ threadDialog }),
      setFocusMode: (focusMode) => set({ focusMode }),
      setMissionTab: (missionTab) => set({ missionTab }),
      toggleRail: () => set((s) => ({ railCollapsed: !s.railCollapsed })),
      setRailWidth: (width) => set({ railWidth: clampRailWidth(width) }),
      setMergeConfirm: (mergeConfirmThreadId) => set({ mergeConfirmThreadId, mergeConfirmThreadIds: null }),
      setMergeConfirmMany: (mergeConfirmThreadIds) => set({ mergeConfirmThreadIds, mergeConfirmThreadId: null }),
      setSplitRatio: (ratio) => set({ splitRatio: Math.min(0.8, Math.max(0.2, ratio)) }),
      toggleDiffSideBySide: () => set((s) => ({ diffSideBySide: !s.diffSideBySide })),
      toggleFileList: () => set((s) => ({ fileListCollapsed: !s.fileListCollapsed })),
    }),
    {
      name: UI_STORAGE_KEY,
      partialize: (s) => ({
        focusMode: s.focusMode,
        missionTab: s.missionTab,
        railCollapsed: s.railCollapsed,
        railWidth: s.railWidth,
        splitRatio: s.splitRatio,
        diffSideBySide: s.diffSideBySide,
        fileListCollapsed: s.fileListCollapsed,
        settingsSection: s.settingsSection,
      }),
      // a section saved by an older build ("remote") falls back to its successor
      merge: (persisted, current) => {
        const saved = (persisted ?? {}) as Partial<UiState>;
        const section = saved.settingsSection;
        return {
          ...current,
          ...saved,
          settingsSection:
            section === undefined ? current.settingsSection
            : (SETTINGS_SECTIONS as string[]).includes(section) ? section
            : "environments",
        };
      },
    },
  ),
);
