/**
 * The listing-safety rule both doors share (`decideArchival`): what a
 * listing may archive, park and unpark. Pure.
 */
export interface ArchivalPolicy {
  /** Absent for this long before archive; 0 archives at once. */
  readonly graceMs: number;
  /** The proportional brake: true refuses (pass `proportionalBrake(...).judge(...).wouldRefuse`). */
  readonly wouldRefuse: (a: { planned: number; held: number }) => boolean;
}

export interface HeldRef {
  readonly nativeId: string;
  readonly missingSince: string | null;
}

export type ArchivalDecision =
  | {
      readonly kind: "refused";
      readonly reason: "incomplete" | "empty" | "brake";
      readonly planned: number;
      readonly held: number;
    }
  | {
      readonly kind: "apply";
      readonly park: readonly string[];
      readonly unpark: readonly string[];
      readonly archive: readonly string[];
    };

/**
 * What a listing may remove. A listing that is not complete removes
 * nothing; an empty one is refused unless declared empty; a pass that would
 * archive more than the brake allows is refused whole, never narrowed. A
 * record absent for less than `graceMs` is parked (it may come back under
 * the same id), and unparked when listed again. Pure.
 */
export function decideArchival(
  held: readonly HeldRef[],
  listed: ReadonlySet<string>,
  a: {
    readonly complete: boolean;
    readonly declaredEmpty: boolean;
    readonly nowMs: number;
    readonly policy: ArchivalPolicy;
  },
): ArchivalDecision {
  if (!Number.isFinite(a.policy.graceMs) || a.policy.graceMs < 0) {
    throw new Error(`archival: graceMs must be a finite number >= 0, got ${a.policy.graceMs}`);
  }
  if (!Number.isFinite(a.nowMs)) throw new Error(`archival: nowMs must be finite, got ${a.nowMs}`);
  const absent = held.filter((h) => !listed.has(h.nativeId));
  if (!a.complete)
    return { kind: "refused", reason: "incomplete", planned: absent.length, held: held.length };
  if (listed.size === 0 && held.length > 0 && !a.declaredEmpty) {
    return { kind: "refused", reason: "empty", planned: absent.length, held: held.length };
  }
  const park: string[] = [];
  const unpark: string[] = [];
  const archive: string[] = [];
  for (const h of held) {
    if (listed.has(h.nativeId)) {
      if (h.missingSince !== null) unpark.push(h.nativeId);
    } else if (a.policy.graceMs === 0) {
      archive.push(h.nativeId);
    } else if (h.missingSince === null) {
      park.push(h.nativeId);
    } else if (a.nowMs - Date.parse(h.missingSince) >= a.policy.graceMs) {
      archive.push(h.nativeId);
    }
  }
  if (archive.length > 0 && a.policy.wouldRefuse({ planned: archive.length, held: held.length })) {
    return { kind: "refused", reason: "brake", planned: archive.length, held: held.length };
  }
  return { kind: "apply", park, unpark, archive };
}

export interface ReconcileCounts {
  readonly archived: number;
  readonly parked: number;
  readonly unparked: number;
}
