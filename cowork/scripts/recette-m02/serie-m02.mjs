// M02 Electron QA: node serie-m02.mjs <CDP port> <display> <output dir> apres <user data>.
// Start Cowork with an isolated HOME/profile and no provider. Synthetic household and session
// data are injected into the renderer only; no model is called. Language switches use the UI.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { verifyStudioFiles } from '../recette-m03/studio-files.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(path.join(repo, 'cowork/package.json'));
const {chromium}=require('playwright-core');
const [port,_display,out,,userData]=process.argv.slice(2);
let browser; for(let n=0;n<60;n++){try{browser=await chromium.connectOverCDP('http://127.0.0.1:'+port);break;}catch{await new Promise(r=>setTimeout(r,500));}} if(!browser)throw new Error('CDP unavailable');
let page;for(let n=0;n<120&&!page;n++){page=browser.contexts().flatMap(c=>c.pages()).find(p=>!p.url().startsWith('devtools'));if(!page)await new Promise(r=>setTimeout(r,500));}if(!page)throw new Error('No renderer window');
const errors=[], failed=[], consoleErrors=[], warnings=[], results=[];
function contrastRatio(c) {
 const rgb = (value) => { const n = value.match(/[\d.]+/g).map(Number); return value.includes('srgb') ? n.slice(0,3).map(v=>v*255).concat(n.slice(3)) : n; };
 const luminance = (v) => v.slice(0,3).reduce((sum,x,i)=>sum+[.2126,.7152,.0722][i]*(x/255<=.04045?x/255/12.92:((x/255+.055)/1.055)**2.4),0);
 const fg=rgb(c.color), bg=rgb(c.background), surface=rgb(c.surface), a=bg[3]??1;
 const composed=bg.slice(0,3).map((v,i)=>v*a+surface[i]*(1-a));
 const [lo,hi]=[luminance(fg),luminance(composed)].sort((a,b)=>a-b);return (hi+.05)/(lo+.05);
}
page.on('console',msg=>{if(msg.type()==='error')consoleErrors.push(msg.text());if(msg.type()==='warning')warnings.push(msg.text());});
page.on('pageerror',e=>errors.push(String(e)));page.on('requestfailed',r=>failed.push({url:r.url(),failure:r.failure()}));
await page.waitForTimeout(2500);if(await page.locator('[data-testid=onboarding-skip]').count()) await page.locator('[data-testid=onboarding-skip]').click();
await page.waitForTimeout(1500);
await page.evaluate(()=>window.useAppStore.getState().setShowOnboardingTour(false));
fs.mkdirSync(out,{recursive:true});
for(const lang of ['en','fr','zh']) {
 await page.evaluate(()=>{const s=window.useAppStore.getState();s.openSettings('general')});
 await page.waitForTimeout(800);
 await page.getByRole('button',{name:{en:'English',fr:'Français',zh:'中文'}[lang],exact:true}).click();
 await page.evaluate(()=>window.useAppStore.getState().setShowSettings(false));
 for(const theme of ['light','dark']) {
  await page.evaluate(theme=>{const s=window.useAppStore.getState();s.updateSettings({theme});s.setPrimaryView('home');},theme);
  await page.waitForTimeout(800);
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('codebuddy:maison-updated',{detail:{status:'ready',snapshot:{mode:'normal',day:{kind:'workday'}},activeTimers:[{id:'timer',label:'QA',state:'due',remainingMs:0,dueAt:new Date().toISOString()}],foodProfile:{configured:false,unknownCount:0,constraintCount:0},warnings:[]}})));
  await page.waitForTimeout(500);
  const home=await page.locator('[data-testid=living-briefing]').innerText();
  const homeBox=await page.locator('[data-testid=living-briefing]').boundingBox();
  const contrast=await page.locator('[data-testid=living-briefing-maison]').evaluate(el=>{
   const head=el.querySelector('[class*="uppercase"]'); const s=getComputedStyle(head);return {color:s.color,opacity:s.opacity,background:getComputedStyle(el).backgroundColor,surface:getComputedStyle(el.closest('section')).backgroundColor,label:head.textContent};
  });
  contrast.ratio=contrastRatio(contrast);
  // Counterfactual CSS witness: the old flex behaviour clips the same generated content.
  if(lang==='en' && theme==='light') {
    const section=page.locator('[data-testid=living-briefing]');
    await section.evaluate(el=>el.classList.remove('shrink-0'));
    const before=await section.boundingBox();
    await page.screenshot({path:`${out}/before-flex-clipping.png`});
    await section.evaluate(el=>el.classList.add('shrink-0'));
    fs.writeFileSync(out+'/flex-witness.json',JSON.stringify({before,after:await section.boundingBox()},null,2));
    if(before.height>=200) throw new Error('Old flex behaviour was not detected');
  }
  await page.locator('[data-testid=living-briefing]').scrollIntoViewIfNeeded();
  await page.screenshot({path:`${out}/${lang}-${theme}-home.png`});
  await page.evaluate(()=>{const s=window.useAppStore.getState();const now=Date.now();if(!s.sessions.some(x=>x.id==='qa-m02'))s.addSession({id:'qa-m02',title:'QA M02',status:'idle',mountedPaths:[],allowedTools:[],memoryEnabled:false,createdAt:now,updatedAt:now});s.setMessages('qa-m02',[{id:'qa-m02-a',sessionId:'qa-m02',role:'assistant',timestamp:now,content:[{type:'text',text:'QA avatar'}]}]);s.openSession('qa-m02');});
  await page.waitForTimeout(600);
  const avatar=await page.locator('img[alt=AI]').first().evaluate(el=>({src:el.getAttribute('src'),loaded:el.complete&&el.naturalWidth>0}));
  const intelligence=await page.locator('[data-testid=session-intelligence-bar]').count()?await page.locator('[data-testid=session-intelligence-bar]').innerText():null;
  await page.screenshot({path:`${out}/${lang}-${theme}-thread.png`});
  results.push({lang,theme,homeBox,documentLang:await page.locator('html').getAttribute('lang'),home,contrast,avatar,intelligence});
 }
}
fs.writeFileSync(out+'/mesures.json',JSON.stringify({url:page.url(),title:await page.title(),results,errors,failed,consoleErrors,warnings},null,2));
try { await verifyStudioFiles(page, userData, path.resolve(out, '../m03')); } finally { await browser.close(); }
if(results.some(r=>r.homeBox.height<200 || r.contrast.ratio<4.5 || !r.avatar.loaded || r.documentLang!==r.lang || (r.lang!=='en' && r.intelligence?.includes('Default'))) || errors.length || failed.length || consoleErrors.length) { console.error('M02 acceptance failed; inspect mesures.json'); process.exitCode=1; }
