import { type GameWindowInfo, Router, type SteamClientV2 } from "@decky/ui";

import {
  effectiveExclusion,
  isExcluded,
  type Settings,
  type WindowAction,
} from "./settings";

export type AppWindowInfo = Awaited<ReturnType<typeof getWindowInfos>>[number];

export function focusWindow(appId: number, windowInfo: GameWindowInfo) {
  // Set foreground app.
  Router.SetRunningApp(appId);

  // Set foreground window.
  Router.WindowStore?.SetFocusedAppWindowID(appId, windowInfo.windowid);
}

export async function getWindowInfos() {
  const appIds = Router.RunningApps.map((app) => +app.appid);
  const appWindows = appIds.map((appId) => {
    // Unpack the array proxy into an actual array
    // TODO: Better error handling when WindowStore is undefined (can it be?).
    const windowIdsObj = Router.WindowStore?.GetAppWindowIDs(appId) ?? {};
    const windowIds: number[] = [];
    for (const [index, windowId] of Object.entries(windowIdsObj)) {
      windowIds[+index] = windowId;
    }

    return {
      appId,
      windowIds,
    };
  });

  const wInfo = (
    await Promise.all(
      appWindows.map(
        // TODO: Cast can be removed when the SteamClient type is updated.
        async ({ appId, windowIds }) => {
          try {
            const gameWindowsInfo = await (
              SteamClient as unknown as SteamClientV2
            ).System.UI.GetGameWindowsInfo(appId, windowIds);

            return gameWindowsInfo.map((windowInfo) => ({
              appId,
              windowInfo,
            }));
          } catch (e) {
            console.error(
              `Window Switcher: failed to get windows for app ${appId}`,
              e
            );
            return [];
          }
        }
      )
    )
  ).flat();

  return wInfo;
}

type MainRunningApp = { appid?: string | number; display_name?: string };

/** The app that is currently in the foreground, if any. */
export function getMainRunningApp():
  | { appId: number; name: string }
  | undefined {
  const app = (Router as unknown as { MainRunningApp?: MainRunningApp })
    .MainRunningApp;
  if (!app || app.appid === undefined) {
    return undefined;
  }

  const appId = +app.appid;
  if (!Number.isFinite(appId)) {
    return undefined;
  }

  return { appId, name: app.display_name || `App ${appId}` };
}

function windowKey(w: AppWindowInfo): string {
  return `${w.appId}:${w.windowInfo.windowid}`;
}

// Windows in the order we first saw them, so the cycle order doesn't change
// when Steam reorders its list of running apps (e.g. by recency).
let windowOrder: string[] = [];

export function sortByStableOrder(windows: AppWindowInfo[]): AppWindowInfo[] {
  const present = new Set(windows.map(windowKey));
  windowOrder = windowOrder.filter((key) => present.has(key));

  for (const w of windows) {
    const key = windowKey(w);
    if (!windowOrder.includes(key)) {
      windowOrder.push(key);
    }
  }

  return [...windows].sort(
    (a, b) =>
      windowOrder.indexOf(windowKey(a)) - windowOrder.indexOf(windowKey(b))
  );
}

// The window we last switched to ourselves.
let lastFocused: { appId: number; windowId: number } | undefined;

export function rememberFocused(w: AppWindowInfo) {
  lastFocused = { appId: w.appId, windowId: w.windowInfo.windowid };
}

/**
 * Find the window a saved binding refers to. Window IDs don't survive a
 * restart, so fall back to matching on app + title, and finally on the window
 * ID alone for windows whose title changes.
 */
export function resolveWindow(
  windows: AppWindowInfo[],
  action: WindowAction
): AppWindowInfo | undefined {
  const sameApp = windows.filter((w) => w.appId === action.appId);

  return (
    sameApp.find(
      (w) =>
        w.windowInfo.windowid === action.windowId &&
        w.windowInfo.strTitle === action.title
    ) ??
    sameApp.find((w) => w.windowInfo.strTitle === action.title) ??
    sameApp.find((w) => w.windowInfo.windowid === action.windowId)
  );
}

/** Index of the window we are currently showing, or -1 if unknown. */
function findCurrentIndex(windows: AppWindowInfo[]): number {
  const mainAppId = getMainRunningApp()?.appId;

  if (lastFocused) {
    const { appId, windowId } = lastFocused;
    const index = windows.findIndex(
      (w) => w.appId === appId && w.windowInfo.windowid === windowId
    );
    if (index !== -1 && (mainAppId === undefined || appId === mainAppId)) {
      return index;
    }
  }

  if (mainAppId !== undefined) {
    return windows.findIndex((w) => w.appId === mainAppId);
  }

  return -1;
}

/**
 * Pick the window to switch to when cycling. `windows` must be in stable
 * order. Windows excluded by the active exclusion rules are skipped, but the
 * cycle still works when the current window is itself excluded.
 */
export function pickCycleTarget(
  windows: AppWindowInfo[],
  direction: "next" | "prev",
  settings: Settings
): AppWindowInfo | undefined {
  if (windows.length === 0) {
    return undefined;
  }

  const currentIndex = findCurrentIndex(windows);
  const fromAppId =
    currentIndex !== -1
      ? windows[currentIndex].appId
      : getMainRunningApp()?.appId;
  const exclusion = effectiveExclusion(settings, fromAppId);

  const step = direction === "next" ? 1 : -1;
  // With no known current window, start just before the first (next) or just
  // after the last (prev) window.
  const start =
    currentIndex !== -1 ? currentIndex : direction === "next" ? -1 : 0;
  const count = windows.length;

  for (let i = 1; i <= count; i++) {
    const index = (((start + step * i) % count) + count) % count;

    if (index === currentIndex) {
      // Went all the way around without finding another window.
      return undefined;
    }

    const candidate = windows[index];
    if (!isExcluded(candidate.windowInfo.strTitle, exclusion)) {
      return candidate;
    }
  }

  return undefined;
}
