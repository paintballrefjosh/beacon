import { XMLParser } from 'fast-xml-parser';
import { ImportError } from './types.js';
import { isRecord } from './util.js';
import type { UnknownRecord } from './util.js';

/**
 * A parsed XML element. Every child is an array (see `isArray` below), attributes are prefixed
 * with `@_`, and text content is `#text`. Use the helpers instead of poking at these keys.
 */
export type XmlNode = UnknownRecord;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseAttributeValue: false,
  parseTagValue: false,
  trimValues: true,
  removeNSPrefix: true,
  ignoreDeclaration: true,
  ignorePiTags: true,
  // Entity expansion keeps the library's default hard limits (no external entities exist).
  processEntities: { enabled: true },
  isArray: (_name, _jpath, _isLeaf, isAttribute) => !isAttribute,
});

/** Parse XML text and return the root element's content, checking the root tag name. */
export function parseXml(xml: string, rootTag: string): XmlNode {
  let doc: unknown;
  try {
    doc = parser.parse(xml);
  } catch (e) {
    throw new ImportError(`invalid XML: ${e instanceof Error ? e.message : String(e)}`);
  }
  const root = isRecord(doc) ? doc[rootTag] : undefined;
  const first = Array.isArray(root) ? (root[0] as unknown) : undefined;
  if (first === undefined) throw new ImportError(`not a ${rootTag} document`);
  return xmlNode(first);
}

function xmlNode(value: unknown): XmlNode {
  if (isRecord(value)) return value;
  // An element without attributes or children parses to its text (or '').
  return {
    '#text': typeof value === 'string' || typeof value === 'number' ? String(value) : '',
  };
}

/** All child elements named `name` (empty when there are none). */
export function children(node: XmlNode | undefined, name: string): XmlNode[] {
  const value = node?.[name];
  return Array.isArray(value) ? value.map(xmlNode) : [];
}

export function child(node: XmlNode | undefined, name: string): XmlNode | undefined {
  return children(node, name)[0];
}

/** Attribute value as a string, or undefined. */
export function attr(node: XmlNode | undefined, name: string): string | undefined {
  const v = node?.[`@_${name}`];
  return typeof v === 'string' ? v : undefined;
}

/** Direct text content of an element ('' when none). */
export function text(node: XmlNode | undefined): string {
  const v = node?.['#text'];
  return typeof v === 'string' ? v.trim() : '';
}

/** Numeric attribute (undefined when missing or not finite). */
export function numAttr(node: XmlNode | undefined, name: string): number | undefined {
  const v = attr(node, name);
  if (v === undefined || v.trim() === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
