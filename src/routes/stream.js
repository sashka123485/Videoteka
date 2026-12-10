const express = require('express');
const crypto = require('crypto');
const { requirePool } = require('../db');
const { resolveMegaFile } = require('../mega');
const { parseByteRange } = require('../security');

const router = express.Router();
const mimeByExt = {
  '.mp4':'video/mp4','.m4v':'video/mp4','.mov':'video/quicktime','.webm':'video/webm',
  '.mkv':'video/x-matroska','.avi':'video/x-msvideo','.ogv':'video/ogg'
};

router.get('/:id', async (req,res,next) => {
  try {
    const videoId=Number(req.params.id);
    const ticket=String(req.query.ticket||'');
    if(!Number.isSafeInteger(videoId)||videoId<1||!/^[a-f0-9]{64}$/.test(ticket))return res.sendStatus(401);
    const tokenHash=crypto.createHash('sha256').update(ticket).digest('hex');
    const db=requirePool();
    const result=await db.query(
      `SELECT v.id,v.title,v.mega_node_id,v.mega_name,v.mega_url,v.mega_source,v.file_size
       FROM stream_tickets t JOIN videos v ON v.id=t.video_id
       WHERE t.token_hash=$1 AND t.video_id=$2 AND t.expires_at>NOW() AND v.status='published'`,
      [tokenHash,videoId]);
    if(!result.rowCount)return res.status(401).send('Плеерная ссылка истекла. Откройте видео ещё раз.');
    // Refresh the bearer ticket for subsequent browser Range requests (seeking/long playback).
    await db.query("UPDATE stream_tickets SET expires_at=NOW()+INTERVAL '2 hours' WHERE token_hash=$1 AND video_id=$2",[tokenHash,videoId]);
    const video=result.rows[0];
    const file=await resolveMegaFile(video);
    const size=Number(file.size||video.file_size||0);
    if(!Number.isSafeInteger(size)||size<=0)return res.status(502).send('Не удалось определить размер видео в MEGA.');
    const range=parseByteRange(req.headers.range,size);
    if(range && range.invalid){
      res.set('Content-Range',`bytes */${size}`);
      return res.status(416).end();
    }
    const ext=(video.mega_name||video.title||'video.mp4').toLowerCase().match(/\.[a-z0-9]{2,5}$/)?.[0]||'.mp4';
    const contentType=mimeByExt[ext]||'application/octet-stream';
    res.set({
      'Accept-Ranges':'bytes',
      'Content-Type':contentType,
      'Cache-Control':'private, no-store, max-age=0',
      'X-Content-Type-Options':'nosniff',
      'Content-Disposition':'inline'
    });
    let streamOptions={forceHttps:true};
    if(range){
      streamOptions.start=range.start;streamOptions.end=range.end;
      res.status(206);
      res.set('Content-Range',`bytes ${range.start}-${range.end}/${size}`);
      res.set('Content-Length',String(range.end-range.start+1));
    } else {
      res.status(200);
      res.set('Content-Length',String(size));
    }
    const stream=file.download(streamOptions);
    stream.on('error',error=>{
      console.error('[mega stream]',error.message);
      if(!res.headersSent)res.status(502).end('Ошибка чтения видео из MEGA.');
      else res.destroy(error);
    });
    res.on('close',()=>{if(!res.writableEnded && stream && typeof stream.destroy==='function')stream.destroy();});
    stream.pipe(res);
  } catch(error) { next(error); }
});

module.exports = router;
