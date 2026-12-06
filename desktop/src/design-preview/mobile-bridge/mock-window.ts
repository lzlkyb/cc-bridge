// Keep current titlebar code intact while denying native desktop privileges to the preview.
export function getCurrentWindow(): never { throw new Error('Design preview has no native window'); }
export async function currentMonitor() { return null; }
