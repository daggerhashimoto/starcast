/** Puts chats under the day they were last used, as other Mac apps do. Both lists keep their order. */
export function byDay<T extends { updatedAt: number }>(chats: readonly T[], now: number): { day: string; chats: T[] }[] {
  const groups: { day: string; chats: T[] }[] = [];
  for (const chat of chats) {
    const day = dayName(chat.updatedAt, now);
    if (groups.at(-1)?.day === day) groups.at(-1)!.chats.push(chat);
    else groups.push({ day, chats: [chat] });
  }
  return groups;
}

function dayName(at: number, now: number): string {
  const today = new Date(now);
  /** Midnight, that many days ago. By the calendar, since not every day has 24 hours. */
  const start = (daysAgo: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - daysAgo).getTime();
  if (at >= start(0)) return "Today";
  if (at >= start(1)) return "Yesterday";
  if (at >= start(7)) return "Previous 7 Days";
  if (at >= start(30)) return "Previous 30 Days";
  return new Date(at).toLocaleDateString("en-US", { month: "long", year: "numeric" });
}

/** Milliseconds until the names above are out of date. */
export function untilTomorrow(now: number): number {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime() - now;
}
