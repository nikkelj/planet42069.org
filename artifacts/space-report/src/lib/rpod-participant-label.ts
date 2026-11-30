/**
 * Watch-table label for an RPOD participant.
 * Names come from the /api/rpod events payload (catalog lookup on the server).
 * Fall back to the NORAD id alone when the catalog has no name.
 */
export function participantLabel(m: { norad: number; name?: string | null }): string {
  const name = m.name?.trim();
  return name ? `${name} (${m.norad})` : String(m.norad);
}
