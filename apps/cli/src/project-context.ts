import { LocalStateError, writePrivateBuffer } from "./local-state.js";

// Includes all active enforce memories plus profile, adopted excerpts and quote guards.
// Check serialized UTF-8 bytes before replacing the snapshot; readers use the same bound.
export const PROJECT_CONTEXT_MAXIMUM_BYTES = 1024 * 1024;

export async function writeProjectContext(target: string, value: unknown): Promise<void> {
  const bytes = Buffer.from(`${JSON.stringify(value, undefined, 2)}\n`, "utf8");
  if (bytes.byteLength > PROJECT_CONTEXT_MAXIMUM_BYTES) {
    throw new LocalStateError("invalid");
  }
  await writePrivateBuffer(target, bytes);
}
