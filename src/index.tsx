import {
  ButtonItem,
  DropdownItem,
  Field,
  PanelSection,
  PanelSectionRow,
  staticClasses,
  TextField,
  ToggleField,
} from "@decky/ui";
import { definePlugin } from "@decky/api";
import {
  type ChangeEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { FaRegWindowRestore } from "react-icons/fa";

import {
  PAIR_TRIGGERS,
  SINGLE_TRIGGERS,
  SYSTEM_TRIGGERS,
  type TriggerId,
} from "./chords";
import {
  createTriggerListener,
  getInputDevices,
  type InputDevice,
  startInputWatcher,
  unregisterTriggerListener,
} from "./input";
import {
  type Action,
  type Exclusion,
  sanitizePatterns,
  type Settings,
  settingsStore,
} from "./settings";
import { useSettings } from "./useSettings";
import {
  type AppWindowInfo,
  getMainRunningApp,
  getWindowInfos,
} from "./window";

const NONE = "none";
const CYCLE_NEXT = "cycle:next";
const CYCLE_PREV = "cycle:prev";

function actionToValue(action: Action | undefined): string {
  if (!action) {
    return NONE;
  }
  if (action.type === "cycle") {
    return action.direction === "next" ? CYCLE_NEXT : CYCLE_PREV;
  }
  return `win:${action.appId}:${action.windowId}`;
}

function triggerLabel(id: TriggerId): string {
  if (id.startsWith("SYS_")) {
    const button = id
      .slice(4)
      .replace(/^B$/, "B (tap)")
      .replace("L3", "Left Stick Click")
      .replace("R3", "Right Stick Click");
    return `Steam/QAM + ${button}`;
  }
  return id.replace("+", " + ");
}

function setBinding(id: TriggerId, action: Action | undefined) {
  settingsStore.update((current) => {
    const bindings = { ...current.bindings };
    if (action) {
      bindings[id] = action;
    } else {
      delete bindings[id];
    }
    return { ...current, bindings };
  });
}

function BindingDropdown({
  id,
  settings,
  windowInfos,
}: {
  id: TriggerId;
  settings: Settings;
  windowInfos: AppWindowInfo[];
}) {
  const label = `Trigger: ${triggerLabel(id)}`;
  const action = settings.bindings[id];
  const value = actionToValue(action);

  const options = [
    { data: NONE, label: "Unassigned" },
    { data: CYCLE_NEXT, label: "Cycle: next window" },
    { data: CYCLE_PREV, label: "Cycle: previous window" },
    ...windowInfos.map((winfo) => ({
      data: actionToValue({
        type: "window",
        appId: winfo.appId,
        windowId: winfo.windowInfo.windowid,
        title: winfo.windowInfo.strTitle,
      }),
      label: `Window: ${winfo.windowInfo.strTitle}`,
    })),
  ];

  // Keep a saved window binding visible even when that window isn't open.
  if (action?.type === "window" && !options.some((o) => o.data === value)) {
    options.push({ data: value, label: `Window: ${action.title} (not open)` });
  }

  return (
    <DropdownItem
      label={label}
      menuLabel={label}
      rgOptions={options}
      selectedOption={value}
      onChange={({ data }: { data: string }) => {
        if (data === NONE) {
          setBinding(id, undefined);
        } else if (data === CYCLE_NEXT) {
          setBinding(id, { type: "cycle", direction: "next" });
        } else if (data === CYCLE_PREV) {
          setBinding(id, { type: "cycle", direction: "prev" });
        } else {
          const winfo = windowInfos.find(
            (w) =>
              actionToValue({
                type: "window",
                appId: w.appId,
                windowId: w.windowInfo.windowid,
                title: w.windowInfo.strTitle,
              }) === data
          );
          if (winfo) {
            setBinding(id, {
              type: "window",
              appId: winfo.appId,
              windowId: winfo.windowInfo.windowid,
              title: winfo.windowInfo.strTitle,
            });
          }
        }
      }}
    />
  );
}

function ExclusionEditor({
  exclusion,
  onChange,
  windowInfos,
}: {
  exclusion: Exclusion;
  onChange: (exclusion: Exclusion) => void;
  windowInfos: AppWindowInfo[];
}) {
  const [draft, setDraft] = useState("");

  const addPattern = (pattern: string) => {
    onChange({
      ...exclusion,
      patterns: sanitizePatterns([...exclusion.patterns, pattern]),
    });
  };

  const addableWindows = windowInfos.filter(
    (w) => !exclusion.patterns.includes(w.windowInfo.strTitle.trim())
  );

  return (
    <>
      <PanelSectionRow>
        <ToggleField
          label="Exclude windows from cycling"
          description="Windows matching a pattern below are skipped when cycling."
          checked={exclusion.enabled}
          onChange={(enabled: boolean) => onChange({ ...exclusion, enabled })}
        />
      </PanelSectionRow>
      {exclusion.enabled && (
        <>
          {exclusion.patterns.map((pattern) => (
            <PanelSectionRow key={pattern}>
              <ButtonItem
                layout="below"
                onClick={() =>
                  onChange({
                    ...exclusion,
                    patterns: exclusion.patterns.filter((p) => p !== pattern),
                  })
                }
              >
                Remove: {pattern}
              </ButtonItem>
            </PanelSectionRow>
          ))}
          <PanelSectionRow>
            <TextField
              label="New pattern"
              description="Window title; use * as a wildcard, e.g. *Tracker*. Not case-sensitive."
              value={draft}
              onChange={(e: ChangeEvent<HTMLInputElement>) =>
                setDraft(e.target.value)
              }
            />
          </PanelSectionRow>
          <PanelSectionRow>
            <ButtonItem
              layout="below"
              disabled={draft.trim() === ""}
              onClick={() => {
                addPattern(draft);
                setDraft("");
              }}
            >
              Add pattern
            </ButtonItem>
          </PanelSectionRow>
          <PanelSectionRow>
            <DropdownItem
              label="Add an open window"
              menuLabel="Add an open window"
              strDefaultLabel="Select a window"
              rgOptions={addableWindows.map((w, index) => ({
                data: index,
                label: w.windowInfo.strTitle,
              }))}
              selectedOption={undefined}
              onChange={({ data }: { data: number }) => {
                const winfo = addableWindows[data];
                if (winfo) {
                  addPattern(winfo.windowInfo.strTitle);
                }
              }}
            />
          </PanelSectionRow>
        </>
      )}
    </>
  );
}

function setGlobalExclusion(exclusion: Exclusion) {
  settingsStore.update((current) => ({ ...current, exclusion }));
}

function setGameOverride(
  appId: number,
  name: string,
  change: (previous: Exclusion | undefined) => {
    active: boolean;
    exclusion: Exclusion;
  }
) {
  settingsStore.update((current) => {
    const key = String(appId);
    const previous = current.gameOverrides[key];
    const next = change(previous?.exclusion);
    return {
      ...current,
      gameOverrides: {
        ...current.gameOverrides,
        [key]: { name, ...next },
      },
    };
  });
}

/** Puts the panel at the top now, and again the moment anything scrolls it
 *  while it settles. A scroll event arrives before that position is drawn. */
function holdPanelAtTop(from: Element | null): () => void {
  const parents: Element[] = [];
  for (let el = from?.parentElement; el; el = el.parentElement) parents.push(el);
  const toTop = () => parents.forEach((el) => { if (el.scrollTop > 0) el.scrollTop = 0; });
  const stop = () => parents.forEach((el) => el.removeEventListener("scroll", toTop));
  toTop();
  parents.forEach((el) => el.addEventListener("scroll", toTop));
  const timers = [50, 150, 350].map((ms) => setTimeout(toTop, ms));
  timers.push(setTimeout(stop, 400));
  return () => {
    timers.forEach(clearTimeout);
    stop();
  };
}

// Last lists seen, so the panel's first frame doesn't start out empty.
let cachedWindows: AppWindowInfo[] = [];
let cachedDevices: InputDevice[] = [];

async function refreshWindows(): Promise<AppWindowInfo[]> {
  cachedWindows = await getWindowInfos();
  return cachedWindows;
}

async function refreshDevices(): Promise<InputDevice[]> {
  cachedDevices = await getInputDevices();
  return cachedDevices;
}

function Content() {
  const settings = useSettings();

  // Open the panel at the top before it's painted. Nothing is focused.
  const topRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => holdPanelAtTop(topRef.current), []);

  const [windowInfos, setWindowInfos] = useState<AppWindowInfo[]>(cachedWindows);
  const [devices, setDevices] = useState<InputDevice[]>(cachedDevices);
  const [showPairs, setShowPairs] = useState(() =>
    PAIR_TRIGGERS.some((id) => settingsStore.get().bindings[id] !== undefined)
  );

  useEffect(() => {
    (async function () {
      setWindowInfos(await refreshWindows());
    })().catch((e) => console.error("Window Switcher: failed to list windows", e));

    (async function () {
      setDevices(await refreshDevices());
    })().catch((e) => console.error("Window Switcher: failed to list devices", e));
  }, []);

  const mainApp = getMainRunningApp();
  const override = mainApp
    ? settings.gameOverrides[String(mainApp.appId)]
    : undefined;

  const controllers =
    devices.length === 0
      ? "None detected"
      : devices
          .map((d) => (d.streaming ? d.name : `${d.name} (no input yet)`))
          .join(", ");

  return (
    <>
      <div ref={topRef} style={{ display: "none" }} />
      <PanelSection title="Mappings">
        <PanelSectionRow>
          <ToggleField
            label="Enable"
            bottomSeparator="standard"
            checked={settings.enabled}
            onChange={(enabled: boolean) =>
              settingsStore.update((current) => ({ ...current, enabled }))
            }
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <Field
            label="Controllers"
            description={controllers}
            bottomSeparator="standard"
          />
        </PanelSectionRow>
        {SINGLE_TRIGGERS.map((id) => (
          <PanelSectionRow key={id}>
            <BindingDropdown
              id={id}
              settings={settings}
              windowInfos={windowInfos}
            />
          </PanelSectionRow>
        ))}
      </PanelSection>

      <PanelSection title="Steam/QAM mappings">
        {SYSTEM_TRIGGERS.map((id) => (
          <PanelSectionRow key={id}>
            <BindingDropdown
              id={id}
              settings={settings}
              windowInfos={windowInfos}
            />
          </PanelSectionRow>
        ))}
        <PanelSectionRow>
          <ToggleField
            label="Steam/QAM + Left Stick cycles"
            description="Flick left for the previous window, right for the next."
            checked={settings.stickCycle}
            onChange={(stickCycle: boolean) =>
              settingsStore.update((current) => ({ ...current, stickCycle }))
            }
          />
        </PanelSectionRow>
      </PanelSection>

      <PanelSection title="Two-button mappings">
        <PanelSectionRow>
          <ToggleField
            label="Show two-button mappings"
            description="Hold both buttons together. A single button that is part of a mapped pair triggers when released instead of when pressed."
            checked={showPairs}
            onChange={setShowPairs}
          />
        </PanelSectionRow>
        {showPairs &&
          PAIR_TRIGGERS.map((id) => (
            <PanelSectionRow key={id}>
              <BindingDropdown
                id={id}
                settings={settings}
                windowInfos={windowInfos}
              />
            </PanelSectionRow>
          ))}
      </PanelSection>

      <PanelSection title="Window cycling">
        <ExclusionEditor
          exclusion={settings.exclusion}
          onChange={setGlobalExclusion}
          windowInfos={windowInfos}
        />
      </PanelSection>

      {mainApp && (
        <PanelSection title={`Override for ${mainApp.name}`}>
          <PanelSectionRow>
            <DropdownItem
              label="Exclusions for this game"
              menuLabel="Exclusions for this game"
              rgOptions={[
                { data: "global", label: "Use global settings" },
                { data: "override", label: "Override for this game" },
              ]}
              selectedOption={override?.active ? "override" : "global"}
              onChange={({ data }: { data: string }) =>
                setGameOverride(mainApp.appId, mainApp.name, (previous) => ({
                  active: data === "override",
                  // Start from a copy of the global rules the first time.
                  exclusion: previous ?? {
                    ...settings.exclusion,
                    patterns: [...settings.exclusion.patterns],
                  },
                }))
              }
            />
          </PanelSectionRow>
          {override?.active && (
            <ExclusionEditor
              exclusion={override.exclusion}
              onChange={(exclusion) =>
                setGameOverride(mainApp.appId, mainApp.name, () => ({
                  active: true,
                  exclusion,
                }))
              }
              windowInfos={windowInfos}
            />
          )}
        </PanelSection>
      )}
    </>
  );
}

export default definePlugin(() => {
  settingsStore
    .load()
    .catch((e) => console.error("Window Switcher: failed to load", e));
  createTriggerListener();
  startInputWatcher()
    .then(refreshDevices)
    .catch((e) =>
      console.error("Window Switcher: failed to start input watcher", e)
    );
  refreshWindows().catch((e) =>
    console.error("Window Switcher: failed to list windows", e)
  );

  return {
    // The name shown in various decky menus
    name: "Window Switcher",
    // The element displayed at the top of your plugin's menu
    titleView: <div className={staticClasses.Title}>Window Switcher</div>,
    // The content of your plugin's menu
    content: <Content />,
    alwaysRender: true,
    // The icon displayed in the plugin list
    icon: <FaRegWindowRestore />,
    // The function triggered when your plugin unloads
    onDismount() {
      console.log("Unloading Window Switcher");
      unregisterTriggerListener();
      settingsStore.dispose();
    },
  };
});
