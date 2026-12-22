export type BuilderConfigDistribution = Readonly<{
  flavor: "public" | "cloud" | "enterprise";
  appName: string;
  appIdentifier: string;
  protocolScheme: string;
  requireSignin: boolean;
  requireActivation: boolean;
  branded: boolean;
  sharedProtocolScheme: string | null;
  cliCommand: string | null;
  updates: "managed" | null;
  controlPlaneName: string | null;
  logo: string | null;
}>;

export type RendererDistributionInfo = Readonly<Omit<BuilderConfigDistribution, "logo"> & { logoUrl: string | null }>;

export function readBuilderConfigDistribution(configPath: string): BuilderConfigDistribution;
export function brandLogoDataUrl(appRoot: string, logo: string | null): string | null;
export function rendererDistributionInfo(distribution: BuilderConfigDistribution, appRoot: string): RendererDistributionInfo;
