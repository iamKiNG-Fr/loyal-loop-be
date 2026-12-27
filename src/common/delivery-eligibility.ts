import type { FulfillmentType } from "../generated/prisma/client";

export const NIGERIAN_STATES = [
  "Abia",
  "Adamawa",
  "Akwa Ibom",
  "Anambra",
  "Bauchi",
  "Bayelsa",
  "Benue",
  "Borno",
  "Cross River",
  "Delta",
  "Ebonyi",
  "Edo",
  "Ekiti",
  "Enugu",
  "Federal Capital Territory",
  "Gombe",
  "Imo",
  "Jigawa",
  "Kaduna",
  "Kano",
  "Katsina",
  "Kebbi",
  "Kogi",
  "Kwara",
  "Lagos",
  "Nasarawa",
  "Niger",
  "Ogun",
  "Ondo",
  "Osun",
  "Oyo",
  "Plateau",
  "Rivers",
  "Sokoto",
  "Taraba",
  "Yobe",
  "Zamfara",
] as const;

type DeliveryCoverageInput = {
  address?: string | null;
  administrativeArea1?: string | null;
  countryCode?: string | null;
  deliveryAreas?: string[] | null;
  deliveryCountries?: string[] | null;
  deliveryStates?: string[] | null;
};

export type DeliveryCoverageResult = {
  administrativeArea1?: string;
  status: "ELIGIBLE" | "NEEDS_REVIEW" | "OUTSIDE_AREA";
};

export function assessDeliveryCoverage(input: DeliveryCoverageInput): DeliveryCoverageResult {
  const countryCode = input.countryCode?.trim().toUpperCase();
  const allowedCountries = [...new Set((input.deliveryCountries ?? ["NG"]).map((value) => value.trim().toUpperCase()).filter(Boolean))];
  const worldwide = allowedCountries.includes("WORLDWIDE");
  if (!countryCode && allowedCountries.some(code => code !== "NG")) return { status: "NEEDS_REVIEW" };
  if (countryCode && !allowedCountries.includes(countryCode) && !worldwide) return { status: "OUTSIDE_AREA" };
  if (countryCode && countryCode !== "NG") return { status: "ELIGIBLE" };
  if (worldwide) {
    const state = canonicalNigerianState(input.administrativeArea1) ?? stateFromAddress(input.address);
    return { administrativeArea1: state, status: "ELIGIBLE" };
  }

  const state = canonicalNigerianState(input.administrativeArea1)
    ?? stateFromAddress(input.address);
  const allowedStates = (input.deliveryStates ?? [])
    .map((value) => canonicalNigerianState(value))
    .filter((value): value is NonNullable<typeof value> => Boolean(value));

  if (allowedStates.length) {
    if (!state) return { status: "NEEDS_REVIEW" };
    return {
      administrativeArea1: state,
      status: allowedStates.includes(state) ? "ELIGIBLE" : "OUTSIDE_AREA",
    };
  }

  const areas = (input.deliveryAreas ?? []).map(normalizeLocation).filter(Boolean);
  if (areas.length) {
    const address = normalizeLocation(input.address ?? "");
    const covered = areas.some((area) => address.includes(area));
    return { administrativeArea1: state, status: covered ? "ELIGIBLE" : "OUTSIDE_AREA" };
  }

  return { administrativeArea1: state, status: "ELIGIBLE" };
}

export function quoteDeliveryFee(
  fulfillment: string,
  preferences: (DeliveryCoverageInput & { deliveryRates?: unknown }) | null | undefined,
  address: (DeliveryCoverageInput & { locality?: string | null }) | null | undefined,
): string | undefined {
  if (fulfillment !== "DELIVERY" || !address || !Array.isArray(preferences?.deliveryRates)) return;
  const coverage = assessDeliveryCoverage({ ...preferences, ...address });
  if (coverage.status !== "ELIGIBLE") return;
  const text = ` ${normalizeLocation(address.address ?? "")} `;
  const locality = normalizeLocation(address.locality ?? "");
  const rates = preferences.deliveryRates.filter(rate => rate && typeof rate.location === "string" && typeof rate.fee === "string");
  const country = address.countryCode?.trim().toUpperCase();
  const countries = preferences.deliveryCountries ?? ["NG"];
  const countryFee = (code: string) => countries.includes(code)
    ? rates.find(rate => rate.kind === "country" && rate.location === code)?.fee
    : undefined;
  const fallback = country ? countryFee(country) ?? countryFee("WORLDWIDE") : undefined;
  // Nigerian neighbourhoods must never match a street in another country.
  if (country && country !== "NG") return fallback;
  const areas = rates.filter(rate => rate.kind === "area" && preferences.deliveryAreas?.includes(rate.location))
    .sort((a, b) => b.location.length - a.location.length);
  const area = areas.find(rate => normalizeLocation(rate.location) === locality)
    ?? areas.find(rate => text.includes(` ${normalizeLocation(rate.location)} `));
  const state = rates.find(rate => rate.kind === "state" && preferences.deliveryStates?.includes(rate.location)
    && coverage.administrativeArea1 === rate.location);
  return area?.fee ?? state?.fee ?? fallback;
}

export function canonicalNigerianState(value?: string | null) {
  const normalized = normalizeLocation(value ?? "");
  if (!normalized) return undefined;
  if (["abuja", "fct", "fct abuja", "federal capital territory"].includes(normalized)) {
    return "Federal Capital Territory";
  }
  return NIGERIAN_STATES.find((state) => {
    const candidate = normalizeLocation(state);
    return normalized === candidate || normalized === `${candidate} state`;
  });
}

export function customerFulfillmentMethods(methods?: readonly FulfillmentType[] | null): FulfillmentType[] {
  const configured: FulfillmentType[] = (methods ?? []).filter((method) => method !== "NOT_REQUIRED");
  return configured.length ? configured : ["DELIVERY", "PICKUP"];
}

function stateFromAddress(value?: string | null) {
  const normalized = ` ${normalizeLocation(value ?? "")} `;
  if (!normalized.trim()) return undefined;
  if (/\b(?:abuja|fct|federal capital territory)\b/.test(normalized)) {
    return "Federal Capital Territory";
  }
  return NIGERIAN_STATES.find((state) => {
    const candidate = normalizeLocation(state);
    return normalized.includes(` ${candidate} `)
      || normalized.includes(` ${candidate} state `);
  });
}

function normalizeLocation(value: string) {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// A delivery that has not been quoted yet can still carry a charge.
export function noChargeForRequest(fulfillment: string, deliveryFee: string | undefined, itemsAreFree: boolean) {
  return itemsAreFree && (fulfillment === "PICKUP" || (fulfillment === "DELIVERY" && deliveryFee !== undefined && Number(deliveryFee) === 0));
}
