import { z } from "zod";
import type { DesktopDistributionInfo } from "./desktop-ipc";

export type ProductBrand = {
  branded: boolean;
  appName: string;
  controlPlaneName: string;
  cloudName: string;
  gatewayName: string;
  logoUrl: string | null;
};

export const OPENWORK_DISTRIBUTION: DesktopDistributionInfo = Object.freeze({
  flavor: "public",
  appName: "OpenWork",
  appIdentifier: "com.differentai.openwork",
  protocolScheme: "openwork",
  requireSignin: false,
  requireActivation: false,
});

export const OPENWORK_PRODUCT_BRAND: ProductBrand = Object.freeze({
  branded: false,
  appName: "OpenWork",
  controlPlaneName: "Den",
  cloudName: "OpenWork Cloud",
  gatewayName: "OpenWork Gateway",
  logoUrl: null,
});

const distributionInfoSchema = z.object({
  flavor: z.enum(["public", "enterprise"]),
  appName: z.string().trim().min(1),
  appIdentifier: z.string(),
  protocolScheme: z.string(),
  requireSignin: z.boolean(),
  requireActivation: z.boolean(),
  branded: z.boolean().optional(),
  controlPlaneName: z.string().nullable().optional(),
  logoUrl: z.string().nullable().optional(),
});

export function parseDistributionInfo(raw: string | undefined): DesktopDistributionInfo | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = distributionInfoSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function productBrandFor(distribution: DesktopDistributionInfo): ProductBrand {
  if (!distribution.branded) return OPENWORK_PRODUCT_BRAND;
  const appName = distribution.appName.trim() || OPENWORK_PRODUCT_BRAND.appName;
  const controlPlaneName = distribution.controlPlaneName?.trim() || appName;
  return Object.freeze({
    branded: true,
    appName,
    controlPlaneName,
    cloudName: controlPlaneName,
    gatewayName: controlPlaneName,
    logoUrl: distribution.logoUrl?.trim() || null,
  });
}

export function productBrandMessageParams(brand: ProductBrand) {
  return { appName: brand.appName, controlPlaneName: brand.controlPlaneName, cloudName: brand.cloudName };
}

export function openworkServicesOfferedFor(brand: ProductBrand, controlPlaneHosted: boolean): boolean {
  return !brand.branded || controlPlaneHosted;
}
