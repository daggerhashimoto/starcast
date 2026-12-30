import { ACTIVITY_TABS, type ActivityTab } from "../lib/navigation.js";

export const activityNames = { requests: "Requests", channels: "Channels", seller: "Payouts", network: "Network" };

export function ActivityNav({ tab }: { tab: ActivityTab }) {
  return <nav className="page-tabs activity-tabs" aria-label="Activity sections">
    {ACTIVITY_TABS.map(key => <a key={key} href={`#activity/${key}`} aria-current={key === tab ? "page" : undefined}>{activityNames[key]}</a>)}
  </nav>;
}
