import type { WorkspaceLabelEntry } from "../shared/contracts";
import {
  isWorkspaceLabelsHeaderButtonMode,
  shouldShowWorkspaceLabelsHeaderButton,
  type WorkspaceLabelsHeaderButtonMode,
} from "../shared/workspace-labels";

export type WorkspaceLabelsHeaderButtonModeSource =
  | "default"
  | "host_settings"
  | "user_update";

export interface WorkspaceLabelsHeaderButtonStatus {
  mode: WorkspaceLabelsHeaderButtonMode;
  source: WorkspaceLabelsHeaderButtonModeSource;
  platformOS: string;
  viewportWidth: number | null;
  compactViewport: boolean;
  visible: boolean;
  registeredCount: number;
  lastSyncedAt: string | null;
}

export interface WorkspaceAssignedLabelsPayload {
  workspaceId: string;
  assignedLabels: string[];
  catalog?: WorkspaceLabelEntry[];
}

type ModeListener = (
  mode: WorkspaceLabelsHeaderButtonMode,
  source: WorkspaceLabelsHeaderButtonModeSource,
) => void;
type StatusListener = (status: WorkspaceLabelsHeaderButtonStatus) => void;
type AssignedLabelsListener = (payload: WorkspaceAssignedLabelsPayload) => void;

const DEFAULT_MODE: WorkspaceLabelsHeaderButtonMode = "mobile_compact";

let currentMode: WorkspaceLabelsHeaderButtonMode = DEFAULT_MODE;
let currentSource: WorkspaceLabelsHeaderButtonModeSource = "default";
let runtimeStatus: WorkspaceLabelsHeaderButtonStatus = {
  mode: DEFAULT_MODE,
  source: "default",
  platformOS: "unknown",
  viewportWidth: null,
  compactViewport: false,
  visible: false,
  registeredCount: 0,
  lastSyncedAt: null,
};

const modeListeners = new Set<ModeListener>();
const statusListeners = new Set<StatusListener>();
const assignedLabelsListeners = new Set<AssignedLabelsListener>();

function snapshotStatus(): WorkspaceLabelsHeaderButtonStatus {
  return { ...runtimeStatus };
}

function emitStatus(): void {
  const snapshot = snapshotStatus();
  Array.from(statusListeners).forEach((listener) => {
    try {
      listener(snapshot);
    } catch {
      // Ignore isolated subscriber failures
    }
  });
}

export function getWorkspaceLabelsHeaderButtonMode(): WorkspaceLabelsHeaderButtonMode {
  return currentMode;
}

export function setWorkspaceLabelsHeaderButtonMode(
  mode: WorkspaceLabelsHeaderButtonMode,
  source: WorkspaceLabelsHeaderButtonModeSource = "user_update",
  options?: { onlyIfDefault?: boolean },
): boolean {
  if (options?.onlyIfDefault && currentSource !== "default") {
    return false;
  }
  const nextMode = isWorkspaceLabelsHeaderButtonMode(mode) ? mode : DEFAULT_MODE;
  const changed = nextMode !== currentMode || source !== currentSource;
  currentMode = nextMode;
  currentSource = source;
  runtimeStatus = {
    ...runtimeStatus,
    mode: currentMode,
    source: currentSource,
    visible: shouldShowWorkspaceLabelsHeaderButton({
      mode: currentMode,
      platformOS: runtimeStatus.platformOS,
      viewportWidth: runtimeStatus.viewportWidth,
    }),
  };

  if (changed) {
    Array.from(modeListeners).forEach((listener) => {
      try {
        listener(currentMode, currentSource);
      } catch {
        // Ignore isolated subscriber failures
      }
    });
  }
  emitStatus();
  return true;
}

export function subscribeWorkspaceLabelsMode(listener: ModeListener): () => void {
  modeListeners.add(listener);
  return () => {
    modeListeners.delete(listener);
  };
}

export function getWorkspaceLabelsHeaderButtonStatus(): WorkspaceLabelsHeaderButtonStatus {
  return snapshotStatus();
}

export function updateWorkspaceLabelsHeaderButtonStatus(
  patch: Partial<WorkspaceLabelsHeaderButtonStatus>,
): WorkspaceLabelsHeaderButtonStatus {
  runtimeStatus = {
    ...runtimeStatus,
    ...patch,
    mode: patch.mode ?? currentMode,
    source: patch.source ?? currentSource,
  };
  emitStatus();
  return snapshotStatus();
}

export function subscribeWorkspaceLabelsStatus(listener: StatusListener): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export function publishWorkspaceAssignedLabels(
  payload: WorkspaceAssignedLabelsPayload,
): void {
  const normalizedPayload: WorkspaceAssignedLabelsPayload = {
    workspaceId: payload.workspaceId,
    assignedLabels: [...payload.assignedLabels],
    ...(payload.catalog
      ? { catalog: payload.catalog.map((entry) => ({ ...entry })) }
      : {}),
  };
  Array.from(assignedLabelsListeners).forEach((listener) => {
    try {
      listener(normalizedPayload);
    } catch {
      // Ignore isolated subscriber failures
    }
  });
}

export function subscribeWorkspaceAssignedLabels(
  listener: AssignedLabelsListener,
): () => void {
  assignedLabelsListeners.add(listener);
  return () => {
    assignedLabelsListeners.delete(listener);
  };
}

export function resetWorkspaceLabelsBridgeForTests(): void {
  currentMode = DEFAULT_MODE;
  currentSource = "default";
  runtimeStatus = {
    mode: DEFAULT_MODE,
    source: "default",
    platformOS: "unknown",
    viewportWidth: null,
    compactViewport: false,
    visible: false,
    registeredCount: 0,
    lastSyncedAt: null,
  };
  modeListeners.clear();
  statusListeners.clear();
  assignedLabelsListeners.clear();
}
