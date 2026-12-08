import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { interpret, matchesHeader } from "../register/intake.js";
import type { Registry, Source } from "../register/registry.js";
import { CsvParser } from "../tabular/csv.js";
import type { CsvEvent } from "../tabular/csv.js";
import { Documents, syncDirectory } from "./documents.js";
import { LIMITS, RequestError } from "./contracts.js";
import type { ImportResult, IndexedRow, IntakeLimits, Manifest } from "./contracts.js";

async function append(file: FileHandle, content: Buffer | string): Promise<void> {
  const bytes = typeof content === "string" ? Buffer.from(content) : content;
  let written = 0;
  while (written < bytes.byteLength) {
    const { bytesWritten } = await file.write(bytes, written, bytes.byteLength - written, null);
    if (!bytesWritten) throw new Error("写入归档失败");
    written += bytesWritten;
  }
}

class DocumentIntake {
  private readonly hash = createHash("sha256");
  private readonly parser: CsvParser;
  private bytes = 0;
  private counts = { admitted: 0, rejected: 0, indexed: 0 };
  private problem: Manifest["problem"];

  constructor(
    private readonly registry: Registry,
    private readonly source: Source,
    private readonly limits: IntakeLimits,
  ) {
    this.parser = new CsvParser({ recordBytes: limits.recordBytes, fields: limits.fields });
  }

  async copy(
    input: AsyncIterable<Uint8Array>,
    raw: FileHandle,
    index: FileHandle,
  ): Promise<Manifest> {
    for await (const chunk of input) {
      if (chunk.byteLength > this.limits.uploadBytes - this.bytes) {
        throw new RequestError(413, "upload_limit", "材料包超过接收字节上限");
      }
      const data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      this.bytes += data.byteLength;
      this.hash.update(data);
      await append(raw, data);
      if (this.problem) continue;
      for (const event of this.parser.push(data)) {
        await this.index(event, index);
        if (this.problem) break;
      }
    }
    if (!this.problem) {
      const fault = this.parser.finish();
      if (fault) await this.index(fault, index);
      else if (this.counts.indexed === 0) this.problem = "missing_header";
    }
    await raw.sync();
    await index.sync();
    return {
      source: this.source.id,
      digest: this.hash.digest("hex"),
      schema: 1,
      registry: this.registry.fingerprint,
      status: this.problem ? "quarantined" : "indexed",
      counts: this.counts,
      bytes: this.bytes,
      ...(this.problem ? { problem: this.problem } : {}),
    };
  }

  private async index(event: CsvEvent, output: FileHandle): Promise<void> {
    let row: IndexedRow;
    if (event.kind === "fault") {
      this.problem = event.code;
      row = event;
    } else if (event.index === 1) {
      const matches = matchesHeader(event.fields);
      if (!matches) this.problem = "incorrect_header";
      row = { kind: "header", index: event.index, span: event.span, matches };
    } else {
      row = interpret(event, this.source, this.registry);
      this.counts[row.kind]++;
    }
    this.counts.indexed++;
    await append(output, JSON.stringify(row) + "\n");
  }
}

export class Ledger {
  readonly documents: Documents;

  constructor(
    readonly registry: Registry,
    root: string,
    readonly limits: IntakeLimits = LIMITS,
  ) {
    this.documents = new Documents(root, registry.fingerprint, limits.catalogSize);
  }

  async initialize(): Promise<void> {
    await this.documents.open();
  }

  async ingest(sourceId: string, input: AsyncIterable<Uint8Array>): Promise<ImportResult> {
    const source = this.registry.source(sourceId);
    if (!source) throw new RequestError(404, "source_missing", "来源未登记");
    const stage = await this.documents.createStage();
    try {
      const raw = await open(join(stage, "original.csv"), "wx", 0o600);
      let manifest: Manifest;
      try {
        const index = await open(join(stage, "index.ndjson"), "wx", 0o600);
        try {
          manifest = await new DocumentIntake(this.registry, source, this.limits).copy(input, raw, index);
        } finally {
          await index.close();
        }
      } finally {
        await raw.close();
      }
      const receipt = await open(join(stage, "manifest.json"), "wx", 0o600);
      try {
        await receipt.writeFile(JSON.stringify(manifest) + "\n");
        await receipt.sync();
      } finally {
        await receipt.close();
      }
      await syncDirectory(stage);
      if (await this.documents.publish(stage, manifest)) return { manifest, replay: false };
      return { manifest: await this.documents.manifest(manifest), replay: true };
    } finally {
      await this.documents.discardStage(stage);
    }
  }
}
