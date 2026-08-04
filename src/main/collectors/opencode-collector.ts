import { readFile, access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import initSqlJs, { type Database } from "sql.js";
import type { UsageEvent } from "../core/usage-store";

const DB_PATH = join(homedir(), ".local", "share", "opencode", "opencode.db");

export async function collectOpenCode(): Promise<UsageEvent[]> {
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
  cost: number;
  tokens_input: number;
  tokens_output: number;
  tokens_reasoning: number;
  tokens_cache_read: number;
  time_created: number;
}

function querySessions(db: Database): Row[] {
  try {
    const stmt = db.prepare(`
      SELECT model, cost, tokens_input, tokens_output, tokens_reasoning,
             tokens_cache_read, time_created
      FROM session WHERE model IS NOT NULL
      ORDER BY time_created ASC
    `);
    const rows: Row[] = [];
    while (stmt.step()) {
      const r = stmt.getAsObject() as Record<string, unknown>;
      rows.push({
        model: String(r.model ?? ""),
        cost: Number(r.cost ?? 0),
        tokens_input: Number(r.tokens_input ?? 0),
        tokens_output: Number(r.tokens_output ?? 0),
        tokens_reasoning: Number(r.tokens_reasoning ?? 0),
        tokens_cache_read: Number(r.tokens_cache_read ?? 0),
        time_created: Number(r.time_created ?? 0)
      });
    }
    stmt.free();
    return rows;
  } catch {
    return [];
  }
}

function normalizeRow(row: Row): UsageEvent {
  const prompt = row.tokens_input;
  const completion = row.tokens_output + row.tokens_reasoning;
  const cache = Math.min(row.tokens_cache_read, prompt);

  // Parse model JSON if needed
  let modelName = row.model;
  try {
    const parsed = JSON.parse(row.model) as Record<string, unknown>;
    if (typeof parsed.id === "string" && parsed.id) modelName = parsed.id;
    else if (typeof parsed.provider === "string" && parsed.provider) modelName = parsed.provider;
  } catch {
    // model is plain string
  }

  return {
    id: `opencode-${row.time_created}-${modelName}`,
    timestamp: row.time_created ? new Date(row.time_created * 1000).toISOString() : new Date().toISOString(),
    model: modelName,
    apiKeyFingerprint: "opencode",
    statusCode: 200,
    durationMs: 0,
    usage: {
      promptTokens: prompt,
      completionTokens: completion,
      totalTokens: prompt + completion,
      promptCacheHitTokens: cache,
      promptCacheMissTokens: Math.max(prompt - cache, 0)
    },
    cost: {
      model: modelName,
      currency: "CNY",
      costCny: 0,
      costUsd: row.cost
    }
  };
}
