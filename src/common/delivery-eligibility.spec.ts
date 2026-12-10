import { describe, expect, it } from "vitest";
import {
  assessDeliveryCoverage,
  quoteDeliveryFee,
  canonicalNigerianState,
  customerFulfillmentMethods,
} from "./delivery-eligibility";

describe("delivery eligibility", () => {
  it("quotes the selected address, preferring local rates including free delivery", () => {
    const prefs = { deliveryStates: ["Lagos"], deliveryAreas: ["Ikeja"], deliveryRates: [
      { kind: "state", location: "Lagos", fee: "3000.50" },
      { kind: "area", location: "Ikeja", fee: "0.00" },
    ] };
    const address = { administrativeArea1: "Lagos State", countryCode: "NG", locality: "Ikeja" };
    expect(quoteDeliveryFee("DELIVERY", prefs, address)).toBe("0.00");
    expect(quoteDeliveryFee("DELIVERY", prefs, { address: "12 Market Street, Ikeja, Lagos" })).toBe("0.00");
    expect(quoteDeliveryFee("DELIVERY", prefs, { ...address, locality: "Lekki" })).toBe("3000.50");
    expect(quoteDeliveryFee("DELIVERY", prefs, { ...address, administrativeArea1: "Ogun" })).toBeUndefined();
    expect(quoteDeliveryFee("DELIVERY", {}, address)).toBeUndefined();
    expect(quoteDeliveryFee("PICKUP", prefs, address)).toBeUndefined();
  });

  it("matches structured Google address state data against the shop's Nigerian states", () => {
    expect(assessDeliveryCoverage({
      administrativeArea1: "Lagos State",
      countryCode: "ng",
      deliveryStates: ["Lagos", "Ogun"],
    })).toEqual({ administrativeArea1: "Lagos", status: "ELIGIBLE" });

    expect(assessDeliveryCoverage({
      administrativeArea1: "Rivers State",
      countryCode: "NG",
      deliveryStates: ["Lagos", "Ogun"],
    })).toEqual({ administrativeArea1: "Rivers", status: "OUTSIDE_AREA" });
  });

  it("marks manual addresses for review when state-restricted coverage cannot be established", () => {
    expect(assessDeliveryCoverage({
      address: "Near the blue gate",
      deliveryStates: ["Lagos"],
    })).toEqual({ status: "NEEDS_REVIEW" });
  });

  it("honours explicit country coverage before applying Nigeria-specific state rules", () => {
    expect(assessDeliveryCoverage({
      countryCode: "GH",
      deliveryCountries: ["NG", "GH"],
      deliveryStates: ["Lagos"],
    })).toEqual({ status: "ELIGIBLE" });

    expect(assessDeliveryCoverage({
      countryCode: "GB",
      deliveryCountries: ["NG", "GH"],
    })).toEqual({ status: "OUTSIDE_AREA" });
  });

  it("normalizes FCT aliases and keeps arrange-later opt-in", () => {
    expect(canonicalNigerianState("FCT Abuja")).toBe("Federal Capital Territory");
    expect(customerFulfillmentMethods(["DELIVERY", "NOT_REQUIRED"])).toEqual(["DELIVERY"]);
    expect(customerFulfillmentMethods([])).toEqual(["DELIVERY", "PICKUP"]);
  });
});
