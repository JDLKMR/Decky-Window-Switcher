import { addEventListener, callable, removeEventListener } from "@decky/api";

import { ChordResolver, type TriggerState } from "./chords";
import { type Action, settingsStore } from "./settings";
import {
  focusWindow,
  getWindowInfos,
  pickCycleTarget,
  rememberFocused,
  resolveWindow,
  sortByStableOrder,
} from "./window";

export { TRIGGER_BUTTONS } from "./chords";
export type { TriggerState } from "./chords";

export type InputDevice = { name: string; streaming: boolean };

export const startInputWatcher = callable<[], void>("start_input_watcher");
export const getInputDevices = callable<[], InputDevice[]>("get_input_devices");

let TRIGGER_HANDLER: ((triggerState: TriggerState) => void) | null = null;

// Actions run one at a time so that rapid presses don't race each other.
let actionQueue: Promise<void> = Promise.resolve();

async function performAction(action: Action) {
  const windows = sortByStableOrder(await getWindowInfos());

  if (action.type === "window") {
    const target = resolveWindow(windows, action);
    if (target) {
      focusWindow(target.appId, target.windowInfo);
      rememberFocused(target);
    }
    return;
  }

  const target = pickCycleTarget(
    windows,
    action.direction,
    settingsStore.get()
  );
  if (target) {
    focusWindow(target.appId, target.windowInfo);
    rememberFocused(target);
  }
}

function runAction(action: Action) {
  actionQueue = actionQueue
    .then(() => performAction(action))
    .catch((e) => console.error("Window Switcher: action failed", e));
}

export function createTriggerListener() {
  const resolver = new ChordResolver(
    (id) => settingsStore.get().bindings[id] !== undefined
  );

  TRIGGER_HANDLER = addEventListener<[TriggerState]>(
    "button_state_changed",
    (triggerState) => {
      // Always feed the resolver so its view of the held buttons stays
      // correct while the plugin is disabled.
      const triggers = resolver.update(triggerState);

      const { enabled, bindings } = settingsStore.get();
      if (!enabled) {
        return;
      }

      for (const id of triggers) {
        const action = bindings[id];
        if (action) {
          runAction(action);
        }
      }
    }
  );
}

export function unregisterTriggerListener() {
  if (TRIGGER_HANDLER !== null) {
    removeEventListener<[TriggerState]>(
      "button_state_changed",
      TRIGGER_HANDLER
    );
    TRIGGER_HANDLER = null;
  }
}
