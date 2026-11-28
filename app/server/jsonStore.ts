import { rename, writeFile } from "node:fs/promises";

/** Serialize snapshots in request order and publish only complete files. */
export function jsonStore(file: string) {
  let pending = Promise.resolve();
  return (value: unknown) => {
    const snapshot = JSON.stringify(value, null, 2);
    const write = pending.then(async () => {
      await writeFile(file + ".tmp", snapshot, { mode: 0o600 });
      await rename(file + ".tmp", file);
    });
    pending = write.catch(() => {});
    return write;
  };
}
