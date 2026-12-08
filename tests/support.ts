import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { HEADER } from "../src/register/intake.js";
import { readRegistry } from "../src/register/registry.js";
import { LIMITS } from "../src/ledger/contracts.js";
import type { IntakeLimits } from "../src/ledger/contracts.js";
import { Ledger } from "../src/ledger/receive.js";

export const STAGES = ["lift", "observe", "align", "weld"] as const;
const ACTORS = ["lin", "meng", "qiao", "ren"] as const;
const ROLES = ["recorder", "observer", "inspector", "reviewer"] as const;
export const TIMES = [
  "2026-11-30T08:01:00.000Z",
  "2026-11-30T08:02:00.000Z",
  "2026-11-30T08:03:00.000Z",
  "2026-11-30T08:04:00.000Z",
] as const;

export function fields(stage: 0 | 1 | 2 | 3, override: Partial<{
  id: string;
  shift: string;
  ticket: string;
  actor: string;
  role: string;
  at: string;
  finding: string;
  note: string;
}> = {}): string[] {
  return [
    override.id ?? `S-${stage}`,
    override.shift ?? "day",
    override.ticket ?? "T17",
    STAGES[stage],
    override.actor ?? ACTORS[stage],
    override.role ?? ROLES[stage],
    override.at ?? TIMES[stage],
    override.finding ?? "clear",
    override.note ?? "",
  ];
}

export function csvRow(fields: readonly string[], alwaysQuote = false): string {
  return fields.map(field =>
    alwaysQuote || /[",\r\n]/.test(field) ? '"' + field.replaceAll('"', '""') + '"' : field,
  ).join(",") + "\r\n";
}

export const csvHeader = csvRow(HEADER);

export function csv(rows: string[][], alwaysQuote = false): Buffer {
  return Buffer.from(csvHeader + rows.map(row => csvRow(row, alwaysQuote)).join(""));
}

export async function* chunks(data: Buffer, cuts: number[] = []): AsyncIterableIterator<Buffer> {
  let at = 0;
  for (const cut of cuts) {
    yield data.subarray(at, cut);
    at = cut;
  }
  yield data.subarray(at);
}

export function everyByte(bytes: Buffer): number[] {
  return Array.from({ length: Math.max(0, bytes.length - 1) }, (_, index) => index + 1);
}

export async function temporary(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "handover-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

export async function newLedger(t: TestContext, limits: Partial<IntakeLimits> = {}) {
  const root = await temporary(t);
  const registry = await readRegistry("fixtures/registry.json");
  const ledger = new Ledger(registry, root, { ...LIMITS, ...limits });
  await ledger.initialize();
  return { root, registry, ledger };
}

export async function fixtures() {
  const [field, desk] = await Promise.all([
    readFile("fixtures/field.csv"),
    readFile("fixtures/desk.csv"),
  ]);
  return { field, desk };
}
