// lib/redesign.js
// The switch for the redesigned screens. Off for everyone until
// REDESIGN_FOR_EVERYONE is turned on. To see them in one browser, open any
// page with ?redesign=on (and ?redesign=off to go back). The choice is saved
// in that browser only, so it never changes what anyone else sees.
import { useEffect, useState } from "react";

export const REDESIGN_FOR_EVERYONE = false;

const KEY = "om_redesign";

export function readRedesign(search) {
  try {
    const q = new URLSearchParams(search || "").get("redesign");
    if (q === "on") localStorage.setItem(KEY, "on");
    if (q === "off") localStorage.removeItem(KEY);
    if (REDESIGN_FOR_EVERYONE) return true;
    return localStorage.getItem(KEY) === "on";
  } catch {
    return REDESIGN_FOR_EVERYONE;
  }
}

// null until the browser has been checked, so a page can hold its first
// paint instead of flashing the old screen before the new one.
export function useRedesign() {
  const [on, setOn] = useState(REDESIGN_FOR_EVERYONE ? true : null);
  useEffect(() => {
    setOn(readRedesign(window.location.search));
  }, []);
  return on;
}