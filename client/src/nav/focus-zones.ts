import { createContext, use, useEffect } from 'react';

export type ZoneName = 'sidebar' | 'content';

export interface Zone {
  // Moves focus into the zone. Returns false when the zone has nothing to focus yet.
  focus(): boolean;
}

// Moves focus between the screen's big areas and remembers where focus was inside each screen,
// so Right from the sidebar and reopening a category land back on the same item.
export class FocusZones {
  private zones = new Map<ZoneName, Zone>();
  private memory = new Map<string, string>();
  private pending: { name: ZoneName; from: Element | null } | null = null;

  register(name: ZoneName, zone: Zone): () => void {
    this.zones.set(name, zone);
    // A zone that mounts after it was asked for (data still loading) takes focus then,
    // unless focus moved on in the meantime.
    const pending = this.pending;
    if (pending?.name === name && document.activeElement === pending.from) {
      this.pending = null;
      zone.focus();
    }
    return () => {
      if (this.zones.get(name) === zone) {
        this.zones.delete(name);
      }
    };
  }

  focus(name: ZoneName): boolean {
    this.pending = null;
    return this.zones.get(name)?.focus() ?? false;
  }

  // Focuses the next zone to register under `name`, like a screen whose data is still loading.
  request(name: ZoneName): void {
    this.pending = { name, from: document.activeElement };
  }

  remember(scope: string, key: string): void {
    this.memory.set(scope, key);
  }

  recall(scope: string): string | undefined {
    return this.memory.get(scope);
  }
}

export const FocusZonesContext = createContext<FocusZones | null>(null);

export function useFocusZones(): FocusZones {
  const zones = use(FocusZonesContext);
  if (!zones) {
    throw new Error('useFocusZones needs a FocusZonesContext provider');
  }
  return zones;
}

export function useZone(name: ZoneName, zone: Zone | null): void {
  const zones = useFocusZones();
  useEffect(() => (zone ? zones.register(name, zone) : undefined), [zones, name, zone]);
}
