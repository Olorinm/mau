import { download, pack, unpack } from "../src/pricing.ts";
import { readFile, writeFile, rename, rm } from "node:fs/promises";
const file = new URL("../config/model-prices.json.gz", import.meta.url);
const temp = new URL(file.href + ".tmp-" + process.pid);
const old = await readFile(file).then(unpack, (e) => {
  if (e.code !== "ENOENT") throw e;
});
const catalog = await download(old, undefined, fetch, 180000);
const bytes = pack(catalog);
unpack(bytes);
try {
  await writeFile(temp, bytes, { flag: "wx" });
  await rename(temp, file);
} finally {
  await rm(temp, { force: true });
}
console.log(catalog.rows.length, "models", bytes.length, "bytes", new Date(catalog.fetchedAt).toISOString());
