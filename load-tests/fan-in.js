import { workload } from "./lib/config.js";
export { read, write, donate, spend, ownerRead } from "./lib/client.js";
export const options = workload("fan-in", __ENV.SMOKE === "1", { spend: __ENV.FANIN_SPEND !== "0" });
