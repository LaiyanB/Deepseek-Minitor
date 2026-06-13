import { readFile, readdir, access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UsageEvent } from "../core/usage-store";
import { calculateUsageCost, createDefaultPricing, type UsageSnapshot } from "../core/pricing";

const OLD_USAGE_PATH = join(homedir(), ".reasonix", "usage.jsonl");
const TELEMETRY_BASE = join(process.env["APPDATA"] ?? join(homedir(), "AppData", "Roaming"), "reasonix", "projects");

async function walkTelemetryFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  async function walk(d: string) {
    try {
      const entries = await readdir(d, { withFileTypes: true });
      for (const e of entries) {
        const p = join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.name.endsWith(".telemetry.json")) results.push(p);
      }
    } catch {
      // skip inaccessible dirs
    }
  }
  await walk(dir);
  return results;
}

export async function collectReasonix(): Promise<UsageEvent[]> {
  const events: UsageEvent[] = [];
  const seenSessions = new Set<string>();
  const pricing = createDefaultPricing();

  // 1) Old usage.jsonl (pre-v1.6.0, per-call granularity)
  try {
    await access(OLD_USAGE_PATH);
    const raw = await readFile(OLD_USAGE_PATH, "utf8");
    for (const line of raw.trim().split(/\r?\n/).filter(Boolean)) {
      try {
        const r = JSON.parse(line) as Record<string, unknown>;
        events.push(makeEvent(String(r.id ?? `reasonix-${r.ts}`), r, pricing));
        seenSessions.add(String(r.session ?? ""));
      } catch {
        // skip malformed
      }
    }
  } catch {
    // no old usage file
  }

  // 2) New telemetry files (v1.6.0+, per-session aggregates)
  try {
    const files = await walkTelemetryFiles(TELEMETRY_BASE);
    for (const file of files) {
      try {
        const raw = await readFile(file, "utf8");
        const j = JSON.parse(raw) as { usage?: { promptTokens?: number; completionTokens?: number; cacheHitTokens?: number; cacheMissTokens?: number } };
        if (!j.usage?.promptTokens && !j.usage?.completionTokens) continue;

        // Extract session ID and model from filename
        // e.g. "20260613-032805.314846800-deepseek-v4-flash.jsonl.telemetry.json"
        const base = file.replace(/\.telemetry\.json$/, "").replace(/\.jsonl$/, "");
        const sessionId = base.split(/[/\\]/).pop() ?? base;
        const modelMatch = sessionId.match(/-(deepseek|mimo)[\w.-]+$/);
        const model = modelMatch ? modelMatch[0].replace(/^-/, "") : "deepseek-v4-flash";

        // Dedup: skip if already imported from old usage.jsonl
        const dedupKey = `telemetry-${sessionId}`;
        if (seenSessions.has(sessionId) || seenSessions.has(dedupKey)) continue;
        seenSessions.add(dedupKey);

        const prompt = j.usage.promptTokens ?? 0;
        const completion = j.usage.completionTokens ?? 0;
        const cacheHit = j.usage.cacheHitTokens ?? 0;
        const cacheMiss = j.usage.cacheMissTokens ?? Math.max(prompt - cacheHit, 0);

        const usage: UsageSnapshot = {
          promptTokens: prompt,
          completionTokens: completion,
          totalTokens: prompt + completion,
          promptCacheHitTokens: cacheHit,
          promptCacheMissTokens: cacheMiss
        };
        const cost = calculateUsageCost(model, usage, pricing);

        events.push({
          id: `reasonix-session-${sessionId}`,
          timestamp: extractTimestamp(sessionId),
          model,
          apiKeyFingerprint: "reasonix",
          statusCode: 200,
          durationMs: 0,
          usage,
          cost: cost ?? { model, currency: "CNY" as const, costCny: 0, costUsd: 0 }
        });
      } catch {
        // skip unparseable telemetry
      }
    }
  } catch {
    // no telemetry dirs
  }

  return events;
}

function makeEvent(id: string, r: Record<string, unknown>, pricing: ReturnType<typeof createDefaultPricing>): UsageEvent {
  const prompt = toNum(r.promptTokens);
  const completion = toNum(r.completionTokens);
  const usage: UsageSnapshot = {
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: prompt + completion,
    promptCacheHitTokens: toNum(r.cacheHitTokens),
    promptCacheMissTokens: toNum(r.cacheMissTokens)
  };
  const cost = calculateUsageCost(String(r.model ?? "deepseek-v4-flash"), usage, pricing);
  return {
    id,
    timestamp: typeof r.ts === "number" ? new Date(r.ts).toISOString() : String(r.ts ?? new Date().toISOString()),
    model: String(r.model ?? "unknown"),
    apiKeyFingerprint: "reasonix",
    statusCode: 200,
    durationMs: typeof r.durationMs === "number" ? r.durationMs : 0,
    usage,
    cost: cost ?? { model: String(r.model ?? "unknown"), currency: "CNY" as const, costCny: 0, costUsd: 0 }
  };
}

function extractTimestamp(sessionId: string): string {
  // sessionId format: "20260613-032805..." → "2026-06-13T03:28:05.000Z"
  const m = sessionId.match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/);
  if (m) {
    return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z`;
  }
  return new Date().toISOString();
}

function toNum(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
