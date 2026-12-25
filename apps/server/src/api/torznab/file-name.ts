const MAX_LENGTH = 100;

/**
 * A file name for torrent metadata. Release names are untrusted, so only letters, digits, dots, hyphens and
 * underscores of ASCII are left: nothing that could end a header, leave a directory or hide an extension.
 */
export function torrentFileName(name: string): string {
  const plain = name
    .normalize('NFKD')
    .replaceAll(/\p{M}/gu, '')
    .replaceAll(/[^A-Za-z0-9._-]+/g, '.')
    .replaceAll(/\.{2,}/g, '.')
    .slice(0, MAX_LENGTH)
    .replaceAll(/^[._-]+|[._-]+$/g, '');
  return `${plain === '' ? 'release' : plain}.torrent`;
}
