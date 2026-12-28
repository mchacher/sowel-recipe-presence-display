// ============================================================
// Presence-driven display sleep — Sowel recipe plugin
// ============================================================
//
// Watches motion in a zone and dispatches `set_display_brightness 0`
// to each bound display after `absence_threshold` of no motion.  On
// the next motion event, dispatches `set_display_brightness
// <wake_brightness>` to wake them up.
//
// Pairs with:
//   - Sowel spec 120 (display equipment + set_display_brightness order)
//   - sowel-energy-display iter 035 (firmware brightness=0 = panel off)
//   - sowel-plugin-displays v0.1.0+ (MQTT supervision)
//
// The recipe is plugin-distributed (spec 053+).  No Sowel core change
// required — it consumes the standard zone aggregator + dispatchOrder
// pipeline.

// ============================================================
// Minimal context typedefs (Sowel injects the real ones at runtime)
// ============================================================

interface RecipeContext {
  eventBus: {
    onType(type: string, handler: (event: Record<string, unknown>) => void): () => void;
  };
  equipmentManager: {
    getByIdWithDetails(id: string): {
      id: string;
      name: string;
      type: string;
      zoneId?: string;
      dataBindings: Array<{ alias: string; category?: string }>;
      orderBindings: Array<{ alias: string; category?: string }>;
    } | null;
  };
  zoneManager: {
    getById(id: string): { id: string; name: string } | null;
  };
  zoneAggregator: {
    getByZoneId(zoneId: string): { motion: boolean; motionSensors: number } | null;
  };
  log: (message: string, level?: "info" | "warn" | "error") => void;
  // Spec 101 — dispatches an order attributed to this recipe instance, so the
  // activity feed names the recipe as its source.
  dispatchOrder(
    equipmentId: string,
    alias: string,
    value: unknown,
  ): Promise<{ success: boolean; error?: string }>;
  helpers: {
    parseDuration(value: unknown): number;
  };
}

interface RecipeSlotDef {
  id: string;
  name: string;
  description: string;
  type: "zone" | "equipment" | "number" | "duration" | "time" | "boolean" | "text";
  required: boolean;
  list?: boolean;
  defaultValue?: unknown;
  constraints?: {
    equipmentType?: string | string[];
    min?: number;
    max?: number;
  };
}

interface RecipeLangPack {
  name: string;
  description: string;
  slots?: Record<string, { name: string; description: string }>;
}

interface RecipeDefinition {
  id: string;
  name: string;
  description: string;
  slots: RecipeSlotDef[];
  i18n?: Record<string, RecipeLangPack>;
  validate(params: Record<string, unknown>, ctx: RecipeContext): void;
  createInstance(
    params: Record<string, unknown>,
    ctx: RecipeContext,
  ): { stop(): void };
}

// ============================================================
// Constants
// ============================================================

const BRIGHTNESS_ORDER_CATEGORY = "set_display_brightness";
/** Sowel spec 271: `wake`, called `display_wake` before 1.110.0. */
const WAKE_ORDER_CATEGORIES: readonly string[] = ["wake", "display_wake"];
const ABSENCE_MIN_MS = 30 * 1000;
const ABSENCE_MAX_MS = 2 * 60 * 60 * 1000;
const DEFAULT_ABSENCE = "5m";

// ============================================================
// Pure helpers — exported for the unit test
// ============================================================

/**
 * Resolve the alias to use when dispatching the brightness order for
 * a given display equipment.  Sowel routes by alias, so the recipe
 * has to translate the canonical category into the user-bound alias.
 */
export function resolveBrightnessAlias(
  orderBindings: ReadonlyArray<{ alias: string; category?: string }>,
): string | null {
  for (const b of orderBindings) {
    if (b.category === BRIGHTNESS_ORDER_CATEGORY) return b.alias;
  }
  return null;
}

/**
 * Spec 122 — resolve the alias for the wake order.  The
 * recipe dispatches this on motion-resumed; the firmware reads its
 * own NVS `user_pct` and restores the panel to the user's preferred
 * brightness — the recipe never has to know the value.
 */
export function resolveWakeAlias(
  orderBindings: ReadonlyArray<{ alias: string; category?: string }>,
): string | null {
  for (const b of orderBindings) {
    if (b.category && WAKE_ORDER_CATEGORIES.includes(b.category)) return b.alias;
  }
  return null;
}

export type RecipeState = "awake" | "waiting" | "sleeping";

// ============================================================
// Slot definitions
// ============================================================

function slots(): RecipeSlotDef[] {
  return [
    {
      id: "zone",
      name: "Zone",
      description: "Zone whose motion drives the sleep / wake cycle",
      type: "zone",
      required: true,
    },
    {
      id: "displays",
      name: "Displays",
      description: "Displays to control (must be display equipments)",
      type: "equipment",
      required: true,
      list: true,
      constraints: { equipmentType: "display" },
    },
    {
      id: "absence_threshold",
      name: "Absence threshold",
      description: "Delay with no motion before turning displays off",
      type: "duration",
      required: false,
      defaultValue: DEFAULT_ABSENCE,
    },
    // Spec 122 — no `wake_brightness` slot.  The firmware owns the
    // wake level via NVS `user_pct`; the recipe dispatches
    // the wake order (no value) and the firmware restores the user's
    // preference.
  ];
}

// ============================================================
// Recipe export — Sowel's RecipeLoader expects a `createRecipe`
// factory function that returns the RecipeDefinition (cf. how
// sowel-recipe-motion-light-dimmable et al. expose themselves).
// ============================================================

export function createRecipe(): RecipeDefinition {
  return recipe;
}

const recipe: RecipeDefinition = {
  id: "presence-display",
  name: "Presence-driven display sleep",
  description:
    "Turns Sowel-supervised displays off after a configurable absence in a zone, wakes them on the next motion event.",

  slots: slots(),

  i18n: {
    fr: {
      name: "Veille afficheur sur absence",
      description:
        "Éteint les afficheurs Sowel après une période d'absence dans une zone, les réveille au mouvement suivant à la dernière luminosité choisie par l'utilisateur.",
      slots: {
        zone: { name: "Zone", description: "Zone dont le mouvement pilote la veille / le réveil" },
        displays: {
          name: "Afficheurs",
          description: "Afficheurs à contrôler (équipements de type display uniquement)",
        },
        absence_threshold: {
          name: "Seuil d'absence",
          description: "Délai sans mouvement avant l'extinction des afficheurs",
        },
      },
    },
  },

  // ============================================================
  // Validation — runs once before createInstance, throws to refuse.
  // ============================================================
  validate(params: Record<string, unknown>, ctx: RecipeContext): void {
    const zoneId = typeof params.zone === "string" ? params.zone : null;
    if (!zoneId) throw new Error("Zone parameter is required");
    const zone = ctx.zoneManager.getById(zoneId);
    if (!zone) throw new Error(`Zone not found: ${zoneId}`);

    const zoneData = ctx.zoneAggregator.getByZoneId(zoneId);
    if (!zoneData || zoneData.motionSensors === 0) {
      throw new Error(
        `Zone "${zone.name}" has no motion sensor — the recipe would never trigger. Bind at least one motion sensor in this zone first.`,
      );
    }

    const displayIds = Array.isArray(params.displays)
      ? params.displays.filter((id): id is string => typeof id === "string")
      : [];
    if (displayIds.length === 0) {
      throw new Error("At least one display equipment must be selected");
    }
    for (const id of displayIds) {
      const eq = ctx.equipmentManager.getByIdWithDetails(id);
      if (!eq) throw new Error(`Display equipment not found: ${id}`);
      if (eq.type !== "display") {
        throw new Error(`Equipment "${eq.name}" is type "${eq.type}", expected "display"`);
      }
      if (!resolveBrightnessAlias(eq.orderBindings)) {
        throw new Error(
          `Display "${eq.name}" has no order of category "${BRIGHTNESS_ORDER_CATEGORY}" — cannot drive its brightness`,
        );
      }
      // Spec 122 — wake capability is mandatory.  An older firmware
      // that does not advertise `wake: true` in its state JSON ends
      // up without this order; the recipe refuses to start so the
      // user gets a clear error instead of a silent never-wake.
      if (!resolveWakeAlias(eq.orderBindings)) {
        throw new Error(
          `Display "${eq.name}" has no order of category "${WAKE_ORDER_CATEGORIES[0]}" — firmware too old, upgrade to a build advertising "wake": true`,
        );
      }
    }

    const absenceRaw = params.absence_threshold ?? DEFAULT_ABSENCE;
    const absenceMs = ctx.helpers.parseDuration(absenceRaw);
    if (absenceMs < ABSENCE_MIN_MS || absenceMs > ABSENCE_MAX_MS) {
      throw new Error(
        `absence_threshold must be between ${ABSENCE_MIN_MS / 1000} s and ${ABSENCE_MAX_MS / 1000 / 60} min`,
      );
    }
  },

  // ============================================================
  // Instance lifecycle
  // ============================================================
  createInstance(params: Record<string, unknown>, ctx: RecipeContext) {
    const zoneId = String(params.zone);
    const displayIds = Array.isArray(params.displays)
      ? params.displays.filter((id): id is string => typeof id === "string")
      : [];
    const absenceMs = ctx.helpers.parseDuration(params.absence_threshold ?? DEFAULT_ABSENCE);

    let state: RecipeState = "awake";
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cancelTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    // Dispatch `set_display_brightness 0` (used on absence-triggered sleep).
    const dispatchSleep = () => {
      for (const displayId of displayIds) {
        const eq = ctx.equipmentManager.getByIdWithDetails(displayId);
        if (!eq) continue;
        const alias = resolveBrightnessAlias(eq.orderBindings);
        if (!alias) {
          ctx.log(
            `Display "${eq.name}" lost its brightness order binding — skipping`,
            "warn",
          );
          continue;
        }
        ctx.dispatchOrder(displayId, alias, 0).catch((err: unknown) => {
          ctx.log(
            `Failed to sleep display "${eq.name}": ${err instanceof Error ? err.message : String(err)}`,
            "warn",
          );
        });
      }
    };

    // Spec 122 — dispatch the wake order (no value).  The firmware reads
    // its NVS `user_pct` and restores the panel to the user's preferred
    // brightness.  The recipe never has to know the value.
    const dispatchWake = () => {
      for (const displayId of displayIds) {
        const eq = ctx.equipmentManager.getByIdWithDetails(displayId);
        if (!eq) continue;
        const alias = resolveWakeAlias(eq.orderBindings);
        if (!alias) {
          ctx.log(
            `Display "${eq.name}" lost its wake order binding — skipping`,
            "warn",
          );
          continue;
        }
        ctx.dispatchOrder(displayId, alias, null).catch((err: unknown) => {
          ctx.log(
            `Failed to wake display "${eq.name}": ${err instanceof Error ? err.message : String(err)}`,
            "warn",
          );
        });
      }
    };

    const goSleep = () => {
      if (state === "sleeping") return;
      state = "sleeping";
      timer = null;
      ctx.log(`No motion for ${Math.round(absenceMs / 1000)} s — putting displays to sleep`);
      dispatchSleep();
    };

    const goAwake = () => {
      const wasSleeping = state === "sleeping";
      cancelTimer();
      state = "awake";
      if (wasSleeping) {
        ctx.log("Motion resumed — waking displays to user-preferred brightness");
        dispatchWake();
      }
    };

    const goWaiting = () => {
      if (state !== "awake") return;
      state = "waiting";
      cancelTimer();
      timer = setTimeout(goSleep, absenceMs);
    };

    const onMotionChange = (motion: boolean) => {
      if (motion) {
        goAwake();
      } else if (state === "awake") {
        goWaiting();
      }
    };

    // Initial sync: derive state from current zone motion.
    const initial = ctx.zoneAggregator.getByZoneId(zoneId);
    if (initial && !initial.motion) {
      goWaiting();
    }

    // Sync the panel to the recipe's "awake" default at instance start.
    // The recipe has no persisted state, so on a Sowel restart or instance
    // toggle the in-memory `state` always boots as "awake" — but the panel
    // may physically be at brightness=0 from a previous sleep cycle. Without
    // this initial wake, the recipe only re-wakes the panel after a full
    // absence→presence cycle completes with state reaching "sleeping" first;
    // any motion=true arriving while state is "waiting" (5-min timer not yet
    // expired) silently transitions back to "awake" and leaves the panel
    // dark. An unconditional wake here is idempotent for an already-awake
    // panel (firmware re-applies NVS user_pct) and recovers an asleep one.
    ctx.log("Recipe started — syncing displays to awake");
    dispatchWake();

    // Subscribe to zone aggregation changes.
    const unsubZone = ctx.eventBus.onType("zone.data.changed", (event) => {
      if (event.zoneId !== zoneId) return;
      const aggregated = event.aggregatedData as { motion?: boolean } | undefined;
      if (!aggregated) return;
      onMotionChange(aggregated.motion === true);
    });

    return {
      stop() {
        unsubZone();
        cancelTimer();
        // Spec 122 — do NOT dispatch wake on deactivate.  If the user
        // disables the recipe while the panel is asleep, they will
        // tap the panel to wake it (firmware wake-on-touch restores
        // user_pct, then auto-resleeps after 2 min if nothing else
        // happens).  Dispatching here would risk fighting the
        // firmware's auto-resleep and the user's intent.
        state = "awake";
      },
    };
  },
};
