import { describe, expect, it } from 'vitest';
import type { ModelMessage } from 'ai';
import {
  KEEP_RECENT_TOOL_RESULTS,
  MASKED_HEAD_CHARS,
  MASK_MIN_CHARS,
  TEXT_BUDGET_STEP,
  applyTextBudget,
  planTextBudget,
  textBudgetPlaceholder,
} from '../src/text-budget.js';

// Перенос тестов pen-editor-backend/test/text-budget.test.ts (без prepareChatTurn: у нас маскирование
// включено всегда, в middleware модели агента; его проверяет agent-model.test.ts).

const BIG = MASK_MIN_CHARS + 500;
const OPTS = { startTokens: 0 };

type Output = { type: string; value: unknown };

function result(id: string, toolName: string, output: Output): ModelMessage {
  return {
    role: "tool",
    content: [{ type: "tool-result", toolCallId: id, toolName, output }],
  } as ModelMessage;
}

function textOut(chars: number): Output {
  return { type: "text", value: "x".repeat(chars) };
}

/** n ответов browse_snapshot по порядку, каждый по BIG символов. */
function snapshots(n: number, toolName = "browse_snapshot"): ModelMessage[] {
  return Array.from({ length: n }, (_, i) => result(`c${i}`, toolName, textOut(BIG)));
}

function outputsOf(messages: ModelMessage[]): unknown[] {
  return messages.flatMap((m) =>
    (m.content as Array<{ output?: unknown }>).map((p) => p.output),
  );
}

function maskedIndexes(messages: ModelMessage[]): number[] {
  return outputsOf(messages)
    .map((o, i) => (JSON.stringify(o).includes("[Earlier ") ? i : -1))
    .filter((i) => i >= 0);
}

describe('text-budget', () => {
  it('ниже порога ничего не маскируется', () => {
    const messages = snapshots(20);
    const out = applyTextBudget(messages, { startTokens: 1_000_000 });
    expect(out.messages).toBe(messages);
    expect(out.report.elidedParts).toBe(0);
  });

  it.each([5, 9, 10, 14, 23])('при %i ответах маскируются только первые floor((N-5)/5)*5', (n) => {
    const expected = Math.floor(Math.max(0, n - KEEP_RECENT_TOOL_RESULTS) / TEXT_BUDGET_STEP) * TEXT_BUDGET_STEP;
    const out = applyTextBudget(snapshots(n), OPTS);
    expect(maskedIndexes(out.messages)).toEqual(Array.from({ length: expected }, (_, i) => i));
    expect(out.report.elidedParts).toBe(expected);
  });

  it('маскируются только browse_act, browse_snapshot и browse_open', () => {
    const names = ["browse_act", "browse_snapshot", "browse_open", "browse_read", "fetch_url", "web_search", "lookup_skill", "browse_screenshot"];
    // каждый инструмент дважды: первая копия — не самая новая у своего инструмента
    const messages = [
      ...[...names, ...names].map((n, i) => result(`a${i}`, n, textOut(BIG))),
      ...snapshots(10, "other_tool"),
    ];
    expect(maskedIndexes(applyTextBudget(messages, OPTS).messages)).toEqual([0, 1, 2]);
  });

  it('самый новый ответ каждого маскируемого инструмента остаётся и за границей', () => {
    const messages = [
      result("old", "browse_snapshot", textOut(BIG)),
      result("act", "browse_act", textOut(BIG)),
      result("last", "browse_snapshot", textOut(BIG)),
      ...snapshots(12, "other_tool"),
    ];
    // граница 10 покрывает все три ответа browse; уходит только старый снимок
    expect(maskedIndexes(applyTextBudget(messages, OPTS).messages)).toEqual([0]);
  });

  it('ответ content с картинкой не маскируется', () => {
    const withImage = (id: string) =>
      result(id, "browse_snapshot", {
        type: "content",
        value: [{ type: "text", text: "t".repeat(BIG) }, { type: "image-data", data: "d", mediaType: "image/png" }],
      });
    const messages = [withImage("i1"), withImage("i2"), ...snapshots(10, "other_tool")];
    expect(applyTextBudget(messages, OPTS).report.elidedParts).toBe(0);
  });

  it('ответы не длиннее MASK_MIN_CHARS не маскируются', () => {
    const messages = [result("s", "browse_act", textOut(MASK_MIN_CHARS)), ...snapshots(10, "other_tool")];
    expect(applyTextBudget(messages, OPTS).report.elidedParts).toBe(0);
  });

  it('ответы-ошибки не маскируются', () => {
    const messages = [
      result("e1", "browse_act", { type: "error-text", value: "e".repeat(BIG) }),
      result("e2", "browse_act", { type: "error-json", value: { m: "e".repeat(BIG) } }),
      ...snapshots(10, "other_tool"),
    ];
    expect(applyTextBudget(messages, OPTS).report.elidedParts).toBe(0);
  });

  it('json маскируется по длине сериализации, картинки content в размер не входят', () => {
    const messages = [
      result("j", "browse_open", { type: "json", value: { page: "p".repeat(BIG) } }),
      result("j2", "browse_open", textOut(10)),
      result("c", "browse_snapshot", {
        type: "content",
        value: [{ type: "image-data", data: "d".repeat(BIG * 10), mediaType: "image/png" }, { type: "text", text: "short" }],
      }),
      ...snapshots(8, "other_tool"),
    ];
    const out = applyTextBudget(messages, OPTS);
    expect(maskedIndexes(out.messages)).toEqual([0]);
    expect(out.report.totalChars).toBe(JSON.stringify({ page: "p".repeat(BIG) }).length + 10 + "short".length + 8 * BIG);
  });

  it('заглушка сохраняет начало исходного ответа', () => {
    const original = `{"url":"https://shop.test/cart","changed":true}${"y".repeat(BIG)}`;
    const messages = [
      result("p", "browse_act", { type: "text", value: original }),
      result("p2", "browse_act", textOut(10)),
      ...snapshots(10),
    ];
    const value = (outputsOf(applyTextBudget(messages, OPTS).messages)[0] as { value: string }).value;
    expect(value).toContain(`Start of the result: ${original.slice(0, MASKED_HEAD_CHARS)}]`);
    expect(value.length).toBeLessThan(MASKED_HEAD_CHARS + 400);
  });

  it('заглушка побайтно одна и та же для того же инструмента и ответа', () => {
    const a = applyTextBudget(snapshots(10), OPTS).messages;
    const b = applyTextBudget([...snapshots(10), ...snapshots(3, "other_tool")], OPTS).messages;
    expect(outputsOf(a)[0]).toEqual({ type: "text", value: textBudgetPlaceholder("browse_snapshot", "x".repeat(BIG)) });
    expect(outputsOf(a)[0]).toEqual(outputsOf(b)[0]);
  });

  it('монотонно: замаскированное остаётся замаскированным, граница сдвигается шагами', () => {
    const base = snapshots(13);
    const grown = [...base, result("c13", "browse_snapshot", textOut(BIG))];
    const before = applyTextBudget(base, OPTS).messages;
    const after = applyTextBudget(grown, OPTS).messages;
    expect(after.slice(0, 13)).toEqual(before);
    const crossing = applyTextBudget([...grown, result("c14", "browse_act", textOut(BIG))], OPTS).messages;
    expect(maskedIndexes(crossing).length).toBe(10);
    expect(maskedIndexes(crossing).slice(0, maskedIndexes(before).length)).toEqual(maskedIndexes(before));
  });

  it('вход не меняется', () => {
    const messages = snapshots(12);
    const snapshot = JSON.stringify(messages);
    const out = applyTextBudget(messages, OPTS);
    expect(JSON.stringify(messages)).toBe(snapshot);
    expect(out.messages).not.toBe(messages);
    expect(out.messages[11]).toBe(messages[11]);
  });

  it('plan и apply дают одинаковые счётчики', () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "u".repeat(400) },
      ...snapshots(12),
    ];
    const plan = planTextBudget(messages, OPTS);
    expect(plan).toEqual(applyTextBudget(messages, OPTS).report);
    expect(plan).toEqual({
      estimatedTokens: Math.ceil((400 + 12 * BIG) / 4),
      toolResults: 12,
      elidedParts: 5,
      elidedChars: 5 * BIG,
      totalChars: 400 + 12 * BIG,
    });
  });

  it('the system prompt does not count towards the start threshold', () => {
    const history = snapshots(12);
    const historyTokens = Math.ceil((12 * BIG) / 4);
    const opts = { startTokens: historyTokens + 1 };
    const withSystem: ModelMessage[] = [{ role: "system", content: "s".repeat(100_000) }, ...history];
    const out = applyTextBudget(withSystem, opts);
    expect(out.messages).toBe(withSystem);
    expect(out.report.estimatedTokens).toBe(historyTokens);
    expect(out.report.totalChars).toBe(12 * BIG);
  });
});
