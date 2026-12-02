export const FILE_PREVIEW_EVENT: string;

export type RemoteFilePreviewRequest = {
  host: string;
  cwd?: string;
  path: string;
  line?: number | null;
  column?: number | null;
};

export function openRemoteFilePreview(target: RemoteFilePreviewRequest): void;

export function subscribeRemoteFilePreview(
  listener: (target: RemoteFilePreviewRequest) => void,
): () => void;

export function buildRemoteFileUrl(
  bridgeUrlFn: (path: string) => string,
  options: {
    host: string;
    path: string;
    raw?: boolean;
    download?: boolean;
    maxBytes?: number | null;
  },
): string;

export function formatFileSize(bytes: number): string;

export function splitPathBreadcrumbs(
  filePath: string,
): Array<{ label: string; path: string }>;

export function parentDirOfPath(filePath: string): string;
