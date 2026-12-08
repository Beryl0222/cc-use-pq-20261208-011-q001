import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Registry } from "../register/registry.js";
import { RequestError } from "./contracts.js";
import type { DocumentId, IndexedRow } from "./contracts.js";
import { Ledger } from "./receive.js";

interface IndexMeasure {
  fingerprint: string;
  records: number;
  covered: number;
  widest: number;
  origins: Record<string, number>;
}

async function indexMeasure(ledger: Ledger, id: DocumentId): Promise<IndexMeasure> {
  const manifest = await ledger.documents.manifest(id);
  const hash = createHash("sha256");
  const origins: Record<string, number> = Object.create(null);
  let records = 0;
  let covered = 0;
  let widest = 0;
  for await (const row of ledger.documents.rows(id)) {
    if (row.index !== ++records || row.span.start !== covered ||
      row.span.end < row.span.start || row.span.end > manifest.bytes) {
      throw new RequestError(422, "index_ranges", "归档记录的范围不连续或越界");
    }
    covered = row.span.end;
    widest = Math.max(widest, row.span.end - row.span.start);
    origins[row.kind] = (origins[row.kind] ?? 0) + 1;
    const serialized = JSON.stringify(row);
    hash.update(serialized);
    hash.update("\n");
  }
  if (records !== manifest.counts.indexed ||
      (manifest.status === "indexed" && covered !== manifest.bytes)) {
    throw new RequestError(422, "index_size", "归档索引与已登记的材料长度不符");
  }
  return { fingerprint: hash.digest("hex"), records, covered, widest, origins };
}

export async function describeDocument(ledger: Ledger, id: DocumentId) {
  const manifest = await ledger.documents.manifest(id);
  const info = await indexMeasure(ledger, id);
  return {
    manifest,
    index: info,
    bytesAfterIndex: manifest.bytes - info.covered,
  };
}

interface CompareOptions {
  widths: number[];
  file: string;
  source: string;
}

interface Trial {
  width: number;
  digest: string;
  status: string;
  problem: string | null;
  index: IndexMeasure;
}

function equalTrial(first: Trial, second: Trial): boolean {
  return first.digest === second.digest && first.status === second.status &&
    first.problem === second.problem && first.index.fingerprint === second.index.fingerprint;
}

function checkWidths(widths: number[]): void {
  if (widths.length < 2 || widths.length > 6 || new Set(widths).size !== widths.length ||
      widths.some(width => !Number.isInteger(width) || width < 1 || width > 1024 * 1024)) {
    throw new RequestError(400, "chunk_sizes", "请选择 2 到 6 个不同的读取宽度");
  }
}

export async function compareChunks(registry: Registry, options: CompareOptions) {
  checkWidths(options.widths);
  if (!(await stat(options.file)).isFile()) {
    throw new RequestError(400, "not_file", "复核材料应为普通文件");
  }
  const working = await mkdtemp(join(tmpdir(), "handover-check-"));
  const trials: Trial[] = [];
  try {
    for (const width of options.widths) {
      const ledger = new Ledger(registry, join(working, String(width)));
      await ledger.initialize();
      const file = createReadStream(options.file, { highWaterMark: width });
      const { manifest } = await ledger.ingest(options.source, file);
      trials.push({
        width,
        digest: manifest.digest,
        status: manifest.status,
        problem: manifest.problem ?? null,
        index: await indexMeasure(ledger, manifest),
      });
    }
  } finally {
    await rm(working, { recursive: true, force: true });
  }
  const baseline = trials[0]!;
  return {
    source: options.source,
    stable: trials.every(trial => equalTrial(baseline, trial)),
    changedAt: trials.filter(trial => !equalTrial(baseline, trial)).map(trial => trial.width),
    trials,
  };
}

export function summarizeEntries(rows: IndexedRow[]) {
  const rejected = new Map<string, number>();
  let admitted = 0;
  for (const entry of rows) {
    if (entry.kind === "admitted") admitted++;
    if (entry.kind === "rejected") rejected.set(entry.code, (rejected.get(entry.code) ?? 0) + 1);
  }
  return {
    admitted,
    rejected: Object.fromEntries([...rejected].sort(([a], [b]) => a.localeCompare(b, "en"))),
  };
}
