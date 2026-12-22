import type { CSSProperties } from "react"
import { readProductBrand } from "@/app/lib/desktop"
import { cn } from "@/lib/utils"

export type BrandMarkVariant = "full" | "compact"

export type BrandMarkSource = {
  src: string
  stock: boolean
}

const STOCK_MARKS: Record<BrandMarkVariant, string> = {
  full: "openwork-mark.svg",
  compact: "openwork-sidebar-mark.svg",
}

export function brandMarkSource(variant: BrandMarkVariant = "full"): BrandMarkSource | null {
  const brand = readProductBrand()
  if (brand.branded) return brand.logoUrl ? { src: brand.logoUrl, stock: false } : null
  const base = (import.meta.env.BASE_URL || "/").replace(/\/?$/, "/")
  return { src: `${base}${STOCK_MARKS[variant]}`, stock: true }
}

export function brandMarkSrc(variant: BrandMarkVariant = "full"): string | null {
  return brandMarkSource(variant)?.src ?? null
}

export function brandMarkImageClass(source: BrandMarkSource, className?: string) {
  return cn(className, source.stock && "dark:invert")
}

function inkStyle(src: string): CSSProperties {
  const mask = `url("${src}")`
  return {
    maskImage: mask, maskSize: "contain", maskRepeat: "no-repeat", maskPosition: "center",
    WebkitMaskImage: mask, WebkitMaskSize: "contain", WebkitMaskRepeat: "no-repeat", WebkitMaskPosition: "center",
  }
}

export function BrandMark({ variant = "full", ink = false, className, width, height }: {
  variant?: BrandMarkVariant
  ink?: boolean
  className?: string
  width?: number
  height?: number
}) {
  const source = brandMarkSource(variant)
  if (!source) return null
  if (ink && source.stock) {
    return <span aria-hidden="true" data-openwork-mark="" className={cn("inline-block shrink-0 bg-current", className)} style={inkStyle(source.src)} />
  }
  return (
    <img
      src={source.src}
      alt=""
      aria-hidden="true"
      width={width}
      height={height}
      data-brand-mark={source.stock ? "openwork" : "brand"}
      className={brandMarkImageClass(source, className)}
    />
  )
}
