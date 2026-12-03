import neo4j from 'neo4j-driver';
import {
  CYCLE_MAX_SPAN_MS,
  CYCLE_MIN_ACCOUNTS,
  GRAPH_ALERT_SCORE,
  PASS_THROUGH_MAX_MS,
  SMURF_MIN_MULES,
  SMURF_WINDOW_MS,
  consolidateGraphAlerts,
  type DetectedGraphAlert,
} from '../graph-alerts';
import type { GraphQueryRunner } from './neo4j-client';

/**
 * Full-graph conservative `LAYERING_CYCLE` query (plan §7):
 * 3..5 edges, >= 3 distinct accounts, <= 48h total span, >= 95% retained at every step.
 */
export const DETECT_LAYERING_CYCLES_CYPHER = `
MATCH (s:Account)-[e0:SENT]->(n1:Account)
MATCH p = (n1)-[:SENT*2..4]->(s)
WITH s, e0, p, relationships(p) AS rels
WHERE last(rels).at - e0.at <= $maxSpanMs
  AND (rels[0].at > e0.at OR (rels[0].at = e0.at AND rels[0].transferId > e0.transferId))
  AND (rels[0].amount >= e0.amount OR 100 * rels[0].amount >= 95 * e0.amount)
  AND ALL(i IN range(0, size(rels) - 2) WHERE
       (rels[i+1].at > rels[i].at OR (rels[i+1].at = rels[i].at AND rels[i+1].transferId > rels[i].transferId))
       AND (rels[i+1].amount >= rels[i].amount OR 100 * rels[i+1].amount >= 95 * rels[i].amount))
WITH [s.id] + [n IN nodes(p)[0..-1] | n.id] AS accList,
     [e0.transferId] + [r IN rels | r.transferId] AS transferIds
WITH reduce(u = [], a IN accList | CASE WHEN a IN u THEN u ELSE u + a END) AS accounts,
     transferIds
WHERE size(accounts) >= $minAccounts
RETURN accounts, transferIds
`.trim();

/**
 * Incremental `LAYERING_CYCLE` query anchored on one transfer (as closing edge or starting edge),
 * for fast online evaluation in `graph-sync` (G4).
 */
export const DETECT_LAYERING_CYCLES_FOR_TX_CYPHER = `
MATCH (a:Account)-[t:SENT {transferId: $transferId}]->(b:Account)
CALL {
  WITH a, b, t
  MATCH p = (b)-[:SENT*2..4]->(a)
  WITH t AS e0, a AS s, p, relationships(p) AS rels
  WHERE last(rels).at - e0.at <= $maxSpanMs
    AND (rels[0].at > e0.at OR (rels[0].at = e0.at AND rels[0].transferId > e0.transferId))
    AND (rels[0].amount >= e0.amount OR 100 * rels[0].amount >= 95 * e0.amount)
    AND ALL(i IN range(0, size(rels) - 2) WHERE
         (rels[i+1].at > rels[i].at OR (rels[i+1].at = rels[i].at AND rels[i+1].transferId > rels[i].transferId))
         AND (rels[i+1].amount >= rels[i].amount OR 100 * rels[i+1].amount >= 95 * rels[i].amount))
  RETURN [s.id] + [n IN nodes(p)[0..-1] | n.id] AS accList,
         [e0.transferId] + [r IN rels | r.transferId] AS transferIds
  UNION
  WITH a, b, t
  MATCH p = (b)-[:SENT*2..4]->(a)
  WITH t AS eLast, b AS s, p, relationships(p) AS rels
  WHERE eLast.at - rels[0].at <= $maxSpanMs
    AND (eLast.at > last(rels).at OR (eLast.at = last(rels).at AND eLast.transferId > last(rels).transferId))
    AND (eLast.amount >= last(rels).amount OR 100 * eLast.amount >= 95 * last(rels).amount)
    AND ALL(i IN range(0, size(rels) - 2) WHERE
         (rels[i+1].at > rels[i].at OR (rels[i+1].at = rels[i].at AND rels[i+1].transferId > rels[i].transferId))
         AND (rels[i+1].amount >= rels[i].amount OR 100 * rels[i+1].amount >= 95 * rels[i].amount))
  RETURN [n IN nodes(p) | n.id] AS accList,
         [r IN rels | r.transferId] + [eLast.transferId] AS transferIds
}
WITH reduce(u = [], acc IN accList | CASE WHEN acc IN u THEN u ELSE u + acc END) AS accounts,
     transferIds
WHERE size(accounts) >= $minAccounts
RETURN accounts, transferIds
`.trim();

/** Full-graph conservative `SMURF_GATHER` query (plan §7): >= 5 mules in 24h converging on one D. */
export const DETECT_SMURF_GATHER_CYPHER = `
MATCH (s:Account)-[anchor:SENT]->(:Account)
MATCH (s)-[a:SENT]->(m:Account)
WHERE a.at >= anchor.at - $windowMs
  AND (a.at < anchor.at OR (a.at = anchor.at AND a.transferId <= anchor.transferId))
  AND m <> s
MATCH (m)-[b:SENT]->(d:Account)
WHERE d <> s AND d <> m
  AND b.at <= a.at + $windowMs
  AND (b.at > a.at OR (b.at = a.at AND b.transferId > a.transferId))
WITH s, anchor, d,
     collect(DISTINCT m.id) AS mules,
     collect(DISTINCT a) + collect(DISTINCT b) AS allEdges
WHERE size(mules) >= $minMules
UNWIND allEdges AS e
WITH s, anchor, d, mules, e
ORDER BY e.at ASC, e.transferId ASC
RETURN [s.id] + mules + [d.id] AS accounts,
       collect(DISTINCT e.transferId) AS transferIds
`.trim();

/** Incremental `SMURF_GATHER` query triggered when an edge `t` (either S->M or M->D) arrives. */
export const DETECT_SMURF_GATHER_FOR_TX_CYPHER = `
MATCH (u:Account)-[t:SENT {transferId: $transferId}]->(v:Account)
CALL {
  WITH u, v, t
  WITH u AS s, t AS anchor
  MATCH (s)-[a:SENT]->(m:Account)
  WHERE a.at >= anchor.at - $windowMs
    AND (a.at < anchor.at OR (a.at = anchor.at AND a.transferId <= anchor.transferId))
    AND m <> s
  MATCH (m)-[b:SENT]->(d:Account)
  WHERE d <> s AND d <> m
    AND b.at <= a.at + $windowMs
    AND (b.at > a.at OR (b.at = a.at AND b.transferId > a.transferId))
  RETURN s, anchor, d, m, a, b
  UNION
  WITH u, v, t
  WITH u AS m0, v AS d, t AS b0
  MATCH (s:Account)-[a0:SENT]->(m0)
  WHERE s <> m0 AND s <> d
    AND b0.at <= a0.at + $windowMs
    AND (b0.at > a0.at OR (b0.at = a0.at AND b0.transferId > a0.transferId))
  MATCH (s)-[anchor:SENT]->(:Account)
  WHERE anchor.at >= a0.at AND anchor.at <= a0.at + $windowMs
  MATCH (s)-[a:SENT]->(m:Account)
  WHERE a.at >= anchor.at - $windowMs
    AND (a.at < anchor.at OR (a.at = anchor.at AND a.transferId <= anchor.transferId))
    AND m <> s
  MATCH (m)-[b:SENT]->(d)
  WHERE d <> s AND d <> m
    AND b.at <= a.at + $windowMs
    AND (b.at > a.at OR (b.at = a.at AND b.transferId > a.transferId))
  RETURN s, anchor, d, m, a, b
}
WITH s, anchor, d,
     collect(DISTINCT m.id) AS mules,
     collect(DISTINCT a) + collect(DISTINCT b) AS allEdges
WHERE size(mules) >= $minMules
UNWIND allEdges AS e
WITH s, anchor, d, mules, e
ORDER BY e.at ASC, e.transferId ASC
RETURN [s.id] + mules + [d.id] AS accounts,
       collect(DISTINCT e.transferId) AS transferIds
`.trim();

/** Full-graph conservative `PASS_THROUGH` query (plan §7): <= 6h, exact +-1%, W != S. */
export const DETECT_PASS_THROUGH_CYPHER = `
MATCH (s:Account)-[e1:SENT]->(r:Account)-[e2:SENT]->(w:Account)
WHERE w <> s AND w <> r
  AND e2.at <= e1.at + $maxMs
  AND (e2.at > e1.at OR (e2.at = e1.at AND e2.transferId > e1.transferId))
  AND abs(e2.amount - e1.amount) <= e1.amount / 100 + 1
  AND 100 * abs(e2.amount - e1.amount) <= e1.amount
RETURN [s.id, r.id, w.id] AS accounts,
       [e1.transferId, e2.transferId] AS transferIds
`.trim();

/** Incremental `PASS_THROUGH` query centered on one transfer (as e1 or e2). */
export const DETECT_PASS_THROUGH_FOR_TX_CYPHER = `
MATCH (u:Account)-[t:SENT {transferId: $transferId}]->(v:Account)
CALL {
  WITH u, v, t
  WITH u AS s, v AS r, t AS e1
  MATCH (r)-[e2:SENT]->(w:Account)
  WHERE w <> s AND w <> r
    AND e2.at <= e1.at + $maxMs
    AND (e2.at > e1.at OR (e2.at = e1.at AND e2.transferId > e1.transferId))
    AND abs(e2.amount - e1.amount) <= e1.amount / 100 + 1
    AND 100 * abs(e2.amount - e1.amount) <= e1.amount
  RETURN [s.id, r.id, w.id] AS accounts, [e1.transferId, e2.transferId] AS transferIds
  UNION
  WITH u, v, t
  WITH u AS r, v AS w, t AS e2
  MATCH (s:Account)-[e1:SENT]->(r)
  WHERE w <> s AND w <> r
    AND e2.at <= e1.at + $maxMs
    AND (e2.at > e1.at OR (e2.at = e1.at AND e2.transferId > e1.transferId))
    AND abs(e2.amount - e1.amount) <= e1.amount / 100 + 1
    AND 100 * abs(e2.amount - e1.amount) <= e1.amount
  RETURN [s.id, r.id, w.id] AS accounts, [e1.transferId, e2.transferId] AS transferIds
}
RETURN accounts, transferIds
`.trim();

function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(item => String(item)) : [];
}

/** Scans the whole Neo4j graph for all 3 conservative alert patterns (plan §7, G3). */
export async function detectNeo4jAlerts(client: GraphQueryRunner): Promise<DetectedGraphAlert[]> {
  const [cycles, smurfs, passThroughs] = await Promise.all([
    client.runRead(DETECT_LAYERING_CYCLES_CYPHER, {
      maxSpanMs: neo4j.int(CYCLE_MAX_SPAN_MS),
      minAccounts: neo4j.int(CYCLE_MIN_ACCOUNTS),
    }),
    client.runRead(DETECT_SMURF_GATHER_CYPHER, {
      windowMs: neo4j.int(SMURF_WINDOW_MS),
      minMules: neo4j.int(SMURF_MIN_MULES),
    }),
    client.runRead(DETECT_PASS_THROUGH_CYPHER, {
      maxMs: neo4j.int(PASS_THROUGH_MAX_MS),
    }),
  ]);

  const raw: DetectedGraphAlert[] = [
    ...cycles.records.map(r => ({
      pattern: 'LAYERING_CYCLE' as const,
      accounts: toStringArray(r.get('accounts')),
      transferIds: toStringArray(r.get('transferIds')),
      score: GRAPH_ALERT_SCORE.LAYERING_CYCLE,
    })),
    ...smurfs.records.map(r => ({
      pattern: 'SMURF_GATHER' as const,
      accounts: toStringArray(r.get('accounts')),
      transferIds: toStringArray(r.get('transferIds')),
      score: GRAPH_ALERT_SCORE.SMURF_GATHER,
    })),
    ...passThroughs.records.map(r => ({
      pattern: 'PASS_THROUGH' as const,
      accounts: toStringArray(r.get('accounts')),
      transferIds: toStringArray(r.get('transferIds')),
      score: GRAPH_ALERT_SCORE.PASS_THROUGH,
    })),
  ];

  return consolidateGraphAlerts(raw);
}

/** Incremental alert detection around one transfer (for `graph-sync` in G4). */
export async function detectNeo4jAlertsForTransfer(
  client: GraphQueryRunner,
  transferId: string,
): Promise<DetectedGraphAlert[]> {
  const [cycles, smurfs, passThroughs] = await Promise.all([
    client.runRead(DETECT_LAYERING_CYCLES_FOR_TX_CYPHER, {
      transferId,
      maxSpanMs: neo4j.int(CYCLE_MAX_SPAN_MS),
      minAccounts: neo4j.int(CYCLE_MIN_ACCOUNTS),
    }),
    client.runRead(DETECT_SMURF_GATHER_FOR_TX_CYPHER, {
      transferId,
      windowMs: neo4j.int(SMURF_WINDOW_MS),
      minMules: neo4j.int(SMURF_MIN_MULES),
    }),
    client.runRead(DETECT_PASS_THROUGH_FOR_TX_CYPHER, {
      transferId,
      maxMs: neo4j.int(PASS_THROUGH_MAX_MS),
    }),
  ]);

  const raw: DetectedGraphAlert[] = [
    ...cycles.records.map(r => ({
      pattern: 'LAYERING_CYCLE' as const,
      accounts: toStringArray(r.get('accounts')),
      transferIds: toStringArray(r.get('transferIds')),
      score: GRAPH_ALERT_SCORE.LAYERING_CYCLE,
    })),
    ...smurfs.records.map(r => ({
      pattern: 'SMURF_GATHER' as const,
      accounts: toStringArray(r.get('accounts')),
      transferIds: toStringArray(r.get('transferIds')),
      score: GRAPH_ALERT_SCORE.SMURF_GATHER,
    })),
    ...passThroughs.records.map(r => ({
      pattern: 'PASS_THROUGH' as const,
      accounts: toStringArray(r.get('accounts')),
      transferIds: toStringArray(r.get('transferIds')),
      score: GRAPH_ALERT_SCORE.PASS_THROUGH,
    })),
  ];

  return consolidateGraphAlerts(raw);
}
