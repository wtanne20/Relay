import { useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';

import type { RelayClient } from './api';

/** Loads a stored picture with the token (the web can't send headers with <img>). */
export function useAuthedUri(client: RelayClient | null, name: string): string | null {
  const [uri, setUri] = useState<string | null>(null);
  const url = client ? client.attachmentUrl(name) : null;
  const made = useRef<string | null>(null);
  useEffect(() => {
    if (!client || !url) return;
    if (Platform.OS !== 'web') {
      setUri(url);
      return;
    }
    let alive = true;
    fetch(url, { headers: { Authorization: `Bearer ${client.creds.token}` } })
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
      .then((b) => {
        if (!alive) return;
        made.current = URL.createObjectURL(b);
        setUri(made.current);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      if (made.current) URL.revokeObjectURL(made.current);
      made.current = null;
    };
  }, [client, url]);
  return uri;
}
