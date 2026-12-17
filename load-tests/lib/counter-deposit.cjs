/** The fewest notes that add up to an amount; the form refuses one that is not a multiple of 1.000. */
function cashCountOf(amount) {
  let left = BigInt(amount);
  const parts = [];
  for (const note of [500000n, 200000n, 100000n, 50000n, 20000n, 10000n, 5000n, 2000n, 1000n]) {
    if (left >= note) parts.push(`${note}:${left / note}`);
    left %= note;
  }
  return parts.join(",");
}

/**
 * Puts money into an account the way the counter does (ADR-25): starts the `counter-deposit` workflow.
 * The operator token must belong to a registered maker, and the amount must be at or below the approval
 * threshold, otherwise the run waits for a checker and the fixture would have no money in it.
 */
async function counterDeposit(call, baseUrl, token, account, amount, key) {
  // The form asks for the signed slip: one small object is stored per deposit.
  const slip = await call(baseUrl, "/v1/workflow-files", token, {
    method: "POST",
    file: { name: "giay-nop-tien.pdf", type: "application/pdf", content: "%PDF-1.4\nload-test\n%%EOF" },
  });
  if (slip.status !== 201) throw new Error(`Deposit slip refused: ${slip.status} ${slip.json?.errorCode ?? ""}`);
  const res = await call(baseUrl, "/v1/workflows/counter-deposit/start", token, {
    method: "POST",
    body: {
      input: {
        accountNumber: account.accountNumber,
        amount,
        cashCount: cashCountOf(amount),
        payerName: "Load test",
        payerIdNumber: "000000000000",
        depositSlip: slip.json.id,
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
