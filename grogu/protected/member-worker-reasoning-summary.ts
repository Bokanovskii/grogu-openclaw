import { isRecord } from "@openclaw/normalization-core/record-coerce";

function summaryText(value: unknown): string | undefined {
  return isRecord(value) && value.type === "summary_text" && typeof value.text === "string"
    ? value.text
    : undefined;
}

/** Project only provider-designated summaries; private reasoning never enters the chat. */
export function createOwnerReasoningSummary(emit: (delta: string) => Promise<void>) {
  const sent = new Map<string, string>();
  const append = async (key: string, value: string, delta: boolean) => {
    const previous = sent.get(key) ?? "";
    const suffix = delta ? value : value.startsWith(previous) ? value.slice(previous.length) : "";
    if (!suffix) {
      return;
    }
    await emit(`${!previous && sent.size > 0 ? "\n\n" : ""}${suffix}`);
    sent.set(key, previous + suffix);
  };
  const fromItem = async (item: unknown, outputIndex: number) => {
    if (!isRecord(item) || item.type !== "reasoning" || !Array.isArray(item.summary)) {
      return;
    }
    for (const [summaryIndex, part] of item.summary.entries()) {
      const summary = summaryText(part);
      if (summary) {
        await append(`${outputIndex}:${summaryIndex}`, summary, false);
      }
    }
  };
  return async (event: Record<string, unknown>) => {
    if (event.type === "response.completed") {
      if (isRecord(event.response) && Array.isArray(event.response.output)) {
        for (const [index, item] of event.response.output.entries()) {
          await fromItem(item, index);
        }
      }
      return;
    }
    const outputIndex = event.output_index ?? 0;
    if (typeof outputIndex !== "number" || !Number.isSafeInteger(outputIndex) || outputIndex < 0) {
      return;
    }
    if (event.type === "response.output_item.done") {
      await fromItem(event.item, outputIndex);
      return;
    }
    const summaryIndex = event.summary_index ?? 0;
    if (
      typeof summaryIndex !== "number" ||
      !Number.isSafeInteger(summaryIndex) ||
      summaryIndex < 0
    ) {
      return;
    }
    const key = `${outputIndex}:${summaryIndex}`;
    if (event.type === "response.reasoning_summary_text.delta" && typeof event.delta === "string") {
      await append(key, event.delta, true);
    } else if (
      event.type === "response.reasoning_summary_text.done" &&
      typeof event.text === "string"
    ) {
      await append(key, event.text, false);
    } else if (
      event.type === "response.reasoning_summary_part.added" ||
      event.type === "response.reasoning_summary_part.done"
    ) {
      const text = summaryText(event.part);
      if (text) {
        await append(key, text, false);
      }
    }
  };
}
