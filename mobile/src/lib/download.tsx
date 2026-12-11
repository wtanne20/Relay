/**
 * Downloads a file from the Relay server and opens it with the system
 * handler (install an APK, open a zip, etc.). Works on Android and the
 * desktop WebView.
 */
import * as FileSystem from 'expo-file-system/legacy';
import * as IntentLauncher from 'expo-intent-launcher';
import { Platform } from 'react-native';
import { createContext, useContext, useMemo, type ReactNode } from 'react';

import type { RelayClient } from './api';
import { useClient } from './connection';
import { desktop, isDesktop } from './desktop';

/**
 * Downloads a project file and opens it.
 * @param client     The connected Relay client (carries the auth token).
 * @param projectId  The project the file belongs to.
 * @param path       Path relative to the project folder (e.g. "app-release.apk").
 */
export async function downloadAndOpen(client: RelayClient, projectId: string, path: string): Promise<string | null> {
  const url = `${client.creds.url}/projects/${encodeURIComponent(projectId)}/download?path=${encodeURIComponent(path)}`;
  const filename = path.split('/').pop()?.split('\\').pop() || 'file';
  const headers = { Authorization: `Bearer ${client.creds.token}` };

  if (Platform.OS === 'android') return androidDownload(url, filename, headers);
  if (isDesktop) {
    // The desktop window can't save files itself: the app saves it to the
    // Downloads folder and shows it there.
    const saved = await desktop.saveDownload(url, client.creds.token, filename);
    return `Saved to ${saved}`;
  }
  await webDownload(url, filename, headers);
  return null;
}

/** Bytes per chunk handed to the 3D viewer (a multiple of 3, so base64 chunks stay independent). */
export const CHUNK_BYTES = 3 * 256 * 1024;

/** A project file held on this device, read back in base64 chunks. */
export interface FileChunks {
  size: number;
  chunks: number;
  read: (index: number) => Promise<string>;
  /** Frees the local copy. */
  dispose: () => void;
}

/**
 * Fetches a project file for in-app viewing (the 3D board viewer) and
 * returns a reader for base64 chunks of it. The auth token stays in the
 * request header; nothing sensitive goes into a URL or the web view.
 */
export async function fetchProjectFile(client: RelayClient, projectId: string, path: string): Promise<FileChunks> {
  const url = `${client.creds.url}/projects/${encodeURIComponent(projectId)}/download?path=${encodeURIComponent(path)}`;
  const headers = { Authorization: `Bearer ${client.creds.token}` };

  if (Platform.OS === 'android') {
    const dir = FileSystem.cacheDirectory;
    if (!dir) throw new Error('no space for the download');
    const file = `${dir}view-${Date.now()}.bin`;
    const res = await FileSystem.downloadAsync(url, file, { headers });
    if (res.status !== 200) {
      await FileSystem.deleteAsync(file, { idempotent: true });
      throw new Error(`the download failed (HTTP ${res.status})`);
    }
    const info = await FileSystem.getInfoAsync(file);
    const size = info.exists ? info.size : 0;
    return {
      size,
      chunks: Math.ceil(size / CHUNK_BYTES),
      read: (i) =>
        FileSystem.readAsStringAsync(file, {
          encoding: FileSystem.EncodingType.Base64,
          position: i * CHUNK_BYTES,
          length: Math.min(CHUNK_BYTES, size - i * CHUNK_BYTES),
        }),
      dispose: () => void FileSystem.deleteAsync(file, { idempotent: true }).catch(() => {}),
    };
  }

  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`the download failed (HTTP ${res.status})`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  return {
    size: bytes.length,
    chunks: Math.ceil(bytes.length / CHUNK_BYTES),
    read: async (i) => {
      const part = bytes.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
      let bin = '';
      for (let o = 0; o < part.length; o += 0x8000) {
        bin += String.fromCharCode.apply(null, Array.from(part.subarray(o, o + 0x8000)));
      }
      return btoa(bin);
    },
    dispose: () => {},
  };
}

/**
 * Android: download to the cache, then hand it to the app that opens that
 * kind of file (installs an APK, opens a zip, shows an image). When no app
 * on the phone opens it, saves it to a folder the user picks instead.
 * Returns a note for the user, or null when the file opened.
 */
async function androidDownload(url: string, filename: string, headers: Record<string, string>): Promise<string | null> {
  const dir = FileSystem.cacheDirectory;
  if (!dir) throw new Error('no space for the download');
  const file = `${dir}${filename.replace(/[\\/:*?"<>|]/g, '_')}`;
  await FileSystem.deleteAsync(file, { idempotent: true });

  const task = FileSystem.createDownloadResumable(url, file, { headers });
  const res = await task.downloadAsync();
  if (!res || res.status !== 200) {
    const reason = await errorBody(file);
    await FileSystem.deleteAsync(file, { idempotent: true });
    throw new Error(reason ?? `the download failed (HTTP ${res?.status ?? '?'})`);
  }

  const mime = mimeFor(filename);
  const uri = await FileSystem.getContentUriAsync(file);
  try {
    await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
      data: uri,
      flags: 1, // FLAG_GRANT_READ_URI_PERMISSION
      type: mime,
    });
    return null;
  } catch {
    // No app on the phone opens this kind of file: keep it instead.
    return saveToFolder(file, filename, mime);
  }
}

/** The folder the user picked for downloads, kept while the app runs. */
let saveFolder: string | null = null;

/** Copies a downloaded file to a folder the user picks (asked once). */
async function saveToFolder(file: string, filename: string, mime: string): Promise<string> {
  const SAF = FileSystem.StorageAccessFramework;
  if (!saveFolder) {
    const perm = await SAF.requestDirectoryPermissionsAsync();
    if (!perm.granted) throw new Error(`no app on this phone opens ${filename}, and no folder was picked to save it in`);
    saveFolder = perm.directoryUri;
  }
  const dot = filename.lastIndexOf('.');
  const base = dot > 0 ? filename.slice(0, dot) : filename;
  // Android adds the extension for known types; for the rest keep the name whole.
  const name = mime === 'application/octet-stream' ? filename : base;
  let target: string;
  try {
    target = await SAF.createFileAsync(saveFolder, name, mime);
  } catch {
    // The folder is gone or no longer allowed: ask again next time.
    saveFolder = null;
    throw new Error("couldn't save to that folder; tap again to pick another");
  }
  const data = await FileSystem.readAsStringAsync(file, { encoding: FileSystem.EncodingType.Base64 });
  await FileSystem.writeAsStringAsync(target, data, { encoding: FileSystem.EncodingType.Base64 });
  await FileSystem.deleteAsync(file, { idempotent: true });
  const folder = decodeURIComponent(saveFolder).split(/[:/]/).filter(Boolean).pop() ?? 'the folder you picked';
  return `Saved ${filename} to ${folder}`;
}

/** The server's error message, when a failed download wrote one. */
async function errorBody(file: string): Promise<string | null> {
  try {
    const text = (await FileSystem.readAsStringAsync(file)).trim();
    if (!text) return null;
    try {
      const j = JSON.parse(text) as { error?: unknown; message?: unknown };
      const msg = j.error ?? j.message;
      if (typeof msg === 'string' && msg) return msg;
    } catch {
      // not JSON
    }
    return text.length < 300 ? text : null;
  } catch {
    return null;
  }
}

/** Desktop / web: fetch with the auth header, save via a blob link. */
async function webDownload(url: string, filename: string, headers: Record<string, string>): Promise<void> {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`the download failed (HTTP ${res.status})`);
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(objectUrl);
}

function mimeFor(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'apk':
      return 'application/vnd.android.package-archive';
    case 'zip':
      return 'application/zip';
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'pdf':
      return 'application/pdf';
    case 'html':
    case 'htm':
      return 'text/html';
    case 'json':
      return 'application/json';
    case 'webp':
      return 'image/webp';
    case 'svg':
      return 'image/svg+xml';
    case 'csv':
      return 'text/csv';
    case 'mp3':
      return 'audio/mpeg';
    case 'wav':
      return 'audio/wav';
    case 'mp4':
      return 'video/mp4';
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case 'pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    case 'txt':
    case 'md':
    case 'log':
      return 'text/plain';
    default:
      return 'application/octet-stream';
  }
}

// ---------------------------------------------------------------------------
// React context so the Markdown renderer (deep in the tree) can trigger a
// download without threading props through every component.
// ---------------------------------------------------------------------------

interface DownloadValue {
  /** The project the links belong to. */
  projectId: string;
  /** Download a project-relative file and open it; returns a note for the user, if any. */
  download: (path: string) => Promise<string | null>;
}

const DownloadContext = createContext<DownloadValue | null>(null);

/**
 * Wraps the chat so any rendered `relay-download://<path>` link can fetch
 * the file from this project. Reads the client from the connection context.
 */
export function DownloadProvider({ projectId, children }: { projectId: string | null; children: ReactNode }) {
  const client = useClient();
  const value = useMemo<DownloadValue | null>(() => {
    if (!client || !projectId) return null;
    return {
      projectId,
      download: (path: string) => downloadAndOpen(client, projectId, path),
    };
  }, [client, projectId]);
  return <DownloadContext.Provider value={value}>{children}</DownloadContext.Provider>;
}

/** The download handler for the current project, or null when unavailable. */
export function useDownload(): DownloadValue | null {
  return useContext(DownloadContext);
}
