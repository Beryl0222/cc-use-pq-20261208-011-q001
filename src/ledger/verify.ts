import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { RequestError } from "./contracts.js";
import type { DocumentId } from "./contracts.js";
import type { Ledger } from "./receive.js";
import { compareChunks, describeDocument } from "./audit.js";

interface ByteBinding {
  size: number;
  digest: string;
}

async function byteBinding(path: string): Promise<ByteBinding> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new RequestError(422, "archive_file", "归档原件不可读");
    }
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    let size = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, size);
      if (bytesRead === 0) break;
      size += bytesRead;
      if (size > 32 * 1024 * 1024) {
        throw new RequestError(422, "archive_limit", "归档原件超过允许容量");
      }
      hash.update(buffer.subarray(0, bytesRead));
    }
    return { size, digest: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}

export function compareBinding(before: ByteBinding, after: ByteBinding): boolean {
  return before.size === after.size && before.digest === after.digest;
}

function checkBinding(expected: ByteBinding, actual: ByteBinding): void {
  if (!compareBinding(expected, actual)) {
    throw new RequestError(422, "archive_content", "归档原件的长度或摘要与登记不符");
  }
}

export async function verifyArchive(ledger: Ledger, id: DocumentId) {
  const stored = await describeDocument(ledger, id);
  if (stored.manifest.registry !== ledger.registry.fingerprint) {
    throw new RequestError(422, "archive_registry", "归档使用了另一份站点登记");
  }
  const path = ledger.documents.rawPath(id);
  const expected = { size: stored.manifest.bytes, digest: stored.manifest.digest };
  checkBinding(expected, await byteBinding(path));
  const rebuilt = await compareChunks(ledger.registry, { file:path, source:id.source, widths:[4096,65536] });
  checkBinding(expected, await byteBinding(path));
  const first = rebuilt.trials[0]!;
  if (!rebuilt.stable || first.digest !== id.digest ||
      first.status !== stored.manifest.status ||
      first.problem !== (stored.manifest.problem ?? null) ||
      first.index.fingerprint !== stored.index.fingerprint) {
    throw new RequestError(422, "archive_index", "归档原件重新解析后与索引不一致");
  }
  return {
    verified: true, observedBytes: expected.size, source: id.source, content: id.digest,
    registry: stored.manifest.registry, status: stored.manifest.status,
    indexFingerprint: first.index.fingerprint, rows: first.index.records,
  };
}
