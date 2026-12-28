const path = require('path');
const { Storage, File: MegaFile } = require('megajs');
const config = require('./config');

let storagePromise = null;
let publicFolderPromise = null;

function isAccountConfigured() {
  return Boolean(config.megaEmail && config.megaPassword);
}
function isPublicFolderConfigured() {
  return Boolean(config.megaPublicFolderUrl);
}
function isConfigured() {
  return isAccountConfigured() || isPublicFolderConfigured();
}

async function getStorage() {
  if (!isAccountConfigured()) throw new Error('Для загрузки в свой MEGA-аккаунт добавьте MEGA_EMAIL и MEGA_PASSWORD в Render → Environment.');
  if (!storagePromise) {
    storagePromise = new Storage({ email: config.megaEmail, password: config.megaPassword, autoload: true, keepalive: false }).ready
      .catch(error => { storagePromise = null; throw error; });
  }
  return storagePromise;
}

async function getUploadFolder(storage) {
  const pathParts = config.megaFolderPath.split('/').map(x => x.trim()).filter(Boolean);
  let folder = storage.root;
  for (const part of pathParts) {
    let next = (folder.children || []).find(item => item.directory && item.name === part);
    if (!next) next = await folder.mkdir(part);
    folder = next;
  }
  return folder;
}

function safeFileName(name) {
  return path.basename(String(name || 'video.mp4')).replace(/[\x00-\x1f\\/:*?"<>|]/g, '_').slice(0, 180) || 'video.mp4';
}

// Открывает потоковую загрузку в MEGA. Данные пишутся в stream кусками, complete — итог.
async function openUpload(name, size) {
  const storage = await getStorage();
  const folder = await getUploadFolder(storage);
  const stream = folder.upload({ name: safeFileName(name), size, forceHttps: true });
  stream.on('error', () => {}); // ошибки обрабатывает вызывающий код через complete / write-callback
  const complete = stream.complete.then(file => ({ nodeId: file.nodeId, name: file.name, size: Number(file.size || size) }));
  complete.catch(() => {});
  return { stream, complete };
}

let spaceCache = { at: 0, value: null };
async function getFreeSpace() {
  if (!isAccountConfigured()) return null;
  if (Date.now() - spaceCache.at < 60000) return spaceCache.value;
  try {
    const info = await (await getStorage()).getAccountInfo();
    const total = Number(info.spaceTotal || 0), used = Number(info.spaceUsed || 0);
    spaceCache = { at: Date.now(), value: total > 0 ? Math.max(0, total - used) : null };
  } catch { spaceCache = { at: Date.now(), value: null }; }
  return spaceCache.value;
}
function invalidateSpaceCache() { spaceCache.at = 0; }

async function uploadReadableStream(readable, name, size) {
  const { stream, complete } = await openUpload(name, size);
  readable.on('error', error => stream.destroy(error));
  readable.on('aborted', () => stream.destroy(new Error('Клиент прервал загрузку.')));
  readable.pipe(stream);
  const file = await complete;
  invalidateSpaceCache();
  return file;
}

async function getPublicFolder(forceRefresh=false) {
  if (!isPublicFolderConfigured()) throw new Error('MEGA_PUBLIC_FOLDER_URL не задан в переменных Render.');
  if (forceRefresh || !publicFolderPromise) {
    publicFolderPromise = (async()=>{
      const folder = MegaFile.fromURL(config.megaPublicFolderUrl);
      await folder.loadAttributes();
      if (!folder.directory || !Array.isArray(folder.children)) throw new Error('Ссылка MEGA должна вести на общую папку с доступом на чтение.');
      return folder;
    })().catch(error=>{publicFolderPromise=null;throw error;});
  }
  return publicFolderPromise;
}

async function listPublicFolderFiles() {
  const folder=await getPublicFolder(true);
  const allowed=new Set(['mp4','m4v','mov','webm','mkv','avi','ogv']);
  // MEGAJS documents `filter(query, true)` as a recursive folder traversal.
  return folder.filter(file => {
    if (file.directory) return false;
    const extension=String(file.name||'').toLowerCase().match(/\.([a-z0-9]{2,5})$/)?.[1]||'';
    return allowed.has(extension);
  }, true).map(file=>({
    node_id:String(file.nodeId),
    name:String(file.name||'video'),
    size:Number(file.size||0),
    path:''
  }));
}

async function findPublicFolderFile(nodeId) {
  const folder=await getPublicFolder();
  // Match by MEGA node id while walking nested folders.
  const file=folder.find(item=>String(item.nodeId||'')===String(nodeId),true);
  if(!file || file.directory) throw new Error('Видео не найдено в общей папке MEGA. Обновите список файлов.');
  return file;
}

async function resolveMegaFile(video) {
  if (video.mega_source === 'public_file' || video.mega_url) {
    const file = MegaFile.fromURL(video.mega_url);
    await file.loadAttributes();
    return file;
  }
  if (video.mega_source === 'public_folder') return findPublicFolderFile(video.mega_node_id);
  if (!video.mega_node_id) throw new Error('У видео не указан MEGA-файл.');
  const storage = await getStorage();
  let file = storage.files && storage.files[video.mega_node_id];
  if (!file) {
    await storage.reload();
    file = storage.files && storage.files[video.mega_node_id];
  }
  if (!file) throw new Error('Файл не найден в подключённом аккаунте MEGA.');
  return file;
}

async function getMegaStatus() {
  const status={accountConfigured:isAccountConfigured(),publicFolderConfigured:isPublicFolderConfigured(),folderPath:config.megaFolderPath};
  if(isPublicFolderConfigured()) {
    try { status.publicFolderFiles=(await listPublicFolderFiles()).length; }
    catch(error) { status.publicFolderError=error.message; }
  }
  if(isAccountConfigured()) {
    try { const storage=await getStorage();const info=await storage.getAccountInfo();status.spaceUsed=Number(info.spaceUsed||0);status.spaceTotal=Number(info.spaceTotal||0); }
    catch(error) { status.accountError=error.message; }
  }
  status.configured=status.accountConfigured||status.publicFolderConfigured;
  return status;
}

module.exports = { openUpload, getFreeSpace, invalidateSpaceCache, safeFileName, isConfigured, isAccountConfigured, isPublicFolderConfigured, getStorage, uploadReadableStream, resolveMegaFile, getMegaStatus, listPublicFolderFiles, findPublicFolderFile };
