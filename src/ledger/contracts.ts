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
}

export const LIMITS: Readonly<IntakeLimits> = {
  uploadBytes: 32 * 1024 * 1024,
  recordBytes: 64 * 1024,
  fields: 32,
  catalogSize: 4096,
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
