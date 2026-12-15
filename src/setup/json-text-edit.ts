import { findNodeAtLocation, parseTree, type Node } from "jsonc-parser";

// Surgical edits of a JSON(C) text (ahood#2146). jsonc-parser's own `modify` re-formats the whole object it edits,
// which would rewrite the user's own entries next to ours. These helpers touch only the bytes of the thing they add or
// take away, so a removal is the exact inverse of the insertion: a file we added to and then removed from is back,
// byte for byte, as the user wrote it. Comments and formatting elsewhere are never seen.
//
// Every function takes a text and returns a text, and throws when the path is not what the caller said it is (the
// caller has already validated the structure; a throw here is a bug, not a user's file).

type Path = (string | number)[];

const UNIT = "  ";

function nodeAt(text: string, path: Path, type: "object" | "array"): Node {
  const root = parseTree(text, [], { allowTrailingComma: true });
  const node = root && (path.length === 0 ? root : findNodeAtLocation(root, path));
  if (!node || node.type !== type) throw new Error(`json-text-edit: no ${type} at ${JSON.stringify(path)}`);
  return node;
}

/** The leading whitespace of the line `offset` is on. */
function indentAt(text: string, offset: number): string {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart, offset))![0];
}

/** `value` as indented JSON whose lines after the first carry `indent` (the first line is placed by the caller). */
function render(value: unknown, indent: string): string {
  return JSON.stringify(value, null, 2).split("\n").join(`\n${indent}`);
}

const end = (n: Node) => n.offset + n.length;
const splice = (text: string, from: number, to: number, insert: string) => text.slice(0, from) + insert + text.slice(to);

/** Adds `piece` (already rendered, e.g. `"key": {...}` or a value) as the last child of a container node. */
function appendChild(text: string, container: Node, open: string, close: string, piece: (indent: string) => string): string {
  const own = indentAt(text, container.offset);
  const children = container.children ?? [];
  if (children.length === 0) return splice(text, container.offset, end(container), `${open}\n${own}${UNIT}${piece(own + UNIT)}\n${own}${close}`);
  const last = children[children.length - 1];
  const indent = indentAt(text, last.offset);
  return splice(text, end(last), end(last), `,\n${indent}${piece(indent)}`);
}

/** Appends `value` to the array at `path`. */
export function appendToArray(text: string, path: Path, value: unknown): string {
  return appendChild(text, nodeAt(text, path, "array"), "[", "]", (indent) => render(value, indent));
}

/** Adds the property `key` to the object at `path` (`[]` is the root). The key must not exist. */
export function addProperty(text: string, path: Path, key: string, value: unknown): string {
  return appendChild(text, nodeAt(text, path, "object"), "{", "}", (indent) => `${JSON.stringify(key)}: ${render(value, indent)}`);
}

/** Replaces the value at `path` (an object or array element, or a property's value). */
export function replaceValue(text: string, path: Path, value: unknown): string {
  const root = parseTree(text, [], { allowTrailingComma: true });
  const node = root && findNodeAtLocation(root, path);
  if (!node) throw new Error(`json-text-edit: nothing at ${JSON.stringify(path)}`);
  return splice(text, node.offset, end(node), render(value, indentAt(text, node.offset)));
}

/** Takes child `index` out of a container node: the inverse of appendChild for the last child, and safe for any. */
function removeChild(text: string, container: Node, index: number, empty: string): string {
  const children = container.children ?? [];
  if (children.length === 1) return splice(text, container.offset, end(container), empty);
  if (index === 0) return splice(text, children[0].offset, children[1].offset, "");
  return splice(text, end(children[index - 1]), end(children[index]), "");
}

export function removeArrayElement(text: string, path: Path, index: number): string {
  return removeChild(text, nodeAt(text, path, "array"), index, "[]");
}

export function removeProperty(text: string, path: Path, key: string): string {
  const object = nodeAt(text, path, "object");
  const index = (object.children ?? []).findIndex((p) => p.children?.[0]?.value === key);
  if (index < 0) return text;
  return removeChild(text, object, index, "{}");
}
