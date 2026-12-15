import { useEffect, useMemo, useState } from "react";
import { selectMarsCreativeImage, type MarsCreativeRevision, type MarsCreativeVariant } from "./MarsCreativeMedia";

export type MarsCreativeManifest = ReadonlyMap<string, {
  current: MarsCreativeRevision;
  variant: MarsCreativeVariant;
}>;

const EMPTY: MarsCreativeManifest = new Map();
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const REFRESH_MS = 20_000;

export function useMarsCreativeManifest(
  allocations: readonly { allocation_id: string }[],
  enabled: boolean,
): MarsCreativeManifest | undefined {
  const ids = useMemo(() => [...new Set(allocations.map(row => row.allocation_id).filter(id => UUID.test(id)))]
    .sort().join(","), [allocations]);
  const [manifest, setManifest] = useState<{ ids: string; entries: MarsCreativeManifest }>();
  useEffect(() => {
    if (!enabled || !ids) return;
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    const allocationIds = ids.split(",");
    const refresh = async () => {
      request?.abort();
      clearTimeout(timer);
      const controller = new AbortController();
      request = controller;
      const timeout = setTimeout(() => controller.abort(), 10_000);
      try {
        const entries = new Map<string, { current: MarsCreativeRevision; variant: MarsCreativeVariant }>();
        for (let index = 0; index < allocationIds.length; index += 100) {
          const batch = allocationIds.slice(index, index + 100);
          const response = await fetch("/api/mars-creative-media/manifest?ids=" + batch.join(","), {
            signal: controller.signal, cache: "no-store", credentials: "same-origin", redirect: "error",
          });
          if (!response.ok || !response.headers.get("Content-Type")?.startsWith("application/json")) {
            await response.body?.cancel();
            throw new Error("Invalid creative manifest response");
          }
          const rows: unknown = await response.json();
          if (!Array.isArray(rows) || rows.length > batch.length) throw new Error("Invalid creative manifest");
          for (const row of rows) {
            const id = row?.current?.allocationId;
            if (typeof id !== "string" || !batch.includes(id) || entries.has(id)) continue;
            if (selectMarsCreativeImage(id, null, { mode: "trusted", current: row.current, variant: row.variant }, Date.now())) {
              entries.set(id, { current: row.current, variant: row.variant });
            }
          }
        }
        if (disposed || request !== controller || controller.signal.aborted) return;
        setManifest(previous => {
          // Keep the current GPU texture during routine token renewal while the
          // fresh manifest still authorizes exactly the same bytes and dimensions.
          if (previous?.ids === ids) {
            for (const [id, entry] of entries) {
              const old = previous.entries.get(id);
              if (old && old.variant.expiresAtMs - Date.now() > REFRESH_MS + 10_000 &&
                  old.current.creativeId === entry.current.creativeId &&
                  old.current.revision === entry.current.revision &&
                  old.current.approvedSourceSha256 === entry.current.approvedSourceSha256 &&
                  old.variant.outputSha256 === entry.variant.outputSha256 &&
                  old.variant.width === entry.variant.width && old.variant.height === entry.variant.height) {
                entries.set(id, old);
              }
            }
          }
          // Nothing observable changed: same ids and every entry is the very same
          // object (reused above, or an identical reference). Keep the previous
          // state so the planet scene is not re-rendered for no reason. Any new,
          // removed or replaced entry (new URL/token/expiry/hash/size) still
          // produces a new state.
          if (previous?.ids === ids && previous.entries.size === entries.size) {
            let unchanged = true;
            for (const [id, entry] of entries) {
              if (previous.entries.get(id) !== entry) {
                unchanged = false;
                break;
              }
            }
            if (unchanged) return previous;
          }
          return { ids, entries };
        });
      } catch {
        if (!disposed && request === controller) {
          setManifest(previous =>
            previous?.ids === ids && previous.entries === EMPTY ? previous : { ids, entries: EMPTY });
        }
      } finally {
        clearTimeout(timeout);
        if (!disposed && request === controller && !document.hidden) {
          timer = setTimeout(() => void refresh(), REFRESH_MS);
        }
      }
    };
    const revalidate = () => {
      request?.abort();
      request = undefined;
      clearTimeout(timer);
      setManifest({ ids, entries: EMPTY });
      if (!document.hidden) void refresh();
    };
    if (!document.hidden) void refresh();
    document.addEventListener("visibilitychange", revalidate);
    window.addEventListener("pageshow", revalidate);
    return () => {
      disposed = true;
      request?.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", revalidate);
      window.removeEventListener("pageshow", revalidate);
    };
  }, [ids, enabled]);

  return enabled ? (manifest?.ids === ids ? manifest.entries : EMPTY) : undefined;
}
