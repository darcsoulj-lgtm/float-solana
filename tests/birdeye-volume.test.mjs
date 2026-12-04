import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import bs58 from 'bs58';
import {bundle} from './helpers/bundle.mjs';
const a=await bundle(`export * from './lib/birdeye-volume';export * from './lib/birdeye-volume-server';export {readMarketOverview} from './lib/market-overview-server';export {tokenObservation} from './lib/token-observation';export {TOKENS} from './lib/tokens';export {REGISTRY_KEY,registryTokens} from './lib/backpack-registry';`);
const now=Date.now(), tokens=a.TOKENS.filter(t=>t.issuer==='backpack'), token=tokens.find(t=>t.symbol==='MU');
const source=data=>({data,fetchedAt:now,stale:false,error:null});
const market=()=>({prices:source({}),supplies:source({}),markets:source({}),catalog:source([]),pools:source({MU:[{address:'one',volume24h:10,price:null,liquidity:1,observedAt:now}]})});
function database(){
 const raw=new DatabaseSync(':memory:');raw.exec('CREATE TABLE market_cache(key TEXT PRIMARY KEY,payload TEXT,fetched_at INTEGER,retry_after INTEGER);');
 const db={prepare(sql){return {args:[],bind(...args){this.args=args;return this;},async first(){return raw.prepare(sql).get(...this.args)??null;},async all(){return {results:raw.prepare(sql).all(...this.args)};},async run(){return raw.prepare(sql).run(...this.args);},sql};},async batch(statements){raw.exec('BEGIN');try{const results=await Promise.all(statements.map(async s=>({meta:{changes:(await s.run()).changes}})));raw.exec('COMMIT');return results;}catch(e){raw.exec('ROLLBACK');throw e;}}};return {raw,db};
}
const reply=(volume=100,time=now)=>({success:true,data:{volumeUSD:volume,updateUnixTime:Math.floor(time/1000)}});
void test('official response: accept explicit zero, reject missing, wrong mint and stale/future observations',()=>{
 assert.equal(a.parseBirdeyeVolume(reply(0),token.mint,now).usd24h,0);
 for(const raw of [reply(null),reply(-1),reply(Infinity),reply('100'),reply(1,now+120000),reply(1,now-73*3600000),{success:false,data:reply().data},{success:true,data:{...reply().data,address:tokens.find(t=>t.mint!==token.mint).mint}}])assert.throws(()=>a.parseBirdeyeVolume(raw,token.mint,now));
});
void test('69 tokens fit the current seven-CU allowance; new listings automatically lengthen it within budget',()=>{
 assert.equal(a.birdeyeVolumeInterval(69),16*3600000);
 for(const count of [69,74,100,500])assert.ok(Math.ceil(32*86400000/a.birdeyeVolumeInterval(count,20000))*count*7<=20000);
 assert.throws(()=>a.birdeyeVolumeInterval(69,30000));
});
void test('atomic rolling reservation never overspends, including concurrency and month change',async()=>{
 const {raw,db}=database();
 const reserved=await Promise.all(Array.from({length:8},()=>a.reserveBirdeyeUnits(db,now,20)));
 assert.equal(reserved.filter(Boolean).length,2);
 assert.equal(await a.reserveBirdeyeUnits(db,now+86400000,20),false);
 assert.equal(await a.reserveBirdeyeUnits(db,now+32*86400000,20),true);raw.close();
});
void test('cache rejects corrupt identity and expiry; reads retain original provider and collection time',()=>{
 const value=a.parseBirdeyeVolume(reply(),token.mint,now);
 const rows=new Map([[a.birdeyeVolumeKey(token.mint),{payload:JSON.stringify(value),fetched_at:now,retry_after:now+43200000}]]);
 assert.deepEqual(a.readBirdeyeVolumes([token],rows,43200000,now+3600000).data[token.symbol],value);
 assert.equal(a.readBirdeyeVolumes([token],rows,43200000,now+73*3600000).data[token.symbol],undefined);
 rows.get(a.birdeyeVolumeKey(token.mint)).payload=JSON.stringify({...value,mint:'wrong'});
 assert.equal(a.readBirdeyeVolumes([token],rows,43200000,now).data[token.symbol],undefined);
});
void test('token turnover never adds pool backups and does not silently fall back when a token is missing',()=>{
 const data=market();assert.equal(a.tokenObservation(data,'MU',now).dexVolume24h,10);
 data.tokenVolumes={source:'birdeye',intervalMs:43200000,data:{MU:a.parseBirdeyeVolume(reply(1000),token.mint,now)}};
 assert.equal(a.tokenObservation(data,'MU',now).dexVolume24h,1000);
 assert.equal(a.birdeyeTurnover(data,[token,token],now).total,1000);
 delete data.tokenVolumes.data.MU;
 assert.equal(a.tokenObservation(data,'MU',now).dexVolume24h,null);
 assert.equal(a.birdeyeTurnover(data,[token],now).total,null);
});
void test('summary distinguishes provider observation from actual collection without advancing either clock',()=>{
 const collected=now-3600000,observed=now-17*3600000;
 const value=a.parseBirdeyeVolume(reply(1000,observed),token.mint,collected);
 const data={tokenVolumes:{source:'birdeye',intervalMs:14*3600000,data:{MU:value}}};
 const total=a.birdeyeTurnover(data,[token],now);
 assert.equal(total.total,1000);assert.equal(total.oldestAt,value.observedAt);assert.equal(total.collectedFrom,collected);assert.equal(total.collectedTo,collected);assert.equal(total.delayed,true);
});
void test('disabled or unbudgeted integration makes no provider or database calls',async()=>{
 for(const env of [{},{BIRDEYE_API_KEY:'fixture'}, {BIRDEYE_API_KEY:'fixture',BIRDEYE_VOLUME_ENABLED:'1'}, {BIRDEYE_API_KEY:'fixture',BIRDEYE_VOLUME_ENABLED:'1',BIRDEYE_VOLUME_BUDGET_CU:'30000'}])await a.refreshBirdeyeVolumes(env,now,()=>{throw Error('Unexpected request');});
});
const pause=async()=>{};
const envFor=db=>({DB:db,BIRDEYE_API_KEY:'fixture',BIRDEYE_VOLUME_ENABLED:'1',BIRDEYE_VOLUME_BUDGET_CU:'20000'});
const savedSnapshot=(raw)=>raw.prepare('SELECT * FROM market_cache WHERE key=?').get(a.BIRDEYE_VOLUME_SNAPSHOT_KEY);
function oldRound(raw,now=Date.now()){
 const collectedAt=now-3600000;
 const values=Object.fromEntries(tokens.map(t=>[t.mint,a.parseBirdeyeVolume(reply(100,collectedAt),t.mint,collectedAt)]));
 const snapshot={version:1,id:'previous',mints:a.birdeyeVolumeMints(tokens),startedAt:collectedAt,completedAt:collectedAt,data:values};
 raw.prepare('INSERT INTO market_cache VALUES (?,?,?,0)').run(a.BIRDEYE_VOLUME_SNAPSHOT_KEY,JSON.stringify(snapshot),snapshot.completedAt);
 for(const t of tokens)raw.prepare('INSERT INTO market_cache VALUES (?,?,?,0)').run(a.birdeyeVolumeKey(t.mint),JSON.stringify(values[t.mint]),snapshot.completedAt);
 return snapshot;
}
void test('a whole registry pass remains private until complete; every public value switches together',async()=>{
 const {raw,db}=database(),env=envFor(db),previous=oldRound(raw);let calls=0;
 const fetcher=async(url,init)=>{calls++;assert.equal(new URL(url).searchParams.get('type'),'24h');assert.equal(init.headers['x-chain'],'solana');return Response.json(reply(200,now));};
 await Promise.all([a.refreshBirdeyeVolumes(env,now,fetcher,pause),a.refreshBirdeyeVolumes(env,now,fetcher,pause)]);
 assert.ok(calls>0&&calls<tokens.length);assert.equal(JSON.parse(savedSnapshot(raw).payload).id,previous.id);
 assert.ok(raw.prepare("SELECT payload FROM market_cache WHERE key LIKE 'birdeye-volume:v1:%'").all().every(r=>JSON.parse(r.payload).usd24h===100));
 const ticks=Math.ceil(tokens.length/calls);
 for(let tick=1;tick<ticks;tick++)await a.refreshBirdeyeVolumes(env,now+tick*61000,fetcher,pause);
 assert.equal(calls,tokens.length);
 const row=savedSnapshot(raw),view=a.readBirdeyeVolumeSnapshot(tokens,row,20*3600000,now+ticks*61000);
 assert.equal(Object.keys(view.data).length,tokens.length);assert.ok(Object.values(view.data).every(v=>v.usd24h===200));
 assert.notEqual(view.round.id,previous.id);
 assert.equal(raw.prepare('SELECT * FROM market_cache WHERE key=?').get(a.BIRDEYE_VOLUME_ROUND_KEY),undefined);
 assert.equal(Number(raw.prepare("SELECT payload FROM market_cache WHERE key LIKE 'birdeye-usage:v2:%'").get().payload),tokens.length*7);
 await a.refreshBirdeyeVolumes(env,now+ticks*61000,fetcher,pause);assert.equal(calls,tokens.length);
 raw.close();
});
void test('196 verified mints publish within 20 minutes with missed ticks and a reserved retry',async()=>{
 const {raw,db}=database();
 try{
  const start=Math.floor(now/86400000)*86400000+8*3600000;
  const additions=Array.from({length:196-tokens.length},(_,i)=>{
   const key=Buffer.alloc(32,42);
   key.writeUInt16BE(i,30);
   const symbol='CAP'+i;
   return {...token,symbol,underlyingSymbol:symbol,mint:bs58.encode(key),source:'https://api.backpack.exchange/api/v1/assets'};
  });
  const catalog=a.registryTokens({additions}).filter(t=>t.issuer==='backpack'),mints=a.birdeyeVolumeMints(catalog);
  assert.equal(mints.length,196);
  raw.prepare('INSERT INTO market_cache VALUES (?,?,?,0)').run(a.REGISTRY_KEY,JSON.stringify(additions),start);
  const previous=oldRound(raw,start);
  const attempted=new Map();
  let completedAt;
  for(let tick=0;tick<20;tick++){
   if([2,5,8].includes(tick))continue;
   const at=start+tick*60000;
   const completed=await a.refreshBirdeyeVolumes(envFor(db),at,async url=>{
    const mint=new URL(url).searchParams.get('address');
    assert.ok(mints.includes(mint));
    const attempts=(attempted.get(mint)??0)+1;
    attempted.set(mint,attempts);
    if(mint===mints[0]&&attempts===1)return new Response('',{status:429});
    return Response.json(reply(mint===mints[1]?null:200,at));
   },pause);
   if(completed){
    completedAt=savedSnapshot(raw).fetched_at;
    break;
   }
   assert.equal(JSON.parse(savedSnapshot(raw).payload).id,previous.id);
  }
  assert.ok(completedAt&&completedAt-start<20*60000,'Full catalog did not publish before expiry');
  assert.equal(attempted.size,196);
  assert.equal(attempted.get(mints[0]),2);
  assert.ok([...attempted.entries()].every(([mint,count])=>count===(mint===mints[0]?2:1)));
  const reserved=raw.prepare("SELECT payload FROM market_cache WHERE key LIKE 'birdeye-usage:v2:%'").get();
  assert.equal(Number(reserved.payload),197*7);
  const view=a.readBirdeyeVolumeSnapshot(catalog,savedSnapshot(raw),a.birdeyeVolumeInterval(catalog.length,20000),completedAt);
  assert.equal(Object.keys(view.data).length,195);
  assert.equal(Object.values(view.unavailable??{})[0]?.mint,mints[1]);
  assert.equal(a.birdeyeTurnover({tokenVolumes:view},catalog,completedAt).total,195*200);
 }finally{raw.close();}
});
void test('persistent malformed responses and source failures never publish a partly refreshed total or a zero',async()=>{
 for(const invalid of [()=>new Response('',{status:400}),()=>Response.json({success:true,data:{volumeUSD:null}}),()=>new Response('',{status:429})]){
  const {raw,db}=database(),env=envFor(db),previous=oldRound(raw);let calls=0;
  const missing=a.birdeyeVolumeMints(tokens)[0];
  const fetcher=async url=>{calls++;return new URL(url).searchParams.get('address')===missing?invalid():Response.json(reply(200));};
  for(let tick=0;tick<4;tick++)await a.refreshBirdeyeVolumes(env,now+tick*61000,fetcher,pause);
  assert.equal(JSON.parse(savedSnapshot(raw).payload).id,previous.id);
  assert.ok(raw.prepare("SELECT payload FROM market_cache WHERE key LIKE 'birdeye-volume:v1:%'").all().every(r=>JSON.parse(r.payload).usd24h===100));
  const status=JSON.parse(raw.prepare("SELECT payload FROM market_cache WHERE key='birdeye-schedule:v1'").get().payload);
  assert.ok(['round_incomplete','source_unavailable'].includes(status.status));assert.equal(calls,3);raw.close();
 }
});
void test('an explicit missing metric commits the whole checked catalog together without old values or zeros',async()=>{
 for(const absent of [()=>Response.json(reply(null)),()=>new Response('',{status:404})]){
  const {raw,db}=database(),previous=oldRound(raw),mints=a.birdeyeVolumeMints(tokens),missing=mints[0];let calls=0;
  const fetcher=async url=>{calls++;return new URL(url).searchParams.get('address')===missing?absent():Response.json(reply(200));};
  let readAt;
  for(let tick=0;tick<20;tick++){
   const at=now+tick*61000;
   if(await a.refreshBirdeyeVolumes(envFor(db),at,fetcher,pause)){
    readAt=savedSnapshot(raw).fetched_at;
    break;
   }
   assert.equal(JSON.parse(savedSnapshot(raw).payload).id,previous.id);
  }
  assert.ok(readAt);
  const view=a.readBirdeyeVolumeSnapshot(tokens,savedSnapshot(raw),21*3600000,readAt),symbol=tokens.find(t=>t.mint===missing).symbol;
  assert.equal(calls,tokens.length);assert.ok(view.round);assert.equal(Object.keys(view.data).length,tokens.length-1);
  assert.equal(view.data[symbol],undefined);assert.equal(view.unavailable[symbol].mint,missing);
  assert.equal(a.birdeyeTokenVolume({tokenVolumes:view},tokens.find(t=>t.mint===missing),readAt),null);
  assert.equal(a.birdeyeTurnover({tokenVolumes:view},tokens,readAt).total,(tokens.length-1)*200);
  const cache=JSON.parse(raw.prepare('SELECT payload FROM market_cache WHERE key=?').get(a.birdeyeVolumeKey(missing)).payload);
  assert.equal(cache.usd24h,undefined);assert.ok(cache.reason);assert.equal(JSON.parse(raw.prepare("SELECT payload FROM market_cache WHERE key='birdeye-schedule:v1'").get().payload).status,'ok');
  raw.close();
 }
});
void test('missing outcomes require exact identity and round time; all-missing replies cannot replace a usable round',()=>{
 const {raw}=database(),snapshot=oldRound(raw),missing=token.mint,value=snapshot.data[missing];delete snapshot.data[missing];
 snapshot.unavailable={[missing]:{mint:missing,collectedAt:snapshot.completedAt,reason:'not_reported'}};
 const row=savedSnapshot(raw),read=x=>a.readBirdeyeVolumeSnapshot(tokens,{...row,payload:JSON.stringify(x)},21*3600000,now);
 assert.ok(read(snapshot).round);
 for(const change of [x=>x.unavailable[missing].mint='wrong',x=>x.unavailable[missing].collectedAt=x.startedAt-1,x=>x.unavailable[missing].reason='timeout',x=>x.data[missing]=value]){
  const x=structuredClone(snapshot);change(x);assert.equal(read(x).round,undefined);
 }
 const all={...snapshot,data:{},unavailable:Object.fromEntries(tokens.map(t=>[t.mint,{mint:t.mint,collectedAt:snapshot.completedAt,reason:'not_reported'}]))};
 assert.equal(read(all).round,undefined);raw.close();
});
void test('new listings preserve a disclosed prior pass; damaged or mismatched published catalogs fail closed',()=>{
 const {raw}=database();const snapshot=oldRound(raw),row=savedSnapshot(raw),interval=20*3600000;
 assert.equal(Object.keys(a.readBirdeyeVolumeSnapshot(tokens,row,interval,now).data).length,tokens.length);
 const added={...token,symbol:'NEW',mint:'11111111111111111111111111111111'};
 const prior=a.readBirdeyeVolumeSnapshot([...tokens,added],row,interval,now);
 assert.equal(Object.keys(prior.data).length,tokens.length);assert.deepEqual(prior.pending,['NEW']);assert.equal(prior.round.id,snapshot.id);
 assert.equal(a.birdeyeTokenVolume({tokenVolumes:prior},added,now),null);
 assert.equal(a.birdeyeTurnover({tokenVolumes:prior},[...tokens,added],now).count,tokens.length+1);
 assert.equal(Object.keys(a.readBirdeyeVolumeSnapshot(tokens.filter(t=>t.mint!==token.mint),row,interval,now).data).length,0);
 for(const change of [x=>delete x.data[token.mint],x=>x.data[token.mint].usd24h=null,x=>x.data[token.mint].observedAt-=73*3600000,x=>x.startedAt-=3600000]){
  const x=structuredClone(snapshot);change(x);
  assert.equal(Object.keys(a.readBirdeyeVolumeSnapshot(tokens,{...row,payload:JSON.stringify(x)},interval,now).data).length,0);
 }
 raw.close();
});
void test('reserve the complete pass before contacting a provider, preserving legacy seven-CU-equivalent usage',async()=>{
 const {raw,db}=database();
 const day=Math.floor(now/86400000)*86400000;
 raw.prepare('INSERT INTO market_cache VALUES (?,?,?,0)').run('birdeye-usage:v1:'+day,'14285',day);
 let calls=0;await a.refreshBirdeyeVolumes(envFor(db),now,async()=>{calls++;return Response.json(reply());},pause);
 assert.equal(calls,0);assert.equal(savedSnapshot(raw),undefined);
 assert.equal(JSON.parse(raw.prepare("SELECT payload FROM market_cache WHERE key='birdeye-schedule:v1'").get().payload).status,'budget_exhausted');raw.close();
});
void test('an expired or registry-changed partial pass restarts with every mint, never carrying previous partial observations',async()=>{
 const {raw,db}=database();oldRound(raw);
 raw.prepare('INSERT INTO market_cache VALUES (?,?,?,0)').run(a.BIRDEYE_VOLUME_ROUND_KEY,JSON.stringify({version:1,id:'expired',mints:a.birdeyeVolumeMints(tokens),startedAt:now-21*60000,next:tokens.length-1,data:{[token.mint]:a.parseBirdeyeVolume(reply(999),token.mint,now)}}),now);
 await a.refreshBirdeyeVolumes(envFor(db),now,async()=>Response.json(reply(200)),pause);
 const round=JSON.parse(raw.prepare('SELECT payload FROM market_cache WHERE key=?').get(a.BIRDEYE_VOLUME_ROUND_KEY).payload);
 assert.notEqual(round.id,'expired');assert.ok(round.next>0&&round.next<tokens.length);assert.ok(Object.values(round.data).every(v=>v.usd24h===200));raw.close();
});
void test('74 listings with 20000 CU use a twenty-one-hour cadence at the official seven-CU single-token cost',()=>{
 assert.equal(a.birdeyeVolumeInterval(74,20000),21*3600000);
});

void test('periodic volume retains older provider timestamps instead of relabeling collection time',()=>{
 const older=now-4*3600000;const v=a.parseBirdeyeVolume(reply(123,older),token.mint,now);
 assert.equal(v.observedAt,Math.floor(older/1000)*1000);assert.equal(v.collectedAt,now);
});

void test('a collector that loses its lease cannot persist progress or publish',async()=>{
 const {raw,db}=database();const previous=oldRound(raw);let calls=0;
 await a.refreshBirdeyeVolumes(envFor(db),now,async()=>{
  calls++;raw.prepare("UPDATE market_cache SET payload=? WHERE key='birdeye-schedule:v1'").run('new-owner');return Response.json(reply(999));
 },pause);
 assert.equal(calls,1);assert.equal(JSON.parse(savedSnapshot(raw).payload).id,previous.id);
 assert.equal(raw.prepare("SELECT payload FROM market_cache WHERE key='birdeye-schedule:v1'").get().payload,'new-owner');raw.close();
});

void test('a newly collected whole round preserves older provider snapshot times instead of imposing price-style five-minute freshness',()=>{
 const {raw}=database(),snapshot=oldRound(raw),row=savedSnapshot(raw);
 snapshot.data[token.mint].observedAt=now-25*3600000;
 const view=a.readBirdeyeVolumeSnapshot(tokens,{...row,payload:JSON.stringify(snapshot)},20*3600000,now);
 assert.equal(Object.keys(view.data).length,tokens.length);assert.equal(view.data[token.symbol].observedAt,now-25*3600000);
 assert.equal(a.birdeyeTurnover({tokenVolumes:view},tokens,now).delayed,true);raw.close();
});

void test('a transient failed request is retried with a new CU reservation before the complete pass publishes',async()=>{
 const {raw,db}=database();const previous=oldRound(raw);let calls=0;
 const fetcher=async()=>{calls++;return calls===1?new Response('',{status:429}):Response.json(reply(222));};
 for(let tick=0;tick<20;tick++)if(await a.refreshBirdeyeVolumes(envFor(db),now+tick*61000,fetcher,pause))break;
 const view=a.readBirdeyeVolumeSnapshot(tokens,savedSnapshot(raw),21*3600000,now+20*60000);
 assert.notEqual(view.round.id,previous.id);assert.equal(calls,tokens.length+1);assert.equal(Object.keys(view.data).length,tokens.length);
 assert.ok(Object.values(view.data).every(v=>v.usd24h===222));
 assert.equal(Number(raw.prepare("SELECT payload FROM market_cache WHERE key LIKE 'birdeye-usage:v2:%'").get().payload),(tokens.length+1)*7);raw.close();
});
void test('a crash after cursor advancement repairs only the four holes with explicitly reserved retry units',async()=>{
 const {raw,db}=database();const previous=oldRound(raw),mints=a.birdeyeVolumeMints(tokens),missing=mints.slice(0,4);
 const values=Object.fromEntries(tokens.filter(t=>!missing.includes(t.mint)).map(t=>[t.mint,a.parseBirdeyeVolume(reply(200),t.mint,now)]));
 raw.prepare('INSERT INTO market_cache VALUES (?,?,?,0)').run(a.BIRDEYE_VOLUME_ROUND_KEY,JSON.stringify({version:1,id:'crashed-pass',mints,startedAt:now,next:mints.length,data:values}),now);
 const day=Math.floor(now/86400000)*86400000;raw.prepare('INSERT INTO market_cache VALUES (?,?,?,0)').run('birdeye-usage:v2:'+day,String(tokens.length*7),day);let calls=0;
 await a.refreshBirdeyeVolumes(envFor(db),now,async url=>{calls++;assert.ok(missing.includes(new URL(url).searchParams.get('address')));assert.equal(Number(raw.prepare("SELECT payload FROM market_cache WHERE key LIKE 'birdeye-usage:v2:%'").get().payload),(tokens.length+calls)*7);assert.equal(JSON.parse(savedSnapshot(raw).payload).id,previous.id);return Response.json(reply(900));},pause);
 const view=a.readBirdeyeVolumeSnapshot(tokens,savedSnapshot(raw),21*3600000,now);assert.equal(view.round.id,'crashed-pass');assert.equal(calls,4);assert.equal(a.birdeyeTurnover({tokenVolumes:view},tokens,now).total,(tokens.length-4)*200+4*900);raw.close();
});
void test('persistent failure retries at most twice and never publishes an incomplete pass',async()=>{
 const {raw,db}=database();const previous=oldRound(raw);let calls=0;
 for(let tick=0;tick<10;tick++)await a.refreshBirdeyeVolumes(envFor(db),now+tick*61000,async()=>{calls++;return new Response('',{status:429});},pause);
 assert.equal(calls,3);assert.equal(JSON.parse(savedSnapshot(raw).payload).id,previous.id);
 assert.equal(Number(raw.prepare("SELECT payload FROM market_cache WHERE key LIKE 'birdeye-usage:v2:%'").get().payload),(tokens.length+2)*7);raw.close();
});
void test('exhausted retry budget prevents any unreserved provider request',async()=>{
 const {raw,db}=database();const previous=oldRound(raw),day=Math.floor(now/86400000)*86400000;
 raw.prepare('INSERT INTO market_cache VALUES (?,?,?,0)').run(a.BIRDEYE_VOLUME_ROUND_KEY,JSON.stringify({version:1,id:'gap',mints:a.birdeyeVolumeMints(tokens),startedAt:now,next:1,data:{}}),now);
 raw.prepare('INSERT INTO market_cache VALUES (?,?,?,0)').run('birdeye-usage:v2:'+day,'20000',day);let calls=0;
 await a.refreshBirdeyeVolumes(envFor(db),now,async()=>{calls++;return Response.json(reply(1));},pause);
 assert.equal(calls,0);assert.equal(JSON.parse(savedSnapshot(raw).payload).id,previous.id);assert.equal(JSON.parse(raw.prepare("SELECT payload FROM market_cache WHERE key='birdeye-schedule:v1'").get().payload).status,'budget_exhausted');raw.close();
});
void test('a newly verified listing starts a coherent replacement even when the earlier catalog is not due',async()=>{
 const {raw,db}=database();oldRound(raw);raw.prepare('UPDATE market_cache SET retry_after=? WHERE key=?').run(now+20*3600000,a.BIRDEYE_VOLUME_SNAPSHOT_KEY);
 const added={...token,symbol:'NEW',underlyingSymbol:'NEW',mint:'11111111111111111111111111111111',source:'https://api.backpack.exchange/api/v1/assets'};
 raw.prepare('INSERT INTO market_cache VALUES (?,?,?,0)').run(a.REGISTRY_KEY,JSON.stringify([added]),now);let calls=0;
 await a.refreshBirdeyeVolumes(envFor(db),now,async()=>{calls++;return Response.json(reply(200));},pause);assert.ok(calls>0&&calls<tokens.length+1);
 const round=JSON.parse(raw.prepare('SELECT payload FROM market_cache WHERE key=?').get(a.BIRDEYE_VOLUME_ROUND_KEY).payload);assert.equal(round.mints.length,tokens.length+1);raw.close();
});

void test('expiry without a new owner still fences progress, publication and status writes',async()=>{
 const {raw,db}=database();const previous=oldRound(raw);let calls=0,owner;
 await a.refreshBirdeyeVolumes(envFor(db),now,async()=>{calls++;owner=raw.prepare("SELECT payload FROM market_cache WHERE key='birdeye-schedule:v1'").get().payload;raw.prepare("UPDATE market_cache SET retry_after=? WHERE key='birdeye-schedule:v1'").run(now-1);return Response.json(reply(999));},pause);
 assert.equal(calls,1);assert.equal(JSON.parse(savedSnapshot(raw).payload).id,previous.id);assert.equal(raw.prepare("SELECT payload FROM market_cache WHERE key='birdeye-schedule:v1'").get().payload,owner);raw.close();
});
