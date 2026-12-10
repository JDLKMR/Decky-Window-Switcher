import { callable } from "@decky/api";

import { isTriggerId, type TriggerId } from "./chords";

/** Focus one specific window. Re-resolved by app + title when it is used. */
export type WindowAction = {
  type: "window";
  appId: number;
  windowId: number;
  title: string;
};

/** Cycle through all open windows (minus the excluded ones). */
export type CycleAction = {
  type: "cycle";
  direction: "next" | "prev";
};

export type Action = WindowAction | CycleAction;

export type Exclusion = {
  /** Whether the blacklist is applied to window cycling. */
  enabled: boolean;
  /** Window title patterns; `*` matches any run of characters. */
  patterns: string[];
};

export type GameOverride = {
  /** Display name, only used by the UI. */
  name: string;
  /** Whether the override is used instead of the global exclusion. */
  active: boolean;
  exclusion: Exclusion;
};

export type Settings = {
  version: 1;
  enabled: boolean;
  /** Steam/QAM + left stick left/right cycles windows. */
  stickCycle: boolean;
  bindings: Record<TriggerId, Action>;
  exclusion: Exclusion;
  /** Keyed by app ID. */
  gameOverrides: Record<string, GameOverride>;
};

const getSettingsCall = callable<[], unknown>("get_settings");
const saveSettingsCall = callable<[settings: Settings], boolean>(
  "save_settings"
);

export function defaultExclusion(): Exclusion {
  return { enabled: false, patterns: [] };
}

export function defaultSettings(): Settings {
  return {
    version: 1,
    enabled: true,
    stickCycle: false,
    bindings: {},
    exclusion: defaultExclusion(),
    gameOverrides: {},
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeAction(raw: unknown): Action | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }

  if (raw.type === "cycle") {
    if (raw.direction === "next" || raw.direction === "prev") {
      return { type: "cycle", direction: raw.direction };
    }
    return undefined;
  }

  if (raw.type === "window") {
    const { appId, windowId, title } = raw;
    if (
      typeof appId === "number" &&
      Number.isFinite(appId) &&
      typeof windowId === "number" &&
      Number.isFinite(windowId) &&
      typeof title === "string"
    ) {
      return { type: "window", appId, windowId, title };
    }
  }

  return undefined;
}

export function sanitizePatterns(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  const patterns: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      continue;
    }
    const pattern = item.trim();
    if (pattern !== "" && !patterns.includes(pattern)) {
      patterns.push(pattern);
    }
  }
  return patterns;
}

function sanitizeExclusion(raw: unknown): Exclusion {
  if (!isRecord(raw)) {
    return defaultExclusion();
  }

  return {
    enabled: raw.enabled === true,
    patterns: sanitizePatterns(raw.patterns),
  };
}

export function sanitizeSettings(raw: unknown): Settings {
  const settings = defaultSettings();
  if (!isRecord(raw)) {
    return settings;
  }

  if (typeof raw.enabled === "boolean") {
    settings.enabled = raw.enabled;
  }

  settings.stickCycle = raw.stickCycle === true;

  if (isRecord(raw.bindings)) {
    for (const [id, rawAction] of Object.entries(raw.bindings)) {
      const action = sanitizeAction(rawAction);
      if (isTriggerId(id) && action) {
        settings.bindings[id] = action;
      }
    }
  }

  settings.exclusion = sanitizeExclusion(raw.exclusion);

  if (isRecord(raw.gameOverrides)) {
    for (const [appId, rawOverride] of Object.entries(raw.gameOverrides)) {
      if (!isRecord(rawOverride)) {
        continue;
      }
      settings.gameOverrides[appId] = {
        name: typeof rawOverride.name === "string" ? rawOverride.name : appId,
        active: rawOverride.active === true,
        exclusion: sanitizeExclusion(rawOverride.exclusion),
      };
    }
  }

  return settings;
}

/**
 * Whether `title` matches `pattern`. Matching is case-insensitive and covers
 * the whole title; `*` matches any run of characters (including none).
 */
export function matchesPattern(title: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (trimmed === "") {
    return false;
  }

  const source = trimmed
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");

  return new RegExp(`^${source}$`, "is").test(title.trim());
}

export function isExcluded(title: string, exclusion: Exclusion): boolean {
  return (
    exclusion.enabled &&
    exclusion.patterns.some((pattern) => matchesPattern(title, pattern))
  );
}

/**
 * The exclusion rules that apply when cycling away from `appId`: the game's
 * own override if it has an active one, otherwise the global rules.
 */
export function effectiveExclusion(
  settings: Settings,
  appId: number | undefined
): Exclusion {
  if (appId !== undefined) {
    const override = settings.gameOverrides[String(appId)];
    if (override?.active) {
      return override.exclusion;
    }
  }
  return settings.exclusion;
}

type Listener = () => void;

const SAVE_DELAY_MS = 300;

class SettingsStore {
  private state: Settings = defaultSettings();
  private listeners = new Set<Listener>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private loaded = false;
  private changedBeforeLoad = false;

  get(): Settings {
    return this.state;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async load() {
    try {
      const raw = await getSettingsCall();
      if (!this.changedBeforeLoad) {
        this.state = sanitizeSettings(raw);
      }
    } catch (e) {
      console.error("Window Switcher: failed to load settings", e);
    }

    this.loaded = true;
    if (this.changedBeforeLoad) {
      this.scheduleSave();
    }
    this.notify();
  }

  update(change: (current: Settings) => Settings) {
    this.state = change(this.state);
    if (!this.loaded) {
      this.changedBeforeLoad = true;
    } else {
      this.scheduleSave();
    }
    this.notify();
  }

  dispose() {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      void this.save();
    }
    this.listeners.clear();
  }

  private notify() {
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  private scheduleSave() {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.save();
    }, SAVE_DELAY_MS);
  }

  private async save() {
    try {
      await saveSettingsCall(this.state);
    } catch (e) {
      console.error("Window Switcher: failed to save settings", e);
    }
  }
}

export const settingsStore = new SettingsStore();
