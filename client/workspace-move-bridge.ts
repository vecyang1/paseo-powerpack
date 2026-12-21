import {
  isWorkspaceMoveHeaderButtonMode,
  shouldShowWorkspaceMoveHeaderButton,
  type WorkspaceMoveHeaderButtonMode,
} from "../shared/move-thread-contracts";

export type WorkspaceMoveHeaderButtonModeSource =
  | "default"
  | "host_settings"
  | "user_update";

export interface WorkspaceMoveHeaderButtonStatus {
  mode: WorkspaceMoveHeaderButtonMode;
  source: WorkspaceMoveHeaderButtonModeSource;
  platformOS: string;
  viewportWidth: number | null;
  compactViewport: boolean;
  visible: boolean;
  registeredCount: number;
  lastSyncedAt: string | null;
  lastActionSummary: string | null;
}

type ModeListener = (
  mode: WorkspaceMoveHeaderButtonMode,
  source: WorkspaceMoveHeaderButtonModeSource,
) => void;
type StatusListener = (status: WorkspaceMoveHeaderButtonStatus) => void;

const DEFAULT_MODE: WorkspaceMoveHeaderButtonMode = "mobile_compact";

let currentMode: WorkspaceMoveHeaderButtonMode = DEFAULT_MODE;
let currentSource: WorkspaceMoveHeaderButtonModeSource = "default";
let runtimeStatus: WorkspaceMoveHeaderButtonStatus = {
  mode: DEFAULT_MODE,
  source: "default",
  platformOS: "unknown",
  viewportWidth: null,
  compactViewport: false,
  visible: false,
  registeredCount: 0,
  lastSyncedAt: null,
  lastActionSummary: null,
};

const modeListeners = new Set<ModeListener>();
const statusListeners = new Set<StatusListener>();

function snapshotStatus(): WorkspaceMoveHeaderButtonStatus {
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

export function getWorkspaceMoveHeaderButtonMode(): WorkspaceMoveHeaderButtonMode {
  return currentMode;
}

export function setWorkspaceMoveHeaderButtonMode(
  mode: WorkspaceMoveHeaderButtonMode,
  source: WorkspaceMoveHeaderButtonModeSource = "user_update",
  options?: { onlyIfDefault?: boolean },
): boolean {
  if (options?.onlyIfDefault && currentSource !== "default") {
    return false;
  }
  const nextMode = isWorkspaceMoveHeaderButtonMode(mode) ? mode : DEFAULT_MODE;
  const changed = nextMode !== currentMode || source !== currentSource;
  currentMode = nextMode;
  currentSource = source;
  runtimeStatus = {
    ...runtimeStatus,
    mode: currentMode,
    source: currentSource,
    visible: shouldShowWorkspaceMoveHeaderButton({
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

export function subscribeWorkspaceMoveMode(listener: ModeListener): () => void {
  modeListeners.add(listener);
  return () => {
    modeListeners.delete(listener);
  };
}

export function getWorkspaceMoveHeaderButtonStatus(): WorkspaceMoveHeaderButtonStatus {
  return snapshotStatus();
}

export function updateWorkspaceMoveHeaderButtonStatus(
  patch: Partial<WorkspaceMoveHeaderButtonStatus>,
): void {
  runtimeStatus = {
    ...runtimeStatus,
    ...patch,
    mode: patch.mode ?? currentMode,
    source: patch.source ?? currentSource,
  };
  emitStatus();
}

export function subscribeWorkspaceMoveStatus(listener: StatusListener): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export function resetWorkspaceMoveBridgeForTests(): void {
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
    lastActionSummary: null,
  };
  modeListeners.clear();
  statusListeners.clear();
}
