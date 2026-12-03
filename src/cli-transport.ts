/** Await each write before requesting another chunk from a streaming encoder. */
export function writeCliChunk(chunk: string | Uint8Array, stdout: NodeJS.WriteStream = process.stdout): Promise<void> {
  return new Promise((resolve, reject) => {
    // Node calls the write callback and emits the stream failure. Account for
    // both notifications while this write owns the output.
    const onError = (error: Error) => reject(outputFailure(error));
    stdout.once("error", onError);
    stdout.write(chunk, error => {
      if (error) {
        setImmediate(() => {
          stdout.off("error", onError);
          reject(outputFailure(error));
        });
      } else {
        stdout.off("error", onError);
        resolve();
      }
    });
  });
}

// A consumer that closes the CLI output surfaces as EPIPE on most systems. On
// macOS a write racing the peer's close fails with EPROTOTYPE, which libuv
// reports as ECONNRESET. Both mean the reader went away, not a command fault.
function outputFailure(error: Error): Error {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EPIPE" || code === "ECONNRESET"
    ? Object.assign(new Error("CLI output consumer closed", { cause: error }), { code: "OUTPUT_PIPE_CLOSED" })
    : error;
}
