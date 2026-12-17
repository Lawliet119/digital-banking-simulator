const { spawnSync, spawn: spawnAsync } = require("node:child_process");
const {
  mkdirSync,
  readFileSync,
  existsSync,
  writeFileSync,
} = require("node:fs");
const { resolve, join } = require("node:path");
const { randomUUID } = require("node:crypto");
const backend = resolve(__dirname, "../backend");
const register = [
  join(backend, "node_modules/ts-node/register"),
  join(backend, "node_modules/tsconfig-paths/register"),
];
const tsArgs = (file) => [...register.flatMap((p) => ["-r", p]), file];
// The CLI itself (BL-128). The old test-support path only re-exports it, so running that file
// exits 0 without checking anything (found by DBS-166 on a real run).
const checkerFile = join(backend, "src/scripts/invariants/invariants.ts");

/**
 * Exit 0 only when the CLI exited 0 AND printed a PASS report. A silent exit 0 means the checker never
 * ran, which is "not checked" (2), never a pass. 1 (violations) and 2 (check error) pass through.
 */
function injectorEnv(baseEnv) {
  return baseEnv.K6_INSECURE_SKIP_TLS_VERIFY === "true" &&
    baseEnv.NODE_TLS_REJECT_UNAUTHORIZED === undefined
    ? { ...baseEnv, NODE_TLS_REJECT_UNAUTHORIZED: "0" }
    : baseEnv;
}

function checkerExit({ status, stdout }) {
  if (status !== 0) return status ?? 2;
  for (const line of String(stdout || "").split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      if (JSON.parse(line).status === "PASS") return 0;
    } catch {
      // not the report line
    }
  }
  return 2;
}

async function runChecked({ load, check }) {
  let code = 1;
  try {
    code = await load();
  } catch {
    code = 1;
  }
  try {
    const checked = await check();
    // Keep the load tool's own failure code; the checker code only replaces a clean 0.
    if (checked && code === 0) code = checked;
  } catch {
    code = 2;
  }
  return Number.isInteger(code) ? code : 1;
}
async function main(argv = process.argv.slice(2)) {
  const {
    SCENARIOS,
    V2_SCENARIOS,
    validateFixture,
    assertTokensOutliveRun,
    durationSeconds,
    maxTransfers,
    populationBudget,
    requireBudget,
    cleanUrl,
    validateFanIn,
    fanInTransfers,
  } = await import("./lib/config.js");
  const { loadFixture } = require("./prepare-population.cjs");
  const kind = argv[0],
    smoke = argv.includes("--smoke");
  if (!SCENARIOS.includes(kind) || argv.some((v, i) => i && v !== "--smoke"))
    throw new Error("Usage: node load-tests/run.cjs <scenario> [--smoke]");
  if (!process.env.DATABASE_URL || process.env.LOAD_DEDICATED !== "1")
    throw new Error(
      "DATABASE_URL and LOAD_DEDICATED=1 are required; use an isolated load database",
    );
  if (process.env.K6_HTTP_DEBUG)
    throw new Error("HTTP debug would expose tokens");
  const baseUrl = cleanUrl(process.env.BASE_URL);
  if (process.env.API_URL_2) cleanUrl(process.env.API_URL_2);
  const runId = randomUUID(),
    results = resolve(__dirname, "results", `${kind}-${runId}`);
  mkdirSync(results, { recursive: true });
  const env = {
    ...process.env,
    BASE_URL: baseUrl,
    LOAD_RUN_ID: runId,
    LOAD_SCENARIO: kind, // lib/client.js: 429 is valid only for "rate-limit" (BL-415)
    SMOKE: smoke ? "1" : "0",
    LOAD_FIXTURE: resolve(
      process.env.LOAD_FIXTURE || join(results, "fixture.json"),
    ),
  };
  const fanIn = kind === "fan-in";
  // The smoke runs with a handful of senders; the full run needs >= 120 (5 donations/s each at the 600/s burst).
  if (fanIn) env.LOAD_FANIN_MIN_SENDERS = smoke ? "5" : "120";
  const spawn = (cmd, args, opts = {}) => {
    const r = spawnSync(cmd, args, {
      cwd: backend,
      env,
      stdio: "inherit",
      windowsHide: true,
      ...opts,
    });
    return r.status ?? 1;
  };
  const {
    snapshot,
    verifyDuplicate,
    snapshotFanIn,
    verifyFanIn,
    verifyTransferCount,
    verifyMerchantBalance,
    waitPendingCredits,
    assertSettled,
    measureSettleLag,
  } = require("./postflight.cjs");
  const isV2 = V2_SCENARIOS.includes(kind);
  const code = await runChecked({
    load: async () => {
      if (!existsSync(env.LOAD_FIXTURE)) {
        // fan-in with FANIN_BACKGROUND=population: the ordinary traffic is the v2 session mix on the population fixture.
        const population =
          isV2 || (fanIn && (env.FANIN_BACKGROUND === "population" || env.FANIN_DONORS === "population"));
        const prep = population ? "prepare-population.cjs" : "prepare.cjs";
        if (spawn(process.execPath, tsArgs(join(__dirname, prep))))
          return 1;
      }
      if (
        fanIn &&
        !JSON.parse(readFileSync(env.LOAD_FIXTURE, "utf8")).fanIn &&
        spawn(process.execPath, tsArgs(join(__dirname, "prepare-fan-in.cjs")))
      )
        return 1;
      const fixture = validateFixture(
        loadFixture(env.LOAD_FIXTURE),
        baseUrl,
      );
      assertTokensOutliveRun(fixture, durationSeconds(kind, smoke, env.FANIN_PLAN));
      const before = await snapshot(fixture);
      let fanInBefore = null;
      if (fanIn) {
        validateFanIn(fixture, Number(env.LOAD_FANIN_MIN_SENDERS));
        const f = fixture.fanIn;
        assertTokensOutliveRun(
          { customers: [f.fund, f.relief, ...f.senders] },
          durationSeconds(kind, smoke, env.FANIN_PLAN),
        );
        fanInBefore = await snapshotFanIn(fixture);
        writeFileSync(
          join(results, "fan-in-before.json"),
          JSON.stringify({ runId, fund: fanInBefore.fund, at: fanInBefore.at }),
        );
        // Own senders are budgeted here; population donors share the population budget below (donations added to the total).
        const perSender = Math.ceil(fanInTransfers(smoke, env.FANIN_PLAN) / Math.max(1, f.senders.length));
        for (const c of f.senders)
          requireBudget(
            fanInBefore.accounts.find((a) => a.id === c.accountId),
            perSender,
          );
      }
      const total = fanIn && env.FANIN_BACKGROUND === "none" ? 0 : maxTransfers(kind, smoke);
      const byId = new Map(before.accounts.map((a) => [a.id, a]));
      if (fixture.population) {
        const required = populationBudget({
          customers: fixture.customers.length,
          background: total,
          donations: fanIn && fixture.fanIn.donors === "population" ? fanInTransfers(smoke, env.FANIN_PLAN) : 0,
        });
        for (const c of fixture.customers) requireBudget(byId.get(c.accountId), 1, undefined, required);
      } else {
        const sources = ["hot-account", "duplicate", "rate-limit"].includes(kind)
          ? [fixture.customers[0]]
          : fixture.customers;
        for (const c of sources)
          requireBudget(
            byId.get(c.accountId),
            Math.ceil(total / sources.length),
          );
      }
      console.log(
        JSON.stringify({
          scenario: kind,
          profile: smoke ? "smoke" : "full",
          runId,
          dedicated: true,
          cloudAcceptance: false,
        }),
      );
      let injector = null;
      if (isV2 && env.LOAD_INJECT_FRAUD === "1") {
        const injProfile = kind === "v2-baseline" && !smoke ? "baseline" : "smoke";
        const injDuration = Math.max(10, durationSeconds(kind, smoke, env.FANIN_PLAN) - 20);
        injector = spawnAsync(
          process.execPath,
          [
            join(__dirname, "inject-fraud.cjs"),
            results,
            "--profile",
            injProfile,
            "--duration",
            String(injDuration),
            ...(smoke ? ["--fast"] : []),
          ],
          { cwd: __dirname, env: injectorEnv(env), stdio: "inherit", windowsHide: true },
        );
      }
      const status = spawn(
        process.env.K6_BIN || "k6",
        [
          "run",
          "--out",
          `json=${join(results, "raw.json")}`,
          "--summary-export",
          join(results, "summary.json"),
          join(__dirname, `${kind}.js`),
        ],
        { cwd: __dirname, timeout: (durationSeconds(kind, smoke, env.FANIN_PLAN) + 60) * 1000 },
      );
      if (injector) {
        await new Promise((resolveDone) => {
          if (injector.exitCode !== null) return resolveDone();
          const timer = setTimeout(() => {
            injector.kill();
            resolveDone();
          }, 30000);
          injector.once("exit", () => {
            clearTimeout(timer);
            resolveDone();
          });
        });
      }
      if (fanIn) {
        const wait = await waitPendingCredits();
        writeFileSync(join(results, "fan-in-pending.json"), JSON.stringify(wait));
        console.log(JSON.stringify({ fanInPendingCredits: wait }));
        assertSettled(wait);
        const summary = JSON.parse(
          readFileSync(join(results, "summary.json"), "utf8"),
        );
        await verifyFanIn(
          fanInBefore,
          fixture,
          runId,
          summary.metrics.fanin_completed?.count,
        );
        const settleLag = await measureSettleLag(
          fixture.fanIn.fund.accountId,
          fanInBefore.at,
        );
        writeFileSync(join(results, "fan-in-settle.json"), JSON.stringify(settleLag));
        console.log(JSON.stringify({ fanInSettleLag: settleLag }));
      }
      if (isV2 && existsSync(join(results, "summary.json"))) {
        const summary = JSON.parse(
          readFileSync(join(results, "summary.json"), "utf8"),
        );
        await verifyTransferCount(
          runId,
          summary.metrics.transfers_created?.count,
        );
        if (kind === "v2-hot-account") {
          await verifyMerchantBalance(before, fixture, runId);
        }
      }
      if (kind === "duplicate") {
        const summary = JSON.parse(
          readFileSync(join(results, "summary.json"), "utf8"),
        );
        await verifyDuplicate(
          before,
          fixture,
          runId,
          summary.metrics.duplicate_bursts?.count,
        );
      }
      return status;
    },
    check: () => {
      // Always check, including seed/preflight/load failure. Nothing silently becomes PASS.
      const r = spawnSync(
        process.execPath,
        tsArgs(checkerFile),
        {
          cwd: backend,
          env,
          encoding: "utf8",
          windowsHide: true,
          timeout: 60000,
        },
      );
      const output = (r.stdout || "") + (r.stderr || "");
      writeFileSync(join(results, "invariants.txt"), output);
      process.stdout.write(output);
      const exitCode = checkerExit(r);
      console.log(`invariantExit=${exitCode}; results=${results}`);
      return exitCode;
    },
  });
  if (code)
    console.error(
      "Load run FAILED; inspect k6 summary, fixture expiry/budget and invariant report",
    );
  return code;
}
if (require.main === module)
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(
        error.message.startsWith("Usage:")
          ? error.message
          : "Invalid load configuration; verify isolated DATABASE_URL, BASE_URL, fixture and auth",
      );
      process.exitCode = 2;
    });
module.exports = { runChecked, main, checkerExit, checkerFile, injectorEnv };
