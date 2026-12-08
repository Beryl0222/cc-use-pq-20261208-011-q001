import { createHash } from "node:crypto";
import { open, readFile, truncate } from "node:fs/promises";
import { join } from "node:path";
import { interpret, matchesHeader } from "../register/intake.js";
import { isId } from "../register/registry.js";
import type { Registry, Source } from "../register/registry.js";
import { CsvParser } from "../tabular/csv.js";
import type { CsvEvent } from "../tabular/csv.js";
import { Sha256 } from "./sha256.js";
import { writeSynced } from "./documents.js";
import type { Documents } from "./documents.js";
import { isDigest, RequestError } from "./contracts.js";
import type {
  DocumentId, IndexedRow, IntakeLimits, Manifest, RejectedSegment,
  Segment, UploadReceipt, UploadState,
} from "./contracts.js";

export interface SegmentRequest {
  /** The confirmed segment version this segment continues from. */
  previous: string;
  /** Declared SHA-256 of this segment's bytes; verified when present. */
  digest?: string;
  /** True when this segment ends the package. */
  end?: boolean;
  seq: number;
}

export interface SegmentResult {
  replay: boolean;
  receipt: UploadReceipt;
  manifest?: Manifest;
}

const PROBLEMS = new Set([
  "missing_header", "incorrect_header", "record_too_large", "too_many_fields",
  "invalid_utf8", "unexpected_quote", "after_quote", "expected_crlf",
  "unterminated_quote", "truncated_record",
]);
const REASONS = ["version_mismatch", "digest_mismatch", "duplicate_conflict", "upload_closed"] as const;
export const MAX_SEGMENTS = 65536;
const MAX_REJECTIONS = 256;

export function isVersion(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function checkUploadName(value: string): string {
  if (!isId(value)) throw new RequestError(400, "upload_id", "收件编号无效");
  return value;
}

export function uploadFile(source: string, upload: string): string {
  return `${checkUploadName(source)}.${checkUploadName(upload)}`;
}

export function startVersion(source: string, upload: string): string {
  return createHash("sha256").update(JSON.stringify({ kind: "upload", source, upload })).digest("hex");
}

function nextVersion(previous: string, offset: number, length: number, digest: string): string {
  return createHash("sha256")
    .update(JSON.stringify({ previous, offset, length, digest }))
    .digest("hex");
}

export function receiptFor(state: UploadState): UploadReceipt {
  return {
    schema: 1,
    source: state.source,
    upload: state.upload,
    status: state.status,
    confirmed: { offset: state.offset, version: state.version },
    segments: state.segments.map(segment => ({ ...segment })),
    rejected: state.rejected.map(segment => ({ ...segment })),
    total: state.total,
    updatedAt: state.updatedAt,
    problem: state.problem,
    document: state.document === null ? null : { ...state.document },
    recoveredBytes: 0,
  };
}

function checkStored(value: unknown): UploadState {
  const state = value as UploadState;
  const documentOk = state?.document === null ||
    (typeof state?.document === "object" && state.document !== null &&
      isId(state.document.source) && isDigest(state.document.digest));
  if (!state || typeof state !== "object" || state.schema !== 1 ||
      !["receiving", "indexed", "quarantined"].includes(state.status) ||
      !isId(state.source) || !isId(state.upload) || !isVersion(state.version) ||
      !Number.isSafeInteger(state.offset) || state.offset < 0 ||
      !Number.isSafeInteger(state.indexBytes) || state.indexBytes < 0 ||
      !Array.isArray(state.segments) || !Array.isArray(state.rejected) ||
      (state.total !== null && (!Number.isSafeInteger(state.total) || state.total < 0)) ||
      (state.total !== null && state.offset > state.total) ||
      (state.problem !== null && !PROBLEMS.has(state.problem)) ||
      typeof state.updatedAt !== "string" || !state.parser || !state.hash || !state.counts ||
      !documentOk ||
      !state.segments.every(segment => isVersion(segment.version) &&
        isVersion(segment.previous) && isDigest(segment.digest)) ||
      !state.rejected.every(segment => REASONS.includes(segment.reason))) {
    throw new Error("收件进度损坏");
  }
  return state;
}

async function appendFile(path: string, content: Buffer): Promise<void> {
  const handle = await open(path, "a", 0o600);
  try {
    await handle.write(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readSpan(path: string, start: number, end: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const bytes = Buffer.allocUnsafe(end - start);
    let offset = 0;
    while (offset < bytes.length) {
      const part = await handle.read(bytes, offset, bytes.length - offset, start + offset);
      if (part.bytesRead === 0) throw new Error("原档长度与索引不符");
      offset += part.bytesRead;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

async function collect(body: AsyncIterable<Uint8Array>, limit: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of body) {
    if (chunk.byteLength > limit - bytes) throw new RequestError(413, "upload_limit", "材料包超过接收字节上限");
    const part = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    bytes += part.byteLength;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/**
 * An upload directory.  Recovery reads only its small state file: the parser
 * progress, digest, index length and confirmed offset are all durable, so no
 * confirmed original byte is re-read (0 bytes, well inside 1 MiB).
 */
export class UploadStore {
  readonly directory: string;
  readonly receiptPath: string;
  readonly statePath: string;
  readonly originalPath: string;
  readonly indexPath: string;

  constructor(
    readonly documents: Documents,
    readonly name: string,
  ) {
    this.directory = documents.uploadPath(name);
    this.receiptPath = documents.receiptPath(name);
    this.statePath = join(this.directory, "state.json");
    this.originalPath = join(this.directory, "original.csv");
    this.indexPath = join(this.directory, "index.ndjson");
  }

  async create(): Promise<void> {
    await this.documents.createUploadDirectory(this.directory);
    await appendFile(this.originalPath, Buffer.alloc(0));
    await appendFile(this.indexPath, Buffer.alloc(0));
  }

  async exists(): Promise<boolean> {
    try {
      await readFile(this.statePath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  /** Null when the upload has no live state (never created, or already sealed). */
  async load(registry: Registry): Promise<UploadState | null> {
    let raw: string;
    try {
      raw = await readFile(this.statePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const state = checkStored(JSON.parse(raw));
    if (state.registry !== registry.fingerprint) {
      throw new RequestError(422, "upload_registry", "收件使用了另一份站点登记");
    }
    if (`${state.source}.${state.upload}` !== this.name) {
      throw new Error("收件进度与收件编号不匹配");
    }
    // Bytes past the last commit are leftovers of an interrupted write; they
    // are never parsed, so drop them rather than trusting them.
    await truncate(this.originalPath, state.offset).catch(() => undefined);
    await truncate(this.indexPath, state.indexBytes).catch(() => undefined);
    return state;
  }

  async save(state: UploadState): Promise<void> {
    await writeSynced(this.statePath, JSON.stringify(state));
    await this.documents.writeUploadReceipt(this.name, receiptFor(state));
  }

  async publish(manifest: Manifest): Promise<boolean> {
    return this.documents.publishUpload(this.directory, manifest);
  }
}

/**
 * Applies one segment to a stored upload.  The parser and digest advance
 * against the durable checkpoint, so no confirmed byte is parsed twice; only
 * after the original and index are flushed does the confirmed position move.
 */
export async function appendSegment(
  store: UploadStore,
  state: UploadState,
  source: Source,
  registry: Registry,
  limits: IntakeLimits,
  request: SegmentRequest,
  body: AsyncIterable<Uint8Array>,
): Promise<SegmentResult> {
  if (!Number.isSafeInteger(request.seq) || request.seq < 1) {
    throw new RequestError(400, "segment_number", "段序号应为正整数");
  }
  if (!isVersion(request.previous)) {
    throw new RequestError(400, "segment_version", "续传位置应为完整段版本");
  }
  if (state.status !== "receiving") {
    throw new RequestError(409, "upload_closed", "该收件已封包，确认位置不再推进");
  }
  if (state.segments.length >= MAX_SEGMENTS) {
    throw new RequestError(422, "segment_limit", "收件分段数量超过上限");
  }

  const prefix = startVersion(state.source, state.upload);
  const confirmed = state.segments.find(segment => segment.version === request.previous);
  if (request.previous !== prefix && !confirmed) {
    // An unrecognized version is isolated: recorded, no byte confirmed.
    await refuse(store, state, {
      seq: request.seq, offset: null, length: 0, digest: "",
      version: request.previous, reason: "version_mismatch",
    });
    throw new RequestError(409, "version_mismatch", "续传位置不是已确认的段版本");
  }

  // A segment number that is already confirmed can only be a replay.  It is
  // acknowledged once and never becomes a second source record.
  const already = request.seq <= state.segments.length ? state.segments[request.seq - 1] : undefined;
  if (already) {
    const bytes = await collect(body, limits.uploadBytes);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const expectedPrevious = request.seq === 1 ? prefix : state.segments[request.seq - 2]!.version;
    if (already.previous === expectedPrevious && already.previous === request.previous &&
        already.length === bytes.byteLength && already.digest === digest &&
        (request.digest === undefined || request.digest === digest)) {
      return { replay: true, receipt: receiptFor(state) };
    }
    await refuse(store, state, {
      seq: request.seq, offset: already.offset, length: bytes.byteLength,
      digest, version: request.previous, reason: "duplicate_conflict",
    });
    throw new RequestError(409, "duplicate_conflict", "同一段序号重发时内容不同");
  }

  // Only the live confirmed version may start a new segment.
  if (request.previous !== state.version || request.seq !== state.segments.length + 1) {
    await refuse(store, state, {
      seq: request.seq, offset: state.offset, length: 0, digest: "",
      version: request.previous, reason: "version_mismatch",
    });
    throw new RequestError(409, "version_mismatch", "续传段没有接在已确认位置上");
  }

  const bytes = await collect(body, limits.uploadBytes - state.offset);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (request.digest !== undefined && request.digest !== digest) {
    await refuse(store, state, {
      seq: request.seq, offset: state.offset, length: bytes.byteLength,
      digest, version: request.previous, reason: "digest_mismatch",
    });
    throw new RequestError(409, "segment_digest", "段内容的摘要与声明不符");
  }
  if (state.total !== null && state.offset + bytes.byteLength > state.total) {
    throw new RequestError(413, "upload_limit", "分段超过声明的总长度");
  }

  // Review the segment before it is confirmed: the same admission rules and
  // the same span computation as a whole upload, continued from durable state.
  const parser = CsvParser.restore(state.parser, limits);
  const hasher = Sha256.restore(state.hash);
  const counts = { ...state.counts };
  const rows: IndexedRow[] = [];
  let problem = state.problem;
  for (const event of parser.push(bytes)) {
    if (problem !== null) break;
    const row = classify(event, source, registry, state);
    rows.push(row);
    if (state.problem !== null) problem = state.problem;
  }
  hasher.update(bytes);

  const version = nextVersion(state.version, state.offset, bytes.byteLength, digest);
  const segment: Segment = {
    seq: request.seq, offset: state.offset, length: bytes.byteLength,
    digest, previous: state.version, version,
  };
  const indexLines = Buffer.from(rows.map(row => JSON.stringify(row) + "\n").join(""));
  await appendFile(store.originalPath, bytes);
  await appendFile(store.indexPath, indexLines);
  state.offset += bytes.byteLength;
  state.indexBytes += indexLines.byteLength;
  state.version = version;
  state.parser = parser.checkpoint();
  state.hash = hasher.snapshot();
  state.counts = counts;
  state.problem = problem;
  state.segments.push(segment);
  state.updatedAt = new Date().toISOString();
  await store.save(state);

  if (request.end === true || (state.total !== null && state.offset === state.total)) {
    return closeUpload(store, state, limits);
  }
  return { replay: false, receipt: receiptFor(state) };
}

/**
 * Closes a package whose bytes are all in, judging the finish-of-file state.
 * A truncation, an unterminated quote or a missing header quarantines it,
 * exactly as a whole upload would be.
 */
export async function closeUpload(
  store: UploadStore,
  state: UploadState,
  limits: IntakeLimits,
): Promise<SegmentResult> {
  if (state.status !== "receiving") return { replay: true, receipt: receiptFor(state) };
  const parser = CsvParser.restore(state.parser, limits);
  const fault = parser.finish();
  if (fault) {
    const lines = Buffer.from(JSON.stringify(fault) + "\n");
    await appendFile(store.indexPath, lines);
    state.indexBytes += lines.byteLength;
    state.counts.indexed++;
    state.problem = fault.code;
    state.parser = parser.checkpoint();
  } else if (state.counts.indexed === 0) {
    state.problem = "missing_header";
  }
  state.updatedAt = new Date().toISOString();
  await store.save(state);
  return seal(store, state);
}

/** Reads a row's original bytes from an upload, sealed or still receiving. */
export async function uploadOriginal(
  store: UploadStore,
  state: UploadState | null,
  document: DocumentId | null,
  index: number,
  expected?: { start: number; end: number },
): Promise<{ span: { start: number; end: number }; bytes: Buffer }> {
  if (state === null || state.status !== "receiving") {
    if (!document) throw new RequestError(404, "upload_missing", "会找到该收件记录");
    return store.documents.original(document, index, expected);
  }
  const text = await readFile(store.indexPath, "utf8");
  for (const line of text.split("\n")) {
    if (!line) continue;
    const row = JSON.parse(line) as IndexedRow;
    if (row.index !== index) continue;
    const span = row.span;
    if (expected && (span.start !== expected.start || span.end !== expected.end)) {
      throw new RequestError(409, "span_mismatch", "原档索引的字节范围与请求不符");
    }
    if (span.start < 0 || span.end > state.offset || span.start >= span.end) {
      throw new Error("收件索引范围损坏");
    }
    return { span, bytes: await readSpan(store.originalPath, span.start, span.end) };
  }
  throw new RequestError(404, "row_missing", "没有对应的收件索引记录");
}

export async function uploadRows(
  store: UploadStore,
  state: UploadState | null,
  document: DocumentId | null,
  after: number,
  limit: number,
): Promise<{ rows: IndexedRow[]; next: number | null }> {
  if (state === null || state.status !== "receiving") {
    if (!document) throw new RequestError(404, "upload_missing", "未找到该收件记录");
    return store.documents.page(document, after, limit);
  }
  const rows: IndexedRow[] = [];
  const text = await readFile(store.indexPath, "utf8");
  for (const line of text.split("\n")) {
    if (!line) continue;
    const row = JSON.parse(line) as IndexedRow;
    if (row.index <= after) continue;
    if (rows.length === limit) return { rows, next: rows.at(-1)!.index };
    rows.push(row);
  }
  return { rows, next: null };
}

function classify(event: CsvEvent, source: Source, registry: Registry, state: UploadState): IndexedRow {
  if (event.kind === "fault") {
    state.problem = event.code;
    return event;
  }
  if (event.index === 1) {
    const matches = matchesHeader(event.fields);
    if (!matches) state.problem = "incorrect_header";
    return { kind: "header", index: event.index, span: event.span, matches };
  }
  return interpret(event, source, registry);
}

async function refuse(store: UploadStore, state: UploadState, segment: RejectedSegment): Promise<void> {
  if (state.rejected.length >= MAX_REJECTIONS) state.rejected.shift();
  state.rejected.push(segment);
  state.updatedAt = new Date().toISOString();
  await store.save(state);
}

async function seal(store: UploadStore, state: UploadState): Promise<SegmentResult> {
  const digest = Sha256.restore(state.hash).digest();
  const manifest: Manifest = {
    source: state.source,
    digest,
    schema: 1,
    registry: state.registry,
    bytes: state.offset,
    status: "indexed",
    counts: state.counts,
    ...(state.problem !== null ? { status: "quarantined" as const, problem: state.problem as Manifest["problem"] } : {}),
  };
  const published = await store.publish(manifest);
  state.status = manifest.status;
  state.document = { source: manifest.source, digest: manifest.digest };
  state.updatedAt = new Date().toISOString();
  if (published) {
    // The data directory moved into the catalog; the receipt stays behind.
    await store.documents.writeUploadReceipt(store.name, receiptFor(state));
    return { replay: false, receipt: receiptFor(state), manifest };
  }
  const existing = await store.documents.manifest({ source: manifest.source, digest: manifest.digest });
  state.document = { source: existing.source, digest: existing.digest };
  state.status = existing.status;
  state.problem = existing.problem ?? null;
  await store.documents.writeUploadReceipt(store.name, receiptFor(state));
  return { replay: true, receipt: receiptFor(state), manifest: existing };
}
