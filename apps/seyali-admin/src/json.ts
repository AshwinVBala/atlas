import type { z } from "zod"

export type Json = Record<string, unknown>

export const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)

export const record = (value: unknown): Json => (isRecord(value) ? value : {})

export const records = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isRecord) : [])

export const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

export function one<T>(schema: z.ZodType<T>, row: unknown): T | undefined {
  return row === undefined ? undefined : schema.parse(row)
}

export function many<T>(schema: z.ZodType<T>, rows: readonly unknown[]): T[] {
  return rows.map((row) => schema.parse(row))
}

export function parseJson(value: string): unknown {
  return JSON.parse(value)
}
