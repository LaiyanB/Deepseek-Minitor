import type { UsageStoreLike } from "../core/usage-store";
import { collectReasonix } from "./reasonix-collector";
import { collectOpenCode } from "./opencode-collector";
import { collectHermes } from "./hermes-collector";

export interface CollectorStatus {
  reasonix: { available: boolean; count: number };
  opencode: { available: boolean; count: number };
  hermes: { available: boolean; count: number };
}

export async function runCollectors(store: UsageStoreLike): Promise<CollectorStatus> {
  const [reasonixEvents, opencodeEvents, hermesEvents] = await Promise.all([
    collectReasonix().catch(() => []),
    collectOpenCode().catch(() => []),
    collectHermes().catch(() => [])
  ]);

  for (const event of [...reasonixEvents, ...opencodeEvents, ...hermesEvents]) {
    await store.record(event);
  }

  return {
    reasonix: { available: reasonixEvents.length > 0, count: reasonixEvents.length },
    opencode: { available: opencodeEvents.length > 0, count: opencodeEvents.length },
    hermes: { available: hermesEvents.length > 0, count: hermesEvents.length }
  };
}

export async function getCollectorStatus(): Promise<CollectorStatus> {
  const [reasonixEvents, opencodeEvents, hermesEvents] = await Promise.all([
    collectReasonix().catch(() => []),
    collectOpenCode().catch(() => []),
    collectHermes().catch(() => [])
  ]);

  return {
    reasonix: { available: reasonixEvents.length > 0, count: reasonixEvents.length },
    opencode: { available: opencodeEvents.length > 0, count: opencodeEvents.length },
    hermes: { available: hermesEvents.length > 0, count: hermesEvents.length }
  };
}
