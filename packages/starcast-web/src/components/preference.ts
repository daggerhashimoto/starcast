import { useState } from "react";

const PREFIX = "starcast.v2.view.";

/** A choice about the layout that outlives the page. Never anything about chats or money. */
export function usePreference<T extends string>(name: string, options: readonly [T, ...T[]]): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const stored = localStorage.getItem(PREFIX + name);
      return options.find(option => option === stored) ?? options[0];
    } catch {
      return options[0];
    }
  });
  return [value, next => {
    setValue(next);
    try {
      localStorage.setItem(PREFIX + name, next);
    } catch {
      // It still holds for this tab.
    }
  }];
}
