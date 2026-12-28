require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const path = require('path');
const config = require('./src/config');
const { pool } = require('./src/db');
const apiRoutes = require('./src/routes/api');
const botRoutes = require('./src/routes/bot');
const streamRoutes = require('./src/routes/stream');
const { installWebhook } = require('./src/telegram');
const { startKeepAlive } = require('./src/keepalive');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.locals.dbReady = false;

app.use(compression({filter:(req,res)=>req.path.startsWith('/stream')?false:compression.filter(req,res)}));
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc:["'self'"],
      scriptSrc:["'self'","'unsafe-inline'",'https://telegram.org'],
      styleSrc:["'self'","'unsafe-inline'"],
      imgSrc:["'self'",'data:','https:'],
      mediaSrc:["'self'",'blob:'],
      connectSrc:["'self'",'https://api.telegram.org'],
      frameAncestors:["'self'",'https://web.telegram.org','https://*.telegram.org']
    }
  },
  crossOriginEmbedderPolicy:false
}));
app.use(express.json({limit:'2mb'}));
app.use(express.urlencoded({extended:false,limit:'32kb'}));
app.use(express.static(path.join(__dirname,'public'),{maxAge:config.nodeEnv==='production'?'7d':0,etag:true}));

const apiLimiter=rateLimit({windowMs:60*1000,limit:120,standardHeaders:'draft-7',legacyHeaders:false,message:{ok:false,error:'Слишком много запросов. Попробуйте чуть позже.'}});
const webhookLimiter=rateLimit({windowMs:60*1000,limit:300,standardHeaders:'draft-7',legacyHeaders:false});
// Liveness endpoint for external uptime monitors. Keep this independent
// from PostgreSQL/MEGA so temporary dependency outages do not look like a
// dead Node.js process. Incoming requests also count as activity on Render.
app.get('/health/live',(req,res)=>{
  res.status(200).json({
    ok:true,
    service:'videoteka',
    status:'alive',
    uptimeSeconds:Math.floor(process.uptime()),
    timestamp:new Date().toISOString()
  });
});

app.get('/health',async(req,res)=>{
  let dbStatus='not_configured';
  if(pool){try{await pool.query('SELECT 1');dbStatus='ok';app.locals.dbReady=true;}catch(error){dbStatus='error';app.locals.dbReady=false;}}
  res.status(dbStatus==='error'?503:200).json({ok:dbStatus!=='error',service:'videoteka',database:dbStatus,uptimeSeconds:Math.floor(process.uptime())});
});
app.get('/api/public-config',(req,res)=>res.json({ok:true,app:'Видеотека',botConfigured:!!config.botToken,botUsername:config.botUsername||null}));
app.get('/cover/:id',async(req,res,next)=>{
  try{
    const id=Number(req.params.id);
    if(!Number.isSafeInteger(id)||id<1||!pool)return res.sendStatus(404);
    const q=await pool.query('SELECT cover_data FROM videos WHERE id=$1 AND cover_data IS NOT NULL',[id]);
    if(!q.rowCount)return res.sendStatus(404);
    res.set({'Content-Type':'image/jpeg','Cache-Control':'public, max-age=604800, immutable','X-Content-Type-Options':'nosniff'});
    res.send(q.rows[0].cover_data);
  }catch(error){next(error);}
});
app.use('/telegram',webhookLimiter,botRoutes);
app.use('/api',apiLimiter,apiRoutes);
app.use('/stream',streamRoutes);
app.get('*',(req,res)=>res.sendFile(path.join(__dirname,'public','index.html')));
app.use((error,req,res,next)=>{
  console.error('[server error]',error.stack||error.message||error);
  const status=Number.isInteger(error.status)?error.status:500;
  const message=status>=500?'Внутренняя ошибка сервера. Проверьте логи Render.':error.message;
  res.status(status).json({ok:false,error:message,...(error.seconds_left?{seconds_left:error.seconds_left}:{})});
});

const server=app.listen(config.port,'0.0.0.0',()=>{
  console.log(`[videoteka] listening on ${config.port}`);
  startKeepAlive();
  installWebhook().then(result=>{
    if(result.skipped) console.warn('[telegram] automatic webhook setup skipped:',result.reason);
    else console.log('[telegram] webhook is set:',result.url);
  }).catch(error=>console.error('[telegram] automatic webhook setup failed:',error.message));
});
server.requestTimeout=90*60*1000;
server.headersTimeout=91*60*1000;
server.keepAliveTimeout=65000;
process.on('SIGTERM',()=>{console.log('[videoteka] SIGTERM');server.close(()=>{if(pool)pool.end().finally(()=>process.exit(0));else process.exit(0);});});
