import { createReadStream } from "node:fs";
import { link, mkdir, mkdtemp, open, opendir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isId } from "../register/registry.js";
import { hasCode, isDigest, RequestError } from "./contracts.js";
import type { DocumentId, IndexedRow, Manifest, RowPage } from "./contracts.js";
import type { Span } from "../tabular/csv.js";

function documentName(id: DocumentId): string {
  if (!isId(id.source) || !isDigest(id.digest)) {
    throw new RequestError(400, "document_id", "来源或原档摘要无效");
  }
  return `${id.source}.${id.digest}`;
}

export async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

export class Documents {
  private readonly committed: string;
  private readonly staging: string;
  private gate: Promise<void> = Promise.resolve();

  constructor(
    root: string,
    private readonly registry: string,
    private readonly catalogSize: number,
  ) {
    this.committed = join(root, "documents");
    this.staging = join(root, "receiving");
  }

  async open(): Promise<void> {
    await mkdir(this.committed, { recursive: true });
    await mkdir(this.staging, { recursive: true });
    const binding = join(this.committed, "registry");
    const stage = await this.createStage();
    try {
      const path = join(stage, "registry");
      const handle = await open(path, "wx", 0o600);
      try {
        await handle.writeFile(this.registry);
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await link(path, binding);
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
      }
      await syncDirectory(this.committed);
      if (await readFile(binding, "utf8") !== this.registry) {
        throw new Error("归档已绑定另一份登记，请使用对应登记或另选归档目录");
      }
    } finally {
      await this.discardStage(stage);
    }
  }

  createStage(): Promise<string> {
    return mkdtemp(join(this.staging, "intake-"));
  }

  discardStage(stage: string): Promise<void> {
    return rm(stage, { force: true, recursive: true });
  }

  async publish(stage: string, manifest: Manifest): Promise<boolean> {
    return this.withCatalogLock(async () => {
      const destination = this.path(manifest);
      try {
        await rename(stage, destination);
      } catch (error) {
        if (!hasCode(error, "EEXIST") && !hasCode(error, "ENOTEMPTY")) throw error;
        const existing = await this.manifest(manifest);
        if (existing.bytes !== manifest.bytes || existing.registry !== manifest.registry ||
            existing.status !== manifest.status) {
          throw new Error("已有原档与本次接收不一致");
        }
        return false;
      }
      await syncDirectory(this.committed);
      await syncDirectory(this.staging);
      return true;
    });
  }

  async list(): Promise<DocumentId[]> {
    return this.withCatalogLock(async () => {
      const result: DocumentId[] = [];
      const directory = await opendir(this.committed);
      for await (const entry of directory) {
        if (!entry.isDirectory()) continue;
        const [source, digest, extra] = entry.name.split(".");
        if (!isId(source) || !digest || !isDigest(digest) || extra !== undefined) {
          throw new Error("档案目录中存在无法识别的目录");
        }
        if (result.length === this.catalogSize) {
          throw new RequestError(422, "catalog_limit", "归档目录超过单次复核容量");
        }
        result.push({ source, digest });
      }
      return result.sort((a, b) => {
        const left = documentName(a);
        const right = documentName(b);
        return left < right ? -1 : left > right ? 1 : 0;
      });
    });
  }

  async manifest(id: DocumentId): Promise<Manifest> {
    let raw: string;
    try {
      raw = await readFile(join(this.path(id), "manifest.json"), "utf8");
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
      throw new RequestError(404, "document_missing", "未找到已接收的原档");
    }
    const entry: Manifest = JSON.parse(raw);
    if (entry.schema !== 1 || entry.registry !== this.registry ||
        entry.digest !== id.digest || entry.source !== id.source) {
      throw new Error("原档回执与归档身份不匹配");
    }
    return entry;
  }

  async *rows(id: DocumentId): AsyncIterableIterator<IndexedRow> {
    const input = createReadStream(join(this.path(id), "index.ndjson"), { encoding: "utf8" });
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) yield JSON.parse(line) as IndexedRow;
    } finally {
      lines.close();
      input.destroy();
    }
  }

  async page(id: DocumentId, after: number, limit: number): Promise<RowPage> {
    await this.manifest(id);
    const rows: IndexedRow[] = [];
    for await (const row of this.rows(id)) {
      if (row.index <= after) continue;
      if (rows.length === limit) return { rows, next: rows.at(-1)!.index };
      rows.push(row);
    }
    return { rows, next: null };
  }

  async original(id: DocumentId, index: number, expected?: Span): Promise<{span: Span; bytes: Buffer}> {
    const manifest = await this.manifest(id);
    for await (const row of this.rows(id)) {
      if (row.index !== index) continue;
      const { span } = row;
      if (expected && (span.start !== expected.start || span.end !== expected.end)) {
        throw new RequestError(409, "span_mismatch", "原档索引的字节范围与请求不符");
      }
      if (span.start < 0 || span.end > manifest.bytes || span.start >= span.end) {
        throw new Error("归档索引范围损坏");
      }
      return { span, bytes: await this.readSpan(id, span) };
    }
    throw new RequestError(404, "row_missing", "没有对应的原档索引记录");
  }

  rawPath(id: DocumentId): string {
    return join(this.path(id), "original.csv");
  }

  private async readSpan(id: DocumentId, span: Span): Promise<Buffer> {
    const file = await open(this.rawPath(id), "r");
    try {
      const bytes = Buffer.allocUnsafe(span.end - span.start);
      let offset = 0;
      while (offset < bytes.length) {
        const part = await file.read(bytes, offset, bytes.length - offset, span.start + offset);
        if (part.bytesRead === 0) throw new Error("原档长度与索引不符");
        offset += part.bytesRead;
      }
      return bytes;
    } finally {
      await file.close();
    }
  }

  private async withCatalogLock<T>(operation: () => Promise<T>): Promise<T> {
    const predecessor = this.gate;
    let release!: () => void;
    this.gate = new Promise(resolve => { release = resolve; });
    await predecessor;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private path(id: DocumentId): string {
    return join(this.committed, documentName(id));
  }
}
