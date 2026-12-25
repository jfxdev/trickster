import { createRequire } from 'node:module';

interface Tag {
  readonly name: string;
  readonly uri: string;
  readonly attributes: Readonly<Record<string, { readonly value: string }>>;
}
interface Parser {
  on(event: 'error', handler: (error: Error) => void): void;
  on(event: 'opentag', handler: (tag: Tag) => void): void;
  on(event: 'text', handler: (text: string) => void): void;
  on(event: 'closetag', handler: () => void): void;
  write(source: string): Parser;
  close(): Parser;
}
// Its own declarations do not compile with the strict settings of this repository.
const { SaxesParser } = createRequire(import.meta.url)('saxes') as {
  readonly SaxesParser: new (options: { readonly xmlns: true }) => Parser;
};

export interface XmlNode {
  /** With its prefix. */
  readonly name: string;
  /** Namespace, so that a prefix nobody has declared does not go unnoticed. */
  readonly uri: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: XmlNode[];
  text: string;
}

/** Strict: throws for anything that is not well-formed XML with declared namespaces. */
export function parseXml(source: string): XmlNode {
  const parser = new SaxesParser({ xmlns: true });
  const root: XmlNode = { name: '', uri: '', attributes: {}, children: [], text: '' };
  const path = [root];
  const current = () => path.at(-1) ?? root;
  parser.on('error', (error) => {
    throw error;
  });
  parser.on('opentag', ({ name, uri, attributes }) => {
    const values = Object.entries(attributes).map(([key, { value }]) => [key, value] as const);
    const node: XmlNode = {
      name,
      uri,
      attributes: Object.fromEntries(values),
      children: [],
      text: '',
    };
    current().children.push(node);
    path.push(node);
  });
  parser.on('text', (text) => {
    current().text += text;
  });
  parser.on('closetag', () => {
    path.pop();
  });
  parser.write(source).close();
  const [first] = root.children;
  if (first === undefined) throw new Error('No element');
  return first;
}

export const all = (node: XmlNode | undefined, name: string): readonly XmlNode[] =>
  node?.children.filter((child) => child.name === name) ?? [];
export const one = (node: XmlNode | undefined, ...names: readonly string[]): XmlNode | undefined =>
  names.reduce<XmlNode | undefined>((from, name) => all(from, name)[0], node);

/** Values of `torznab:attr`, by name. */
export function attributesOf(item: XmlNode | undefined): Readonly<Record<string, string[]>> {
  const found: Record<string, string[]> = {};
  for (const { attributes } of all(item, 'torznab:attr')) {
    (found[attributes['name'] ?? ''] ??= []).push(attributes['value'] ?? '');
  }
  return found;
}
