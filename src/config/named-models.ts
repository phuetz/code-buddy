/**
 * The models someone named in this process: on the command line, or saved for a
 * provider. Such a name is sent as it is, even when no list here knows it; only the
 * service refuses it. A default inherited by a secondary call is not one.
 */
const named = new Set<string>();

export function rememberNamedModel(model: string | null | undefined): void {
  if (model?.trim()) named.add(model.trim().toLowerCase());
}

export function isNamedModel(model: string): boolean {
  return named.has(model.trim().toLowerCase());
}
