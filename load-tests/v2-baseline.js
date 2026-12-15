import { workload } from "./lib/config.js";
export { journey1, journey2, journey3, staffPollFlags, staffPollGraphAlerts } from "./lib/client.js";
export const options = workload("v2-baseline", __ENV.SMOKE === "1", {
  staff: __ENV.LOAD_STAFF === "1",
});
