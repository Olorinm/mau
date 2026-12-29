import { expect, it } from "vitest";
import { rosterPreview } from "../../web/src/screens/roster-preview";

it("preserves operators and identifiers while joining Markdown lines", () => {
  expect(rosterPreview("## 进度\n- **A - B**\n> a > b\n+ `file_name` 与 _链接_", "[表格]")).toBe("进度 · A - B · a > b · file_name 与 链接");
  expect(rosterPreview("**Done** [report](https://local/) __now__", "[Table]")).toBe("Done report now");
});

it("stops before Markdown tables, including tables without outer pipes", () => {
  expect(rosterPreview("昨日数据\n\n|项目|值|\n|:---|---:|\n|A|12|", "[表格]")).toBe("昨日数据 · [表格]");
  expect(rosterPreview("Name | Count\r\n--- | ---\r\nA | 3", "[Table]")).toBe("[Table]");
});
