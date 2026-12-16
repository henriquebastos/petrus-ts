// Planted defect: runtime (a lower layer) must not import drivers (a higher layer).
import { driver } from "../../drivers/src/index.ts";

export const upwardDriver = driver;
