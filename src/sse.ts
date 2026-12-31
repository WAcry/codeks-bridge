// Server-sent events: a small parser for upstream streams and a formatter for
// the stream we send to codeks.

export interface SseEvent {
  event: string | undefined;
  data: string;
}

/** Parses an SSE byte stream. Comment lines (keepalives) are skipped. */
export async function* parseSse(body: AsyncIterable<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  const newline = /\r\n?|\n/g;
  let partial = "";
  let trailingCR = false;
  let event: string | undefined;
  let data: string | undefined;

  function* takeLines(text: string): Generator<SseEvent> {
    // Scan only the new chunk. A single large JSON line can span many reads.
    // Defer a trailing CR until we know whether the next byte is LF.
    if (trailingCR) text = "\r" + text;
    trailingCR = text.endsWith("\r");
    if (trailingCR) text = text.slice(0, -1);
    let start = 0;
    let match;
    while ((match = newline.exec(text))) {
      const line = partial + text.slice(start, match.index);
      partial = "";
      start = newline.lastIndex;
      if (line === "") {
        if (data !== undefined) yield { event, data };
        event = undefined;
        data = undefined;
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") {
        data = data === undefined ? value : data + "\n" + value;
      } else if (field === "event") {
        event = value;
      }
    }
    partial += text.slice(start);
  }

  for await (const chunk of body) {
    for (const item of takeLines(decoder.decode(chunk, { stream: true }))) yield item;
  }
  yield* takeLines(decoder.decode() + "\n\n");
}

/** Parses each SSE data payload as JSON. "[DONE]" ends the stream. */
export async function* parseJsonSse(
  body: AsyncIterable<Uint8Array>,
): AsyncGenerator<{ event: string | undefined; json: any }> {
  for await (const ev of parseSse(body)) {
    const text = ev.data.trim();
    if (text === "") continue;
    if (text === "[DONE]") return;
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`upstream sent an SSE event that is not JSON: ${text.slice(0, 200)}`);
    }
    yield { event: ev.event, json };
  }
}

export function formatSse(data: unknown, event?: string): string {
  const head = event ? `event: ${event}\n` : "";
  return `${head}data: ${JSON.stringify(data)}\n\n`;
}
