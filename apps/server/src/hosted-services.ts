export function openworkHostedServicesOffered(environment: NodeJS.ProcessEnv = process.env): boolean {
  return !environment.OPENWORK_PRODUCT_NAME?.trim();
}
