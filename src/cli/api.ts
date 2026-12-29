import { readFileSync } from "node:fs";
import { mau, router, type Method } from "./client.js";
import { fail, text, type Command } from "./command.js";

const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"];
export const apiCommands: Command[] = [
  { path: ["api"], args: "[METHOD] [PATH]", summary: "List HTTP routes. METHOD PATH calls a route unless --describe is set.",
    options: { full: { type: "boolean", help: "List all routes with descriptions and request schemas." },
      describe: { type: "boolean", help: "Inspect METHOD PATH without calling it. Use the listed path template." },
      data: { type: "string", value: "JSON", help: "The request body." }, "data-file": { type: "string", value: "FILE", help: "A file with the request body." } },
    run: async ({ args, options, client }) => {
      const [method, path] = args, data = text(options.data), file = text(options["data-file"]);
      if (options.full && (method || options.describe)) fail("full_requires_no_route");
      if (method === undefined || options.describe) {
        if (data !== undefined || file !== undefined) fail("data_requires_method_and_path");
        if (options.describe && (!method || !path)) fail("method_and_path_required");
        const reference = await client().get(mau + "/reference") as { routes: Array<{ method: string; path: string; scope: string }> };
        if (options.full) return reference;
        if (options.describe) return reference.routes.find(route => route.method === method && route.path === path) ?? fail("route_not_found");
        return { routes: reference.routes.map(({ method, path, scope }) => ({ method, path, scope })),
          hint: "mau api METHOD PATH --describe shows one schema without calling it. Use mau api --full for all." };
      }
      if (path === undefined) fail("path_required");
      if (!methods.includes(method)) fail("invalid_method", { methods });
      if (![mau, router].some(root => path!.startsWith(root + "/"))) fail("invalid_api_path", { roots: [mau, router] });
      if (data !== undefined && file !== undefined) fail("choose_data_or_data_file");
      let body: unknown;
      try { body = data !== undefined ? JSON.parse(data) : file !== undefined ? JSON.parse(readFileSync(file, "utf8")) : undefined; }
      catch { fail("invalid_json_body"); }
      // A route that takes a body and needs nothing in it takes the empty object.
      return client().request(method as Method, path!, body ?? (method === "GET" || method === "DELETE" ? undefined : {}), 300_000);
    } },
];
