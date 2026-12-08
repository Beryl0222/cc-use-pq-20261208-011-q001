import { parseArgs } from "node:util";
import { compareChunks } from "../ledger/audit.js";
import { readRegistry } from "../register/registry.js";
import { RequestError } from "../ledger/contracts.js";

async function inspect() {
  const { values } = parseArgs({options:{
    registry:{type:"string",default:"fixtures/registry.json"},
    file:{type:"string"},
    source:{type:"string"},
    widths:{type:"string",default:"1,63,4096"},
  }});
  if (!values.file || !values.source || !/^\d+(,\d+)+$/.test(values.widths)) {
    throw new RequestError(400,"inspect_args","请指定 --file、--source 以及完整的分块宽度");
  }
  const registry = await readRegistry(values.registry);
  const result = await compareChunks(registry, {
    file:values.file,source:values.source,widths:values.widths.split(",").map(Number),
  });
  process.stdout.write(JSON.stringify(result,null,2) + "\n");
  if (!result.stable) process.exitCode = 3;
}

inspect().catch((error: unknown) => {
  process.stderr.write(JSON.stringify({
    issue: error instanceof RequestError ? error.code : "inspection_failed",
    message:error instanceof Error ? error.message : String(error),
  }) + "\n");
  process.exitCode = 2;
});
