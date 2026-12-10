import { fileURLToPath } from "node:url";

/** Relaunch our actual TypeScript entry point, never an npm .cmd shim or the caller's script. */
export async function resolveOverstoryBin(): Promise<string> {
	return fileURLToPath(new URL("../index.ts", import.meta.url));
}
