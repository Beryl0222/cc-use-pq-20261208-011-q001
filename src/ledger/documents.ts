import { createReadStream } from "node:fs";
import { link, mkdir, mkdtemp, open, opendir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isId } from "../register/registry.js";
import { hasCode, isDigest, RequestError } from "./contracts.js";
import type { DocumentId, IndexedRow, Manifest, RowPage, UploadReceipt } from "./contracts.js";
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

/** Atomically replaces a small file with fully flushed content. */
export async function writeSynced(path: string, content: string): Promise<void> {
  const stage = `${path}.${process.pid}.tmp`;
  const handle = await open(stage, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(stage, path);
  await syncDirectory(join(path, ".."));
}

export class Documents {
  readonly root: string;
  private readonly committed: string;
  private readonly staging: string;
  private readonly uploads: string;
  private readonly receipts: string;
  private gate: Promise<void> = Promise.resolve();

  constructor(
    root: string,
    private readonly registry: string,
    private readonly catalogSize: number,
  ) {
    this.root = root;
    this.committed = join(root, "documents");
    this.staging = join(root, "receiving");
    this.uploads = join(root, "uploads");
    this.receipts = join(root, "receipts");
  }

  async open(): Promise<void> {
    await mkdir(this.committed, { recursive: true });
    await mkdir(this.staging, { recursive: true });
    await mkdir(this.uploads, { recursive: true });
    await mkdir(this.receipts, { recursive: true });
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

  /**
   * Publishes a completed stage.  It is first moved to a private catalog name
   * so a reader never sees a half-written document, then to its public name.
   * An existing document always wins under the catalog lock.
   */
  async publish(stage: string, manifest: Manifest): Promise<boolean> {
    return this.withCatalogLock(async () => {
      const destination = this.path(manifest);
      const incoming = join(this.committed, `.incoming-${manifest.source}.${manifest.digest}.${process.pid}`);
      await rename(stage, incoming);
      try {
        await stat(destination);
        await rm(incoming, { recursive: true, force: true });
        const existing = await this.manifest(manifest);
        if (existing.bytes !== manifest.bytes || existing.registry !== manifest.registry ||
            existing.status !== manifest.status) {
          throw new Error("已有原档与本次接收不一致");
        }
        return false;
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
      }
      await rename(incoming, destination);
      await syncDirectory(this.committed);
      await syncDirectory(this.staging);
      return true;
    });
  }

  /** Publishes a directory that already lives under `uploads/`. */
  async publishUpload(directory: string, manifest: Manifest): Promise<boolean> {
    return this.withCatalogLock(async () => {
      const destination = this.path(manifest);
      const incoming = join(this.committed, `.incoming-${manifest.source}.${manifest.digest}.${process.pid}`);
      try {
        await rename(directory, incoming);
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
        throw new RequestError(404, "upload_missing", "收件目录已被移除");
      }
      try {
        await stat(destination);
        await rm(incoming, { recursive: true, force: true });
        const existing = await this.manifest(manifest);
        if (existing.bytes !== manifest.bytes || existing.registry !== manifest.registry ||
            existing.status !== manifest.status) {
          throw new Error("已有原档与本次接收不一致");
        }
        return false;
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
      }
      await rename(incoming, destination);
      await syncDirectory(this.committed);
      await syncDirectory(this.uploads);
      return true;
    });
  }

  async createUploadDirectory(directory: string): Promise<void> {
    await mkdir(directory);
  }

  async writeUploadReceipt(name: string, receipt: UploadReceipt): Promise<void> {
    await writeSynced(this.receiptPath(name), JSON.stringify(receipt) + "\n");
  }

  async readUploadReceipt(name: string): Promise<UploadReceipt> {
    let raw: string;
    try {
      raw = await readFile(this.receiptPath(name), "utf8");
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
      throw new RequestError(404, "upload_missing", "未找到该收件记录");
    }
    const receipt = JSON.parse(raw) as UploadReceipt;
    if (receipt.schema !== 1 || `${receipt.source}.${receipt.upload}` !== name) {
      throw new Error("收件回执与收件编号不匹配");
    }
    return receipt;
  }

  uploadPath(name: string): string {
    return join(this.uploads, name);
  }

  receiptPath(name: string): string {
    return join(this.receipts, `${name}.json`);
  }

  async *rows(id: DocumentId): AsyncIterableIterator<IndexedRow> {
    return yield* this.rowsAt(join(this.path(id), "index.ndjson"));
  }

  async *rowsAt(path: string): AsyncIterableIterator<IndexedRow> {
    const input = createReadStream(path, { encoding: "utf8" });
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) yield JSON.parse(line) as IndexedRow;
    } finally {
      lines.close();
      input.destroy();
    }
  }

  async list(): Promise<DocumentId[]> {
    return this.withCatalogLock(async () => {
      const result: DocumentId[] = [];
      const directory = await opendir(this.committed);
      for await (const entry of directory) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "registry") continue;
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
      return { span, bytes: await this.readSpan(join(this.path(id), "original.csv"), span) };
    }
    throw new RequestError(404, "row_missing", "没有对应的原档索引记录");
  }

  rawPath(id: DocumentId): string {
    return join(this.path(id), "original.csv");
  }

  async readSpan(path: string, span: Span): Promise<Buffer> {
    const file = await open(path, "r");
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
