/**
 * dsh-supervisor-envelope · Host half.
 *
 * The whole feature lives in the Web client half (lib/client.js): it removes the
 * supervisor callback receipts from the chat stream and pops a small envelope
 * instead. The Host entry exists only so the bundle patch can insert a plugin
 * whose client module ships alongside it.
 */
export const name = 'dsh-supervisor-envelope'

/** Nothing to do on the Host side; the Client module owns the envelope. */
export function apply() {}
