import test from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatMarkdown } from "../dist/index.js";
import {
  AgentInteraction,
  answerForm,
  projectHostInteraction,
  createRunView,
  appendRunEvent,
} from "../dist/agent-host.js";

test("standalone Markdown renders tables and code without product services", () => {
  const html = renderToStaticMarkup(
    h(ChatMarkdown, {
      markdown: "| File | Value |\n| --- | --- |\n| `file.ts` | **ready** |",
    }),
  );
  assert.match(html, /<table/);
  assert.match(html, /<code[^>]*>file.ts<\/code>/);
  assert.match(html, /<strong>ready<\/strong>/);
  assert.doesNotMatch(html, /data-resource-reference/);
});

test("CJK Markdown avoids single-tilde strikethrough and renders punctuation-adjacent bold and double-tilde strikethrough", () => {
  const html = renderToStaticMarkup(
    h(ChatMarkdown, {
      markdown: [
        "挂号 600~1,000 + 药几百，做检查会冲到 3,000~5,000 元，混排 ~~删除段~~ 与 1~2 次。",
        "不同规则对**“谁掏的钱”**和**「商保直付」**要求不同，**众民保（30 万）**是 1 年期。",
        "保留标准 ~~旧方案~~、中文标点 ~~「已废弃」~~删除线、以及 **~~「双向嵌套」~~**文字。",
        "变量 foo_bar_baz 与 用户_id_字段 不被误斜体。",
        "行内代码 `a~b~c **「不解析」**` 与数学 $x \\sim y$ 保持原样。",
        "~~~txt\n600~1,000 **「围栏内不解析」**\n~~~",
      ].join("\n\n"),
    }),
  );
  assert.match(html, /600~1,000/);
  assert.match(html, /3,000~5,000/);
  assert.match(html, /1~2 次/);
  assert.doesNotMatch(html, /<del>1,000/);
  assert.match(html, /<del>删除段<\/del>/);
  assert.match(html, /<strong>“谁掏的钱”<\/strong>/);
  assert.match(html, /<strong>「商保直付」<\/strong>/);
  assert.match(html, /<strong>众民保（30 万）<\/strong>是/);
  assert.match(html, /<del>旧方案<\/del>/);
  assert.match(html, /<del>「已废弃」<\/del>删除线/);
  assert.match(html, /<strong><del>「双向嵌套」<\/del><\/strong>文字/);
  assert.match(html, /foo_bar_baz/);
  assert.match(html, /用户_id_字段/);
  assert.doesNotMatch(html, /<em>bar<\/em>|<em>id<\/em>/);
  assert.match(html, /<code[^>]*>a~b~c \*\*「不解析」\*\*<\/code>/);
  assert.match(html, /class="katex"/);
  assert.match(html, /x \\sim y/);
  assert.match(html, /600~1,000 \*\*「围栏内不解析」\*\*/);
  const proseOnly = html
    .replace(/<pre[\s\S]*?<\/pre>/g, "")
    .replace(/<code[^>]*>[\s\S]*?<\/code>/g, "");
  assert.doesNotMatch(proseOnly, /\*\*“|”\*\*|\*\*「|」\*\*|）\*\*/);
});

test("native approval options and scopes remain exact, including an empty allowed set", () => {
  const render = (choices) =>
    renderToStaticMarkup(
      h(AgentInteraction, {
        requestId: "call-1",
        request: {
          kind: "approval",
          title: "Allow?",
          native: {},
          choices,
        },
        onReply() {},
      }),
    );
  assert.match(
    render([{ id: "native-session", label: "Session", scope: "session" }]),
    /Session/,
  );
  assert.doesNotMatch(render([]), /Allow once|Always allow|Confirm/);
});
test("native questions cannot skip required IDs; secret fields are password inputs", () => {
  const html = renderToStaticMarkup(
    h(AgentInteraction, {
      requestId: "call-2",
      request: {
        kind: "questions",
        title: "Questions",
        native: {},
        questions: [
          { id: "secret", title: "Secret", secret: true },
          { id: "next", title: "Next" },
        ],
      },
      onReply() {},
    }),
  );
  assert.match(html, /type="password"/);
  // No question can be left out on its own: the one way past them declines them all.
  assert.doesNotMatch(html, />Skip</);
  assert.match(html, />Decline</);
});
test("native scalar forms show typed fields and preserve complex schemas in the JSON editor", () => {
  const render = (properties) => renderToStaticMarkup(h(AgentInteraction, {
    requestId: "form", onReply() {},
    request: { kind: "form", title: "Choose a size", native: {},
      schema: { type: "object", properties, required: ["size"] } },
  }));
  const fields = render({ size: { type: "integer", title: "Count" }, style: { type: "string", enum: ["short", "long"] } });
  assert.match(fields, /Count/);
  assert.match(fields, /type="number"/);
  assert.match(fields, /<option value="long">long<\/option>/);
  assert.doesNotMatch(fields, /<textarea/);
  assert.match(render({ size: { type: "array", items: { type: "integer" } } }), /<textarea/);
});
function renderElicitation(properties) {
  return renderToStaticMarkup(h(AgentInteraction, {
    requestId: "form", onReply() {},
    request: { kind: "form", native: { method: "elicitation/create" }, title: "Questions",
      schema: { type: "object", properties } },
  }));
}

test("AGY pairs a write-in with its question and shows the title instead of the const", () => {
  const q1 = { type: "string", title: "Time?", oneOf: [{ const: "1", title: "Midnight" }] };
  const html = renderElicitation({ q1_other: { type: "string", title: "Other" }, q1 });
  assert.match(html, /thread-question-card/);
  assert.match(html, /Midnight/);
  assert.match(html, /<input/);
  assert.doesNotMatch(html, /JSON response|1 \/ 2/);
  assert.doesNotMatch(renderElicitation({ q1 }), /<input/);
});

test("array choices accept MCP titled items without a type and typed enum variants", () => {
  const options = [{ const: "a", title: "Alpha" }];
  for (const items of [{ anyOf: options }, { type: "string", oneOf: options }, { type: "string", enum: ["Alpha"] }]) {
    const html = renderElicitation({ q1: { type: "array", items, minItems: 1, uniqueItems: true } });
    assert.match(html, /aria-pressed="false"/);
    assert.match(html, /Alpha/);
    assert.doesNotMatch(html, /JSON response|<input/);
  }
});

test("ordinary titled fields retain values, defaults and native multiple selection", () => {
  const html = renderElicitation({
    size: { type: "integer", anyOf: [{ const: 2, title: "Large" }], default: 2 },
    tags: { type: "array", items: { oneOf: [{ const: "b", title: "Blue" }] } },
  });
  assert.match(html, /<option value="2" selected="">Large/);
  assert.match(html, /<select[^>]*multiple/);
  assert.match(html, /<option value="b">Blue/);
});

test("unsupported or ambiguous choices leave the entire schema in the JSON editor", () => {
  for (const q1 of [
    { type: "string", oneOf: [{ const: "x", pattern: "x" }] },
    { type: "string", oneOf: [{ const: false }] },
    { type: "string", oneOf: [{ const: "x" }, { const: "x" }] },
    { type: "string", enum: ["x"], anyOf: [{ const: "x" }] },
    { type: "array", items: { anyOf: [] } },
    { type: "array", items: { type: "object" } },
  ]) assert.match(renderElicitation({ q1 }), /JSON response/);
});

test("events retain native objects, ignore replayed sequences and reject cross-run mixing", () => {
  const native = {
    type: "native.notification",
    runId: "run-a",
    notification: { method: "custom", params: { extra: true } },
  };
  let state = appendRunEvent(createRunView("run-a"), {
    sequence: 1,
    event: native,
  });
  assert.equal(state.events[0], native);
  state = appendRunEvent(state, {
    sequence: 2,
    event: { type: "assistant.delta", runId: "run-a", text: "Hello" },
  });
  assert.equal(appendRunEvent(state, { sequence: 2, event: native }), state);
  assert.equal(state.text, "Hello");
  state = appendRunEvent(state, { sequence: 3, event: { type: "model.response", runId: "run-a", text: "Hello final" } });
  assert.equal(state.text, "Hello final");
  assert.throws(
    () =>
      appendRunEvent(state, {
        sequence: 4,
        event: { type: "turn.started", runId: "run-b" },
      }),
    /mismatch/,
  );
});
test("Markdown preserves rich link labels and data images but not script links or HTML", () => {
  const html = renderToStaticMarkup(
    h(ChatMarkdown, {
      markdown:
        "[**Docs**](https://example.com)\n\n![pixel](data:image/png;base64,aGVsbG8=)\n\n[unsafe](javascript:alert(1))\n<script>alert(1)</script>",
    }),
  );
  assert.match(html, /<strong>Docs<\/strong><\/a>/);
  assert.match(html, /src="data:image\/png;base64,/);
  assert.doesNotMatch(html, /href="javascript:|<script>/);
});

const form = (properties, required = []) => ({
  kind: "form", title: "Questions", native: { method: "elicitation/create" },
  schema: { type: "object", properties, required },
});

test("form projection keeps write-ins, defaults, selection constraints and wire values", () => {
  const request = form({
    q1: { type: "string", title: "Time", oneOf: [{ const: "1", title: "Morning" }] },
    q1_other: { type: "string" },
    q2: { type: "array", title: "Topics", description: "Choose two", minItems: 2, maxItems: 2,
      items: { type: "integer", enum: [1, 2, 3] }, default: [1, 2] },
    q2_other: { type: "string" },
    q3_other: { type: "string", title: "Anything else?" },
  }, ["q1", "q2"]);
  const part = projectHostInteraction("id", request);
  assert.equal(part.questionId, "id");
  const [first, second, last] = part.interaction.questions;
  assert.equal(first.customId, "q1_other");
  assert.equal(first.requireSelection, true);
  assert.equal(first.options[0].value, "1");
  assert.equal(first.options[0].label, "Morning");
  assert.equal(second.allowCustom, true);
  assert.equal(second.minSelections, 2);
  assert.equal(second.maxSelections, 2);
  assert.equal(second.description, "Choose two · Select all that apply");
  assert.deepEqual(second.initial, ["1", "2"]);
  assert.equal(last.id, "q3_other");
  assert.equal(last.title, "Anything else?");
  assert.equal(last.allowCustom, false);
  const answers = { q1: "1", q1_other: "1", q2: ["2", "3"], q3_other: "text" };
  assert.deepEqual(answerForm(request, answers), { action: "accept",
    content: { ...answers, q2: [2, 3] } });
  assert.throws(() => answerForm(request, { q1_other: "later", q2: ["1", "2"] }));
  assert.throws(() => answerForm(request, { ...answers, q2: ["1"] }));
  for (const [action, status] of [["decline", "declined"], ["cancel", "canceled"]]) {
    assert.equal(projectHostInteraction("id", request, { status: "answered", result: { action } }).questionStatus, status);
  }
});

test("required arrays can be empty unless minItems forbids it, including defaults", () => {
  const q1 = { type: "array", items: { type: "string", enum: ["x"] } };
  const request = form({ q1 }, ["q1"]);
  assert.equal(projectHostInteraction("id", request).interaction.questions[0].minSelections, 0);
  assert.deepEqual(answerForm(request, {}).content, { q1: [] });
  assert.deepEqual(answerForm(form({ q1 }), { q1: [] }).content, {});
  assert.match(renderElicitation({ q1: { ...q1, minItems: 1, default: [] } }), /JSON response/);
});

test("ordinary constraints stay structured and invalid scalar values never reach the host", () => {
  const properties = { email: { type: "string", minLength: 3, maxLength: 40, format: "email" },
    count: { type: "integer", minimum: 0, maximum: 10 }, ratio: { type: "number" } };
  const html = renderElicitation(properties);
  assert.match(html, /type="email"/);
  assert.doesNotMatch(html, /JSON response/);
  const request = form(properties, ["count", "email"]);
  assert.equal(projectHostInteraction("id", request), undefined);
  const valid = { email: "a@example.test", count: "0", ratio: "1.5" };
  assert.deepEqual(answerForm(request, valid).content, { ...valid, count: 0, ratio: 1.5 });
  for (const bad of [{ count: "1.5" }, { count: "11" }, { count: " " }, { count: "" }, { email: "   " },
    { email: "" }, { ratio: "NaN" }, { ratio: "Infinity" }, { ratio: "1e309" }]) {
    assert.throws(() => answerForm(request, { ...valid, ...bad }));
  }
});
