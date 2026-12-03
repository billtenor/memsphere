import assert from "node:assert/strict";
import test from "node:test";
import { Writable } from "node:stream";
import { writeCliChunk } from "../src/cli-transport.js";
import { errorCode } from "../src/commands/cli-errors.js";

// The consumer closing the output reaches the writer as EPIPE, or as
// ECONNRESET on macOS when the write races the close (libuv maps the kernel's
// EPROTOTYPE to ECONNRESET). Both are the same public outcome.
function closedOutput(code: string) {
  return new Writable({
    write(_chunk, _encoding, callback) { callback(Object.assign(new Error(`write ${code}`), { code, syscall: "write" })); }
  }) as unknown as NodeJS.WriteStream;
}

for (const code of ["EPIPE", "ECONNRESET"]) {
  test(`a ${code} from a closed output consumer is reported as OUTPUT_PIPE_CLOSED`, async () => {
    const failure = await writeCliChunk("bytes", closedOutput(code)).then(() => undefined, (error: unknown) => error);
    assert.equal(errorCode(failure), "OUTPUT_PIPE_CLOSED");
    assert.equal(((failure as Error).cause as NodeJS.ErrnoException).code, code);
  });
}

test("other output write failures keep their own classification", async () => {
  const failure = await writeCliChunk("bytes", closedOutput("ENOSPC")).then(() => undefined, (error: unknown) => error);
  assert.equal((failure as NodeJS.ErrnoException).code, "ENOSPC");
  assert.equal(errorCode(failure), "INTERNAL_ERROR");
});

test("a completed write resolves without classifying anything", async () => {
  const written: string[] = [];
  const output = new Writable({ write(chunk, _encoding, callback) { written.push(String(chunk)); callback(); } }) as unknown as NodeJS.WriteStream;
  await writeCliChunk("bytes", output);
  assert.deepEqual(written, ["bytes"]);
});
