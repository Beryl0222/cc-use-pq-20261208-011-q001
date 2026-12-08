import { once } from "node:events";
import { parseArgs } from "node:util";
import { Ledger } from "../ledger/receive.js";
import { readRegistry } from "../register/registry.js";
import { evidenceService } from "./http.js";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      registry: { type: "string", default: "fixtures/registry.json" },
      archive: { type: "string", default: "archive" },
      port: { type: "string", default: "4170" },
    },
  });
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("端口应为 0 至 65535 的整数");
  }
  const registry = await readRegistry(values.registry);
  const ledger = new Ledger(registry, values.archive);
  await ledger.initialize();

  const server = evidenceService(ledger);
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("无法读取服务监听地址");
  console.log(`材料复核服务运行于 http://127.0.0.1:${address.port}`);

  const stop = () => { server.close(); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
