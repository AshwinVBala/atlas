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
export function brandLogoPath(appRoot: string, logo: string | null): string | null;
export function brandAppIconPath(appRoot: string, logo: string | null, exists: (file: string) => boolean): string | null;
export function brandDocumentHtml(html: string, distribution: Pick<RendererDistributionInfo, "branded" | "appName" | "logoUrl"> | null): string;
export function brandLogoDataUrl(appRoot: string, logo: string | null): string | null;
export function rendererDistributionInfo(distribution: BuilderConfigDistribution, appRoot: string): RendererDistributionInfo;
