import { workload } from "./lib/config.js";
export { hotMerchant, journey1, journey2, journey3 } from "./lib/client.js";
export const options = workload("v2-hot-account", __ENV.SMOKE === "1");
