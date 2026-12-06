import { MockLanguageModelV3 } from 'ai/test';

/** Скриптованная модель агента для тестов: ход видит промпт (результаты прошлых инструментов) и возвращает вызовы инструментов или финальный текст. */
export type Call = { name: string; input: unknown };
export type Turn = { text?: string; calls?: Call[] };
export type Script = (prompt: unknown[]) => Turn;

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 4, text: 4, reasoning: undefined },
};

export const call = (name: string, input: Record<string, unknown>): Turn => ({ calls: [{ name, input }] });
export const act = (input: Record<string, unknown>): Turn => call('browse_act', input);
export const done = (text = 'готово'): Turn => ({ text });

/** Модель проходит ходы по порядку; после последнего повторяет финальный текст. `onCall` — номер вызова (с 1), для подсчёта. */
export function scripted(turns: (Turn | Script)[], onCall?: (n: number) => void): MockLanguageModelV3 {
  let i = 0;
  return new MockLanguageModelV3({
    doGenerate: async (opts) => {
      i += 1;
      onCall?.(i);
      const t = turns[i - 1];
      let turn: Turn;
      try {
        turn = t === undefined ? done() : typeof t === 'function' ? t(opts.prompt as unknown[]) : t;
      } catch (e) {
        // ошибку хода агент превратит в статус error: печатаем, иначе причину не увидеть
        console.error(`скрипт агента, ход ${i}:`, e);
        throw e;
      }
      const content: unknown[] = [];
      if (turn.text) content.push({ type: 'text', text: turn.text });
      for (const [k, c] of (turn.calls ?? []).entries()) {
        content.push({ type: 'tool-call', toolCallId: `c${i}-${k}`, toolName: c.name, input: JSON.stringify(c.input) });
      }
      return {
        finishReason: turn.calls?.length ? { unified: 'tool-calls' as const, raw: 'tool_calls' } : { unified: 'stop' as const, raw: 'stop' },
        usage,
        warnings: [] as never[],
        content,
      } as never;
    },
  });
}

/** Последний результат инструмента в промпте: разобранный JSON или текст. */
export function lastToolOutput(prompt: unknown[]): unknown {
  for (let m = prompt.length - 1; m >= 0; m--) {
    const msg = prompt[m] as { role: string; content: { type: string; output?: { type: string; value: unknown } }[] };
    if (msg.role !== 'tool') continue;
    const part = [...msg.content].reverse().find((p) => p.type === 'tool-result');
    if (!part?.output) continue;
    const { type, value } = part.output;
    const text = type === 'content' ? (value as { type: string; text?: string }[]).filter((x) => x.type === 'text').map((x) => x.text).join('') : value;
    if (typeof text !== 'string') return text;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return undefined;
}

/** Номер элемента последнего снимка, чьё описание содержит все строки `parts`; и id снимка. */
export function findElement(prompt: unknown[], parts: string[]): { index: number; snapshotId: string } {
  const out = lastToolOutput(prompt) as { snapshotId?: string; elements?: unknown[]; snapshot?: { snapshotId?: string; elements?: unknown[] } };
  const snap = out?.elements ? out : out?.snapshot;
  const el = (snap?.elements ?? []).find((e) => parts.every((p) => JSON.stringify(e).includes(p))) as { index?: number } | undefined;
  if (!snap?.snapshotId || el?.index === undefined) throw new Error(`элемент ${parts.join(', ')} не найден в снимке: ${JSON.stringify(out).slice(0, 3000)}`);
  return { index: el.index, snapshotId: snap.snapshotId };
}
