/** Stream RFC 4180 records across byte boundaries without buffering the file. */
export async function* csvStream(
  body: ReadableStream<Uint8Array>,
  source: string,
): AsyncGenerator<string[]> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let row: string[] = [];
  let field = "";
  let state: "plain" | "quoted" | "afterQuote" = "plain";
  let skipLf = false;
  let rowSize = 0;
  let rowNumber = 1;
  let done = false;

  function invalid(reason: string): never {
    throw new Error(`${source} CSV row ${rowNumber}: ${reason}`);
  }

  function* consume(text: string): Generator<string[]> {
    const special = /[",\r\n]/g;
    let start = 0;
    while (start < text.length) {
      if (skipLf) {
        skipLf = false;
        if (text[start] === "\n") { start++; continue; }
      }
      special.lastIndex = start;
      const match = special.exec(text);
      const end = match?.index ?? text.length;
      rowSize += end - start + Number(Boolean(match));
      if (rowSize > 8 * 1024 * 1024) invalid("row exceeds 8 MiB");
      if (end > start) {
        if (state === "afterQuote") invalid("unexpected text after a closing quote");
        field += text.slice(start, end);
      }
      if (!match) break;
      const char = match[0];
      start = end + 1;
      if (state === "quoted") {
        if (char === '"') state = "afterQuote";
        else field += char;
      } else if (char === '"') {
        if (state === "afterQuote") field += '"';
        else if (field.length) invalid("quote inside an unquoted field");
        state = "quoted";
      } else {
        const blankLine = !row.length && !field && state === "plain" && char !== ",";
        row.push(field);
        field = "";
        state = "plain";
        if (char !== ",") {
          if (!blankLine) yield row;
          row = [];
          rowSize = 0;
          rowNumber++;
          skipLf = char === "\r";
        }
      }
    }
  }

  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) { done = true; break; }
      yield* consume(decoder.decode(chunk.value, { stream: true }));
    }
    yield* consume(decoder.decode());
    if ((state as string) === "quoted") invalid("unterminated quoted field");
    if (rowSize) yield [...row, field];
  } finally {
    if (!done) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
