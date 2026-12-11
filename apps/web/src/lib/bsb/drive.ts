import { google } from 'googleapis';
import { normalizePrincipal } from './okf';

const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';
const GOOGLE_FOLDER_MIME = 'application/vnd.google-apps.folder';
const DRIVE_ID = /^[A-Za-z0-9_-]{20,128}$/;

function driveClient() {
  const clientEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const privateKey = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY?.replace(/\\n/g, '\n');
  if (!clientEmail || !privateKey) throw new Error('Google service account is not configured');
  const auth = new google.auth.GoogleAuth({
    credentials: { client_email: clientEmail, private_key: privateKey },
    scopes: ['https://www.googleapis.com/auth/drive.readonly'],
  });
  return google.drive({ version: 'v3', auth });
}

export interface IntakeDoc { id: string; modifiedTime: string; folderPath: string[] }

export async function listIntakeDocs(folderId: string): Promise<IntakeDoc[]> {
  if (!DRIVE_ID.test(folderId)) throw new Error('Invalid BSB intake folder ID');
  const drive = driveClient();
  const folder = await drive.files.get({ fileId: folderId,
    fields: 'id,mimeType,trashed', supportsAllDrives: true }, { timeout: 10_000 });
  if (folder.data.id !== folderId || folder.data.trashed || folder.data.mimeType !== GOOGLE_FOLDER_MIME)
    throw new Error('BSB intake folder is unavailable');
  const docs: IntakeDoc[] = [];
  const folders = [{ id: folderId, path: [folderId] }];
  const visited = new Set<string>();
  while (folders.length > 0) {
    const batch = folders.splice(0, 10).filter((folder) => !visited.has(folder.id));
    batch.forEach((folder) => visited.add(folder.id));
    if (visited.size > 500) throw new Error('BSB intake exceeds the 500-folder scan limit');
    const results = await Promise.all(batch.map(async (folder) => {
      const children: Array<{ id: string; mimeType: string | null | undefined; modifiedTime: string | null | undefined }> = [];
      let pageToken: string | undefined;
      do {
        const result = await drive.files.list({
          q: `'${folder.id}' in parents and trashed = false and (mimeType = '${GOOGLE_DOC_MIME}' or mimeType = '${GOOGLE_FOLDER_MIME}')`,
          fields: 'nextPageToken,files(id,mimeType,modifiedTime)', pageSize: 100,
          ...(pageToken ? { pageToken } : {}), supportsAllDrives: true, includeItemsFromAllDrives: true,
        }, { timeout: 10_000 });
        for (const file of result.data.files ?? []) if (file.id) children.push({
          id: file.id, mimeType: file.mimeType, modifiedTime: file.modifiedTime,
        });
        pageToken = result.data.nextPageToken ?? undefined;
      } while (pageToken);
      return { folder, children };
    }));
    for (const { folder, children } of results) for (const file of children) {
      if (file.mimeType === GOOGLE_FOLDER_MIME)
        folders.push({ id: file.id, path: [...folder.path, file.id] });
      else if (file.modifiedTime)
        docs.push({ id: file.id, modifiedTime: file.modifiedTime, folderPath: folder.path });
    }
    if (docs.length > 2000) throw new Error('BSB intake exceeds the 2,000-Doc scan limit');
  }
  return docs;
}

async function isInIntakeFolder(drive: ReturnType<typeof driveClient>, fileId: string,
  folderPath: string[]): Promise<boolean> {
  if (folderPath.length < 1 || folderPath.length > 20
    || folderPath.some((id) => !DRIVE_ID.test(id)) || new Set(folderPath).size !== folderPath.length)
    return false;
  for (let index = 0; index < folderPath.length; index++) {
    const parentId = folderPath[index]!;
    const childId = folderPath[index + 1] ?? fileId;
    const expectedMime = index + 1 < folderPath.length ? GOOGLE_FOLDER_MIME : GOOGLE_DOC_MIME;
    let pageToken: string | undefined;
    let found = false;
    do {
      const result = await drive.files.list({
        q: `'${parentId}' in parents and trashed = false and mimeType = '${expectedMime}'`,
        fields: 'nextPageToken,files(id)', pageSize: 100,
        ...(pageToken ? { pageToken } : {}), supportsAllDrives: true, includeItemsFromAllDrives: true,
      }, { timeout: 10_000 });
      found = (result.data.files ?? []).some((file) => file.id === childId);
      pageToken = result.data.nextPageToken ?? undefined;
    } while (!found && pageToken);
    if (!found) return false;
  }
  return true;
}

export async function readExactDoc(fileId: string, folderPath?: string[]) {
  const drive = driveClient();
  const metadata = await drive.files.get({ fileId,
    fields: 'id,name,mimeType,modifiedTime,trashed,parents,owners(emailAddress)', supportsAllDrives: true }, { timeout: 10_000 });
  if (metadata.data.id !== fileId || metadata.data.trashed
    || metadata.data.mimeType !== GOOGLE_DOC_MIME
    || !metadata.data.modifiedTime) throw new Error('The configured source is unavailable');
  if (folderPath && !(await isInIntakeFolder(drive, fileId, folderPath)))
    throw new Error('The configured source is unavailable');
  const exported = await drive.files.export({ fileId, mimeType: 'text/plain' }, { timeout: 10_000 });
  if (typeof exported.data !== 'string') throw new Error('Unable to export the source');
  return { title: metadata.data.name ?? 'Meeting note', text: exported.data,
    modifiedAt: metadata.data.modifiedTime,
    ownerEmail: metadata.data.owners?.[0]?.emailAddress ?? null };
}

// Chat-time freshness check: metadata only, no export. Throws if the Doc is missing, trashed or not a Doc.
// `timeoutMs` (default 10 s) lets chat-time callers fail closed sooner; `signal` cancels the request.
export async function readDocVersion(fileId: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<string> {
  const { data } = await driveClient().files.get({ fileId,
    fields: 'id,mimeType,modifiedTime,trashed', supportsAllDrives: true },
  { timeout: options.timeoutMs ?? 10_000, ...(options.signal ? { signal: options.signal } : {}) });
  if (data.id !== fileId || data.trashed || data.mimeType !== 'application/vnd.google-apps.document'
    || !data.modifiedTime) throw new Error('The configured source is unavailable');
  return data.modifiedTime;
}

// Emails with a direct user permission. Throws if Google does not expose the complete ACL
// (e.g. the service account is only a Viewer, or the list is paginated); callers fail closed.
export async function listDirectUserEmails(fileId: string): Promise<Set<string>> {
  const permissions = await driveClient().permissions.list({ fileId, supportsAllDrives: true,
    fields: 'nextPageToken,permissions(type,emailAddress,role,deleted)', pageSize: 100 }, { timeout: 10_000 });
  if (permissions.data.nextPageToken) throw new Error('Incomplete ACL');
  return new Set((permissions.data.permissions ?? [])
    .filter((permission) => permission.type === 'user' && !permission.deleted && permission.role !== 'none')
    .map((permission) => normalizePrincipal(permission.emailAddress ?? '')).filter(Boolean));
}

// Only a direct user permission is accepted. Link, domain and group sharing do not count.
export async function hasCurrentDirectAccess(fileId: string, email: string): Promise<boolean> {
  return (await listDirectUserEmails(fileId)).has(normalizePrincipal(email));
}
