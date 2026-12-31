/**
 * Accepted archive namespace: relative, portable POSIX components. Libraries
 * must not get to reinterpret separators, drive names or Windows aliases after
 * a destination has been checked. Ordinary TAR './' prefixes are equivalent.
 */
export function isAllowedArchiveEntry(name: string, directory = false): boolean {
  // NUL..US and DEL are outside a portable member name. The range is the check.
  // eslint-disable-next-line no-control-regex -- refuse control characters in archive names
  if (!name || /[\\\u0000-\u001f\u007f<>:"|?*]/u.test(name) || name.startsWith('/')) return false;
  while (name.startsWith('./')) name = name.slice(2);
  if (directory && (name === '' || name === '.')) return true;
  if (directory && name.endsWith('/')) name = name.slice(0, -1);
  return name.split('/').every(part => part !== '' && part !== '.' && part !== '..' && !/[. ]$/.test(part));
}
