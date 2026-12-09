"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { formatObjectType } from "@/lib/constants";
import { ALL_OBJECT_TYPES, type ObjectType } from "@/lib/types";

interface FilterBarProps {
  excludeObjectTypes: ObjectType[];
  onToggleObjectType: (type: ObjectType) => void;
}

export function FilterBar({
  excludeObjectTypes,
  onToggleObjectType,
}: FilterBarProps) {
  const excludedSet = useMemo(() => new Set(excludeObjectTypes), [excludeObjectTypes]);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  // Close on a press outside the filter or on Escape, like a popover.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="absolute bottom-4 left-4 z-10 flex items-end gap-2">
      <button
        ref={triggerRef}
        type="button"
        data-testid="type-filter-button"
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((o) => !o)}
        className="rounded-lg border bg-background/90 px-3 py-2 text-sm font-medium shadow-lg backdrop-blur-sm hover:bg-accent"
      >
        Types
        {excludeObjectTypes.length > 0 && (
          <span className="ml-1 text-muted-foreground">
            (-{excludeObjectTypes.length})
          </span>
        )}
      </button>
      {open && (
        <div
          id={panelId}
          role="group"
          aria-label="Object types"
          className="absolute bottom-full left-0 z-50 mb-1 max-h-64 w-56 overflow-y-auto rounded-md border bg-popover p-2 text-popover-foreground shadow-md"
        >
          <div className="space-y-1">
            {ALL_OBJECT_TYPES.map((type) => (
              <label
                key={type}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm hover:bg-accent"
              >
                <input
                  type="checkbox"
                  className="size-4 shrink-0 cursor-pointer accent-primary"
                  checked={!excludedSet.has(type)}
                  onChange={() => onToggleObjectType(type)}
                />
                {formatObjectType(type)}
              </label>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
