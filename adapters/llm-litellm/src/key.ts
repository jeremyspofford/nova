// The gateway's access key: a file only its owner can read, made on this
// machine by the gateway's start command.

import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";

/** Why the key cannot be used, in words for the seat's state. */
export class KeyFileError extends Error {}

export function readKeyFile(path: string): string {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (e) {
    throw new KeyFileError((e as NodeJS.ErrnoException).code === "ENOENT" ? "the model gateway has not been started on this machine yet" : "the hub cannot read the model gateway's key file");
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o077) !== 0) throw new KeyFileError("the model gateway's key file can be read by other users (it must be 0600)");
    const key = st.size <= 1024 ? readFileSync(fd, "utf8").trim() : "";
    if (!/^sk-[A-Za-z0-9_-]{20,200}$/.test(key)) throw new KeyFileError("the model gateway's key file does not hold a key");
    return key;
  } finally {
    closeSync(fd);
  }
}
