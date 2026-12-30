@echo off
setlocal
cd /d "%~dp0"
echo Starting PackTaSmall-FPS local server...
start "" cmd /c "node -e ""const http=require('http'),fs=require('fs'),path=require('path');const M={'.html':'text/html','.js':'application/javascript','.css':'text/css','.json':'application/json','.wasm':'application/wasm','.png':'image/png','.webp':'image/webp','.svg':'image/svg+xml','.woff2':'font/woff2','.glb':'model/gltf-binary'};const s=http.createServer((q,r)=>{let u=decodeURIComponent(q.url.split('?')[0]);let f=path.join(process.cwd(),u==='/'?'combat-unity/index.html':u);if(fs.existsSync(f)&&fs.statSync(f).isDirectory())f=path.join(f,'index.html');if(!fs.existsSync(f)){r.writeHead(404);return r.end('404');}let m=M[path.extname(f)]||'application/octet-stream';if(f.endsWith('.framework.js.unityweb'))m='application/javascript';else if(f.endsWith('.wasm.unityweb'))m='application/wasm';r.writeHead(200,{'Content-Type':m,'Content-Length':fs.statSync(f).size,'Cache-Control':'no-store'});fs.createReadStream(f).pipe(r);});s.listen(8765,'127.0.0.1',()=>console.log('Server running at http://127.0.0.1:8765/combat-unity/index.html?laborun=1&laboseed=42&labonoui=1&ptscap=0&gfxfps=0&gfxres=1'));"""
timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:8765/combat-unity/index.html?laborun=1&laboseed=42&labonoui=1&ptscap=0&gfxfps=0&gfxres=1"
