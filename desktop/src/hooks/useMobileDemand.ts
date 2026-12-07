import { useSyncExternalStore } from "react";
import { getMobileDemand, subscribeMobileDemand } from "../lib/mobileDemand";

export function useMobileDemand() {
  return useSyncExternalStore(subscribeMobileDemand, getMobileDemand, getMobileDemand);
}
