import type { CsvFault, Span } from "../tabular/csv.js";
import type { IntakeRecord } from "../register/intake.js";

export interface DocumentId {
  source: string;
  digest: string;
}

export interface Manifest extends DocumentId {
  schema: 1;
  registry: string;
  bytes: number;
  status: "indexed" | "quarantined";
  counts: { admitted: number; rejected: number; indexed: number };
  problem?: "missing_header" | "incorrect_header" | CsvFault["code"];
}

export interface ImportResult {
  replay: boolean;
  manifest: Manifest;
}

/** A confirmed upload segment: its version names the exact confirmed prefix. */
export interface Segment {
  seq: number;
  offset: number;
  length: number;
  digest: string;
  previous: string;
  version: string;
}

export interface RejectedSegment {
  seq: number;
  offset: number | null;
  length: number;
  digest: string;
  version: string;
  reason: "version_mismatch" | "digest_mismatch" | "duplicate_conflict" | "upload_closed";
}

export type UploadStatus = "receiving" | "indexed" | "quarantined";

/** The public receipt of an upload, including an unfinished one. */
export interface UploadReceipt {
  schema: 1;
  source: string;
  upload: string;
  status: UploadStatus;
  confirmed: { offset: number; version: string };
  segments: Segment[];
  rejected: RejectedSegment[];
  total: number | null;
  updatedAt: string;
  problem: string | null;
  document: DocumentId | null;
  /** Confirmed original bytes re-read to recover this position (bounded). */
  recoveredBytes: number;
}

/** Everything needed to resume parsing; persisted with each confirmed segment. */
export interface UploadState {
  schema: 1;
  registry: string;
  source: string;
  upload: string;
  status: UploadStatus;
  /** Last confirmed position; no byte past it is ever parsed as input. */
  offset: number;
  /** Length of the confirmed index file, so a torn append can be dropped. */
  indexBytes: number;
  /** Version naming the exact confirmed prefix (bytes plus parser progress). */
  version: string;
  parser: import("../tabular/csv.js").CsvParserState;
  hash: import("./sha256.js").Sha256State;
  counts: { admitted: number; rejected: number; indexed: number };
  problem: string | null;
  segments: Segment[];
  rejected: RejectedSegment[];
  total: number | null;
  document: DocumentId | null;
  updatedAt: string;
}

export interface IndexedHeader {
  kind: "header";
  index: number;
  span: Span;
  matches: boolean;
}

export type IndexedRow = IntakeRecord | IndexedHeader | CsvFault;

export interface RowPage {
  rows: IndexedRow[];
  next: number | null;
}

export interface IntakeLimits {
  uploadBytes: number;
  recordBytes: number;
  fields: number;
  catalogSize: number;
  /** Upper bound on confirmed original bytes re-read when recovering progress. */
  recoveryBytes: number;
}

export const LIMITS: Readonly<IntakeLimits> = {
  uploadBytes: 32 * 1024 * 1024,
  recordBytes: 64 * 1024,
  fields: 32,
  catalogSize: 4096,
  recoveryBytes: 1024 * 1024,
};

export class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

export function isDigest(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}
