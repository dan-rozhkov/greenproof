// Маскирование старых больших ответов браузерных инструментов в истории агента. Перенос
// pen-editor-backend/src/ai/text-budget.ts (Sideform, «Phase 1» сжатия контекста): снимок страницы
// двадцатью шагами раньше описывает уже другую страницу, поэтому, когда он стареет, его заменяет
// постоянная заглушка с началом исходного ответа.
//
// Чистый модуль: без ввода-вывода, глобального состояния и часов. Один и тот же вход даёт побайтно
// тот же выход, поэтому закэшированный провайдером префикс промпта не меняется.
//
// Работает и с сообщениями AI SDK, и с промптом уровня провайдера: у обоих
// сообщения `role: 'tool'` с частями `tool-result` и полем `output`.

/** Сообщение истории: нужны только роль и части. */
export interface BudgetMessage {
  role: string;
  content: unknown;
}

/** Маскируются ответы только этих инструментов; остальное остаётся как есть. */
export const TEXT_BUDGET_TOOLS: readonly string[] = ["browse_act", "browse_snapshot", "browse_open"];

/** H: последние ответы инструментов не трогаются никогда (считаются все инструменты). */
export const KEEP_RECENT_TOOL_RESULTS = 5;
/** S: маскируемый префикс растёт кратно S, поэтому граница сдвигается редко. */
export const TEXT_BUDGET_STEP = 5;
/** Ответ не длиннее этого (символов) маскировать незачем. */
export const MASK_MIN_CHARS = 2000;
/**
 * Сколько символов исходного ответа заглушка сохраняет дословно. Ответ browse_act начинается с исхода
 * (url, title, changed, ...): без него модель не поймёт, удалось ли старое нажатие «Сохранить», и может
 * повторить необратимое действие. Начало — чистая функция ответа, поэтому заглушка побайтно та же на каждом шаге.
 */
export const MASKED_HEAD_CHARS = 300;

export interface TextBudgetReport {
  mode: "shadow" | "enforce";
  /**
   * Оценка размера в токенах (символы / 4) только СООБЩЕНИЙ: без системного промпта, схем инструментов,
   * картинок и файлов. Счётчик провайдера больше. С этим числом сравнивается порог включения.
   */
  estimatedTokens: number;
  /** Частей tool-result в истории. */
  toolResults: number;
  /** Части, которые замаскированы (enforce) или были бы замаскированы (shadow). */
  elidedParts: number;
  /** Исходный размер этих частей в символах. */
  elidedChars: number;
  /** Оценка символов всей истории (без `role: 'system'`). */
  totalChars: number;
}

export type TextBudgetCounts = Omit<TextBudgetReport, "mode">;

// Граница маскирования: C = floor(max(0, N-H)/S)*S (та же формула, что в image-budget.ts Sideform).
function cutoff(total: number, liveFloor: number, step: number): number {
  return Math.floor(Math.max(0, total - liveFloor) / step) * step;
}

type ToolOutput = { type: string; value?: unknown };

function isErrorOutput(output: ToolOutput): boolean {
  return output.type === "error-text" || output.type === "error-json";
}

function jsonLength(value: unknown): number {
  return JSON.stringify(value ?? null)?.length ?? 0;
}

// Ответ `content`, в котором есть что-то кроме текста (картинка, файл), не маскируется:
// замена удалила бы и картинку.
function hasNonTextContent(output: ToolOutput): boolean {
  return (
    output.type === "content" &&
    Array.isArray(output.value) &&
    (output.value as Array<{ type?: string }>).some((item) => item?.type !== "text")
  );
}

// Ответ как текст: для оценки размера и начала заглушки. У `content` берутся только
// текстовые части; картинки и файлы не считаются.
function outputText(output: ToolOutput): string {
  if (output.type === "text" || output.type === "error-text") {
    return typeof output.value === "string" ? output.value : "";
  }
  if (output.type === "content" && Array.isArray(output.value)) {
    return (output.value as Array<{ type?: string; text?: string }>)
      .map((item) => (item?.type === "text" && typeof item.text === "string" ? item.text : ""))
      .join("");
  }
  if (output.type === "json" || output.type === "error-json") {
    return JSON.stringify(output.value ?? null) ?? "";
  }
  return "";
}

function outputChars(output: ToolOutput): number {
  if (output.type === "json" || output.type === "error-json") return jsonLength(output.value);
  return outputText(output).length;
}

function messageChars(message: BudgetMessage): number {
  if (typeof message.content === "string") return message.content.length;
  if (!Array.isArray(message.content)) return 0;
  let n = 0;
  for (const part of message.content as Array<Record<string, unknown>>) {
    if (part.type === "text" || part.type === "reasoning") {
      n += typeof part.text === "string" ? part.text.length : 0;
    } else if (part.type === "tool-call") {
      n += jsonLength(part.input);
    } else if (part.type === "tool-result") {
      n += outputChars(part.output as ToolOutput);
    }
  }
  return n;
}

/** Постоянный текст: чистая функция только от (toolName, исходного текста ответа). */
export function textBudgetPlaceholder(toolName: string, text: string): string {
  const head = text.slice(0, MASKED_HEAD_CHARS);
  return `[Earlier ${toolName} result shortened to save context (${text.length} chars). It showed the page at that moment; the page may have changed since. Call browse_snapshot to read the current page. Start of the result: ${head}]`;
}

interface Analysis {
  counts: TextBudgetCounts;
  /** Порядковые номера (по времени среди tool-result) для маскирования с исходным размером. */
  masked: Map<number, number>;
}

function analyse(messages: readonly BudgetMessage[], opts: { startTokens: number }): Analysis {
  let totalChars = 0;
  let toolResults = 0;
  const candidates: Array<{ ordinal: number; chars: number; toolName: string }> = [];
  // Самый новый не ошибочный ответ каждого маскируемого инструмента, любого размера.
  const newestOfTool = new Map<string, number>();

  // Проход 1: размер и кандидаты с их общими порядковыми номерами.
  for (const message of messages) {
    // The system prompt is not history: it is never masked, so it must not move the start threshold either
    // (a provider-level prompt carries it as a `role: 'system'` message).
    if (message.role !== "system") totalChars += messageChars(message);
    if (message.role !== "tool" || !Array.isArray(message.content)) continue;
    for (const part of message.content as Array<{ type?: string; toolName?: string; output?: unknown }>) {
      if (part.type !== "tool-result") continue;
      const ordinal = toolResults++;
      const output = part.output as ToolOutput;
      const toolName = String(part.toolName);
      if (!TEXT_BUDGET_TOOLS.includes(toolName)) continue;
      if (isErrorOutput(output)) continue;
      newestOfTool.set(toolName, ordinal);
      if (hasNonTextContent(output)) continue;
      const chars = outputChars(output);
      if (chars > MASK_MIN_CHARS) candidates.push({ ordinal, chars, toolName });
    }
  }

  const estimatedTokens = Math.ceil(totalChars / 4);
  const masked = new Map<number, number>();
  if (estimatedTokens >= opts.startTokens) {
    const limit = cutoff(toolResults, KEEP_RECENT_TOOL_RESULTS, TEXT_BUDGET_STEP);
    // Самый новый ответ каждого маскируемого инструмента остаётся и за границей: после серии других
    // инструментов (browse_read, ...) последний browse_snapshot — всё ещё единственная таблица элементов,
    // на которую сошлётся следующий browse_act. Монотонно: ответ теряет эту защиту, только когда приходит
    // более новый ответ того же инструмента, и уже не получает её обратно.
    for (const c of candidates) {
      if (c.ordinal < limit && newestOfTool.get(c.toolName) !== c.ordinal) masked.set(c.ordinal, c.chars);
    }
  }
  let elidedChars = 0;
  for (const chars of masked.values()) elidedChars += chars;
  return {
    counts: { estimatedTokens, toolResults, elidedParts: masked.size, elidedChars, totalChars },
    masked,
  };
}

/** Только отчёт: что убрал бы applyTextBudget. Ничего не меняет. */
export function planTextBudget(
  messages: readonly BudgetMessage[],
  opts: { startTokens: number },
): TextBudgetCounts {
  return analyse(messages, opts).counts;
}

/**
 * История, в которой старые большие ответы browse_* заменены постоянной заглушкой. Вход не меняется,
 * неизменённые сообщения общие. Если маскировать нечего, возвращается ТОТ ЖЕ массив.
 */
export function applyTextBudget<M extends BudgetMessage>(
  messages: M[],
  opts: { startTokens: number },
): { messages: M[]; report: TextBudgetCounts } {
  const { counts, masked } = analyse(messages, opts);
  if (masked.size === 0) return { messages, report: counts };

  let ordinal = 0;
  const next = messages.map((message) => {
    if (message.role !== "tool" || !Array.isArray(message.content)) return message;
    let changed = false;
    const content = (message.content as Array<{ type?: string; toolName?: string; output?: unknown }>).map((part) => {
      if (part.type !== "tool-result") return part;
      if (!masked.has(ordinal++)) return part;
      changed = true;
      return {
        ...part,
        output: {
          type: "text" as const,
          value: textBudgetPlaceholder(String(part.toolName), outputText(part.output as ToolOutput)),
        },
      };
    });
    return changed ? ({ ...message, content } as M) : message;
  });
  return { messages: next, report: counts };
}
