"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import { fetchObjects } from "@/lib/api";
import type { Bounds, ObjectType, ObjectGeoJson } from "@/lib/types";
import { DEFAULT_LIMIT } from "@/lib/constants";

interface UseObjectsOptions {
  minHeight: number;
  excludeObjectTypes: ObjectType[];
}

type Center = { latitude: number; longitude: number };

// A search started before the map reaches the view it is for.
interface Prefetch {
  filters: string;
  bounds: Bounds;
  controller: AbortController;
  result: Promise<ObjectGeoJson>;
}

// Bounds computed ahead of an animation can differ from where it ends in the
// last floating-point digits; 1e-6° is about 10 cm.
const BOUNDS_EPSILON = 1e-6;

function sameBounds(a: Bounds, b: Bounds) {
  return (
    Math.abs(a.sw.latitude - b.sw.latitude) < BOUNDS_EPSILON &&
    Math.abs(a.sw.longitude - b.sw.longitude) < BOUNDS_EPSILON &&
    Math.abs(a.ne.latitude - b.ne.latitude) < BOUNDS_EPSILON &&
    Math.abs(a.ne.longitude - b.ne.longitude) < BOUNDS_EPSILON
  );
}

export function useObjects({ minHeight, excludeObjectTypes }: UseObjectsOptions) {
  const [data, setData] = useState<ObjectGeoJson | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const prefetchRef = useRef<Prefetch | null>(null);
  const filters = `${minHeight}|${excludeObjectTypes.join(",")}`;

  const query = useCallback(
    (bounds: Bounds, center: Center | undefined, signal: AbortSignal) =>
      fetchObjects(
        {
          bounds,
          center,
          minHeight,
          excludeObjectTypes:
            excludeObjectTypes.length > 0 ? excludeObjectTypes : undefined,
          limit: DEFAULT_LIMIT,
        },
        signal
      ),
    [minHeight, excludeObjectTypes]
  );

  // Starts the search for a view the map is animating to, so its result is
  // ready when the map arrives. The next fetch() for the same view uses it.
  const prefetch = useCallback(
    (bounds: Bounds, center?: Center) => {
      prefetchRef.current?.controller.abort();
      const controller = new AbortController();
      const result = query(bounds, center, controller.signal);
      result.catch(() => undefined);
      prefetchRef.current = { filters, bounds, controller, result };
    },
    [query, filters]
  );

  const fetch = useCallback(
    (
      bounds: Bounds,
      center?: Center,
      // Map moves are debounced; the initial search is not.
      immediate = false
    ) => {
      abortRef.current?.abort();
      clearTimeout(debounceRef.current ?? undefined);
      debounceRef.current = null;

      const pending = prefetchRef.current;
      prefetchRef.current = null;
      const reuse = pending && pending.filters === filters && sameBounds(pending.bounds, bounds) ? pending : null;
      if (pending && !reuse) pending.controller.abort();

      const run = async () => {
        const controller = reuse?.controller ?? new AbortController();
        abortRef.current = controller;

        setStatus("loading");
        try {
          const result = await (reuse?.result ?? query(bounds, center, controller.signal));
          if (!controller.signal.aborted) {
            setData(result);
            setStatus("ready");
          }
        } catch {
          if (!controller.signal.aborted) {
            setStatus("error");
          }
        }
      };
      // A prefetched view is where the map came to rest, so nothing to coalesce.
      if (immediate || reuse) void run();
      else debounceRef.current = setTimeout(run, 300);
    },
    [query, filters]
  );

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      clearTimeout(debounceRef.current ?? undefined);
      abortRef.current?.abort();
      prefetchRef.current?.controller.abort();
    };
  }, []);

  return { data, loading: status === "loading", error: status === "error", fetch, prefetch };
}
