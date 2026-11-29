/**
 * Server-provided text made safe to print: a terminal interprets escape
 * sequences, so a name, title or error message from the API must not carry
 * them. Browser-safe and dependency-free.
 * @module @deepseek-ai/dsh-zerobounds/text
 */

/** CSI, OSC, DCS/SOS/PM/APC strings and two-byte ESC sequences, in their 7-bit and 8-bit forms. */
const ESCAPE_SEQUENCE = new RegExp([
  String.raw`(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]?`,
  String.raw`(?:\u001b[\]PX^_]|[\u0090\u0098\u009d\u009e\u009f])[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?`,
  String.raw`\u001b[ -~]?`,
].join('|'), 'gu')

/** C0 and C1 controls, DEL, and the Unicode bidirectional overrides and isolates. */
const CONTROL = new RegExp(String.raw`[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]`, 'gu')

/**
 * Strip terminal escape sequences and control characters from one line of
 * server-provided text.
 * @param text - the untrusted text.
 * @returns the text without escape sequences or control characters (newlines and tabs become spaces).
 */
export function terminalSafe(text: string): string {
  return text.replace(ESCAPE_SEQUENCE, '').replace(/[\t\n\r]+/gu, ' ').replace(CONTROL, '')
}
