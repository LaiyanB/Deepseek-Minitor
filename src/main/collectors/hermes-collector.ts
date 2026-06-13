import { readFile, access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import initSqlJs, { type Database } from "sql.js";
import type { UsageEvent } from "../core/usage-store";

const DB_PATH = join(
  process.env["LOCALAPPDATA"] ?? join(homedir(), "AppData", "Local"),
  "hermes",
  "state.db"
);

export async function collectHermes(): Promise<UsageEvent[]> {
  try {
    await access(DB_PATH);
  } catch {
    return [];
  }

  const SQL = await initSqlJs();
  const buffer = await readFile(DB_PATH);
  const db = new SQL.Database(buffer);

  try {
    const rows = querySessions(db);
    return rows.map(normalizeRow);
  } finally {
    db.close();
  }
}

interface Row {
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  reasoning_tokens: number;
  estimated_cost_usd: number;
  actual_cost_usd: number;
  billing_provider: string;
  billing_mode: string;
  started_at: number;
}

function querySessions(db: Database): Row[] {
  try {
    const stmt = db.prepare(`
      SELECT model, input_tokens, output_tokens, cache_read_tokens,
             reasoning_tokens, estimated_cost_usd, actual_cost_usd,
             billing_provider, billing_mode, started_at
      FROM sessions WHERE model IS NOT NULL
    `);
    const rows: Row[] = [];
    while (stmt.step()) {
      const r = stmt.getAsObject() as Record<string, unknown>;
      rows.push({
        model: String(r.model ?? ""),
        input_tokens: Number(r.input_tokens ?? 0),
        output_tokens: Number(r.output_tokens ?? 0),
        cache_read_tokens: Number(r.cache_read_tokens ?? 0),
        reasoning_tokens: Number(r.reasoning_tokens ?? 0),
        estimated_cost_usd: Number(r.estimated_cost_usd ?? 0),
        actual_cost_usd: Number(r.actual_cost_usd ?? 0),
        billing_provider: String(r.billing_provider ?? ""),
        billing_mode: String(r.billing_mode ?? ""),
        started_at: Number(r.started_at ?? 0)
      });
    }
    stmt.free();
    return rows;
  } catch {
    return [];
  }
}

function normalizeRow(row: Row): UsageEvent {
  const prompt = row.input_tokens;
  const completion = row.output_tokens + row.reasoning_tokens;
  const cache = Math.min(row.cache_read_tokens, prompt);

  const costUsd = calcCost(row.model, prompt, completion, cache);

  return {
    id: `hermes-${row.model}-${Math.random().toString(36).slice(2, 10)}`,
    timestamp: row.started_at ? new Date(row.started_at * 1000).toISOString() : new Date().toISOString(),
    model: row.model,
    apiKeyFingerprint: "hermes",
    statusCode: 200,
    durationMs: 0,
    usage: {
      promptTokens: prompt,
      completionTokens: completion,
      totalTokens: prompt + completion,
      promptCacheHitTokens: cache,
      promptCacheMissTokens: Math.max(prompt - cache, 0)
    },
    cost: { model: row.model, currency: "CNY", costCny: costUsd * 7.14, costUsd }
  };
}

function calcCost(model: string, prompt: number, completion: number, cache: number): number {
  const m = model.toLowerCase();
  // Cache cannot exceed total prompt tokens
  const cappedCache = Math.min(cache, prompt);
  if (m.includes("mimo")) {
    if (m.includes("pro")) {
      return (prompt - cappedCache) / 1e6 * 0.435 + cappedCache / 1e6 * 0.0036 + completion / 1e6 * 0.87;
    }
    return (prompt - cappedCache) / 1e6 * 0.14 + cappedCache / 1e6 * 0.0028 + completion / 1e6 * 0.28;
  }
  return (prompt - cappedCache) / 1e6 * 0.435 + cappedCache / 1e6 * 0.003625 + completion / 1e6 * 0.87;
}
