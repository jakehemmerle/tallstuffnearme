"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import { fetchObjects } from "@/lib/api";
import type { Bounds, ObjectType, ObjectGeoJson } from "@/lib/types";
import { DEFAULT_LIMIT } from "@/lib/constants";

interface UseObjectsOptions {
  minHeight: number;
  excludeObjectTypes: ObjectType[];
}

export function useObjects({ minHeight, excludeObjectTypes }: UseObjectsOptions) {
  const [data, setData] = useState<ObjectGeoJson | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const fetch = useCallback(
    (
      bounds: Bounds,
      center?: { latitude: number; longitude: number },
      // Map moves are debounced; the initial search is not.
      immediate = false
    ) => {
      if (abortRef.current) abortRef.current.abort();
      clearTimeout(debounceRef.current ?? undefined);
      debounceRef.current = null;

      const run = async () => {
        const controller = new AbortController();
        abortRef.current = controller;

        setStatus("loading");
        try {
          const result = await fetchObjects(
            {
              bounds,
              center,
              minHeight,
              excludeObjectTypes:
                excludeObjectTypes.length > 0 ? excludeObjectTypes : undefined,
              limit: DEFAULT_LIMIT,
            },
            controller.signal
          );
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
      if (immediate) void run();
      else debounceRef.current = setTimeout(run, 300);
    },
    [minHeight, excludeObjectTypes]
  );

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      if (abortRef.current) abortRef.current.abort();
    };
  }, []);

  return { data, loading: status === "loading", error: status === "error", fetch };
}
