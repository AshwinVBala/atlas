import type { AutomationSchedule } from "@openwork/types/automations"

const DAY = 86_400_000
const SEARCH_DAYS = 9

type CalendarDate = { year: number; month: number; day: number; weekday: number }
type WallClock = { year: number; month: number; day: number; hour: number; minute: number }

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatter(timeZone: string) {
  const cached = formatters.get(timeZone)
  if (cached) return cached
  const created = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  })
  formatters.set(timeZone, created)
  return created
}

export function wallClock(ms: number, timeZone: string): WallClock {
  const parts = new Map(formatter(timeZone).formatToParts(new Date(ms)).map((part) => [part.type, part.value]))
  const read = (type: Intl.DateTimeFormatPartTypes) => Number(parts.get(type) ?? 0)
  return { year: read("year"), month: read("month"), day: read("day"), hour: read("hour") % 24, minute: read("minute") }
}

function offsetAt(ms: number, timeZone: string) {
  const wall = wallClock(ms, timeZone)
  const minute = Math.floor(ms / 60_000) * 60_000
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute) - minute
}

function sameWall(ms: number, timeZone: string, want: WallClock) {
  const got = wallClock(ms, timeZone)
  return got.year === want.year && got.month === want.month && got.day === want.day && got.hour === want.hour && got.minute === want.minute
}

export function zonedTime(want: WallClock, timeZone: string) {
  const naive = Date.UTC(want.year, want.month - 1, want.day, want.hour, want.minute)
  const before = offsetAt(naive - DAY, timeZone)
  const after = offsetAt(naive + DAY, timeZone)
  const matches = [...new Set([before, after])].map((offset) => naive - offset).filter((ms) => sameWall(ms, timeZone, want))
  if (matches.length) return Math.min(...matches)
  return naive - before
}

function localDate(ms: number, timeZone: string, plusDays: number): CalendarDate {
  const wall = wallClock(ms, timeZone)
  const date = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + plusDays))
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), weekday: date.getUTCDay() }
}

function firstAfter(after: number, timeZone: string, times: (date: CalendarDate) => readonly { hour: number; minute: number }[]) {
  for (let offset = 0; offset <= SEARCH_DAYS; offset += 1) {
    const date = localDate(after, timeZone, offset)
    for (const time of times(date)) {
      const at = zonedTime({ ...date, ...time }, timeZone)
      if (at > after) return at
    }
  }
  return null
}

export function nextDueAt(schedule: AutomationSchedule, after: number): number | null {
  switch (schedule.kind) {
    case "once":
      return schedule.at > after ? schedule.at : null
    case "daily":
      return firstAfter(after, schedule.timezone, () => [{ hour: schedule.hour, minute: schedule.minute }])
    case "weekly":
      return firstAfter(after, schedule.timezone, (date) => (schedule.daysOfWeek.includes(date.weekday) ? [{ hour: schedule.hour, minute: schedule.minute }] : []))
    case "interval":
      return firstAfter(after, schedule.timezone, (date) => {
        if (!schedule.daysOfWeek.includes(date.weekday)) return []
        const hours: { hour: number; minute: number }[] = []
        for (let hour = schedule.startHour; hour < schedule.endHour; hour += schedule.everyHours) hours.push({ hour, minute: 0 })
        return hours
      })
    case "calendar":
    case "event":
      return null
  }
}
