import type {
  ActiveUniverseTheme,
  UniverseThemeId,
} from "./UniverseTheme";
import {
  resolveUniverseTheme,
  type UniverseThemeOverride,
} from "./UniverseThemeResolver";

type UniverseThemeListener = (
  activeTheme: ActiveUniverseTheme,
) => void;

const THEME_REFRESH_INTERVAL_MS = 60_000;

export class UniverseThemeEngine {
  private activeTheme: ActiveUniverseTheme =
    resolveUniverseTheme();

  private override: UniverseThemeOverride | null = null;

  private listeners = new Set<UniverseThemeListener>();

  private refreshTimer: number | null = null;

  private started = false;

  start(): void {
    if (this.started) return;

    this.started = true;
    this.refresh();

    if (typeof window !== "undefined") {
      this.refreshTimer = window.setInterval(() => {
        this.refresh();
      }, THEME_REFRESH_INTERVAL_MS);
    }
  }

  stop(): void {
    if (
      this.refreshTimer !== null &&
      typeof window !== "undefined"
    ) {
      window.clearInterval(this.refreshTimer);
    }

    this.refreshTimer = null;
    this.started = false;
  }

  getActiveTheme(): ActiveUniverseTheme {
    return this.activeTheme;
  }

  subscribe(listener: UniverseThemeListener): () => void {
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  }

  setOverride(override: UniverseThemeOverride): void {
    this.override = override;
    this.refresh();
  }

  clearOverride(): void {
    this.override = null;
    this.refresh();
  }

  previewTheme(themeId: UniverseThemeId): void {
    this.setOverride({
      themeId,
      source: "manual",
    });
  }

  refresh(date = new Date()): void {
    const nextTheme = resolveUniverseTheme(
      date,
      this.override,
    );

    const hasChanged =
      nextTheme.theme.id !== this.activeTheme.theme.id ||
      nextTheme.source !== this.activeTheme.source;

    this.activeTheme = nextTheme;
    this.applyCssVariables(nextTheme);

    if (hasChanged) {
      this.listeners.forEach((listener) => {
        listener(nextTheme);
      });
    }
  }

  private applyCssVariables(
    activeTheme: ActiveUniverseTheme,
  ): void {
    if (typeof document === "undefined") return;

    const root = document.documentElement;
    const { theme } = activeTheme;

    // Skip writes whose value is already current (no needless style invalidation).
    if (root.dataset.universeTheme !== theme.id) {
      root.dataset.universeTheme = theme.id;
    }

    if (root.dataset.universeThemeSource !== activeTheme.source) {
      root.dataset.universeThemeSource = activeTheme.source;
    }

    const setCss = (name: string, value: string) => {
      if (root.style.getPropertyValue(name) !== value) {
        root.style.setProperty(name, value);
      }
    };

    setCss(
      "--universe-primary",
      theme.palette.primary,
    );
    setCss(
      "--universe-secondary",
      theme.palette.secondary,
    );
    setCss(
      "--universe-accent",
      theme.palette.accent,
    );
    setCss(
      "--universe-glow",
      theme.palette.glow,
    );

    setCss(
      "--universe-background-start",
      theme.palette.backgroundStart,
    );
    setCss(
      "--universe-background-middle",
      theme.palette.backgroundMiddle,
    );
    setCss(
      "--universe-background-end",
      theme.palette.backgroundEnd,
    );

    setCss(
      "--universe-nebula-primary",
      theme.palette.nebulaPrimary,
    );
    setCss(
      "--universe-nebula-secondary",
      theme.palette.nebulaSecondary,
    );

    setCss(
      "--universe-meteor-primary",
      theme.palette.meteorPrimary,
    );
    setCss(
      "--universe-meteor-secondary",
      theme.palette.meteorSecondary,
    );
    setCss(
      "--universe-meteor-accent",
      theme.palette.meteorAccent,
    );

    setCss(
      "--universe-meteor-density",
      String(theme.effects.meteorDensity),
    );
    setCss(
      "--universe-particle-density",
      String(theme.effects.particleDensity),
    );
    setCss(
      "--universe-glow-intensity",
      String(theme.effects.glowIntensity),
    );
    setCss(
      "--universe-celebration-intensity",
      String(theme.effects.celebrationIntensity),
    );
  }
}

export const universeThemeEngine =
  new UniverseThemeEngine();
