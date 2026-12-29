/**
 * Opens a web link outside the app: the phone's browser on Android and iOS,
 * the computer's default browser in the desktop app (its window can't open
 * new windows of its own).
 */
import { Linking } from 'react-native';

import { alert } from '../components/Dialogs';
import { desktop, isDesktop } from './desktop';

/** True for the links Relay will hand to a browser. */
export function isWebLink(url: string): boolean {
  return /^https?:\/\/\S+$/i.test(url.trim());
}

export async function openLink(url: string): Promise<void> {
  const link = url.trim();
  if (!isWebLink(link)) {
    alert("Can't open this link", link);
    return;
  }
  try {
    if (isDesktop) await desktop.openUrl(link);
    else await Linking.openURL(link);
  } catch (e) {
    alert("Couldn't open the link", `${e instanceof Error ? e.message : String(e)}\n\n${link}`);
  }
}
