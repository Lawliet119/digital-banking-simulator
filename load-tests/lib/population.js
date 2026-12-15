// P0-A (docs/plans/2026-12-05-load-scenarios-v2.md §1.3, §1.4): the plan of a load population, made once by `prepare`
// and stored in the fixture. k6 has no seeded generator that is the same on every run, so every random choice
// (rotation order, address books, Zipf table) is drawn here, from a string seed, and k6 only reads it.
// Pure ES module: runs in node (prepare, tests) and in k6.

/** Sessions per J2 rotation: a customer's two transfers are P / (transfers per second) seconds apart (§1.4). */
export const CONTACTS_PER_CUSTOMER = 4;
/** Zipf exponent of §1.3. With it 20 % of 8.000 customers take about 89 % of the views (the spec's "70 %" is wrong). */
export const ZIPF_S = 1.1;
/** The smallest population in which a customer can have 4 distinct contacts and a rotation means something. */
export const MIN_CLEAN = CONTACTS_PER_CUSTOMER + 2;
/** Log-normal transfer amount parameters of §1.3 (VND). */
export const LOGNORMAL_MEDIAN = 300000;
export const LOGNORMAL_SIGMA = 1.0;
export const LOGNORMAL_MIN = 10000;
export const LOGNORMAL_MAX = 9000000;
/** Journey session mix of §1.2: 35 % J1 (4 req), 55 % J2 (7 req), 10 % J3 (3 req) => 5.55 req/session. */
export const JOURNEY_WEIGHTS = { J1: 0.35, J2: 0.55, J3: 0.1 };
export const AVG_REQUESTS_PER_SESSION = 0.35 * 4 + 0.55 * 7 + 0.1 * 3;

/** 32-bit hash of a string (xmur3): the seed of the generator below. */
function hashSeed(text) {
  let h = 1779033703 ^ text.length;
  for (let i = 0; i < text.length; i += 1) {
    h = Math.imul(h ^ text.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^ (h >>> 16)) >>> 0;
}

/** Deterministic uniform [0, 1) generator (mulberry32) from a string seed. */
export function rng(seed) {
  let a = hashSeed(String(seed));
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates shuffle of 0..n-1. */
export function permutation(n, random) {
  const out = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Cumulative Zipf table over `n` customers whose rank order is the shuffle `rank` (rank[i] = customer at rank i). */
export function zipfCdf(n, s = ZIPF_S) {
  const cdf = new Array(n);
  let total = 0;
  for (let r = 0; r < n; r += 1) {
    total += Math.pow(r + 1, -s);
    cdf[r] = total;
  }
  for (let r = 0; r < n; r += 1) cdf[r] /= total;
  return cdf;
}

/** The rank (0-based) a uniform draw `u` falls in. */
export function zipfRank(cdf, u) {
  let lo = 0;
  let hi = cdf.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cdf[mid] < u) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The plan for `clean` customers (indexes 0..clean-1 of the fixture's customer list).
 * `perm`: J2 rotation, session k uses customer perm[k mod clean].
 * `rank`: Zipf order, J1/J3 draw the customer at rank zipfRank(cdf, u).
 * `contacts[i]`: 4 distinct other clean customers, the only recipients customer i ever pays.
 */
export function planPopulation({ seed, clean }) {
  if (!Number.isInteger(clean) || clean < MIN_CLEAN) throw new Error(`Population needs at least ${MIN_CLEAN} customers`);
  const random = rng(seed);
  const perm = permutation(clean, random);
  const rank = permutation(clean, random);
  const contacts = [];
  for (let i = 0; i < clean; i += 1) {
    const picked = new Set();
    while (picked.size < CONTACTS_PER_CUSTOMER) {
      const j = Math.floor(random() * clean);
      if (j !== i) picked.add(j);
    }
    contacts.push([...picked].sort((x, y) => x - y));
  }
  return { version: 1, seed: String(seed), clean, zipfS: ZIPF_S, perm, rank, cdf: zipfCdf(clean), contacts };
}

/** Share of the Zipf mass held by the top `fraction` of the ranks (what the manifest reports). */
export function zipfTopShare(cdf, fraction = 0.2) {
  return cdf[Math.max(0, Math.round(cdf.length * fraction) - 1)];
}

/** Customer index of J2 session `k`. */
export function j2Customer(plan, k) {
  return plan.perm[k % plan.clean];
}

/** Customer index of a J1/J3 session drawn with uniform `u`. */
export function zipfCustomer(plan, u) {
  return plan.rank[zipfRank(plan.cdf, u)];
}

/** Recipient (customer index) of the n-th transfer of customer `i`: the contacts in turn. */
export function recipientOf(plan, i, n) {
  return plan.contacts[i][n % CONTACTS_PER_CUSTOMER];
}

/**
 * Row-oriented helpers for k6's SharedArray `plan` (each element is `{ perm, rank, cdf, contacts }`).
 * Keeping both forms in one module lets Node tests and k6 VUs share the exact same selection math.
 */
export function j2CustomerFromRows(rows, k) {
  const n = rows.length;
  return rows[((k % n) + n) % n].perm;
}

export function zipfCustomerFromRows(rows, u) {
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].cdf < u) lo = mid + 1;
    else hi = mid;
  }
  return rows[lo].rank;
}

export function recipientFromRows(rows, customerIdx, n) {
  const contacts = rows[customerIdx].contacts;
  return contacts[((n % contacts.length) + contacts.length) % contacts.length];
}

/**
 * Two independent deterministic uniform numbers in (0, 1) hashed from (seed, salt, index).
 * Used inside k6 VUs where mutable RNG state is not shared across VUs.
 */
export function hashPair(seed, salt, index) {
  let a = hashSeed(`${seed}:${salt}:${index}`);
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) + 0.5) / 4294967296;
  };
  return [next(), next()];
}

/**
 * Log-normal transfer amount (§1.3): median 300.000 VND, sigma = 1.0, clamped to [10.000, 9.000.000] VND,
 * rounded to 1.000 VND, returned as a decimal integer string for the API.
 */
export function logNormalAmount(seed, index) {
  const [u1, u2] = hashPair(seed, "amt", index);
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const raw = LOGNORMAL_MEDIAN * Math.exp(LOGNORMAL_SIGMA * z);
  const clamped = Math.min(LOGNORMAL_MAX, Math.max(LOGNORMAL_MIN, raw));
  return String(Math.round(clamped / 1000) * 1000);
}

/**
 * Integer arrival rates per 1000 s for J1, J2, J3 at target total `rps` (§1.2).
 * Using three separate k6 arrival scenarios guarantees J2's `iterationInTest` is contiguous (0, 1, 2, ...),
 * so `perm[k mod P]` keeps exact P / T spacing across all VUs without shared mutable state.
 */
export function journeyRates(rps) {
  const sessionsPerSec = rps / AVG_REQUESTS_PER_SESSION;
  return {
    timeUnit: "1000s",
    j1: Math.max(1, Math.round(sessionsPerSec * JOURNEY_WEIGHTS.J1 * 1000)),
    j2: Math.max(1, Math.round(sessionsPerSec * JOURNEY_WEIGHTS.J2 * 1000)),
    j3: Math.max(1, Math.round(sessionsPerSec * JOURNEY_WEIGHTS.J3 * 1000)),
  };
}

/**
 * Checks a plan against the customers it was made for. Used by prepare before it writes the fixture and by the
 * tests; k6 trusts the fixture (checking 8.000 entries on every VU start would cost more than it protects).
 */
export function validatePlan(plan, clean) {
  const bad = (why) => {
    throw new Error(`Invalid population plan: ${why}`);
  };
  if (!plan || plan.version !== 1) bad("version");
  if (plan.clean !== clean) bad("size differs from the customers");
  for (const name of ["perm", "rank"]) {
    const seen = new Set(plan[name]);
    if (plan[name].length !== clean || seen.size !== clean || plan[name].some((v) => !(v >= 0 && v < clean)))
      bad(`${name} is not a permutation`);
  }
  if (plan.cdf.length !== clean || Math.abs(plan.cdf[clean - 1] - 1) > 1e-9) bad("cdf");
  if (plan.contacts.length !== clean) bad("contacts size");
  plan.contacts.forEach((list, i) => {
    if (list.length !== CONTACTS_PER_CUSTOMER || new Set(list).size !== CONTACTS_PER_CUSTOMER) bad(`contacts of ${i}`);
    if (list.some((j) => j === i || !(j >= 0 && j < clean))) bad(`contacts of ${i} include self or a stranger`);
  });
  return plan;
}
