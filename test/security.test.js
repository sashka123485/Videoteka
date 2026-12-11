const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { verifyTelegramInitData, parseByteRange, isAllowedMegaUrl } = require('../src/security');

function makeInitData(botToken, user = {id:12345,first_name:'Test'}) {
  const params = new URLSearchParams({auth_date:String(Math.floor(Date.now()/1000)),query_id:'AAE-test',user:JSON.stringify(user)});
  const check = [...params.entries()].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>`${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256','WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256',secret).update(check).digest('hex');
  params.set('hash',hash);
  return params.toString();
}

test('valid Telegram initData is accepted',()=>{
  const token='test-bot-token';
  const user=verifyTelegramInitData(makeInitData(token),token);
  assert.equal(user.id,12345);
});

test('tampered Telegram initData is rejected',()=>{
  const token='test-bot-token';
  const initData=makeInitData(token).replace('Test','Evil');
  assert.equal(verifyTelegramInitData(initData,token),null);
});

test('missing bot token rejects initData',()=>assert.equal(verifyTelegramInitData('auth_date=1',''),null));

test('byte ranges parse normal, suffix, and invalid ranges',()=>{
  assert.deepEqual(parseByteRange('bytes=10-19',100),{start:10,end:19});
  assert.deepEqual(parseByteRange('bytes=-10',100),{start:90,end:99});
  assert.deepEqual(parseByteRange('bytes=200-300',100),{invalid:true});
  assert.equal(parseByteRange(null,100),null);
});

test('MEGA URL whitelist accepts only MEGA HTTPS links',()=>{
  assert.equal(isAllowedMegaUrl('https://mega.nz/file/abc#key'),true);
  assert.equal(isAllowedMegaUrl('http://mega.nz/file/abc#key'),false);
  assert.equal(isAllowedMegaUrl('https://example.com/file/abc'),false);
});
