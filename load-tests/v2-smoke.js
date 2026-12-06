import { workload } from "./lib/config.js";
export { journey1, journey2, journey3 } from "./lib/client.js";
export const options = workload("v2-smoke", __ENV.SMOKE === "1");
