/**
 * Puts money into an account the way the counter does (ADR-25): starts the `counter-deposit` workflow.
 * The operator token must belong to a registered maker, and the amount must be at or below the approval
 * threshold, otherwise the run waits for a checker and the fixture would have no money in it.
 */
async function counterDeposit(call, baseUrl, token, account, amount, key) {
  const res = await call(baseUrl, "/v1/workflows/counter-deposit/start", token, {
    method: "POST",
    body: {
      input: {
        accountNumber: account.accountNumber,
        amount,
        payerName: "Load test",
        payerIdNumber: "000000000000",
      },
    },
    key,
  });
  if (res.status !== 202) {
    const hint =
      res.json?.errorCode === "STAFF_NOT_REGISTERED"
        ? " (register the operator as a maker: auth:dev-token --role operator --kind maker, or infra/scripts/seed-staff-directory.sh)"
        : "";
    throw new Error(`Counter deposit refused: ${res.status} ${res.json?.errorCode ?? ""}${hint}`);
  }
  if (res.json?.status !== "COMPLETED")
    throw new Error(`Counter deposit of ${amount} did not complete: run ${res.json?.instanceId} is ${res.json?.status}`);
}

module.exports = { counterDeposit };
