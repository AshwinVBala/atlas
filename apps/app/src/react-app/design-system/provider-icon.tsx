/** @jsxImportSource react */
import { ProviderIcon as SharedProviderIcon, type ProviderIconProps } from "@openwork/ui/provider-icon"
import { readProductBrand } from "@/app/lib/desktop"
import { thirdPartyRequestsAllowed } from "@/app/lib/enterprise-activation"
import { BrandMark } from "@/components/ui/brand-mark"

export type { ProviderIconProps }
export { OpenWorkMark } from "@openwork/ui/provider-icon"

export function ProviderIcon(props: ProviderIconProps) {
  const size = props.size ?? 16
  const brandMark = readProductBrand().branded ? <BrandMark width={size} height={size} className="object-contain" /> : undefined
  return <SharedProviderIcon monogramClassName="bg-gray-3 text-gray-11" remoteLogos={thirdPartyRequestsAllowed()} brandMark={brandMark} {...props} />
}
