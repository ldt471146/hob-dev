// 把打包后的 resources/runtime 归档解到指定目录（给 CI 验证打包产物用）。
// 用法：node node_modules/tsx/dist/cli.mjs electron/scripts/extract-runtime.ts <resources/runtime> <userData 目录>
import { resolve } from "node:path";
import { ensureBundledRuntime } from "../src/runtime-archive.ts";

const [resources, userData] = process.argv.slice(2);
if (!resources || !userData) {
  console.error("用法: extract-runtime.ts <resources/runtime 目录> <userData 目录>");
  process.exit(2);
}
const prepared = await ensureBundledRuntime({
  resourcesRuntimeDir: resolve(resources),
  userData: resolve(userData),
});
process.stdout.write(prepared.root + "\n");
