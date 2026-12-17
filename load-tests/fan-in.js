import { workload } from "./lib/config.js";
export { read, write, donate, spend, ownerRead, journey1, journey2, journey3 } from "./lib/client.js";
export const options = workload("fan-in", __ENV.SMOKE === "1", {
  spend: __ENV.FANIN_SPEND !== "0",
  background: __ENV.FANIN_BACKGROUND,
  plan: __ENV.FANIN_PLAN,
});
