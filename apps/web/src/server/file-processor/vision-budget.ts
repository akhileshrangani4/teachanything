import type { Redis } from "@upstash/redis";
import { easternDateKey } from "@/server/rate-limit";

/**
 * Vision model calls (scanned PDF pages, picture descriptions) per file owner
 * per US Eastern day, about $0.40 at today's price. Must stay above
 * MAX_VISION_CALLS_PER_FILE (60) so the largest file can still run.
 */
export const VISION_CALLS_PER_DAY = 200;

/** Kept past the day's end so a count never vanishes before its day is over. */
const COUNT_TTL_SECONDS = 48 * 60 * 60;

/**
 * Takes all of the calls or none, in one step. `Ratelimit.limit` cannot be
 * used here: its sliding window adds the full request to the count even when
 * it refuses it, so one large refused file used up the rest of the owner's day.
 *
 * KEYS[1] the owner's count for the day; ARGV: calls, daily limit, TTL.
 * Returns 1 when reserved, 0 when refused (and the count is unchanged).
 */
export const RESERVE_SCRIPT = `
local used = tonumber(redis.call("GET", KEYS[1]) or "0")
local calls = tonumber(ARGV[1])
if used + calls > tonumber(ARGV[2]) then
  return 0
end
redis.call("INCRBY", KEYS[1], calls)
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[3]))
return 1
`;

export function visionBudgetKey(userId: string, now: Date): string {
  return `@ratelimit/file-vision-daily:${userId}:${easternDateKey(now)}`;
}

/** Reserve `calls` vision calls against the owner's daily budget. */
export async function reserveVisionCalls(
  client: Redis,
  userId: string,
  calls: number,
  now: Date = new Date(),
): Promise<boolean> {
  const reserved = await client.eval<[number, number, number], number>(
    RESERVE_SCRIPT,
    [visionBudgetKey(userId, now)],
    [calls, VISION_CALLS_PER_DAY, COUNT_TTL_SECONDS],
  );
  return reserved === 1;
}
