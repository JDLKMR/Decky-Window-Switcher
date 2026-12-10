const BACK_BUTTONS = ["L4", "L5", "R4", "R5"] as const;

// SYS_* (used with Steam or QAM) are combined by the backend and each act as
// one button. They are deliberately left out of the two-button mappings.
export const SYSTEM_TRIGGERS = [
  "SYS_A",
  "SYS_B",
  "SYS_L4",
  "SYS_L5",
  "SYS_R4",
  "SYS_R5",
  "SYS_L3",
  "SYS_R3",
] as const;
// Not bindable: handled by the "stick cycles windows" toggle.
export const STICK_LEFT = "SYS_LS_LEFT";
export const STICK_RIGHT = "SYS_LS_RIGHT";

export const TRIGGER_BUTTONS = [
  ...BACK_BUTTONS,
  ...SYSTEM_TRIGGERS,
  STICK_LEFT,
  STICK_RIGHT,
] as const;

export type TriggerButton = (typeof TRIGGER_BUTTONS)[number];
export type TriggerState = Record<TriggerButton, boolean>;

/**
 * Identifies a binding: either a single button ("L5") or a pair of buttons
 * that must be held together ("L5+R5"), always in TRIGGER_BUTTONS order.
 */
export type TriggerId = string;

export const SINGLE_TRIGGERS: TriggerId[] = [...BACK_BUTTONS];

export const PAIR_TRIGGERS: TriggerId[] = BACK_BUTTONS.flatMap((a, i) =>
  BACK_BUTTONS.slice(i + 1).map((b) => `${a}+${b}`)
);

export const ALL_TRIGGERS: TriggerId[] = [
  ...SINGLE_TRIGGERS,
  ...SYSTEM_TRIGGERS,
  ...PAIR_TRIGGERS,
];

export function isTriggerId(value: string): boolean {
  return ALL_TRIGGERS.includes(value);
}

function splitPair(id: TriggerId): [TriggerButton, TriggerButton] {
  const [a, b] = id.split("+") as [TriggerButton, TriggerButton];
  return [a, b];
}

/**
 * Turns raw button state changes into the triggers that should fire.
 *
 * - A pair fires when its second button goes down while the first is held.
 * - A single button fires as soon as it goes down, unless a bound pair
 *   contains that button. In that case the single fires when the button is
 *   released, and only if it wasn't used as part of a pair, so that pressing
 *   L5 + R5 doesn't also trigger L5 and R5 on their own.
 */
export class ChordResolver {
  private held = new Set<TriggerButton>();
  private deferred = new Set<TriggerButton>();
  private usedInPair = new Set<TriggerButton>();
  private firedPairs = new Set<TriggerId>();

  constructor(private isBound: (id: TriggerId) => boolean) {}

  private hasBoundPair(button: TriggerButton): boolean {
    return PAIR_TRIGGERS.some(
      (id) => splitPair(id).includes(button) && this.isBound(id)
    );
  }

  update(state: TriggerState): TriggerId[] {
    const now = new Set(TRIGGER_BUTTONS.filter((button) => state[button]));
    const pressed = [...now].filter((button) => !this.held.has(button));
    const released = [...this.held].filter((button) => !now.has(button));
    const fire: TriggerId[] = [];

    for (const button of released) {
      if (this.deferred.has(button) && !this.usedInPair.has(button)) {
        fire.push(button);
      }

      this.deferred.delete(button);
      this.usedInPair.delete(button);

      for (const id of [...this.firedPairs]) {
        if (splitPair(id).includes(button)) {
          this.firedPairs.delete(id);
        }
      }
    }

    for (const id of PAIR_TRIGGERS) {
      const [a, b] = splitPair(id);
      if (!now.has(a) || !now.has(b) || this.firedPairs.has(id)) {
        continue;
      }
      if (!pressed.includes(a) && !pressed.includes(b)) {
        continue;
      }
      if (!this.isBound(id)) {
        continue;
      }

      fire.push(id);
      this.firedPairs.add(id);
      this.usedInPair.add(a);
      this.usedInPair.add(b);
    }

    for (const button of pressed) {
      if (this.usedInPair.has(button)) {
        continue;
      }

      if (this.hasBoundPair(button)) {
        this.deferred.add(button);
      } else {
        fire.push(button);
      }
    }

    this.held = now;
    return fire;
  }

  reset() {
    this.held.clear();
    this.deferred.clear();
    this.usedInPair.clear();
    this.firedPairs.clear();
  }
}
