/* ============================================================================
   Hvidovre — Finansanalyse
   ----------------------------------------------------------------------------
   Al parsing og alle afledte beregninger samles her, klart adskilt, så data-
   grundlaget kan udvides ét sted. INGEN tal er hardkodet: alt læses fra CSV i
   data/ ved indlæsning, og al prosa/nøgletal udledes dynamisk fra de tal.

   Filer:
     data/finansieringsgrundlag.csv   (primær, faste 2027-priser, semikolon)
     data/befolkningsprognose.csv     (kommunens egen prognose, skoledistrikt x alder)

   Valgfrie eksterne paneler (kun hvis datafil lægges i data/):
     data/udskrivningsgrundlag.csv    (4.1.D — KL Tilskudsmodel)
     data/frkm126.csv                 (4.2.C — DST dobbelt-kilde)
     data/indkomst_pr_person.csv      (4.4.D — DST INDKP101)
   ============================================================================ */
'use strict';

/* ---------- Konfiguration ---------------------------------------------------*/
const CFG = {
  files: {
    fin:  'data/finansieringsgrundlag.csv',
    pop:  'data/befolkningsprognose.csv',
    optUdskrivning: 'data/udskrivningsgrundlag.csv',
    optFrkm:        'data/frkm126.csv',
    optIndkomst:    'data/indkomst_pr_person.csv',
  },
  color: {
    blaa:'#004890', blaaL:'#4a7bb0', accent:'#fe8f48', accentD:'#e06f24',
    neutral:'#59676F', neutralL:'#9aa5ab', cream:'#EAE9D7', grid:'rgba(0,50,95,.07)',
    // farveblind-sikre kategori-farver (blå/orange-baseret)
    cat:['#004890','#fe8f48','#59676F','#4a7bb0','#e06f24','#8a969c'],
  },
};

/* Robuste sektions-præfikser (matcher startswith, overlever prisårsskifte) */
const SEC = {
  tilskudSamlet:  'Samlede tilskud og udligning, faste',
  beskatning:     'Samlet beskatning, faste',
  finGrundlag:    'Samlet finansieringsgrundlag, faste',
  popHv:          'Kommunens forventede befolkningsudvikling',
  popLand:        'Hele landets forventede befolkningsudvikling',
  beregnSkat:     'Beregnede skatteindtægter, faste',
  skatteudligning:'Skatteudligning, faste',
  udgiftsbehov:   'Samlet udgiftsbehov, faste',
  bloktilskudLand:'Regulering af bloktilskuddet for hele landet',
};

/* Aldersbånd — CSV-rækkenavne (Hvidovre & land bruger samme suffiks) */
const BANDS = [
  { key:'0-16',  label:'0-16 år',          ages:[0,16],  rows:['0-5','6-16'] },
  { key:'17-29', label:'17-29 år',         ages:[17,29], rows:['17-19','20-24','25-29'] },
  { key:'30-54', label:'30-54 år (kerne)', ages:[30,54], rows:['30-34','35-39','40-44','45-49','50-54'], core:true },
  { key:'55-64', label:'55-64 år',         ages:[55,64], rows:['55-59','60-64'] },
  { key:'65+',   label:'65+ år',           ages:[65,200],rows:['65-74','75-84','85 år og derover'] },
];
const ageRow = (band) => 'Antal indbyggere ' + band;

/* ---------- Talbehandling (dansk format) -----------------------------------*/
// '1.389.511' -> 1389511 ; '25,865' -> 25.865 ; '71,79%' -> 71.79 ; '' -> null
function parseNum(raw){
  if(raw==null) return null;
  let s=String(raw).trim();
  if(s==='' || s==='-') return null;
  s=s.replace(/\s/g,'').replace(/%/g,'');
  s=s.replace(/\./g,'').replace(',', '.');   // '.'=tusind, ','=decimal
  const v=parseFloat(s);
  return Number.isFinite(v)?v:null;
}

// CSV-linje -> felter (håndterer både citerede og ucitérede felter, delim ';')
function splitLine(line){
  const out=[]; let cur='', inQ=false;
  for(let i=0;i<line.length;i++){
    const c=line[i];
    if(inQ){
      if(c==='"'){ if(line[i+1]==='"'){cur+='"';i++;} else inQ=false; }
      else cur+=c;
    } else {
      if(c==='"') inQ=true;
      else if(c===';'){ out.push(cur); cur=''; }
      else cur+=c;
    }
  }
  out.push(cur);
  return out;
}
const toRows = (text) => text.replace(/^﻿/,'').split(/\r?\n/).map(splitLine);

/* ---------- Parser 1: finansieringsgrundlag --------------------------------*/
/* Returnerer { meta, sections: { navn: { years:[...], rows:{navn:{år:val}} } } } */
function parseFinansiering(text){
  const rows=toRows(text);
  const meta={};
  const sections={};
  let cur=null, yearCols=null;

  for(const row of rows){
    if(row.length<2) continue;
    const c1=(row[0]||'').trim();

    // metadata (Kommune/Basisår/…): præcis 2 felter, ikke årsheader
    if(c1 && row.length===2 && !/^\d{4}$/.test((row[1]||'').trim())){
      // kun de kendte metadatanøgler i toppen
      if(['Kommune','Rapport','Basisår','Prisudvikling','Dato','Tidspunkt'].includes(c1)){
        meta[c1]=(row[1]||'').trim(); continue;
      }
    }

    // årsheader = >=3 celler der er 4-cifrede årstal (håndterer også 'Vægt')
    const yc={};
    row.forEach((c,i)=>{ const t=(c||'').trim(); if(/^\d{4}$/.test(t)) yc[t]=i; });
    if(Object.keys(yc).length>=3){
      cur=c1; yearCols=yc;
      sections[cur]={ name:cur, years:Object.keys(yc).sort(), cols:yc, rows:{} };
      continue;
    }

    if(cur && c1){
      const obj={};
      for(const [yr,ix] of Object.entries(yearCols)) obj[yr]=parseNum(row[ix]);
      sections[cur].rows[c1]=obj;
    }
  }
  return { meta, sections };
}

/* ---------- Parser 2: befolkningsprognose ----------------------------------*/
/* Summer enkeltårgange på tværs af distrikter (Total-rækker har tom ALDER og
   udelades automatisk). Returnerer { years:[...], age:{alder:{år:antal}},
   total:{år:antal} }  */
function parseBefolkning(text){
  const rows=toRows(text);
  const header=rows[0].map(c=>c.trim());
  const years=header.slice(2).filter(y=>/^\d{4}$/.test(y));
  const yIdx={}; header.forEach((c,i)=>{ if(/^\d{4}$/.test(c.trim())) yIdx[c.trim()]=i; });

  const age={};   // alder -> {år:antal}
  let curDistrikt=null;

  for(let r=1;r<rows.length;r++){
    const row=rows[r]; if(!row||row.length<3) continue;
    const d=(row[0]||'').trim();
    if(d) curDistrikt=d;
    const alderRaw=(row[1]||'').trim();
    if(!/^\d+$/.test(alderRaw)) continue;         // spring Total/Hovedtotal (tom alder)
    if(/total$/i.test(curDistrikt||'')) continue; // ekstra sikring mod dobbelttælling
    const a=parseInt(alderRaw,10);
    if(!age[a]) age[a]={};
    for(const [yr,ix] of Object.entries(yIdx)){
      const v=parseNum(row[ix]);
      if(v!=null) age[a][yr]=(age[a][yr]||0)+Math.round(v);
    }
  }
  const total={};
  years.forEach(y=>{ total[y]=0; Object.values(age).forEach(m=>{ total[y]+=(m[y]||0); }); });
  return { years, age, total };
}

/* ---------- Datamodel & afledte mål ----------------------------------------*/
const MODEL = { ok:false, warnings:[], optional:{}, };

function buildModel(finText, popText){
  const fin=parseFinansiering(finText);
  MODEL.meta=fin.meta;
  MODEL.sections=fin.sections;
  MODEL.baseYear = fin.meta['Basisår'] || '2027';
  MODEL.priceLabel = fin.meta['Prisudvikling'] || 'Faste priser';
  MODEL.dato = fin.meta['Dato'] || '';

  // kanoniske år fra beskatningssektionen
  const bes=getSection(SEC.beskatning);
  if(!bes) throw new Error('Kunne ikke finde beskatningssektionen i finansieringsgrundlag.csv');
  MODEL.years=bes.years.slice();          // fx ['2021',...,'2030']
  MODEL.yStart=MODEL.years[0];
  MODEL.yEnd=MODEL.years[MODEL.years.length-1];

  // befolkningsprognose (kan mangle -> nybyggeri deaktiveres)
  if(popText){
    try{
      MODEL.pop=parseBefolkning(popText);
      MODEL.hasNybyggeri = MODEL.pop.years.length>0;
    }catch(e){ MODEL.hasNybyggeri=false; MODEL.warnings.push('Befolkningsprognose kunne ikke parses: '+e.message); }
  } else { MODEL.hasNybyggeri=false; }

  MODEL.ok=true;
  return MODEL;
}

/* Sektions-/rækkeaccessorer ------------------------------------------------- */
function getSection(prefix){
  const key=Object.keys(MODEL.sections).find(k=>k.startsWith(prefix));
  return key?MODEL.sections[key]:null;
}
function rowMap(prefix,rowName){
  const s=getSection(prefix); if(!s) return null;
  return s.rows[rowName]||null;
}
/* Visnings-filter: slå overslagsår (år > basisår) til/fra i visningen.
   MODEL.years er altid det fulde sæt; viewYears() er det viste udsnit. */
const VIEW={ showForecast:true };
function viewYears(){
  return VIEW.showForecast ? MODEL.years
    : MODEL.years.filter(y=>Number(y)<=Number(MODEL.baseYear));
}
function viewEnd(){ const v=viewYears(); return v[v.length-1]; }
function forecastYears(){ return MODEL.years.filter(y=>Number(y)>Number(MODEL.baseYear)); }

// serie som array langs det viste år-udsnit (eller angivet år-liste)
function series(prefix,rowName,years=viewYears()){
  const m=rowMap(prefix,rowName);
  if(!m){ MODEL.warnings.push(`Række "${rowName}" mangler i "${prefix}…"`); return years.map(()=>null); }
  return years.map(y=>m[y]??null);
}
const val=(prefix,rowName,year)=>{ const m=rowMap(prefix,rowName); return m?(m[year]??null):null; };

/* Indeks (basisår=100) */
function indexSeries(arr,years,base=MODEL.baseYear){
  const b=arr[years.indexOf(base)];
  if(b==null||b===0) return arr.map(()=>null);
  return arr.map(v=>v==null?null:(v/b*100));
}

/* Befolkning i aldersbånd (kommunens egen prognose), summeret pr. år */
function ownBandSeries(band,years=viewYears()){
  if(!MODEL.hasNybyggeri) return years.map(()=>null);
  const [lo,hi]=band.ages;
  return years.map(y=>{
    let s=0,any=false;
    for(let a=lo;a<=hi;a++){ const m=MODEL.pop.age[a]; if(m&&m[y]!=null){ s+=m[y]; any=true; } }
    return any?s:null;
  });
}
function ownTotalSeries(years=viewYears()){
  if(!MODEL.hasNybyggeri) return years.map(()=>null);
  return years.map(y=>MODEL.pop.total[y]??null);
}

/* Provenutab-dekomponering (altid på DST-befolkning) ------------------------ */
function decompose(){
  // basisværdier hentes altid fra det fulde år-sæt; output følger det viste udsnit
  const yAll=MODEL.years, base=MODEL.baseYear;
  const IH=series(SEC.beskatning,'Indkomstskat',yAll);
  const IL=series(SEC.bloktilskudLand,'Indkomstskat',yAll);
  const P =series(SEC.popHv,'Samlet antal indbyggere',yAll);
  const PL=series(SEC.popLand,'Samlet antal indbyggere',yAll);
  const bi=yAll.indexOf(base);
  const IHb=IH[bi], ILb=IL[bi], Pb=P[bi], PLb=PL[bi];
  const rb=IHb/Pb, rLb=ILb/PLb;
  const out=[];
  viewYears().forEach(yr=>{
    if(Number(yr)<=Number(base)) return;
    const i=yAll.indexOf(yr);
    if(i<0 || [IH[i],IL[i],P[i],PL[i]].some(v=>v==null)) return;
    const C = IHb*(IL[i]/ILb);
    const A = (P[i]/Pb)/(PL[i]/PLb);
    const r = IH[i]/P[i], rL=IL[i]/PL[i];
    const B = (r/rb)/(rL/rLb);
    const head = C*(1-A);
    const comp = C*A*(1-B);
    const total= C - IH[i];
    out.push({ year:yr, C, headcount:head, sammensaetning:comp, total }); // 1.000 kr.
  });
  return out;
}

/* ---------- Formatering (da-DK) --------------------------------------------*/
const DA=(n,dec=0)=> n==null||!Number.isFinite(n) ? '–'
  : n.toLocaleString('da-DK',{minimumFractionDigits:dec,maximumFractionDigits:dec});
const mio  =(tkr,dec=0)=> tkr==null?'–':DA(tkr/1000,dec)+' mio. kr.';
const mia  =(tkr,dec=1)=> tkr==null?'–':DA(tkr/1e6,dec)+' mia. kr.';
const pct  =(x,dec=1)=> x==null?'–':DA(x,dec).replace('.', ',')+' %';   // x allerede i pct
const idx  =(x,dec=1)=> x==null?'–':DA(x,dec);
const signSpan=(x,dec=0,unit='')=>{ if(x==null) return '<span>–</span>';
  const cls=x>0?'pos':x<0?'neg':''; const s=(x>0?'+':'')+DA(x,dec)+(unit?' '+unit:'');
  return `<span class="${cls}">${s}</span>`; };
const overUnder=(x,ref=100)=> x==null?'':x>ref?'over':x<ref?'under':'på niveau med';

/* ============================================================================
   RENDERING
   ============================================================================ */
let SCENARIO='dst';                 // 'dst' | 'nybyggeri'
const CHARTS=[];                    // Chart-instanser (destrueres ved rebuild)
const el=(t,c,h)=>{ const e=document.createElement(t); if(c)e.className=c; if(h!=null)e.innerHTML=h; return e; };

/* Chart.js fælles opsætning */
Chart && (Chart.defaults.font.family="'DM Sans',system-ui,sans-serif", Chart.defaults.font.size=12, Chart.defaults.color='#59676F');

function makeChart(canvas,cfg){ const ch=new Chart(canvas,cfg); CHARTS.push(ch); return ch; }
function destroyCharts(){ while(CHARTS.length){ try{CHARTS.pop().destroy();}catch(e){} } }

/* Dataset-stilarter */
function dsHvidovre(label,data,opts={}){
  return Object.assign({label,data,borderColor:CFG.color.blaa,backgroundColor:CFG.color.blaa,
    borderWidth:2.6,tension:.32,pointStyle:'circle',pointRadius:3.5,pointHoverRadius:6,
    pointBackgroundColor:CFG.color.blaa,pointBorderColor:'#fff',pointBorderWidth:1.4,fill:false},opts);
}
function dsLand(label,data,opts={}){
  return Object.assign({label,data,borderColor:CFG.color.neutral,backgroundColor:CFG.color.neutral,
    borderWidth:2,borderDash:[6,5],tension:.32,pointStyle:'rect',pointRadius:3.5,pointHoverRadius:6,
    pointBackgroundColor:CFG.color.neutral,pointBorderColor:'#fff',pointBorderWidth:1.2,fill:false},opts);
}
function dsNybyggeri(label,data,opts={}){
  return Object.assign({label,data,borderColor:CFG.color.accent,backgroundColor:CFG.color.accent,
    borderWidth:2.6,tension:.32,pointStyle:'triangle',pointRadius:4.5,pointHoverRadius:7,
    pointBackgroundColor:CFG.color.accent,pointBorderColor:'#fff',pointBorderWidth:1.2,fill:false},opts);
}
const yTicks=(dec=0,suffix='')=>({callback:v=>DA(v,dec)+suffix});
const lineScales=(yopt={})=>({
  x:{grid:{color:CFG.color.grid},ticks:{maxRotation:0}},
  y:Object.assign({grid:{color:CFG.color.grid},ticks:yTicks()},yopt),
});
const baseLegend={legend:{position:'bottom',labels:{usePointStyle:true,boxWidth:8,padding:16,font:{size:12}}},
  tooltip:{backgroundColor:'#20272b',padding:11,cornerRadius:6,titleFont:{weight:'600'}}};

/* Datatabel-bygger */
function table(headers,rows,{firstCol='',totalRow=null}={}){
  const wrap=el('div','table-wrap');
  const t=el('table','data');
  const thead=el('thead');
  const htr=el('tr');
  htr.appendChild(el('th',null,firstCol));
  headers.forEach(h=>htr.appendChild(el('th',null,h)));
  thead.appendChild(htr); t.appendChild(thead);
  const tb=el('tbody');
  rows.forEach(r=>{
    const tr=el('tr', r.cls||'');
    tr.appendChild(el('td',null,r.label));
    r.cells.forEach(c=>tr.appendChild(el('td','num'+(c.cls?(' '+c.cls):''),c.v)));
    tb.appendChild(tr);
  });
  if(totalRow){
    const tr=el('tr','total');
    tr.appendChild(el('td',null,totalRow.label));
    totalRow.cells.forEach(c=>tr.appendChild(el('td','num'+(c.cls?(' '+c.cls):''),c.v)));
    tb.appendChild(tr);
  }
  t.appendChild(tb); wrap.appendChild(t); return wrap;
}

/* Figur (canvas + figcaption + aria) */
function figure(id,ariaLabel,caption,tall=false){
  const fig=el('figure','chart');
  const wrap=el('div','canvas-wrap'+(tall?' tall':''));
  const cv=document.createElement('canvas'); cv.id=id;
  cv.setAttribute('role','img'); cv.setAttribute('aria-label',ariaLabel);
  wrap.appendChild(cv); fig.appendChild(wrap);
  fig.appendChild(el('figcaption',null,caption));
  return {fig,canvas:cv};
}

/* Panel-skal */
function panel(id){ const p=el('section','panel'); p.id=id; return p; }
function sectionHead(num,title){ const h=el('div','section-head',
  `<span class="eyebrow">Emne ${num}</span><h2>${title}</h2>`); return h; }

/* Kilde-tekst */
const KILDE = () => `Kilde: Dataproces – Udvikling i finansieringsgrundlaget (udtræk ${MODEL.dato}). Prisniveau: ${MODEL.priceLabel}.`;
const KILDE_POP = () => `Kilde: Kommunens egen befolkningsprognose (skoledistrikt × alder). DST-tal: Dataproces/finansieringsgrundlag.`;

/* ============================================================================
   PANELER
   ============================================================================ */
function buildPanels(){
  destroyCharts();
  const root=document.getElementById('panels');
  root.innerHTML='';
  root.appendChild(P_overblik());
  root.appendChild(sectionHead('1','Indkomstskat & udskrivningsgrundlag'));
  root.appendChild(P_1A()); root.appendChild(P_1B()); root.appendChild(P_1C()); root.appendChild(P_1D());
  root.appendChild(sectionHead('2','Befolkning & alderssammensætning'));
  root.appendChild(P_2A()); root.appendChild(P_2B()); root.appendChild(P_2C());
  root.appendChild(sectionHead('3','Provenutab-dekomponering'));
  root.appendChild(P_3());
  root.appendChild(sectionHead('4','Beskatnings- & finansieringsgrundlag bredt'));
  root.appendChild(P_4A()); root.appendChild(P_4B()); root.appendChild(P_4C()); root.appendChild(P_4D()); root.appendChild(P_4E());
  // tegn charts efter DOM-indsættelse
  drawQueue.forEach(fn=>fn()); drawQueue.length=0;
  setupScrollSpy();
}
const drawQueue=[];

/* ---- Overblik --------------------------------------------------------------*/
function P_overblik(){
  const p=panel('overblik');
  const y=viewYears(), base=MODEL.baseYear, end=viewEnd();

  const ihIdx=indexSeries(series(SEC.beskatning,'Indkomstskat'),y);
  const ilIdx=indexSeries(series(SEC.bloktilskudLand,'Indkomstskat'),y);
  const ihEnd=ihIdx[y.indexOf(end)], ilEnd=ilIdx[y.indexOf(end)];
  const bgEnd=val(SEC.beregnSkat,'Beskatningsgrundlag, pct. af landsgennemsnit',end);

  const popDstEnd=val(SEC.popHv,'Samlet antal indbyggere',end);
  const popOwnEnd=MODEL.hasNybyggeri?(MODEL.pop.total[end]??null):null;

  const dec=decompose();
  const akk=dec.reduce((s,d)=>s+d.total,0);

  const card=el('div','card summary-card');
  card.appendChild(el('div',null,'<span class="eyebrow" style="color:var(--accent-d);font-size:11px;letter-spacing:.13em;text-transform:uppercase;font-weight:600">Overblik</span>'));
  card.appendChild(el('h2',null,`Finansieringsgrundlaget ${MODEL.yStart}–${end}`));

  // dynamisk hovedkonklusion
  const skattePerCapHv=val(SEC.beregnSkat,'Beregnede skatteindtægter pr. indbygger',end);
  const skattePerCapLand=val(SEC.beregnSkat,'Landsgennemsnittet pr. indbygger',end);
  const perCapRel = skattePerCapLand? (skattePerCapHv/skattePerCapLand*100):null;

  const konk = el('div','prose');
  konk.innerHTML = `
    <p>Forklaringen på Hvidovres indkomstskatteudvikling er <strong>demografisk</strong>, ikke et fald i
    indkomstniveauet pr. borger: Hvidovres beregnede skatteindtægt pr. indbygger ligger i ${end} på
    <strong>${perCapRel!=null?idx(perCapRel)+' %':'–'}</strong> af landsgennemsnittet, og beskatningsgrundlaget
    er ${bgEnd!=null?`<strong>${pct(bgEnd)}</strong> af landsgennemsnittet`:'–'}.</p>
    <p>Absolut følger Hvidovres indkomstskat i ${end} et indeks på <strong>${idx(ihEnd)}</strong> (${base}=100)
    mod <strong>${idx(ilEnd)}</strong> for landet — dvs. Hvidovre ligger ${overUnder(ihEnd,ilEnd)} landsudviklingen.
    <strong>Fortegnet afhænger af befolkningsprognosen:</strong> lægges kommunens egen prognose (nybyggeri) til grund,
    vokser folketallet og kerne-indkomstgruppen kraftigere end i DST-prognosen.</p>`;
  card.appendChild(konk);

  // KPI-kort
  const kpis=el('div','kpi-row');
  kpis.appendChild(kpi('Indkomstskat-indeks '+end+' (Hvidovre)',
    idx(ihEnd), `Landsplan ${idx(ilEnd)} · ${base}=100 · ${overUnder(ihEnd,ilEnd)} landet`));
  kpis.appendChild(kpi('Folketal '+end+' · DST-prognose',
    DA(popDstEnd), MODEL.hasNybyggeri?`Egen prognose: ${DA(popOwnEnd)} (${signText(popOwnEnd-popDstEnd,0,'flere')})`:'Egen prognose ikke indlæst','accent'));
  kpis.appendChild(kpi('Beskatningsgrundlag '+end,
    bgEnd!=null?pct(bgEnd):'–', 'pct. af landsgennemsnit','neutral'));
  // total = C - IH: positiv = mindre-provenu (shortfall), negativ = merprovenu
  if(dec.length){
    const akkSign = akk>0?'relativt mindre-provenu':'relativt merprovenu';
    kpis.appendChild(kpi('Akkumuleret afvigelse '+dec[0].year+'–'+dec[dec.length-1].year,
      mio(Math.abs(akk)), `${akkSign} ift. landsudvikling (DST) · faste ${base}-priser`,'accent'));
  } else {
    kpis.appendChild(kpi('Akkumuleret afvigelse','—','Slå overslagsår til for provenutab-analysen','accent'));
  }
  card.appendChild(kpis);

  if(!MODEL.hasNybyggeri){
    card.appendChild(callout('Nybyggeri-scenariet er deaktiveret','Kommunens egen befolkningsprognose ('+CFG.files.pop+') blev ikke fundet. Læg filen i data/ for at aktivere scenariet.',''));
  }
  p.appendChild(card);
  return p;
}
function signText(x,dec,word){ if(x==null) return '–'; const s=x>=0?'+':'−'; return s+DA(Math.abs(x),dec)+' '+word; }
function kpi(lbl,valStr,sub,variant=''){
  const d=el('div','kpi'+(variant?(' '+variant):''));
  d.innerHTML=`<div class="k-lbl">${lbl}</div><div class="k-val">${valStr}</div><div class="k-sub">${sub}</div>`;
  return d;
}
function callout(title,body,kind='info'){
  return el('div','callout '+(kind||''), `<span class="ttl">${title}</span>${body}`);
}

/* ---- 1A Indkomstskat, indekseret ------------------------------------------*/
function P_1A(){
  const p=panel('p1a'); const y=viewYears(), base=MODEL.baseYear, end=viewEnd();
  const ih=series(SEC.beskatning,'Indkomstskat'), il=series(SEC.bloktilskudLand,'Indkomstskat');
  const ihI=indexSeries(ih,y), ilI=indexSeries(il,y);
  const c=el('div','card');
  c.appendChild(el('h3',null,'A · Indkomstskat, indekseret ('+base+' = 100)'));
  const fcNote = VIEW.showForecast ? ` ${nextYear(base)}–${MODEL.yEnd} er fremskrivning.` : ' Overslagsårene er skjult i visningen.';
  c.appendChild(el('p','lead',`Hvidovres indkomstskat sammenholdt med landsudviklingen i faste ${base}-priser. ${MODEL.yStart}–${Number(base)-1} er realiseret, ${base} er beregnet budgetår.${fcNote}`));
  const dir=overUnder(ihI[y.indexOf(end)], ilI[y.indexOf(end)]);
  c.appendChild(el('div','prose',`<p>I ${end} står Hvidovre-indekset på <strong>${idx(ihI[y.indexOf(end)])}</strong>
    mod <strong>${idx(ilI[y.indexOf(end)])}</strong> for landet — Hvidovre ligger dermed <strong>${dir}</strong>
    landsplan. Forskellen er demografisk drevet (uddybes i emne 2 og 3).</p>`));

  const aria=`Linjegraf: indkomstskat-indeks ${base}=100. Hvidovre ${idx(ihI[y.indexOf(end)])} og landsplan ${idx(ilI[y.indexOf(end)])} i ${end}.`;
  const {fig,canvas}=figure('c1a',aria,`Indeks, ${base}=100. `+KILDE());
  c.appendChild(fig);
  drawQueue.push(()=>makeChart(canvas,{type:'line',
    data:{labels:y,datasets:[dsHvidovre('Hvidovre',ihI),dsLand('Landsplan',ilI)]},
    options:{responsive:true,maintainAspectRatio:false,interaction:{mode:'index',intersect:false},
      plugins:baseLegend,scales:lineScales({ticks:yTicks(0)})}}));

  // tabel: faktiske beløb + indeks
  const rows=y.map((yr,i)=>({label:yr,cells:[
    {v:DA(ih[i]/1000)}, {v:DA(il[i]/1e6,1)}, {v:idx(ihI[i]), cls:''}, {v:idx(ilI[i])}
  ], cls: yr===base?'':''}));
  c.appendChild(details('Vis datatabel', table(
    ['Hvidovre (mio. kr.)','Landsplan (mia. kr.)','Indeks HV','Indeks land'], rows, {firstCol:'År'})));
  p.appendChild(c); return p;
}
const nextYear=(y)=>String(Number(y)+1);

/* ---- 1B Beskatningsgrundlag pct af landsgns -------------------------------*/
function P_1B(){
  const p=panel('p1b'); const y=viewYears(), end=viewEnd(), start=MODEL.yStart;
  const bg=series(SEC.beregnSkat,'Beskatningsgrundlag, pct. af landsgennemsnit');
  const c=el('div','card');
  c.appendChild(el('h3',null,'B · Beskatningsgrundlag, pct. af landsgennemsnit'));
  c.appendChild(el('div','prose',`<p>Hvidovres beskatningsgrundlag glider fra <strong>${pct(bg[y.indexOf(start)])}</strong>
    i ${start} mod <strong>${pct(bg[y.indexOf(end)])}</strong> i ${end} — dvs. under landsgennemsnittet på 100 %.</p>`));
  const aria=`Linjegraf: beskatningsgrundlag i pct. af landsgennemsnit, fra ${pct(bg[0])} til ${pct(bg[bg.length-1])}.`;
  const {fig,canvas}=figure('c1b',aria,'Indeks: 100 % = landsgennemsnit. '+KILDE());
  c.appendChild(fig);
  drawQueue.push(()=>makeChart(canvas,{type:'line',
    data:{labels:y,datasets:[dsHvidovre('Hvidovre',bg)]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:baseLegend.tooltip},
      scales:lineScales({ticks:yTicks(1,' %')})}}));
  const rows=y.map((yr,i)=>({label:yr,cells:[{v:pct(bg[i])}]}));
  c.appendChild(details('Vis datatabel', table(['Pct. af landsgns.'],rows,{firstCol:'År'})));
  p.appendChild(c); return p;
}

/* ---- 1C Beregnede skatteindtægter pr. indbygger ---------------------------*/
function P_1C(){
  const p=panel('p1c'); const y=viewYears(), end=viewEnd();
  const hv=series(SEC.beregnSkat,'Beregnede skatteindtægter pr. indbygger');
  const la=series(SEC.beregnSkat,'Landsgennemsnittet pr. indbygger');
  const c=el('div','card');
  c.appendChild(el('h3',null,'C · Beregnede skatteindtægter pr. indbygger'));
  const diff=hv[y.indexOf(end)]-la[y.indexOf(end)];
  c.appendChild(el('div','prose',`<p>Pr. indbygger ligger Hvidovre i ${end} på <strong>${DA(hv[y.indexOf(end)],3)}</strong>
    mod landsgennemsnittet <strong>${DA(la[y.indexOf(end)],3)}</strong> (1.000 kr.) — en forskel på
    ${signSpan(diff,3,'')}. Tallet er opgjort i faste ${MODEL.baseYear}-priser.</p>`));
  const aria=`Linjegraf: beregnede skatteindtægter pr. indbygger, Hvidovre ${DA(hv[y.indexOf(end)],3)} mod land ${DA(la[y.indexOf(end)],3)} i ${end}.`;
  const {fig,canvas}=figure('c1c',aria,'1.000 kr. pr. indbygger. '+KILDE());
  c.appendChild(fig);
  drawQueue.push(()=>makeChart(canvas,{type:'line',
    data:{labels:y,datasets:[dsHvidovre('Hvidovre',hv),dsLand('Landsgennemsnit',la)]},
    options:{responsive:true,maintainAspectRatio:false,interaction:{mode:'index',intersect:false},
      plugins:baseLegend,scales:lineScales({ticks:yTicks(1)})}}));
  const rows=y.map((yr,i)=>({label:yr,cells:[{v:DA(hv[i],3)},{v:DA(la[i],3)},{v:signSpan(hv[i]-la[i],3),cls:''}]}));
  c.appendChild(details('Vis datatabel', table(['Hvidovre','Landsgns.','Forskel'],rows,{firstCol:'År'})));
  p.appendChild(c); return p;
}

/* ---- 1D Udskrivningsgrundlag (valgfrit) -----------------------------------*/
function P_1D(){ return optionalPanel('p1d','D · Udskrivningsgrundlag (indekseret)',
  CFG.files.optUdskrivning,
  'Ekstern kilde: KL\'s Tilskudsmodel, Tabel 5. Panelet indekseres '+MODEL.baseYear+'=100.',
  'Bemærk ved aktivering: udskrivningsgrundlaget kan vise Hvidovre vokse hurtigere end landsplan — modsat indkomstskatten — fordi det er en anden kørsel (sandsynligvis løbende priser) end faste-priser-CSV\'en. De to serier må ikke stables sammen uden dette forbehold.');
}

/* ---- 2A Folketal, indekseret (scenarie) -----------------------------------*/
function P_2A(){
  const p=panel('p2a'); const y=viewYears(), base=MODEL.baseYear, end=viewEnd();
  const hvDst=series(SEC.popHv,'Samlet antal indbyggere');
  const land=series(SEC.popLand,'Samlet antal indbyggere');
  const hvOwn=ownTotalSeries(y);
  const useOwn = SCENARIO==='nybyggeri' && MODEL.hasNybyggeri;
  const hv = useOwn?hvOwn:hvDst;
  const hvI=indexSeries(hv,y), landI=indexSeries(land,y);

  const c=el('div','card');
  c.appendChild(el('h3',null,'A · Folketal, indekseret ('+base+' = 100)'));
  const trend = hvI[y.indexOf(end)]>100?'stiger':hvI[y.indexOf(end)]<100?'falder':'er stabilt';
  c.appendChild(el('div','prose',`<p>Under <strong>${useOwn?'kommunens egen prognose (nybyggeri)':'DST-prognosen'}</strong>
    ${trend} Hvidovres folketal til indeks <strong>${idx(hvI[y.indexOf(end)])}</strong> i ${end}
    (landsplan ${idx(landI[y.indexOf(end)])}). ${MODEL.hasNybyggeri?'Skift scenarie i toppen for at sammenligne prognoserne — landstallet holdes fast på DST.':''}</p>`));

  const ds=[useOwn?dsNybyggeri('Hvidovre (egen prognose)',hvI):dsHvidovre('Hvidovre (DST)',hvI), dsLand('Landsplan (DST)',landI)];
  const aria=`Linjegraf: folketal-indeks ${base}=100. Hvidovre ${idx(hvI[y.indexOf(end)])}, landsplan ${idx(landI[y.indexOf(end)])} i ${end}. Scenarie: ${useOwn?'kommunens egen prognose':'DST'}.`;
  const {fig,canvas}=figure('c2a',aria,`Indeks, ${base}=100. `+(useOwn?KILDE_POP():KILDE()));
  c.appendChild(fig);
  drawQueue.push(()=>makeChart(canvas,{type:'line',data:{labels:y,datasets:ds},
    options:{responsive:true,maintainAspectRatio:false,interaction:{mode:'index',intersect:false},
      plugins:baseLegend,scales:lineScales({ticks:yTicks(1)})}}));

  const rows=y.map((yr,i)=>({label:yr,cells:[
    {v:DA(hv[i])},{v:DA(land[i])},{v:idx(hvI[i])},{v:idx(landI[i])}]}));
  c.appendChild(details('Vis datatabel', table(
    [`Hvidovre (${useOwn?'egen':'DST'})`,'Landsplan','Indeks HV','Indeks land'],rows,{firstCol:'År'})));
  p.appendChild(c); return p;
}

/* ---- 2B Vækst pr. aldersgruppe --------------------------------------------*/
function P_2B(){
  const p=panel('p2b'); const base=MODEL.baseYear, end=viewEnd(), y=viewYears();
  const useOwn=SCENARIO==='nybyggeri' && MODEL.hasNybyggeri;
  // vækst base->end i pct pr. bånd
  const hvGrow=[], landGrow=[];
  BANDS.forEach(b=>{
    let hvBase,hvEnd;
    if(useOwn){ const s=ownBandSeries(b,y); hvBase=s[y.indexOf(base)]; hvEnd=s[y.indexOf(end)]; }
    else { hvBase=bandSum(SEC.popHv,b,base); hvEnd=bandSum(SEC.popHv,b,end); }
    const lBase=bandSum(SEC.popLand,b,base), lEnd=bandSum(SEC.popLand,b,end);
    hvGrow.push(hvBase?((hvEnd/hvBase-1)*100):null);
    landGrow.push(lBase?((lEnd/lBase-1)*100):null);
  });
  const coreI=BANDS.findIndex(b=>b.core);
  const c=el('div','card');
  c.appendChild(el('h3',null,`B · Vækst pr. aldersgruppe (${base} → ${end})`));
  const coreHv=hvGrow[coreI];
  c.appendChild(el('div','prose',`<p>Kerne-indkomstgruppen <strong>30–54 år</strong> ${coreHv>=0?'vokser':'skrumper'}
    i Hvidovre med <strong>${signSpan(coreHv,1,'%')}</strong> mod ${signSpan(landGrow[coreI],1,'%')} på landsplan
    (${useOwn?'kommunens egen prognose':'DST-prognose'}). ${useOwn?'Under nybyggeri vokser kernen typisk i stedet for at skrumpe.':'Fortegnet afhænger af befolkningsprognosen — skift scenarie for at se effekten.'}</p>`));

  // fremhæv kerne med accent
  const hvColors=BANDS.map(b=>b.core?CFG.color.accent:CFG.color.blaa);
  const landColors=BANDS.map(()=>CFG.color.neutral);
  const aria=`Grupperet søjlediagram: vækst pr. aldersgruppe ${base}–${end}. Kerne 30-54 år: Hvidovre ${DA(coreHv,1)}%, land ${DA(landGrow[coreI],1)}%.`;
  const {fig,canvas}=figure('c2b',aria,`Procentvis vækst ${base}→${end}. Kerne (30–54) fremhævet i orange. `+(useOwn?KILDE_POP():KILDE()));
  c.appendChild(fig);
  drawQueue.push(()=>makeChart(canvas,{type:'bar',
    data:{labels:BANDS.map(b=>b.label),datasets:[
      {label:'Hvidovre',data:hvGrow,backgroundColor:hvColors,borderRadius:4},
      {label:'Landsplan',data:landGrow,backgroundColor:landColors,borderRadius:4},
    ]},
    options:{responsive:true,maintainAspectRatio:false,
      plugins:{legend:baseLegend.legend,tooltip:{...baseLegend.tooltip,callbacks:{label:cx=>`${cx.dataset.label}: ${DA(cx.parsed.y,1)} %`}}},
      scales:{x:{grid:{display:false}},y:{grid:{color:CFG.color.grid},ticks:yTicks(0,' %'),title:{display:true,text:'Vækst i pct.'}}}}}));

  const rows=BANDS.map((b,i)=>({label:b.label,cells:[
    {v:signSpan(hvGrow[i],1,'%')},{v:signSpan(landGrow[i],1,'%')}], cls:b.core?'total':''}));
  c.appendChild(details('Vis datatabel', table(['Hvidovre','Landsplan'],rows,{firstCol:'Aldersgruppe'})));
  p.appendChild(c); return p;
}
function bandSum(secPrefix,band,year){
  let s=0,any=false;
  band.rows.forEach(r=>{ const v=val(secPrefix,ageRow(r),year); if(v!=null){s+=v;any=true;} });
  return any?s:null;
}

/* ---- 2C Dobbelt-kilde-validering (valgfrit) -------------------------------*/
function P_2C(){ return optionalPanel('p2c','C · Dobbelt-kilde-validering (DST FRKM126)',
  CFG.files.optFrkm,
  'Ekstern kilde: DST FRKM126/FRDK126. Panelet dokumenterer at Dataproces og DST\'s officielle fremskrivning giver samme aldersmønster.',
  '');
}

/* ---- 3 Provenutab-dekomponering -------------------------------------------*/
function P_3(){
  const p=panel('p3'); const base=MODEL.baseYear, end=MODEL.yEnd;
  const dec=decompose();
  const c=el('div','card');
  c.appendChild(el('h3',null,'Dekomponering af relativt provenu ift. landsudviklingen'));
  if(!dec.length){
    c.appendChild(el('p','lead','Denne analyse vedrører overslagsårene.'));
    c.appendChild(callout('Overslagsår er slået fra',
      `Provenutab-dekomponeringen sammenligner overslagsårene (${forecastYears().join(', ')||'ingen i CSV'}) med basisåret ${base}. Slå »Overslagsår« til i toppen for at se den.`,'info'));
    p.appendChild(c); return p;
  }
  const last=dec[dec.length-1];
  const akk=dec.reduce((s,d)=>s+d.total,0);
  const akkHead=dec.reduce((s,d)=>s+d.headcount,0);
  const akkComp=dec.reduce((s,d)=>s+d.sammensaetning,0);
  // total = C - IH: positiv sum = mindre-provenu, negativ sum = merprovenu
  const konkl = akk>0?'et relativt <strong>mindre-provenu</strong>':'et relativt <strong>merprovenu</strong>';
  c.appendChild(el('div','prose',`<p>Målt mod en kontrafaktisk situation, hvor Hvidovres indkomstskat voksede
    som landets samlede vækst, giver perioden ${dec[0]?.year}–${end} akkumuleret ${konkl} på
    <strong>${mio(Math.abs(akk))}</strong> (faste ${base}-priser). Det deles i en <em>headcount-effekt</em>
    (${signSpan(akkHead/1000,0,'mio. kr.')}) og en <em>sammensætnings-effekt</em> (${signSpan(akkComp/1000,0,'mio. kr.')}).</p>`));

  // stablet søjle
  const labels=dec.map(d=>d.year);
  const head=dec.map(d=>d.headcount/1000), comp=dec.map(d=>d.sammensaetning/1000);
  const aria=`Stablet søjlediagram: headcount- og sammensætnings-effekt pr. år ${dec[0]?.year}-${end}. Akkumuleret ${DA(akk/1000)} mio. kr.`;
  const {fig,canvas}=figure('c3',aria,`Mio. kr., faste ${base}-priser. Positiv værdi = mindre-provenu, negativ værdi = merprovenu, ift. landsudviklingen. `+KILDE());
  c.appendChild(fig);
  drawQueue.push(()=>makeChart(canvas,{type:'bar',
    data:{labels,datasets:[
      {label:'Headcount-effekt',data:head,backgroundColor:CFG.color.blaa,borderRadius:3,stack:'s'},
      {label:'Sammensætnings-effekt',data:comp,backgroundColor:CFG.color.accent,borderRadius:3,stack:'s'},
    ]},
    options:{responsive:true,maintainAspectRatio:false,
      plugins:{legend:baseLegend.legend,tooltip:{...baseLegend.tooltip,callbacks:{label:cx=>`${cx.dataset.label}: ${DA(cx.parsed.y)} mio. kr.`}}},
      scales:{x:{stacked:true,grid:{display:false}},y:{stacked:true,grid:{color:CFG.color.grid},ticks:yTicks(0),title:{display:true,text:'Mio. kr.'}}}}}));

  const rows=dec.map(d=>({label:d.year,cells:[
    {v:signSpan(d.headcount/1000,0)},{v:signSpan(d.sammensaetning/1000,0)},{v:signSpan(d.total/1000,0)}]}));
  c.appendChild(details('Vis datatabel', table(['Headcount','Sammensætning','Samlet'],rows,{firstCol:'År',
    totalRow:{label:'Akkumuleret',cells:[{v:signSpan(akkHead/1000,0)},{v:signSpan(akkComp/1000,0)},{v:signSpan(akk/1000,0)}]}})));

  // Forbehold (SKAL vises)
  c.appendChild(callout('Forbehold',
    `(1) Det er et <em>relativt</em> mål ift. landsudviklingen — ikke et absolut fald; Hvidovres indkomstskat i kroner er nogenlunde flad.
     (2) »Sammensætning« er teknisk pr.-borger-effekten; da indkomsten pr. person følger landet (jf. 4.D), er resten i al væsentlighed alder.
     (3) Dekomponeringen er additiv og eksakt: headcount + sammensætning = samlet afvigelse, givet CSV'ens tal.`,''));

  if(SCENARIO==='nybyggeri'){
    c.appendChild(callout('Under kommunens egen prognose (nybyggeri)',
      `Disse tal bygger på DST-befolkningsprognosen. Under kommunens egen prognose (nybyggeri) vokser folketallet og
       kerne-indkomstgruppen, hvorved det demografisk drevne mindre-provenu i vid udstrækning bortfalder. Den præcise
       opgørelse i faste priser afventer en ny tilskudsmodel-kørsel.`,''));
  }
  p.appendChild(c); return p;
}

/* ---- 4A Finansieringssammensætning ----------------------------------------*/
function P_4A(){
  const p=panel('p4a'); const y=viewYears(), base=MODEL.baseYear, end=viewEnd(), start=MODEL.yStart;
  const besk=series(SEC.finGrundlag,'Samlet beskatning andel af finansieringsgrundlag');
  const tilsk=series(SEC.finGrundlag,'Samlet tilskud og udligning andel af finansieringsgrundlag');
  const c=el('div','card');
  c.appendChild(el('h3',null,'A · Finansieringssammensætning'));
  c.appendChild(el('div','prose',`<p>Beskatningens andel af finansieringsgrundlaget stiger fra <strong>${pct(besk[y.indexOf(start)])}</strong>
    (${start}) til <strong>${pct(besk[y.indexOf(end)])}</strong> (${end}), mens tilskud og udlignings andel tilsvarende
    falder fra <strong>${pct(tilsk[y.indexOf(start)])}</strong> til <strong>${pct(tilsk[y.indexOf(end)])}</strong>.</p>`));
  const aria=`Stablet søjlediagram: beskatningens andel stiger til ${pct(besk[y.indexOf(end)])} i ${end}; tilskud/udligning falder til ${pct(tilsk[y.indexOf(end)])}.`;
  const {fig,canvas}=figure('c4a',aria,'Andel af finansieringsgrundlag (pct.). '+KILDE());
  c.appendChild(fig);
  drawQueue.push(()=>makeChart(canvas,{type:'bar',
    data:{labels:y,datasets:[
      {label:'Beskatning',data:besk,backgroundColor:CFG.color.blaa,stack:'s',borderRadius:2},
      {label:'Tilskud & udligning',data:tilsk,backgroundColor:CFG.color.accent,stack:'s',borderRadius:2},
    ]},
    options:{responsive:true,maintainAspectRatio:false,
      plugins:{legend:baseLegend.legend,tooltip:{...baseLegend.tooltip,callbacks:{label:cx=>`${cx.dataset.label}: ${DA(cx.parsed.y,1)} %`}}},
      scales:{x:{stacked:true,grid:{display:false}},y:{stacked:true,max:100,grid:{color:CFG.color.grid},ticks:yTicks(0,' %')}}}}));
  const rows=y.map((yr,i)=>({label:yr,cells:[{v:pct(besk[i])},{v:pct(tilsk[i])}]}));
  c.appendChild(details('Vis datatabel', table(['Beskatning','Tilskud & udligning'],rows,{firstCol:'År'})));
  p.appendChild(c); return p;
}

/* ---- 4B Beskatningskomponenter --------------------------------------------*/
function P_4B(){
  const p=panel('p4b'); const y=viewYears(), end=viewEnd();
  const comps=[
    ['Indkomstskat',CFG.color.blaa],
    ['Grundskyld',CFG.color.accent],
    ['Selskabsskat',CFG.color.neutral],
    ['Dækningsafgift af offentlige ejendomme',CFG.color.blaaL],
  ];
  const c=el('div','card');
  c.appendChild(el('h3',null,'B · Beskatningskomponenter (Hvidovre)'));
  const ik=val(SEC.beskatning,'Indkomstskat',end), sb=val(SEC.beskatning,'Samlet beskatning',end);
  c.appendChild(el('div','prose',`<p>Indkomstskatten dominerer beskatningen med <strong>${pct(ik/sb*100)}</strong>
    af den samlede beskatning i ${end}. Grundskyld og selskabsskat udgør de næststørste komponenter.</p>`));
  const datasets=comps.map(([name,col])=>({label:name,data:series(SEC.beskatning,name).map(v=>v==null?null:v/1000),
    borderColor:col,backgroundColor:col,borderWidth:2.2,tension:.3,pointRadius:2.5,pointHoverRadius:5,fill:false}));
  const aria=`Linjegraf: beskatningskomponenter i mio. kr. Indkomstskat udgør ${DA(ik/sb*100,1)}% i ${end}.`;
  const {fig,canvas}=figure('c4b',aria,'Mio. kr., faste '+MODEL.baseYear+'-priser. '+KILDE(),true);
  c.appendChild(fig);
  drawQueue.push(()=>makeChart(canvas,{type:'line',data:{labels:y,datasets},
    options:{responsive:true,maintainAspectRatio:false,interaction:{mode:'index',intersect:false},
      plugins:baseLegend,scales:lineScales({ticks:yTicks(0)})}}));
  const rows=y.map((yr,i)=>({label:yr,cells:comps.map(([n])=>({v:DA(val(SEC.beskatning,n,yr)/1000)}))}));
  c.appendChild(details('Vis datatabel', table(comps.map(([n])=>n.replace('Dækningsafgift af offentlige ejendomme','Dækningsafgift')),rows,{firstCol:'År (mio. kr.)'})));
  p.appendChild(c); return p;
}

/* ---- 4C Skatteudligning & samlet tilskud/udligning ------------------------*/
function P_4C(){
  const p=panel('p4c'); const y=viewYears(), base=MODEL.baseYear, end=viewEnd();
  const su=series(SEC.skatteudligning,'Samlet skatteudligning');
  const tu=series(SEC.tilskudSamlet,'Samlede tilskud og udligning');
  const c=el('div','card');
  c.appendChild(el('h3',null,'C · Skatteudligning og samlet tilskud/udligning'));
  c.appendChild(el('div','prose',`<p>Det samlede tilskud og udligning falder til <strong>${mio(tu[y.indexOf(end)])}</strong>
    i ${end}. Skatteudligningen bevæger sig fra ${mio(su[y.indexOf(MODEL.yStart)])} (${MODEL.yStart}) til
    ${mio(su[y.indexOf(end)])} (${end}) — når det relative beskatningsgrundlag falder (jf. 1B), trækker Hvidovre
    mere i skatteudligning.</p>`));
  const aria=`Kombineret graf: samlet tilskud/udligning ${DA(tu[y.indexOf(end)]/1000)} mio. kr. og skatteudligning ${DA(su[y.indexOf(end)]/1000)} mio. kr. i ${end}.`;
  const {fig,canvas}=figure('c4c',aria,'Mio. kr., faste '+base+'-priser. '+KILDE());
  c.appendChild(fig);
  drawQueue.push(()=>makeChart(canvas,{
    data:{labels:y,datasets:[
      {type:'bar',label:'Samlet tilskud & udligning',data:tu.map(v=>v==null?null:v/1000),backgroundColor:CFG.color.blaa,borderRadius:3,order:2},
      dsNybyggeri('Skatteudligning',su.map(v=>v==null?null:v/1000),{type:'line',order:1,borderColor:CFG.color.accentD,pointBackgroundColor:CFG.color.accentD,backgroundColor:CFG.color.accentD}),
    ]},
    options:{responsive:true,maintainAspectRatio:false,interaction:{mode:'index',intersect:false},
      plugins:{legend:baseLegend.legend,tooltip:{...baseLegend.tooltip,callbacks:{label:cx=>`${cx.dataset.label}: ${DA(cx.parsed.y)} mio. kr.`}}},
      scales:lineScales({ticks:yTicks(0)})}}));
  const rows=y.map((yr,i)=>({label:yr,cells:[{v:DA(tu[i]/1000)},{v:signSpan(su[i]/1000,0)}]}));
  c.appendChild(details('Vis datatabel', table(['Samlet tilskud & udligning','Skatteudligning'],rows,{firstCol:'År (mio. kr.)'})));
  p.appendChild(c); return p;
}

/* ---- 4D Indkomst pr. person (valgfrit) ------------------------------------*/
function P_4D(){ return optionalPanel('p4d','D · Indkomst pr. person, Hvidovre i pct. af land (DST INDKP101)',
  CFG.files.optIndkomst,
  'Ekstern kilde: Danmarks Statistik, INDKP101. Formål: dokumentere at det ikke er indkomstniveauet pr. borger der driver forskellen (~100–101 % af landet).',
  '');
}

/* ---- 4E Ekstra brede serier -----------------------------------------------*/
function P_4E(){
  const p=panel('p4e'); const y=viewYears(), base=MODEL.baseYear, end=viewEnd();
  const finG=series(SEC.finGrundlag,'Samlede finansiering');
  const udg=series(SEC.udgiftsbehov,'Samlet udgiftsbehov');
  const skat=series(SEC.beregnSkat,'Beregnede skatteindtægter');
  const c=el('div','card');
  c.appendChild(el('h3',null,'E · Samlet finansiering, udgiftsbehov & skatteindtægter'));
  c.appendChild(el('div','prose',`<p>Den samlede finansiering udgør <strong>${mia(finG[y.indexOf(base)])}</strong> i ${base}
    (budgetår) og ${mia(finG[y.indexOf(end)])} i ${end}. Det samlede udgiftsbehov er ${mia(udg[y.indexOf(end)])}, og de
    beregnede skatteindtægter ${mia(skat[y.indexOf(end)])} i ${end}. Alle i faste ${base}-priser.</p>`));
  const mk=arr=>arr.map(v=>v==null?null:v/1000);
  const aria=`Linjegraf: samlet finansiering ${DA(finG[y.indexOf(end)]/1e6,2)} mia. kr., udgiftsbehov og skatteindtægter i ${end}.`;
  const {fig,canvas}=figure('c4e',aria,'Mio. kr., faste '+base+'-priser. '+KILDE());
  c.appendChild(fig);
  drawQueue.push(()=>makeChart(canvas,{type:'line',data:{labels:y,datasets:[
    dsHvidovre('Samlet finansiering',mk(finG)),
    dsLand('Samlet udgiftsbehov',mk(udg)),
    dsNybyggeri('Beregnede skatteindtægter',mk(skat)),
  ]},options:{responsive:true,maintainAspectRatio:false,interaction:{mode:'index',intersect:false},
    plugins:baseLegend,scales:lineScales({ticks:yTicks(0)})}}));
  const rows=y.map((yr,i)=>({label:yr,cells:[{v:DA(finG[i]/1000)},{v:DA(udg[i]/1000)},{v:DA(skat[i]/1000)}]}));
  c.appendChild(details('Vis datatabel', table(['Finansiering','Udgiftsbehov','Skatteindtægter'],rows,{firstCol:'År (mio. kr.)'})));
  p.appendChild(c); return p;
}

/* ---- Valgfrit panel-placeholder -------------------------------------------*/
function optionalPanel(id,title,file,desc,note){
  const p=panel(id);
  const data=MODEL.optional[file];
  const c=el('div','card opt-missing');
  c.appendChild(el('span','tag','Valgfrit · ekstern kilde'));
  c.appendChild(el('h3',null,title));
  c.appendChild(el('div','prose',`<p>${desc}</p><p style="margin-top:8px">Panelet er <strong>ikke medtaget</strong>,
    fordi datafilen <code>${file}</code> ikke findes. Læg filen i <code>data/</code> for at aktivere panelet.</p>`));
  if(note) c.appendChild(callout('Forbehold ved aktivering',note,''));
  p.appendChild(c); return p;
}

/* ---- details/summary wrapper ----------------------------------------------*/
function details(summary,node){
  const d=el('details','details'); const s=el('summary',null,summary);
  d.appendChild(s); d.appendChild(node); return d;
}

/* ============================================================================
   NAVIGATION / SCENARIE / OPSTART
   ============================================================================ */
const NAV=[
  {num:'',  title:'Overblik', links:[['overblik','Overblik & resumé']]},
  {num:'1', title:'Indkomstskat & udskrivningsgrundlag', links:[
    ['p1a','A · Indkomstskat, indekseret'],['p1b','B · Beskatningsgrundlag pct.'],
    ['p1c','C · Skatteindtægter pr. indb.'],['p1d','D · Udskrivningsgrundlag',true]]},
  {num:'2', title:'Befolkning & alderssammensætning', links:[
    ['p2a','A · Folketal, indekseret'],['p2b','B · Vækst pr. aldersgruppe'],
    ['p2c','C · Dobbelt-kilde-validering',true]]},
  {num:'3', title:'Provenutab-dekomponering', links:[['p3','Dekomponering & forbehold']]},
  {num:'4', title:'Beskatnings- & finansieringsgrundlag', links:[
    ['p4a','A · Finansieringssammensætning'],['p4b','B · Beskatningskomponenter'],
    ['p4c','C · Skatteudligning'],['p4d','D · Indkomst pr. person',true],
    ['p4e','E · Brede serier']]},
];
function buildNav(){
  const tree=document.getElementById('navTree'); tree.innerHTML='';
  NAV.forEach((g,gi)=>{
    const grp=el('div','nav-group'+(gi>1?' collapsed':''));
    const btn=el('button','nav-group-btn');
    btn.innerHTML=(g.num?`<span class="nav-group-num">${g.num}</span>`:`<span class="nav-group-num">◆</span>`)+
      `<span>${g.title}</span><span class="chev">▾</span>`;
    btn.addEventListener('click',()=>grp.classList.toggle('collapsed'));
    grp.appendChild(btn);
    const sub=el('div','nav-sub');
    g.links.forEach(([id,label,opt])=>{
      const a=el('button','nav-link'+(opt?' optional':'')); a.textContent=label; a.dataset.target=id;
      a.addEventListener('click',()=>{ gotoPanel(id); });
      sub.appendChild(a);
    });
    grp.appendChild(sub); tree.appendChild(grp);
  });
}
function gotoPanel(id){
  const t=document.getElementById(id); if(!t) return;
  // sørg for gruppen er foldet ud
  const grp=t.closest('.panel')?.previousElementSibling; // ikke robust; brug scroll
  document.querySelectorAll('.nav-link').forEach(a=>a.classList.toggle('active',a.dataset.target===id));
  t.scrollIntoView({behavior:'smooth',block:'start'});
  if(window.innerWidth<=820) closeSidebar();
}
let spyObs=null;
function setupScrollSpy(){
  if(spyObs) spyObs.disconnect();
  const links=[...document.querySelectorAll('.nav-link')];
  spyObs=new IntersectionObserver((entries)=>{
    entries.forEach(en=>{
      if(en.isIntersecting){
        const id=en.target.id;
        links.forEach(a=>a.classList.toggle('active',a.dataset.target===id));
      }
    });
  },{rootMargin:'-20% 0px -70% 0px',threshold:0});
  document.querySelectorAll('.panel').forEach(p=>spyObs.observe(p));
}

/* Scenarie-skifter */
function setScenario(s){
  if(s==='nybyggeri' && !MODEL.hasNybyggeri) return;
  SCENARIO=s;
  document.querySelectorAll('.scn-btn').forEach(b=>{
    const on=b.dataset.scenario===s; b.classList.toggle('active',on); b.setAttribute('aria-pressed',on);
  });
  const badge=document.getElementById('scenarioBadge');
  badge.textContent = s==='nybyggeri'?'Kommunens egen prognose (nybyggeri)':'DST-prognose';
  badge.className='scenario-badge scn-'+s;
  buildPanels();
}
function initScenarioUI(){
  document.querySelectorAll('.scn-btn').forEach(b=>b.addEventListener('click',()=>setScenario(b.dataset.scenario)));
  if(!MODEL.hasNybyggeri){
    const nyb=document.getElementById('scnNyb');
    nyb.disabled=true; nyb.title='Kommunens egen befolkningsprognose ikke indlæst';
  }
}

/* Overslagsår-toggle */
function initForecastUI(){
  const btn=document.getElementById('forecastToggle');
  const lbl=document.getElementById('forecastLabel');
  const fy=forecastYears();
  if(!fy.length){ btn.disabled=true; btn.classList.remove('active'); btn.setAttribute('aria-pressed','false'); lbl.textContent='Ingen overslagsår'; return; }
  lbl.textContent=`Overslagsår ${fy[0]}–${fy[fy.length-1].slice(2)}`;
  btn.addEventListener('click',()=>{
    VIEW.showForecast=!VIEW.showForecast;
    btn.classList.toggle('active',VIEW.showForecast);
    btn.setAttribute('aria-pressed',String(VIEW.showForecast));
    buildPanels();
  });
}

/* Sidebar (mobil) */
function openSidebar(){ document.getElementById('sidebar').classList.add('open');
  document.getElementById('scrim').hidden=false; document.getElementById('menuToggle').setAttribute('aria-expanded','true'); }
function closeSidebar(){ document.getElementById('sidebar').classList.remove('open');
  document.getElementById('scrim').hidden=true; document.getElementById('menuToggle').setAttribute('aria-expanded','false'); }
function initMenu(){
  const t=document.getElementById('menuToggle');
  t.addEventListener('click',()=>document.getElementById('sidebar').classList.contains('open')?closeSidebar():openSidebar());
  document.getElementById('scrim').addEventListener('click',closeSidebar);
}

/* Opstart */
async function fetchText(url){ const r=await fetch(url+'?t='+Date.now()); if(!r.ok) throw new Error('HTTP '+r.status+' — '+url); return r.text(); }
async function tryFetch(url){ try{ const r=await fetch(url+'?t='+Date.now()); return r.ok?await r.text():null; }catch(e){ return null; } }

function setStatus(msg,err){ const s=document.getElementById('status'); s.classList.toggle('err',!!err);
  document.getElementById('statusMsg').textContent=msg; if(!err&&msg==='') s.classList.add('hidden'); }

async function boot(){
  buildNav(); initMenu();
  try{
    if(location.protocol==='file:'){
      setStatus('Åbn siden via en webserver (GitHub Pages eller lokal http-server) — fetch af CSV er blokeret på file://.',true);
      return;
    }
    setStatus('Indlæser data …');
    const finText=await fetchText(CFG.files.fin);
    const popText=await tryFetch(CFG.files.pop);
    buildModel(finText,popText);
    // valgfrie eksterne datafiler
    for(const f of [CFG.files.optUdskrivning,CFG.files.optFrkm,CFG.files.optIndkomst]){
      MODEL.optional[f]=await tryFetch(f);
    }
    initScenarioUI();
    initForecastUI();
    // topbar meta
    document.getElementById('sourceNote').innerHTML=`Dataproces-udtræk<br>${MODEL.dato} · ${MODEL.priceLabel}`;
    document.getElementById('priceBadge').textContent=MODEL.priceLabel;
    document.getElementById('footMeta').innerHTML=
      `Data: <strong>${CFG.files.fin}</strong> (udtræk ${MODEL.dato}, ${MODEL.priceLabel})`+
      (MODEL.hasNybyggeri?` · <strong>${CFG.files.pop}</strong> (kommunens egen prognose)`:` · kommunens egen prognose ikke indlæst`)+
      `. Alle tal og nøgletal er beregnet live fra CSV. Udskift CSV-filen for at opdatere.`;
    buildPanels();
    setStatus('',false);
    if(MODEL.warnings.length) console.warn('Databemærkninger:',MODEL.warnings);
  }catch(e){
    console.error(e);
    setStatus('Kunne ikke indlæse data: '+e.message,true);
  }
}
document.addEventListener('DOMContentLoaded',boot);
