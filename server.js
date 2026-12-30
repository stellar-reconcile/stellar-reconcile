import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {investigateAssetIssuer} from './src/exa.js';
const paths={'/':'web/index.html','/app.js':'web/app.js','/core.js':'src/core.js','/horizon.js':'src/horizon.js','/exa.js':'src/exa.js','/examples/expected.csv':'examples/expected.csv','/examples/payments.json':'examples/payments.json'};
const server=createServer(async(req,res)=>{
  const pathname=new URL(req.url,'http://localhost').pathname;
  if(req.method==='POST'&&pathname==='/api/investigate'){
    let body='';
    req.on('data',chunk=>{if(body.length<16384)body+=chunk;});
    req.on('end',async()=>{
      try{
        const payload=JSON.parse(body||'{}');
        const advisory=await investigateAssetIssuer(payload.asset,{homeDomain:payload.homeDomain});
        res.writeHead(200,{'Content-Type':'application/json','X-Content-Type-Options':'nosniff','Cache-Control':'no-store'});
        res.end(JSON.stringify(advisory));
      }catch(err){
        const status=err.code==='EXA_API_KEY_MISSING'?503:400;
        res.writeHead(status,{'Content-Type':'application/json','X-Content-Type-Options':'nosniff'});
        res.end(JSON.stringify({error:err.message}));
      }
    });
    return;
  }
  const path=paths[pathname];
  if(req.method!=='GET'||!path){res.writeHead(404);res.end('Not found');return;}
  try{const data=await readFile(new URL(path,import.meta.url));res.writeHead(200,{'Content-Type':path.endsWith('.html')?'text/html; charset=utf-8':path.endsWith('.js')?'text/javascript; charset=utf-8':path.endsWith('.json')?'application/json':'text/csv','X-Content-Type-Options':'nosniff','Cache-Control':'no-store'});res.end(data);}catch{res.writeHead(500);res.end('Could not read asset');}
});
server.listen(Number(process.env.PORT||4173),'127.0.0.1',()=>console.log('Stellar Reconcile: http://127.0.0.1:'+server.address().port));
