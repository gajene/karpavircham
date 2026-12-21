import { registerActions as registerCarrierActions } from "../carrier-actions.js";

export function registerActions(actions) {
  registerCarrierActions(actions, { callerOrigins: ["*"] });
}
