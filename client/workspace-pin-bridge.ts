import {
  isWorkspacePinHeaderButtonMode,
  shouldShowWorkspacePinHeaderButton,
  type WorkspacePinHeaderButtonMode,
} from "../shared/workspace-pin";

export type WorkspacePinHeaderButtonModeSource =
  | "default"
  | "host_settings"
  | "user_update";

export interface WorkspacePinHeaderButtonStatus {
  mode: WorkspacePinHeaderButtonMode;
  source: WorkspacePinHeaderButtonModeSource;
  platformOS: string;
  viewportWidth: number | null;
  compactViewport: boolean;
  visible: boolean;
  registeredCount: number;
  pinnedCount: number;
  lastSyncedAt: string | null;
  lastActionSummary: string | null;
}

type ModeListener = (
  mode: WorkspacePinHeaderButtonMode,
  source: WorkspacePinHeaderButtonModeSource,
) => void;
type StatusListener = (status: WorkspacePinHeaderButtonStatus) => void;

const DEFAULT_MODE: WorkspacePinHeaderButtonMode = "mobile_compact";

let currentMode: WorkspacePinHeaderButtonMode = DEFAULT_MODE;
let currentSource: WorkspacePinHeaderButtonModeSource = "default";
let runtimeStatus: WorkspacePinHeaderButtonStatus = {
  mode: DEFAULT_MODE,
  source: "default",
  platformOS: "unknown",
  viewportWidth: null,
  compactViewport: false,
  visible: false,
  registeredCount: 0,
  pinnedCount: 0,
  lastSyncedAt: null,
  lastActionSummary: null,
};

const modeListeners = new Set<ModeListener>();
const statusListeners = new Set<StatusListener>();

function snapshotStatus(): WorkspacePinHeaderButtonStatus {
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

export function getWorkspacePinHeaderButtonMode(): WorkspacePinHeaderButtonMode {
  return currentMode;
}

export function setWorkspacePinHeaderButtonMode(
  mode: WorkspacePinHeaderButtonMode,
  source: WorkspacePinHeaderButtonModeSource = "user_update",
  options?: { onlyIfDefault?: boolean },
): boolean {
  if (options?.onlyIfDefault && currentSource !== "default") {
    return false;
  }
  const nextMode = isWorkspacePinHeaderButtonMode(mode) ? mode : DEFAULT_MODE;
  const changed = nextMode !== currentMode || source !== currentSource;
  currentMode = nextMode;
  currentSource = source;
  runtimeStatus = {
    ...runtimeStatus,
    mode: currentMode,
    source: currentSource,
    visible: shouldShowWorkspacePinHeaderButton({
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

export function subscribeWorkspacePinMode(listener: ModeListener): () => void {
  modeListeners.add(listener);
  return () => {
    modeListeners.delete(listener);
  };
}

export function getWorkspacePinHeaderButtonStatus(): WorkspacePinHeaderButtonStatus {
  return snapshotStatus();
}

export function updateWorkspacePinHeaderButtonStatus(
  patch: Partial<WorkspacePinHeaderButtonStatus>,
): void {
  runtimeStatus = {
    ...runtimeStatus,
    ...patch,
    mode: patch.mode ?? currentMode,
    source: patch.source ?? currentSource,
  };
  emitStatus();
}

export function subscribeWorkspacePinStatus(listener: StatusListener): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export function resetWorkspacePinBridgeForTests(): void {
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
    pinnedCount: 0,
    lastSyncedAt: null,
    lastActionSummary: null,
  };
  modeListeners.clear();
  statusListeners.clear();
}
