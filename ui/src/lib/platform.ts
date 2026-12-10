/** True on macOS/iOS, where the shortcut modifier is Cmd rather than Ctrl. */
export const IS_MAC =
	typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.userAgent);

/** The dashboard is served on loopback, so the browser runs on the server machine. */
export const IS_WINDOWS = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

/** Label for the primary shortcut modifier on this platform. */
export const MOD_KEY = IS_MAC ? "Cmd" : "Ctrl";
