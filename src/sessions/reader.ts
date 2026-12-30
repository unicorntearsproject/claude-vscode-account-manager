import * as fs from "fs";

/** Session files reach hundreds of megabytes, so only their ends are ever read. */
export const END_BYTES = 64 * 1024;
/** A bigger gap than this is skipped: reading starts again from the end. */
export const MAX_CATCH_UP = 1024 * 1024;

export interface ReadResult {
  lines: string[];
  /** Where the next read starts: just after the last complete line. */
  offset: number;
  /** The file was cut or skipped ahead, so what was pending before may be stale. */
  restarted: boolean;
}

/** Complete lines of `buf`, and how many bytes they take. Splits on bytes, so no character is cut. */
function completeLines(buf: Buffer): { lines: string[]; used: number } {
  const end = buf.lastIndexOf(0x0a);
  if (end < 0) return { lines: [], used: 0 };
  return { lines: buf.toString("utf8", 0, end).split("\n").filter(Boolean), used: end + 1 };
}

async function readRange(handle: fs.promises.FileHandle, start: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(Math.max(0, length));
  const { bytesRead } = await handle.read(buf, 0, buf.length, start);
  return buf.subarray(0, bytesRead);
}

/** The last part of a file, from the first line that starts inside it. */
async function readTail(handle: fs.promises.FileHandle, size: number, from: number): Promise<{ lines: string[]; offset: number }> {
  const buf = await readRange(handle, from, size - from);
  const skip = from === 0 ? 0 : buf.indexOf(0x0a) + 1;
  if (from > 0 && skip === 0) return { lines: [], offset: size }; // one huge line: wait for the next
  const { lines, used } = completeLines(buf.subarray(skip));
  return { lines, offset: from + skip + used };
}

/** First read of a file: its first and last {@link END_BYTES}. */
export async function readEnds(file: string, size: number): Promise<ReadResult> {
  const handle = await fs.promises.open(file, "r");
  try {
    if (size <= 2 * END_BYTES) return { ...(await readTail(handle, size, 0)), restarted: false };
    const head = completeLines(await readRange(handle, 0, END_BYTES)).lines;
    const tail = await readTail(handle, size, size - END_BYTES);
    return { lines: [...head, ...tail.lines], offset: tail.offset, restarted: false };
  } finally {
    await handle.close();
  }
}

/** What was appended since `offset`. */
export async function readAppended(file: string, size: number, offset: number): Promise<ReadResult> {
  const handle = await fs.promises.open(file, "r");
  try {
    if (size < offset || size - offset > MAX_CATCH_UP) {
      return { ...(await readTail(handle, size, Math.max(0, size - END_BYTES))), restarted: true };
    }
    const { lines, used } = completeLines(await readRange(handle, offset, size - offset));
    return { lines, offset: offset + used, restarted: false };
  } finally {
    await handle.close();
  }
}
