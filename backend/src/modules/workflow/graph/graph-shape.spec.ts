import { COUNTER_DEPOSIT_GRAPH, CREATE_STAFF_GRAPH } from '@database/seeds/workflow-seed.graphs';
import { parseGraphShape } from './graph-shape';

const node = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: 'end',
  label: id,
  position: { x: 0, y: 0 },
  config: { result: 'completed' },
  ...extra,
});
const edge = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  from: 'a',
  to: 'b',
  label: 'next',
  ...extra,
});
const graph = (nodes: unknown[] = [node('a')], edges: unknown[] = []) => ({ nodes, edges });
const codeOf = (raw: unknown) => {
  const result = parseGraphShape(raw);
  return result.ok ? 'OK' : result.code;
};

describe('parseGraphShape', () => {
  it('TC-WF-200 lets the two planted graphs through unchanged, and a draft that is not finished', () => {
    for (const seed of [CREATE_STAFF_GRAPH, COUNTER_DEPOSIT_GRAPH]) {
      expect(parseGraphShape(seed)).toEqual({ ok: true, graph: seed });
    }
    expect(codeOf(graph([], []))).toBe('OK');
    expect(codeOf(graph([node('a', { type: 'guard', config: {} })], [edge('e1')]))).toBe('OK');
  });

  it('TC-WF-201 keeps only the known properties of a node and of an edge', () => {
    const result = parseGraphShape({
      nodes: [node('a', { html: '<b>x</b>', position: { x: 1, y: 2, z: 3 } })],
      edges: [edge('e1', { onclick: 'x' })],
      extra: true,
    });
    expect(result).toEqual({
      ok: true,
      graph: { nodes: [node('a', { position: { x: 1, y: 2 } })], edges: [edge('e1')] },
    });
  });

  it('TC-WF-202 refuses more than 50 nodes or 200 edges', () => {
    const nodes = Array.from({ length: 51 }, (_, i) => node(`n${i}`));
    expect(codeOf(graph(nodes.slice(0, 50)))).toBe('OK');
    expect(codeOf(graph(nodes))).toBe('TOO_LARGE');
    const edges = Array.from({ length: 201 }, (_, i) => edge(`e${i}`));
    expect(codeOf(graph([node('a')], edges.slice(0, 200)))).toBe('OK');
    expect(codeOf(graph([node('a')], edges))).toBe('TOO_LARGE');
  });

  it('TC-WF-203 refuses a graph over 256 KiB of JSON, counted in bytes', () => {
    const at = (text: string) => graph([node('a', { config: { text } })]);
    expect(codeOf(at('x'.repeat(250 * 1024)))).toBe('OK');
    expect(codeOf(at('x'.repeat(256 * 1024)))).toBe('TOO_LARGE');
    expect(codeOf(at('ệ'.repeat(100 * 1024)))).toBe('TOO_LARGE');
  });

  it.each([
    ['not an object', 'x'],
    ['null', null],
    ['no edges', { nodes: [] }],
    ['nodes is not a list', { nodes: {}, edges: [] }],
    ['a node is null', graph([null])],
    ['two nodes with one id', graph([node('a'), node('a')])],
    ['an id with a space', graph([node('a b')])],
    ['an id with a capital', graph([node('A')])],
    ['an id of 41 characters', graph([node('a'.repeat(41))])],
    ['an unknown type', graph([node('a', { type: 'script' })])],
    ['a label that is not text', graph([node('a', { label: 7 })])],
    ['a label of 81 characters', graph([node('a', { label: 'x'.repeat(81) })])],
    ['no position', graph([node('a', { position: undefined })])],
    ['x is NaN', graph([node('a', { position: { x: NaN, y: 0 } })])],
    ['y is Infinity', graph([node('a', { position: { x: 0, y: Infinity } })])],
    ['x is text', graph([node('a', { position: { x: '1', y: 0 } })])],
    ['x is out of the canvas', graph([node('a', { position: { x: 100_001, y: 0 } })])],
    ['config is a list', graph([node('a', { config: [] })])],
    ['config is null', graph([node('a', { config: null })])],
    ['__proto__ as a key', graph([node('a', { config: JSON.parse('{"__proto__":{"a":1}}') })])],
    ['a NUL, which jsonb cannot hold', graph([node('a', { config: { t: 'a\u0000b' } })])],
    ['a lone surrogate, which jsonb cannot hold', graph([node('a', { label: 'a\ud800' })])],
    ['two edges with one id', graph([node('a')], [edge('e1'), edge('e1')])],
    ['an edge without from', graph([node('a')], [edge('e1', { from: undefined })])],
    ['an edge whose to is not text', graph([node('a')], [edge('e1', { to: 3 })])],
    ['an unknown edge label', graph([node('a')], [edge('e1', { label: 'maybe' })])],
    ['an edge is null', graph([node('a')], [null])],
  ])('TC-WF-204 refuses %s', (_name, raw) => {
    expect(codeOf(raw)).toBe('MALFORMED');
  });

  it('TC-WF-205 refuses a config nested deeper than any form needs', () => {
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 40; i += 1) deep = { a: deep };
    expect(codeOf(graph([node('a', { config: deep })]))).toBe('MALFORMED');
  });
});
