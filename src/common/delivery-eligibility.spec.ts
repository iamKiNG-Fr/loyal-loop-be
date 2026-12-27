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

describe("international delivery pricing", () => {
  const prefs = { deliveryCountries: ["NG", "GH", "WORLDWIDE"], deliveryStates: ["Lagos"], deliveryAreas: ["Victoria"],
    deliveryRates: [
      { kind: "country", location: "WORLDWIDE", fee: "25000.00" },
      { kind: "country", location: "NG", fee: "4000.00" },
      { kind: "country", location: "GH", fee: "0.00" },
      { kind: "state", location: "Lagos", fee: "3000.00" },
      { kind: "area", location: "Victoria", fee: "2000.00" },
    ] }
  it("prioritizes area, state, country and then worldwide", () => {
    const quote = (countryCode: string, administrativeArea1 = "", locality = "") =>
      quoteDeliveryFee("DELIVERY", prefs, { countryCode, administrativeArea1, locality })
    expect(quote("NG", "Lagos", "Victoria")).toBe("2000.00")
    expect(quote("NG", "Lagos")).toBe("3000.00")
    expect(quote("NG", "Oyo")).toBe("4000.00")
    expect(quote("gh")).toBe("0.00")
    expect(quote("CA", "", "Victoria")).toBe("25000.00")
    expect(quote("")).toBeUndefined()
  })
  it("ignores removed destinations, never charges pickup and never treats missing prices as free", () => {
    const selected = { ...prefs, deliveryCountries: ["NG", "GH"] }
    expect(quoteDeliveryFee("DELIVERY", selected, { countryCode: "CA" })).toBeUndefined()
    expect(quoteDeliveryFee("DELIVERY", selected, { countryCode: "NG", administrativeArea1: "Oyo" })).toBeUndefined()
    expect(quoteDeliveryFee("PICKUP", prefs, { countryCode: "GH" })).toBeUndefined()
    expect(quoteDeliveryFee("DELIVERY", { ...prefs, deliveryRates: [] }, { countryCode: "CA" })).toBeUndefined()
    expect(assessDeliveryCoverage({ ...prefs, countryCode: "JP" }).status).toBe("ELIGIBLE")
    expect(assessDeliveryCoverage({ ...selected, countryCode: "JP" }).status).toBe("OUTSIDE_AREA")
    expect(assessDeliveryCoverage({ ...prefs, address: "Victoria" }).status).toBe("NEEDS_REVIEW")
  })
})
