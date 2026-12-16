// Planted defect: drivers must not import display/view packages.
import { view } from "../../net-view-model/src/index.ts";
export const display = view;
