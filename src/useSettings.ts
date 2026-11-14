import { useEffect, useState } from "react";

import { type Settings, settingsStore } from "./settings";

/** The current settings; re-renders the component whenever they change. */
export function useSettings(): Settings {
  const [, setVersion] = useState(0);

  useEffect(
    () => settingsStore.subscribe(() => setVersion((version) => version + 1)),
    []
  );

  return settingsStore.get();
}
