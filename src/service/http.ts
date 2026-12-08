import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { RequestError, isDigest } from "../ledger/contracts.js";
import type { Ledger } from "../ledger/receive.js";
import { isId } from "../register/registry.js";
import { reviewShift } from "../shift/review.js";
import type { ComponentReview } from "../shift/review.js";
import { deskReport } from "../shift/desk.js";
import { describeDocument, summarizeEntries } from "../ledger/audit.js";
import { verifyArchive } from "../ledger/verify.js";
import type { Span } from "../tabular/csv.js";

function send(response: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data) + "\n";
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  response.end(body);
}

function safeInteger(value: string, min: number, max: number): number {
  const parsed = Number(value);
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(parsed) ||
      parsed < min || parsed > max) {
    throw new RequestError(400, "number_format", "索引或范围参数无效");
  }
  return parsed;
}

function queryKeys(url: URL, keys: string[]): void {
  for (const key of url.searchParams.keys()) {
    if (!keys.includes(key) || url.searchParams.getAll(key).length !== 1) {
      throw new RequestError(400, "query_fields", "存在重复或未识别的查询参数");
    }
  }
}

function spanParameter(url: URL): Span | undefined {
  const { searchParams } = url;
  const start = searchParams.get("start");
  const end = searchParams.get("end");
  if (start === null && end === null) return undefined;
  if (start === null || end === null) {
    throw new RequestError(400, "span_pair", "预期字节范围需要同时给出 start 和 end");
  }
  const from = safeInteger(start, 0, Number.MAX_SAFE_INTEGER);
  return { start: from, end: safeInteger(end, from + 1, Number.MAX_SAFE_INTEGER) };
}

function method(request: IncomingMessage, response: ServerResponse, expected: string): void {
  if (request.method === expected) return;
  response.setHeader("Allow", expected);
  throw new RequestError(405, "method", "请求方法不适用于此入口");
}

async function route(
  ledger: Ledger,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const target = request.url;
  if (!target?.startsWith("/") || target.startsWith("//")) {
    throw new RequestError(400, "request_target", "请求路径无效");
  }
  const url = new URL(target, "http://127.0.0.1");
  const parts = url.pathname.split("/").slice(1);
  const [resource, id, digest, detail, row] = parts;
  if (resource === "health" && parts.length === 1) {
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, { ready: true });
    return;
  }

  if (!isId(id)) throw new RequestError(404, "route", "入口不存在");
  if (resource === "shifts" && parts.length === 3 && digest === "desk") {
    method(request, response, "GET");
    queryKeys(url, ["contains", "status", "after", "limit"]);
    const status = url.searchParams.get("status");
    const contains = url.searchParams.get("contains") ?? undefined;
    if (status !== null && !["complete", "incomplete", "blocked"].includes(status)) {
      throw new RequestError(400, "desk_status", "未知的复核状态");
    }
    if (contains !== undefined && !isId(contains)) {
      throw new RequestError(400, "desk_filter", "构件筛选值无效");
    }
    const after = url.searchParams.get("after") ?? undefined;
    const limit = safeInteger(url.searchParams.get("limit") ?? "20", 1, 100);
    send(response, 200, deskReport(await reviewShift(ledger,id), {
      status: status as ComponentReview["status"] | undefined ?? undefined,
      contains, after, limit,
    }));
    return;
  }
  if (resource === "shifts" && parts.length === 2) {
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, await reviewShift(ledger, id));
    return;
  }

  if (resource !== "imports") throw new RequestError(404, "route", "入口不存在");
  if (parts.length === 2) {
    method(request, response, "POST");
    queryKeys(url, []);
    const media = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (media !== "text/csv" || request.headers["content-encoding"]) {
      throw new RequestError(415, "media_type", "请上传未压缩的 text/csv");
    }
    const length = request.headers["content-length"];
    if (length !== undefined && Number(length) > ledger.limits.uploadBytes) {
      throw new RequestError(413, "upload_limit", "材料包超过接收字节上限");
    }
    const intake = await ledger.ingest(id, request.iterator({ destroyOnReturn: false }));
    send(response, intake.replay ? 200 : 201, intake);
    return;
  }

  if (detail === "uploads") {
    // /imports/{source}/uploads/{upload}[/segments|/finish|/receipt]
    const upload = parts[3]!;
    if (parts.length === 4) {
      method(request, response, "POST");
      queryKeys(url, ["total"]);
      const totalValue = url.searchParams.get("total");
      const total = totalValue === null ? null : safeInteger(totalValue, 0, Number.MAX_SAFE_INTEGER);
      const receipt = await ledger.beginUpload(id, upload, total);
      send(response, 201, { receipt });
      return;
    }
    if (parts.length === 5 && parts[4] === "segments") {
      method(request, response, "POST");
      queryKeys(url, ["previous", "digest", "end", "seq"]);
      if (request.headers["content-encoding"]) {
        throw new RequestError(415, "media_type", "请上传未压缩的材料");
      }
      const media = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
      if (media !== "text/csv" && media !== "application/octet-stream") {
        throw new RequestError(415, "media_type", "分段请用 text/csv 或 application/octet-stream");
      }
      const previous = url.searchParams.get("previous");
      if (previous === null) throw new RequestError(400, "segment_version", "缺少续传位置 previous");
      if (!isDigest(previous)) {
        throw new RequestError(400, "segment_version", "续传位置应为完整段版本");
      }
      const digest = url.searchParams.get("digest") ?? undefined;
      if (digest !== undefined && !isDigest(digest)) {
        throw new RequestError(400, "segment_digest", "段摘要格式无效");
      }
      if (url.searchParams.has("end") && url.searchParams.get("end") !== "1") {
        throw new RequestError(400, "segment_finish", "end 参数只接受 1");
      }
      const seq = safeInteger(url.searchParams.get("seq") ?? "", 1, Number.MAX_SAFE_INTEGER);
      const result = await ledger.appendUpload(id, upload, {
        previous, seq, digest, end: url.searchParams.has("end"),
      }, request.iterator({ destroyOnReturn: false }));
      send(response, result.replay ? 200 : 201, result);
      return;
    }
    if (parts.length === 5 && parts[4] === "finish") {
      method(request, response, "POST");
      queryKeys(url, []);
      const result = await ledger.finishUpload(id, upload);
      send(response, result.replay ? 200 : 201, result);
      return;
    }
    if (parts.length === 5 && parts[4] === "receipt") {
      method(request, response, "GET");
      queryKeys(url, []);
      send(response, 200, await ledger.uploadReceipt(id, upload));
      return;
    }
    if (parts.length === 5 && parts[4] === "rows") {
      method(request, response, "GET");
      queryKeys(url, ["after", "limit"]);
      const after = safeInteger(url.searchParams.get("after") ?? "0", 0, Number.MAX_SAFE_INTEGER);
      const limit = safeInteger(url.searchParams.get("limit") ?? "20", 1, 100);
      const view = await ledger.uploadRows(id, upload, after, limit);
      send(response, 200, {...view, decisionCounts: summarizeEntries(view.rows)});
      return;
    }
    if (parts.length === 6 && parts[4] === "raw") {
      method(request, response, "GET");
      queryKeys(url, ["start", "end"]);
      const index = safeInteger(parts[5]!, 1, Number.MAX_SAFE_INTEGER);
      const view = await ledger.uploadOriginal(id, upload, index, spanParameter(url));
      response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": view.bytes.length,
        "X-Record-Start": view.span.start,
        "X-Record-End": view.span.end,
        "Cache-Control": "no-store",
      });
      response.end(view.bytes);
      return;
    }
    throw new RequestError(404, "route", "入口不存在");
  }

  if (digest === "uploads" && parts.length >= 3) {
    throw new RequestError(404, "route", "入口不存在");
  }

  method(request, response, "GET");
  const document = { source: id, digest: digest ?? "" };
  if (parts.length === 3) {
    queryKeys(url, []);
    send(response, 200, await ledger.documents.manifest(document));
    return;
  }
  if (parts.length === 4 && detail === "audit") {
    queryKeys(url, []);
    send(response, 200, await describeDocument(ledger, document));
    return;
  }
  if (parts.length === 4 && detail === "verify") {
    queryKeys(url, []);
    send(response, 200, await verifyArchive(ledger, document));
    return;
  }
  if (parts.length === 4 && detail === "rows") {
    queryKeys(url, ["after", "limit"]);
    const after = safeInteger(url.searchParams.get("after") ?? "0", 0, Number.MAX_SAFE_INTEGER);
    const limit = safeInteger(url.searchParams.get("limit") ?? "20", 1, 100);
    const page = await ledger.documents.page(document, after, limit);
    send(response, 200, {...page, decisionCounts: summarizeEntries(page.rows)});
    return;
  }
  if (parts.length === 5 && detail === "raw" && row) {
    queryKeys(url, ["start", "end"]);
    const index = safeInteger(row, 1, Number.MAX_SAFE_INTEGER);
    const { span, bytes } = await ledger.documents.original(document, index, spanParameter(url));
    response.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": bytes.length,
      "X-Record-Start": span.start,
      "X-Record-End": span.end,
      "Cache-Control": "no-store",
    });
    response.end(bytes);
    return;
  }
  throw new RequestError(404, "route", "入口不存在");
}

export function evidenceService(
  ledger: Ledger,
  onError: (error: unknown) => void = error => console.error("交班服务异常", error),
): Server {
  const server = createServer({
    requestTimeout: 120_000,
    keepAliveTimeout: 3_000,
    maxHeaderSize: 8 * 1024,
  }, (request, response) => {
    void route(ledger, request, response).catch(error => {
      if (!(error instanceof RequestError)) onError(error);
      if (!request.complete) request.resume();
      if (response.destroyed) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (!request.complete) response.setHeader("Connection", "close");
      if (error instanceof RequestError) {
        send(response, error.status, { code: error.code, message: error.message });
      } else {
        send(response, 500, { code: "internal", message: "档案服务暂时无法处理请求" });
      }
    });
  });
  server.headersTimeout = 15_000;
  server.maxRequestsPerSocket = 200;
  return server;
}
