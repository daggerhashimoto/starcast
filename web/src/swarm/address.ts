/**
 * What this page was opened for. That is behind the `#` of its address, which browsers never send
 * anywhere: nothing for somebody who asks, `#dare-7` for somebody who should win that dare, `#earn` for a
 * device that is offered to anybody, or an invitation to help one person.
 */

const EARN = "#earn";
const DARE = /^#dare-(\d+)$/;
/** What `inviteLink` writes. */
const INVITATION = /^#[\w-]{43}$/;

/**
 * What this page was opened with. If that was a code, there is a secret behind the invitation that is worth
 * money. It leaves the address bar before anything else happens, and is kept nowhere else.
 */
const opened = location.hash;
const [invitation] = opened.split(".");
if (invitation !== opened) history.replaceState(history.state, "", location.pathname + location.search + invitation);

/** What is behind the `#`, or was there before `hideInvitation`. */
export const purpose = (): string => location.hash || (history.state as { purpose?: string } | null)?.purpose || "";

/** The same, along with the secret of a code. Only the visit that began with the code still knows it. */
export const wholePurpose = (): string => (purpose() === invitation ? opened : purpose());

/** Whether this page only helps others. It is known before anything else is loaded. */
export const opensToHelp = (): boolean => opensToEarn() || INVITATION.test(purpose());

/** Whether this page offers its device to anybody. */
export const opensToEarn = (): boolean => purpose() === EARN;

/** The dare that somebody's link leads to. */
export const dareInAddress = (): number | null => Number(DARE.exec(location.hash)?.[1] ?? 0) || null;

/** Starts this page anew, to offer its device to anybody. See `followAddress`. */
export function goEarning(): void {
  location.hash = EARN;
}

/** Takes the invitation out of the address bar, where others could read it. A reload still finds it. */
export function hideInvitation(): void {
  if (location.hash) history.replaceState({ purpose: location.hash }, "", location.pathname + location.search);
}

/** Starts the page anew when its address changes. Browsers do not do that for what is behind the `#`. */
export function followAddress(): void {
  addEventListener("hashchange", () => location.reload());
}
