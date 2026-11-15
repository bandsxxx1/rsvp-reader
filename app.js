(()=>{'use strict';
const VERSION='1.0.0';
const $=id=>document.getElementById(id);
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));

/* ───────── Настройки ───────── */
const DEFAULTS={theme:'dark',fontSize:56,hlOn:true,hlMode:'first',hlSat:85,hlHue:0,hlFade:350,
  commaMult:1.4,sentMult:2.4,longWords:true,sentCue:true,autoNext:true,wakeLock:true,speed:500,last:''};
let S={...DEFAULTS};
try{Object.assign(S,JSON.parse(localStorage.getItem('rsvp-settings')||'{}'))}catch(e){}
const saveSettings=()=>{try{localStorage.setItem('rsvp-settings',JSON.stringify(S))}catch(e){}};

/* ───────── Состояние ───────── */
const speeds=[200,250,300,350,400,450,500,550,600,650,700,750,800,900,1000,1200];
let lib=new Map();          // id -> meta
let cur=null;               // {meta, secs:[{title,words}]}
let index=0,pos=0,wpm=500,playing=false,timer=null,nextAt=0,lastSave=0,wake=null;

/* ───────── IndexedDB (с запасным вариантом в памяти) ───────── */
let db=null;const memData=new Map();
const openDB=()=>new Promise((res,rej)=>{
  if(!window.indexedDB)return rej(Error('IndexedDB недоступна'));
  const r=indexedDB.open('rsvp-lib-v2',1);
  r.onupgradeneeded=()=>{r.result.createObjectStore('meta',{keyPath:'id'});r.result.createObjectStore('data',{keyPath:'id'})};
  r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);
});
const tx=(stores,mode,fn)=>new Promise((res,rej)=>{
  const t=db.transaction(stores,mode);let out;
  try{out=fn(...[].concat(stores).map(s=>t.objectStore(s)))}catch(e){return rej(e)}
  t.oncomplete=()=>res(out&&out.result);t.onerror=()=>rej(t.error);t.onabort=()=>rej(t.error);
});
const dbPutBook=async(meta,data)=>{lib.set(meta.id,meta);if(db)await tx(['meta','data'],'readwrite',(m,d)=>{m.put(meta);return d.put(data)});else memData.set(meta.id,data)};
const dbPutMeta=async meta=>{lib.set(meta.id,meta);if(db)try{await tx('meta','readwrite',m=>m.put(meta))}catch(e){}};
const dbGetData=async id=>db?await tx('data','readonly',d=>d.get(id)):memData.get(id);
const dbDelete=async id=>{lib.delete(id);memData.delete(id);if(db)await tx(['meta','data'],'readwrite',(m,d)=>{m.delete(id);return d.delete(id)})};

/* ───────── Утилиты текста ───────── */
const toWords=t=>(t||'').replace(/\u00ad/g,'').replace(/(\p{L})([—–])(?=\p{L})/gu,'$1$2 ').match(/\S+/gu)||[];
const letters=w=>w.replace(/[^\p{L}\p{N}]/gu,'').length;
const isSent=w=>/[.!?…]+["'»”’)\]]*$/u.test(w)&&!/^(\p{L}\.){1,3}$/u.test(w.replace(/["'»”’)\]]+$/u,''));
const isComma=w=>/[,;:]["'»”’)]*$/u.test(w)||/^[—–-]+$/.test(w)||/[—–]$/.test(w);
function stats(words){let s=0,c=0,l=0;for(const w of words){if(isSent(w))s++;else if(isComma(w))c++;if(letters(w)>=9)l++}return{n:words.length,s,c,l}}
function decodeText(buf,forced){
  const u8=new Uint8Array(buf);
  if(forced){try{return new TextDecoder(forced).decode(u8)}catch(e){}}
  if(u8[0]===0xFF&&u8[1]===0xFE)return new TextDecoder('utf-16le').decode(u8);
  if(u8[0]===0xFE&&u8[1]===0xFF)return new TextDecoder('utf-16be').decode(u8);
  try{return new TextDecoder('utf-8',{fatal:true}).decode(u8)}catch(e){return new TextDecoder('windows-1251').decode(u8)}
}
const elems=(doc,name)=>[...doc.getElementsByTagName('*')].filter(e=>e.localName===name);
const BLOCK='p,div,br,li,tr,td,th,h1,h2,h3,h4,h5,h6,blockquote,section,article,dt,dd,pre,v,subtitle,title';
const spaceBlocks=root=>root.querySelectorAll(BLOCK).forEach(e=>e.after(e.ownerDocument.createTextNode(' ')));

/* Делим слишком длинные разделы на части и называем безымянные */
function finish(title,author,fmt,secs,base='Часть'){
  const MAX=5000,out=[];
  for(const s of secs){
    if(!s.words.length)continue;
    if(s.words.length<=MAX*1.3){out.push(s);continue}
    const parts=Math.ceil(s.words.length/MAX),size=Math.ceil(s.words.length/parts);
    for(let i=0;i<parts;i++)out.push({title:`${s.title||base} · ${i+1}/${parts}`,words:s.words.slice(i*size,(i+1)*size)});
  }
  out.forEach((s,i)=>{if(!s.title)s.title=`${base} ${i+1}`});
  if(!out.length)throw Error('В файле не нашлось текста. Если это PDF-скан или DRM-книга — текст из них достать нельзя.');
  return{title,author,fmt,sections:out};
}
/* параграфы [{t,h}] → разделы (h = заголовок) */
function fromParas(paras){
  const secs=[];let c={title:null,words:[]};
  for(const p of paras){
    if(p.h){if(c.words.length){secs.push(c);c={title:p.t,words:[]}}else c.title=c.title||p.t;for(const w of toWords(p.t))c.words.push(w)}
    else for(const w of toWords(p.t))c.words.push(w);
  }
  secs.push(c);return secs;
}

/* ───────── Парсеры форматов ───────── */
const resolveHref=(base,href)=>{try{href=decodeURIComponent((href||'').split('#')[0])}catch(e){href=(href||'').split('#')[0]}
  const out=[];for(const s of ((base.includes('/')?base.slice(0,base.lastIndexOf('/')+1):'')+href).split('/')){if(!s||s==='.')continue;if(s==='..')out.pop();else out.push(s)}return out.join('/')};
const parseXML=str=>{const d=new DOMParser().parseFromString(str,'application/xml');if(d.querySelector('parsererror'))throw Error('Битая XML-структура файла');return d};

function chapterDoc(content){
  const x=new DOMParser().parseFromString(content,'application/xhtml+xml');
  if(!x.querySelector('parsererror')&&(x.querySelector('body')?.textContent||'').trim())return x;
  return new DOMParser().parseFromString(content,'text/html');
}
function docToWords(doc){
  const root=doc.querySelector('body')||doc.documentElement;if(!root)return[];
  root.querySelectorAll('script,style,svg,nav,math,head,rt').forEach(x=>x.remove());
  spaceBlocks(root);
  return toWords(root.textContent||'');
}
async function tocTitles(zip,opf,opfPath,manifest){
  const titles=new Map();
  const navItem=[...manifest.values()].find(x=>(x.properties||'').split(/\s+/).includes('nav'));
  if(navItem){const path=resolveHref(opfPath,navItem.href),f=zip.file(path);
    if(f){const d=new DOMParser().parseFromString(await f.async('string'),'text/html');
      const nav=[...d.querySelectorAll('nav')].find(n=>n.getAttribute('epub:type')==='toc'||n.getAttribute('role')==='doc-toc')||d.querySelector('nav');
      if(nav)for(const a of nav.querySelectorAll('a[href]')){const t=a.textContent.replace(/\s+/g,' ').trim(),tg=resolveHref(path,a.getAttribute('href'));if(t&&!titles.has(tg))titles.set(tg,t)}}}
  if(!titles.size){const spine=elems(opf,'spine')[0];
    const ncx=manifest.get(spine?.getAttribute('toc'))||[...manifest.values()].find(x=>x.media==='application/x-dtbncx+xml');
    if(ncx){const path=resolveHref(opfPath,ncx.href),f=zip.file(path);
      if(f){const d=parseXML(await f.async('string'));
        for(const pt of elems(d,'navPoint')){const src=elems(pt,'content')[0]?.getAttribute('src'),label=elems(pt,'text')[0]?.textContent?.trim();
          if(src&&label){const tg=resolveHref(path,src);if(!titles.has(tg))titles.set(tg,label)}}}}}
  return titles;
}
async function parseEPUB(zip,fname,st){
  st('Читаю EPUB…');
  const c=zip.file('META-INF/container.xml');if(!c)throw Error('В файле нет META-INF/container.xml');
  const root=elems(parseXML(await c.async('string')),'rootfile')[0];if(!root)throw Error('Не найден OPF-файл');
  const opfPath=root.getAttribute('full-path'),opfFile=zip.file(opfPath);if(!opfFile)throw Error('Не найден OPF');
  const opf=parseXML(await opfFile.async('string'));
  const manifest=new Map();for(const el of elems(opf,'item'))manifest.set(el.getAttribute('id'),{href:el.getAttribute('href'),media:el.getAttribute('media-type'),properties:el.getAttribute('properties')||''});
  const spine=elems(opf,'spine')[0];if(!spine)throw Error('В EPUB нет spine');
  let toc=new Map();try{toc=await tocTitles(zip,opf,opfPath,manifest)}catch(e){}
  const secs=[];
  const add=async(ref,fb)=>{if(!ref?.href)return;const p=resolveHref(opfPath,ref.href),z=zip.file(p);if(!z)return;
    const doc=chapterDoc(await z.async('string')),w=docToWords(doc);
    if(w.length){const h=(doc.querySelector('body')||doc).querySelector('h1,h2,h3')||doc.querySelector('title');secs.push({title:toc.get(p)||h?.textContent?.replace(/\s+/g,' ').trim().slice(0,95)||fb,words:w})}};
  const items=[...spine.children].filter(e=>e.localName==='itemref');
  for(const [i,it] of items.entries()){
    const ref=manifest.get(it.getAttribute('idref'));if(!ref)continue;
    if(i%8===0)st(`Читаю EPUB: ${i+1} из ${items.length}…`);
    try{await add(ref,`Раздел ${i+1}`)}catch(e){console.warn(e)}
  }
  if(!secs.length)for(const [,ref] of manifest){if(!/html|xml/i.test(ref.media||'')&&!/\.(xhtml|html|htm)$/i.test(ref.href||''))continue;try{await add(ref,`Раздел ${secs.length+1}`)}catch(e){}}
  if(!secs.length)for(const z of Object.values(zip.files)){if(z.dir||!/\.(xhtml|html|htm)$/i.test(z.name))continue;try{const d=chapterDoc(await z.async('string')),w=docToWords(d);if(w.length)secs.push({title:null,words:w})}catch(e){}}
  const title=elems(opf,'title')[0]?.textContent?.trim()||fname.replace(/\.epub$/i,'');
  const author=elems(opf,'creator')[0]?.textContent?.trim()||'';
  return finish(title,author,'EPUB',secs,'Раздел');
}
function parseFB2(buf,fname){
  const head=new TextDecoder('latin1').decode(new Uint8Array(buf).slice(0,300));
  const enc=(head.match(/encoding=["']([^"']+)["']/i)||[])[1]||'utf-8';
  const doc=parseXML(decodeText(buf,enc));
  const textOf=el=>['p','v','subtitle','text-author'].includes(el.localName)?el.textContent:[...el.children].map(textOf).join(' ');
  const secs=[];
  const walk=(sec,prefix)=>{
    const kids=[...sec.children],tEl=kids.find(k=>k.localName==='title');
    const title=tEl?textOf(tEl).replace(/\s+/g,' ').trim():'';
    const own=kids.filter(k=>k.localName!=='title'&&k.localName!=='section').map(textOf).join(' ');
    const w=toWords((title?title+' ':'')+own);
    if(w.length)secs.push({title:title||null,words:w});
    kids.filter(k=>k.localName==='section').forEach(k=>walk(k,title));
  };
  for(const body of elems(doc,'body')){if((body.getAttribute('name')||'')==='notes')continue;walk(body,'')}
  const ti=elems(doc,'title-info')[0];
  const title=ti&&elems(ti,'book-title')[0]?.textContent?.trim()||fname.replace(/\.fb2$/i,'');
  const a=ti&&elems(ti,'author')[0];
  const author=a?['first-name','middle-name','last-name'].map(n=>elems(a,n)[0]?.textContent?.trim()).filter(Boolean).join(' '):'';
  return finish(title,author,'FB2',secs,'Глава');
}
async function parseDOCX(zip,fname){
  const f=zip.file('word/document.xml');if(!f)throw Error('Это не DOCX (нет word/document.xml)');
  const doc=parseXML(await f.async('string')),paras=[];
  for(const p of elems(doc,'p')){
    const style=elems(p,'pStyle')[0]?.getAttribute('w:val')||elems(p,'pStyle')[0]?.getAttribute('val')||'';
    let t='';for(const n of p.getElementsByTagName('*')){if(n.localName==='t')t+=n.textContent;else if(n.localName==='tab'||n.localName==='br')t+=' '}
    t=t.trim();if(t)paras.push({t,h:/^(heading|заголовок|title)/i.test(style)&&t.length<120});
  }
  return finish(fname.replace(/\.docx$/i,''),'','DOCX',fromParas(paras),'Часть');
}
function parseTXT(buf,fname){
  const text=decodeText(buf),H=/^\s*(глава|часть|книга|пролог|эпилог|chapter|part|book|prologue|epilogue)\b/i;
  const paras=text.split(/\r?\n/).map(l=>l.trim()).filter(Boolean).map(t=>({t,h:t.length<80&&H.test(t)}));
  return finish(fname.replace(/\.(txt|md|text|log)$/i,''),'','TXT',fromParas(paras),'Часть');
}
function parseHTML(buf,fname){
  const doc=new DOMParser().parseFromString(decodeText(buf),'text/html');
  const root=doc.body||doc.documentElement;
  root.querySelectorAll('script,style,svg,nav,head').forEach(x=>x.remove());
  root.querySelectorAll('h1,h2,h3').forEach(h=>{h.textContent='\u0001'+h.textContent.replace(/\s+/g,' ').trim()+'\u0002'});
  spaceBlocks(root);
  const parts=root.textContent.split(/\u0001([^\u0002]*)\u0002/),paras=[];
  parts.forEach((p,i)=>{if(i%2)paras.push({t:p,h:true});else if(p.trim())paras.push({t:p,h:false})});
  const title=doc.querySelector('title')?.textContent?.trim()||fname.replace(/\.[a-z]+$/i,'');
  return finish(title,'','HTML',fromParas(paras),'Часть');
}
let pdfReady=null;
const loadPdfLib=()=>pdfReady||(pdfReady=new Promise((res,rej)=>{
  const s=document.createElement('script');s.src='lib/pdf.min.js';
  s.onload=()=>{window.pdfjsLib.GlobalWorkerOptions.workerSrc='lib/pdf.worker.min.js';res(window.pdfjsLib)};
  s.onerror=()=>rej(Error('Не загрузился модуль PDF'));document.head.appendChild(s);
}));
async function parsePDF(buf,fname,st){
  const lib=await loadPdfLib();
  const pdf=await lib.getDocument({data:buf}).promise;
  const secs=[],STEP=10;let words=[],from=1;
  for(let i=1;i<=pdf.numPages;i++){
    if(i%5===0||i===1)st(`PDF: страница ${i} из ${pdf.numPages}…`);
    const page=await pdf.getPage(i),tc=await page.getTextContent();
    const t=tc.items.map(it=>it.str+(it.hasEOL?'\n':' ')).join('').replace(/(\p{Ll})-\n(?=\p{Ll})/gu,'$1');
    for(const w of toWords(t))words.push(w);
    if(i%STEP===0||i===pdf.numPages){if(words.length)secs.push({title:`Стр. ${from}–${i}`,words});words=[];from=i+1}
  }
  let title=fname.replace(/\.pdf$/i,'');
  try{const m=await pdf.getMetadata();if(m?.info?.Title&&m.info.Title.trim().length>2)title=m.info.Title.trim()}catch(e){}
  return finish(title,'','PDF',secs,'Стр.');
}
async function parseZipLike(file,st){
  const zip=await JSZip.loadAsync(file);
  if(zip.file('META-INF/container.xml'))return parseEPUB(zip,file.name,st);
  if(zip.file('word/document.xml'))return parseDOCX(zip,file.name);
  const fb=Object.keys(zip.files).find(n=>/\.fb2$/i.test(n));
  if(fb)return parseFB2(await zip.file(fb).async('arraybuffer'),file.name.replace(/\.zip$/i,''));
  throw Error('В архиве нет EPUB/DOCX/FB2');
}
async function parseFile(file,st){
  const ext=(file.name.match(/\.([a-z0-9]+)$/i)||[])[1]?.toLowerCase()||'';
  if(['mobi','azw','azw3','prc','doc','rtf','djvu','cbz','cbr','odt'].includes(ext))
    throw Error(`формат .${ext} не поддерживается. Сконвертируй в EPUB (например, в Calibre) и добавь снова`);
  if(ext==='epub'||ext==='zip'||ext==='docx')return parseZipLike(file,st);
  if(ext==='fb2')return parseFB2(await file.arrayBuffer(),file.name);
  if(ext==='pdf')return parsePDF(await file.arrayBuffer(),file.name,st);
  if(['txt','md','text','log'].includes(ext))return parseTXT(await file.arrayBuffer(),file.name);
  if(['html','htm','xhtml'].includes(ext))return parseHTML(await file.arrayBuffer(),file.name);
  const h=new Uint8Array(await file.slice(0,5).arrayBuffer()),sig=String.fromCharCode(...h);
  if(sig.startsWith('PK'))return parseZipLike(file,st);
  if(sig.startsWith('%PDF'))return parsePDF(await file.arrayBuffer(),file.name,st);
  return parseTXT(await file.arrayBuffer(),file.name);
}

/* ───────── Отображение слова ───────── */
function renderWordInto(el,w){
  el.className='word';el.replaceChildren();
  if(!S.hlOn){el.textContent=w;return}
  let i=w.search(/[\p{L}\p{N}]/u);
  if(i<0){el.textContent=w;return}
  if(S.hlMode==='orp'){
    const L=letters(w),k=L<=1?0:L<=5?1:L<=9?2:L<=13?3:4;
    let seen=0,j=i;for(const ch of w.slice(i)){if(/[\p{L}\p{N}]/u.test(ch)){if(seen===k){break}seen++}j+=ch.length}
    i=j;
  }
  const len=w.codePointAt(i)>0xFFFF?2:1,span=document.createElement('span');
  span.className='hl'+(S.hlFade>0?' fade':'');span.textContent=w.slice(i,i+len);
  el.append(w.slice(0,i),span,w.slice(i+len));
}
function fitWord(){const el=$('word'),box=$('stage').clientWidth*.94;el.style.fontSize='';
  if(el.scrollWidth>box&&el.scrollWidth>0){const base=parseFloat(getComputedStyle(el).fontSize);el.style.fontSize=Math.max(14,base*box/el.scrollWidth)+'px'}}

const sec=()=>cur?.secs[index]?.words||[];
function delayFor(w){
  let m=1;if(isSent(w))m=S.sentMult;else if(isComma(w))m=S.commaMult;
  if(S.longWords){const L=letters(w);if(L>=9)m*=1.15;if(L>=13)m*=1.1}
  return 60000/wpm*m;
}
function mult(st){const n=st.n||1;return 1+(st.s/n)*(S.sentMult-1)+(st.c/n)*(S.commaMult-1)+(S.longWords?st.l/n*0.18:0)}
function fmtDur(ms){
  let s=Math.round(ms/1000);if(s<=0)return'0 мин';if(s<60)return'< 1 мин';
  let m=Math.round(s/60),h=Math.floor(m/60);m%=60;
  return h?`${h} ч ${String(m).padStart(2,'0')} мин`:`${m} мин`;
}
function updateTimes(){
  if(!cur){$('tChapter').textContent=$('tBook').textContent='—';$('bookInfo').textContent='—';$('bookFill').style.width='0';return}
  const st=cur.meta.sections,base=60000/wpm,s0=st[index];
  const ch=Math.max(0,s0.n-pos-1)*base*mult(s0);
  let rest=ch,doneWords=pos+1;
  for(let j=index+1;j<st.length;j++)rest+=st[j].n*base*mult(st[j]);
  for(let j=0;j<index;j++)doneWords+=st[j].n;
  $('tChapter').textContent=fmtDur(ch);$('tBook').textContent=fmtDur(rest);
  const total=cur.meta.total,pc=clamp(doneWords/total,0,1);
  $('bookFill').style.width=(pc*100)+'%';
  const eta=new Date(Date.now()+rest);
  const hhmm=eta.toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'});
  const sameDay=eta.toDateString()===new Date().toDateString();
  $('bookInfo').textContent=`Книга: ${(pc*100).toFixed(1).replace('.',',')}% · ${doneWords.toLocaleString('ru-RU')} из ${total.toLocaleString('ru-RU')} слов`+(rest>60000?` · закончишь ${sameDay?'в':eta.toLocaleDateString('ru-RU',{day:'numeric',month:'short'})+' в'} ${hhmm}`:'');
}
function draw(){
  const w=sec(),n=w.length;pos=clamp(pos,0,Math.max(0,n-1));
  const stage=$('stage');
  if(!n){const el=$('word');el.className='word msg';el.textContent=cur?'В этом разделе нет текста':'Добавь книгу во вкладке «Книги»';$('counter').textContent='—';stage.classList.remove('sent-end');updateTimes();return}
  const word=w[pos];renderWordInto($('word'),word);fitWord();
  $('counter').textContent=`${(pos+1).toLocaleString('ru-RU')} / ${n.toLocaleString('ru-RU')} слов`;
  const ratio=n>1?pos/(n-1):0;$('seek').value=Math.round(ratio*1000);$('percent').textContent=(ratio*100).toFixed(1).replace('.',',')+'%';
  const end=S.sentCue&&isSent(word);
  stage.classList.toggle('sent-end',end);
  if(end){stage.style.setProperty('--d',Math.min(delayFor(word),2600)+'ms');stage.classList.remove('flash');void stage.offsetWidth;stage.classList.add('flash')}else stage.classList.remove('flash');
  updateTimes();
}

/* ───────── Воспроизведение ───────── */
async function lockScreen(on){
  try{if(on&&S.wakeLock&&'wakeLock'in navigator&&!wake){wake=await navigator.wakeLock.request('screen');wake.addEventListener('release',()=>{wake=null})}
  else if(!on&&wake){await wake.release();wake=null}}catch(e){wake=null}
}
function saveProgress(force){
  if(!cur)return;const now=Date.now();if(!force&&now-lastSave<1500)return;lastSave=now;
  Object.assign(cur.meta,{chapter:index,pos,speed:wpm,updated:now});dbPutMeta(cur.meta);
  S.last=cur.meta.id;S.speed=wpm;saveSettings();
}
function stop(){playing=false;clearTimeout(timer);timer=null;$('play').textContent='▶ Читать';lockScreen(false);saveProgress(true)}
function schedule(){clearTimeout(timer);const w=sec()[pos]||'';const d=delayFor(w);nextAt=(nextAt||performance.now())+d;timer=setTimeout(tick,Math.max(0,nextAt-performance.now()))}
function showMsg(t){const el=$('word');el.className='word msg';el.textContent=t;$('stage').classList.remove('sent-end','flash')}
function tick(){
  if(!playing)return;const w=sec();
  if(pos>=w.length-1)return chapterEnd();
  pos++;draw();saveProgress(false);schedule();
}
function chapterEnd(){
  const last=index>=cur.secs.length-1;
  if(last||!S.autoNext){stop();showMsg(last?'✓ Конец книги':'— конец главы —');return}
  showMsg('— конец главы —');
  clearTimeout(timer);
  timer=setTimeout(()=>{if(!playing)return;index++;pos=0;fillChapters();draw();nextAt=performance.now();saveProgress(true);schedule()},1400);
}
function play(){
  if(!cur||!sec().length)return;
  if(playing){stop();return}
  if(pos>=sec().length-1){if(index<cur.secs.length-1&&S.autoNext){index++;fillChapters()}pos=0;draw()}
  playing=true;$('play').textContent='⏸ Пауза';lockScreen(true);nextAt=performance.now();schedule();
}
function jump(d){pos+=d;draw();saveProgress(false);if(playing){nextAt=performance.now();schedule()}}
function jumpSentence(dir){
  const w=sec();if(!w.length)return;let p=pos;
  if(dir<0){p--;while(p>0&&!isSent(w[p-1]))p--;if(p<0)p=0}else{while(p<w.length-1&&!isSent(w[p]))p++;p=Math.min(w.length-1,p+1)}
  pos=p;draw();saveProgress(false);if(playing){nextAt=performance.now();schedule()}
}
function setSpeed(v){
  wpm=clamp(Math.round(v/25)*25,100,1500);
  $('speedlabel').textContent=wpm+' слов/мин';$('spdRange').value=wpm;
  document.querySelectorAll('#speeds button').forEach(b=>b.classList.toggle('active',+b.dataset.speed===wpm));
  if(playing){nextAt=performance.now();schedule()}
  updateTimes();saveProgress(false);
}
function fillChapters(){
  const sel=$('chapters');sel.replaceChildren();
  cur.secs.forEach((s,i)=>sel.add(new Option(`${i+1}. ${s.title} (${s.words.length.toLocaleString('ru-RU')} сл.)`,i)));
  sel.disabled=false;sel.value=index;
}

/* ───────── Книги ───────── */
async function openBook(id){
  const meta=lib.get(id);if(!meta)return;
  if(playing)stop();else saveProgress(true);
  const data=await dbGetData(id);
  if(!data){setStatus('Не нашла текст этой книги в памяти. Удали её и добавь заново.');return}
  cur={meta,secs:data.sections};
  index=clamp(meta.chapter||0,0,cur.secs.length-1);pos=meta.pos||0;
  $('bookTitle').textContent=meta.title;fillChapters();
  S.last=id;setSpeed(meta.speed||S.speed||500);draw();renderLibrary();showTab('read');saveSettings();
}
function resetReader(){
  cur=null;index=0;pos=0;$('bookTitle').textContent='Книга не выбрана';
  $('chapters').replaceChildren(new Option('Сначала добавь книгу',''));$('chapters').disabled=true;
  $('seek').value=0;$('percent').textContent='0%';draw();
}
const setStatus=t=>{$('status').textContent=t};
async function importFiles(files){
  let last=null,ok=0;
  for(let i=0;i<files.length;i++){
    const f=files[i],pre=files.length>1?`[${i+1}/${files.length}] `:'';
    try{
      setStatus(`${pre}Обрабатываю «${f.name}»…`);
      const r=await parseFile(f,t=>setStatus(pre+t));
      const id=`${f.name}|${f.size}|${f.lastModified}`,old=lib.get(id);
      const infos=r.sections.map(s=>({title:s.title,...stats(s.words)}));
      const meta={id,title:r.title,author:r.author||'',fmt:r.fmt,added:Date.now(),updated:Date.now(),size:f.size,
        sections:infos,total:infos.reduce((a,s)=>a+s.n,0),chapter:old?.chapter||0,pos:old?.pos||0,speed:old?.speed||0};
      await dbPutBook(meta,{id,sections:r.sections.map(s=>({title:s.title,words:s.words}))});
      last=id;ok++;
    }catch(e){console.error(e);setStatus(`Не получилось: «${f.name}» — ${e.message}`);await new Promise(r=>setTimeout(r,1800))}
  }
  renderLibrary();
  if(last){setStatus(`Готово: добавлено книг — ${ok}.`);await openBook(last)}
}
function twoStep(btn,label,action){
  let armed=false,t=null;
  btn.addEventListener('click',e=>{e.stopPropagation();
    if(!armed){armed=true;btn.dataset.old=btn.textContent;btn.textContent=label;t=setTimeout(()=>{armed=false;btn.textContent=btn.dataset.old},3000)}
    else{clearTimeout(t);armed=false;action()}});
}
async function deleteBook(id){
  if(cur?.meta.id===id){stop();resetReader()}
  await dbDelete(id);if(S.last===id){S.last='';saveSettings()}
  renderLibrary();setStatus('Книга удалена.');
}
function renderLibrary(){
  const box=$('libList');box.replaceChildren();
  const books=[...lib.values()].sort((a,b)=>b.updated-a.updated);
  $('wipeAll').style.display=books.length?'block':'none';
  if(!books.length){const p=document.createElement('div');p.className='hint';p.textContent='Пока пусто. Нажми «Добавить книги».';box.append(p);return}
  for(const m of books){
    const card=document.createElement('div');card.className='book'+(cur?.meta.id===m.id?' activebook':'');
    let before=0;for(let j=0;j<(m.chapter||0);j++)before+=m.sections[j].n;
    const done=clamp((before+(m.pos||0)+1)/m.total,0,1),sp=m.speed||S.speed||500;
    let ms=0;m.sections.forEach((s,j)=>{if(j>=(m.chapter||0)){const n=j===(m.chapter||0)?Math.max(0,s.n-(m.pos||0)-1):s.n;ms+=n*(60000/sp)*mult(s)}});
    const h=document.createElement('h3');h.textContent=m.title;
    const meta=document.createElement('div');meta.className='meta';
    meta.textContent=[m.author,m.fmt,`${m.total.toLocaleString('ru-RU')} слов`,`${(done*100).toFixed(0)}% прочитано`,`осталось ≈ ${fmtDur(ms)} при ${sp} сл/мин`].filter(Boolean).join(' · ');
    const bar=document.createElement('div');bar.className='bookbar';const fill=document.createElement('i');fill.style.width=(done*100)+'%';bar.append(fill);
    const acts=document.createElement('div');acts.className='acts';
    const read=document.createElement('button');read.className='primary';read.textContent=cur?.meta.id===m.id?'Продолжить':'Читать';read.onclick=()=>openBook(m.id);
    const del=document.createElement('button');del.className='danger';del.textContent='Удалить';twoStep(del,'Точно удалить?',()=>deleteBook(m.id));
    acts.append(read,del);card.append(h,meta,bar,acts);box.append(card);
  }
}

/* ───────── Настройки в UI ───────── */
const fmtOut={fontSize:v=>v+' px',hlSat:v=>v+'%',hlHue:v=>v+'°',hlFade:v=>v?v+' мс':'выкл',sentMult:v=>'×'+(+v).toFixed(1),commaMult:v=>'×'+(+v).toFixed(1)};
function applySettings(){
  const dark=S.theme!=='light',r=document.documentElement;
  r.dataset.theme=S.theme;$('themeColor').content=dark?'#111318':'#f4f3ee';$('themeBtn').textContent=dark?'☾':'☀';
  r.style.setProperty('--fs',S.fontSize+'px');
  r.style.setProperty('--accent',`hsl(${S.hlHue} ${S.hlSat}% ${dark?62:46}%)`);
  r.style.setProperty('--fade',S.hlFade+'ms');
  document.querySelectorAll('#themeSeg button').forEach(b=>b.classList.toggle('on',b.dataset.theme===S.theme));
  document.querySelectorAll('[data-k]').forEach(el=>{const v=S[el.dataset.k];if(el.type==='checkbox')el.checked=!!v;else el.value=v;
    const o=document.querySelector(`[data-o="${el.dataset.k}"]`);if(o)o.textContent=(fmtOut[el.dataset.k]||(x=>x))(v)});
  renderWordInto($('preview'),'Пример');$('preview').querySelector('.hl')?.classList.remove('fade');
}
function bindSettings(){
  document.querySelectorAll('[data-k]').forEach(el=>{
    el.addEventListener('input',()=>{const k=el.dataset.k;S[k]=el.type==='checkbox'?el.checked:el.type==='range'?+el.value:el.value;
      saveSettings();applySettings();if(cur)draw();else updateTimes();if(k==='wakeLock')lockScreen(playing&&S.wakeLock)});
  });
  document.querySelectorAll('#themeSeg button').forEach(b=>b.onclick=()=>{S.theme=b.dataset.theme;saveSettings();applySettings();if(cur)draw()});
  $('themeBtn').onclick=()=>{S.theme=S.theme==='dark'?'light':'dark';saveSettings();applySettings();if(cur)draw()};
}
async function storageInfo(){
  try{if(navigator.storage?.estimate){const e=await navigator.storage.estimate();
    const p=navigator.storage.persisted?await navigator.storage.persisted():false;
    $('storageInfo').textContent=`Занято: ${(e.usage/1048576).toFixed(1)} МБ. Постоянное хранение: ${p?'включено':'не закреплено'}.`}}catch(e){}
}

/* ───────── Вкладки и события ───────── */
function showTab(t){
  document.querySelectorAll('.view').forEach(v=>v.classList.toggle('active',v.id==='view-'+t));
  document.querySelectorAll('.tabs button').forEach(b=>b.classList.toggle('active',b.dataset.tab===t));
  if(t==='lib')renderLibrary();if(t==='set')storageInfo();if(t==='read')setTimeout(()=>cur&&draw(),0);
}
function bind(){
  document.querySelectorAll('.tabs button').forEach(b=>b.onclick=()=>showTab(b.dataset.tab));
  $('play').onclick=play;$('stage').onclick=play;$('preview').onclick=()=>renderWordInto($('preview'),'Пример');
  $('back').onclick=()=>jump(-10);$('forward').onclick=()=>jump(10);
  $('prevSent').onclick=()=>jumpSentence(-1);$('nextSent').onclick=()=>jumpSentence(1);
  $('seek').addEventListener('input',()=>{const n=sec().length;pos=Math.round(+$('seek').value/1000*Math.max(0,n-1));draw();saveProgress(false);if(playing){nextAt=performance.now();schedule()}});
  $('chapters').addEventListener('change',()=>{const was=playing;if(was)stop();index=+$('chapters').value;pos=0;draw();saveProgress(true);if(was)play()});
  $('spdMinus').onclick=()=>setSpeed(wpm-25);$('spdPlus').onclick=()=>setSpeed(wpm+25);
  $('spdRange').addEventListener('input',()=>setSpeed(+$('spdRange').value));
  for(const s of speeds){const b=document.createElement('button');b.textContent=s;b.dataset.speed=s;b.onclick=()=>setSpeed(s);$('speeds').append(b)}
  $('file').addEventListener('change',ev=>{const fs=[...ev.target.files];ev.target.value='';if(fs.length)importFiles(fs)});
  twoStep($('wipeAll'),'Точно удалить ВСЕ книги?',async()=>{stop();for(const id of [...lib.keys()])await dbDelete(id);resetReader();S.last='';saveSettings();renderLibrary();setStatus('Библиотека очищена.')});
  $('persistBtn').onclick=async()=>{try{const ok=navigator.storage?.persist?await navigator.storage.persist():false;$('storageInfo').textContent=ok?'Хранилище закреплено ✓':'Браузер не дал закрепить. Книги всё равно лежат в приложении; не удаляй иконку с экрана «Домой».'}catch(e){}setTimeout(storageInfo,2500)};
  document.addEventListener('visibilitychange',()=>{if(document.hidden)saveProgress(true);else if(playing)lockScreen(true)});
  window.addEventListener('pagehide',()=>saveProgress(true));
  window.addEventListener('resize',()=>cur&&fitWord());
  document.addEventListener('keydown',e=>{if(/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)&&e.code!=='Space'){return}
    if(e.code==='Space'&&!/INPUT|SELECT/.test(e.target.tagName)){e.preventDefault();play()}
    else if(e.code==='ArrowLeft')jump(-10);else if(e.code==='ArrowRight')jump(10);
    else if(e.code==='ArrowUp')setSpeed(wpm+25);else if(e.code==='ArrowDown')setSpeed(wpm-25)});
}

/* ───────── Старт ───────── */
(async()=>{
  $('ver').textContent=VERSION;
  bind();bindSettings();applySettings();setSpeed(S.speed||500);draw();
  try{db=await openDB();const all=await tx('meta','readonly',m=>m.getAll());(all||[]).forEach(m=>lib.set(m.id,m))}
  catch(e){db=null;setStatus('Постоянное хранилище недоступно: книги пропадут после закрытия приложения.')}
  renderLibrary();
  if(S.last&&lib.has(S.last))await openBook(S.last);
  else if(!lib.size)showTab('lib');
  if('serviceWorker'in navigator)navigator.serviceWorker.register('sw.js').catch(()=>{});
  window.__rsvp={importFiles,parseFile,lib:()=>lib,state:()=>({index,pos,wpm,playing,S})}; // для отладки
})();
})();
