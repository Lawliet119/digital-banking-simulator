import { workload } from "./lib/config.js";
export { wRead, wWrite } from "./lib/client.js";
export const options = workload("v2-write-heavy", __ENV.SMOKE === "1");
