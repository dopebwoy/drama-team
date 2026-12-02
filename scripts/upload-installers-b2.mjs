import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { authorizeB2, getB2Config, uploadB2File } from '../netlify/b2-storage.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try {
  process.loadEnvFile(path.join(projectRoot, '.env'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const installers = [
  {
    filename: 'Drama Team family.apk',
    key: 'installers/Drama Team family.apk',
    contentType: 'application/vnd.android.package-archive'
  },
  {
    filename: 'Drama-Team-Setup.exe',
    key: 'installers/Drama-Team-Setup.exe',
    contentType: 'application/vnd.microsoft.portable-executable'
  }
];

async function main() {
  const uploads = await Promise.all(installers.map(async installer => {
    const localPath = path.join(projectRoot, 'downloads', installer.filename);
    let bytes;
    try {
      bytes = await readFile(localPath);
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error(`Installer file is missing: downloads/${installer.filename}`);
      throw error;
    }
    if (!bytes.byteLength) throw new Error(`Installer file is empty: downloads/${installer.filename}`);
    return { ...installer, bytes };
  }));

  const config = getB2Config();
  const auth = await authorizeB2(config, {
    requiredCapabilities: ['writeFiles'],
    fileKeys: uploads.map(installer => installer.key)
  });

  for (const installer of uploads) {
    await uploadB2File(auth, installer.key, installer.bytes, installer.contentType);
    console.log(`Uploaded downloads/${installer.filename} to ${installer.key} (${installer.bytes.byteLength} bytes).`);
  }
}

main().catch(error => {
  const cause = error.cause?.code ? ` (${error.cause.code})` : '';
  console.error(`Installer upload failed: ${error.message}${cause}`);
  process.exitCode = 1;
});
