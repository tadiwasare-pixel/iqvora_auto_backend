import { google } from 'googleapis';
import { Readable } from 'node:stream';

export async function createDriveBackup(rows) {
  if (!process.env.GOOGLE_SERVICE_ACCOUNT_JSON || !process.env.GOOGLE_DRIVE_FOLDER_ID) {
    throw new Error('Google Drive credentials or folder ID are missing.');
  }
  const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const auth = new google.auth.GoogleAuth({
    credentials, scopes: ['https://www.googleapis.com/auth/drive.file']
  });
  const drive = google.drive({ version: 'v3', auth });
  const body = rows.map(row => JSON.stringify({
    prompt: row.question, response: row.answer, topic: row.topic, sources: row.sources
  })).join('\n') + '\n';
  const name = `iqvora-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`;
  const result = await drive.files.create({
    requestBody: { name, mimeType: 'application/x-ndjson', parents: [process.env.GOOGLE_DRIVE_FOLDER_ID] },
    media: { mimeType: 'application/x-ndjson', body: Readable.from([body]) },
    fields: 'id,name,webViewLink'
  });
  return result.data;
}
