/**
 * dsh-supervisor-ui · Host half.
 *
 * The whole feature lives in the Web client half (lib/client.js): a header entry
 * button plus a placeholder panel. The Host entry exists so the bundle patch can
 * insert a plugin whose client module ships alongside it.
 */
export const name = 'dsh-supervisor-ui'

/** Nothing to do on the Host side; the Client module owns the entry. */
export function apply() {}
